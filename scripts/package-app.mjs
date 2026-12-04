#!/usr/bin/env node

// Builds the desktop app and packs it with Velopack (`vpk`):
//   node scripts/package-app.mjs [--channel osx-arm64|osx-x64|win-x64|linux-x64|linux-arm64] [--version X.Y.Z]
//                                [--stage-only | --pack-only] [--sign]
// --sign (macOS, on this Mac): signs with the "Developer ID Application" identity of the login
// keychain and notarizes with the notarytool profile apple-notary (LOCALCHAT_NOTARY_PROFILE).
// --stage-only builds and lays out dist-app/stage/<channel>; --pack-only runs only vpk on that stage
// (no pnpm, no cargo). CI signs macOS in a separate job that runs --pack-only on a fresh runner, so
// no dependency code ever runs where the signing keys are.
// Output: dist-app/releases/<channel>/ (installer or portable zip, full .nupkg, releases.<channel>.json).
// Runs under Node 24 (the sidecar is built by this Node). Local builds are unsigned unless --sign; CI
// signs through vpk's VPK_* environment variables. Never builds a DMG.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const win = process.platform === "win32";
const hostChannel = { darwin: "osx", win32: "win", linux: "linux" }[process.platform] + "-" + process.arch;

const { values } = parseArgs({
  options: {
    channel: { type: "string", default: hostChannel },
    version: { type: "string", default: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version },
    "stage-only": { type: "boolean", default: false },
    "pack-only": { type: "boolean", default: false },
    sign: { type: "boolean", default: false },
  },
});
const { channel, version, "stage-only": stageOnly, "pack-only": packOnly, sign } = values;
if (stageOnly && packOnly) {
  console.error("package-app: --stage-only and --pack-only exclude each other");
  process.exit(1);
}
if (!["osx-arm64", "osx-x64", "win-x64", "linux-x64", "linux-arm64"].includes(channel)) {
  console.error(`package-app: unknown channel ${channel}`);
  process.exit(1);
}
// The sidecar is the Node that runs this script: a channel must match it (an x64 Node on an ARM
// machine builds x64, with CARGO_BUILD_TARGET set for Cargo).
if (channel !== hostChannel) {
  console.error(`package-app: channel ${channel} must be built on ${channel}, this machine is ${hostChannel}`);
  process.exit(1);
}
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) {
  console.error(`package-app: version ${version} is not X.Y.Z or X.Y.Z-pre`);
  process.exit(1);
}
const os = channel.split("-")[0];
if (sign && (os !== "osx" || stageOnly)) {
  console.error("package-app: --sign signs a macOS package: not on this channel or with --stage-only");
  process.exit(1);
}

// pnpm and vpk are .cmd shims on Windows, which only run through a shell.
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { cwd: root, stdio: "inherit", shell: win && cmd !== process.execPath, ...opts });

const exe = win ? ".exe" : "";
const icons = join(root, "desktop", "icons");
const stage = join(root, "dist-app", "stage", channel);
const packDir = os === "osx" ? join(stage, "LocalChat.app") : stage;

if (packOnly) {
  if (!existsSync(packDir)) {
    console.error(`package-app: --pack-only needs ${packDir} (run --stage-only first)`);
    process.exit(1);
  }
} else {
  build();
  if (stageOnly) process.exit(0);
}

function build() {
  // Only the web app: the sidecar bundles the server itself, and `pnpm build`'s esbuild banner
  // quoting breaks under cmd.exe on Windows.
  run("pnpm", ["exec", "vite", "build"]);
  run(process.execPath, [join(root, "scripts", "build-sea.mjs")]);
  run("cargo", ["build", "--release", "--manifest-path", "desktop/Cargo.toml"]);
  // The target dir comes from Cargo's config (the external SSD locally, desktop/target in CI).
  const targetDir = JSON.parse(
    execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1", "--manifest-path", "desktop/Cargo.toml"], {
      cwd: root,
      encoding: "utf8",
    }),
  ).target_directory;
  // CARGO_BUILD_TARGET (x64 built on an ARM machine, scripts/release/) puts the binary under <target>/.
  const tray = join(targetDir, process.env.CARGO_BUILD_TARGET ?? "", "release", `LocalChat${exe}`);
  const sidecar = join(root, "dist-app", "sea", `localchat-server${exe}`);
  const web = join(root, "dist", "web");

  rmSync(stage, { recursive: true, force: true });
  if (os === "osx") {
    const contents = join(packDir, "Contents");
    mkdirSync(join(contents, "MacOS"), { recursive: true });
    mkdirSync(join(contents, "Resources"), { recursive: true });
    const plist = readFileSync(join(root, "desktop", "macos", "Info.plist"), "utf8");
    writeFileSync(join(contents, "Info.plist"), plist.replaceAll("__VERSION__", version));
    cpSync(tray, join(contents, "MacOS", "LocalChat"));
    cpSync(sidecar, join(contents, "MacOS", "localchat-server"));
    cpSync(web, join(contents, "Resources", "web"), { recursive: true });
    cpSync(join(icons, "LocalChat.icns"), join(contents, "Resources", "LocalChat.icns"));
  } else {
    mkdirSync(stage, { recursive: true });
    cpSync(tray, join(stage, `LocalChat${exe}`));
    cpSync(sidecar, join(stage, `localchat-server${exe}`));
    cpSync(web, join(stage, "web"), { recursive: true });
  }
}

const outputDir = join(root, "dist-app", "releases", channel);
rmSync(outputDir, { recursive: true, force: true });
const args = [
  "pack",
  "--packId", "LocalChat",
  "--packTitle", "LocalChat",
  "--packAuthors", "Coprimal",
  "--packVersion", version,
  "--channel", channel,
  "--packDir", packDir,
  "--mainExe", `LocalChat${exe}`,
  "--outputDir", outputDir,
];
// macOS: a portable .app zip only (no Developer ID Installer certificate for a .pkg).
// The entitlements apply only when signing (VPK_SIGN_APP_IDENTITY, from CI or --sign): Node's JIT
// needs allow-jit.
if (os === "osx") args.push("--noInst", "--signEntitlements", join(root, "desktop", "macos", "LocalChat.entitlements"));
if (os === "win") args.push("--icon", join(icons, "LocalChat.ico"));
if (os === "linux") args.push("--icon", join(icons, "app.png"));
const signEnv = {};
if (sign) {
  const identity = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.match(/"(Developer ID Application: [^"]+)"/)?.[1])
    .find(Boolean);
  if (!identity) {
    console.error('package-app: --sign found no "Developer ID Application" identity in the keychain');
    process.exit(1);
  }
  signEnv.VPK_SIGN_APP_IDENTITY = identity;
  signEnv.VPK_NOTARY_PROFILE = process.env.LOCALCHAT_NOTARY_PROFILE || "apple-notary";
  console.log(`package-app: signing as ${identity}, notarizing with ${signEnv.VPK_NOTARY_PROFILE}`);
}
// vpk 1.2 targets .NET 10: let it run on a newer installed runtime too.
run("vpk", args, { env: { DOTNET_ROLL_FORWARD: "Major", ...process.env, ...signEnv } });
