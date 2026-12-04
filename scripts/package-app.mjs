#!/usr/bin/env node

// Builds the desktop app and packs it with Velopack (`vpk`):
//   node scripts/package-app.mjs [--channel osx-arm64|osx-x64|win-x64|linux-x64|linux-arm64] [--version X.Y.Z]
// Output: dist-app/releases/<channel>/ (installer or portable zip, full .nupkg, releases.<channel>.json).
// Runs under Node 24 (the sidecar is built by this Node). Local builds are unsigned; CI signs through
// vpk's VPK_* environment variables. Never builds a DMG.

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  },
});
const { channel, version } = values;
if (!["osx-arm64", "osx-x64", "win-x64", "linux-x64", "linux-arm64"].includes(channel)) {
  console.error(`package-app: unknown channel ${channel}`);
  process.exit(1);
}
// Cargo and the sidecar build for this machine only: a channel must match it.
if (channel !== hostChannel) {
  console.error(`package-app: channel ${channel} must be built on ${channel}, this machine is ${hostChannel}`);
  process.exit(1);
}
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) {
  console.error(`package-app: version ${version} is not X.Y.Z or X.Y.Z-pre`);
  process.exit(1);
}
const os = channel.split("-")[0];

// pnpm and vpk are .cmd shims on Windows, which only run through a shell.
const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { cwd: root, stdio: "inherit", shell: win && cmd !== process.execPath, ...opts });

run("pnpm", ["build"]);
run(process.execPath, [join(root, "scripts", "build-sea.mjs")]);
run("cargo", ["build", "--release", "--manifest-path", "desktop/Cargo.toml"]);
// The target dir comes from Cargo's config (the external SSD locally, desktop/target in CI).
const targetDir = JSON.parse(
  execFileSync("cargo", ["metadata", "--no-deps", "--format-version", "1", "--manifest-path", "desktop/Cargo.toml"], {
    cwd: root,
    encoding: "utf8",
  }),
).target_directory;

const exe = win ? ".exe" : "";
const tray = join(targetDir, "release", `LocalChat${exe}`);
const sidecar = join(root, "dist-app", "sea", `localchat-server${exe}`);
const web = join(root, "dist", "web");
const icons = join(root, "desktop", "icons");

const stage = join(root, "dist-app", "stage", channel);
rmSync(stage, { recursive: true, force: true });
let packDir = stage;
if (os === "osx") {
  packDir = join(stage, "LocalChat.app");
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
// The entitlements apply only when CI signs (VPK_SIGN_APP_IDENTITY): Node's JIT needs allow-jit.
if (os === "osx") args.push("--noInst", "--signEntitlements", join(root, "desktop", "macos", "LocalChat.entitlements"));
if (os === "win") args.push("--icon", join(icons, "LocalChat.ico"));
if (os === "linux") args.push("--icon", join(icons, "app.png"));
// vpk 1.2 targets .NET 10: let it run on a newer installed runtime too.
run("vpk", args, { env: { DOTNET_ROLL_FORWARD: "Major", ...process.env } });
