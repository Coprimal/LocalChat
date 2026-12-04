#!/usr/bin/env node

// Builds the desktop app's server sidecar: a Node single executable application
// (dist-app/sea/localchat-server[.exe]) holding the bundled server. The Node that
// runs this script is the runtime that ships, so it must be Node 24.

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { inject } from "postject";

const NODE_MAJOR = 24;
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, "dist-app", "sea");
const mac = process.platform === "darwin";
const bin = join(outDir, process.platform === "win32" ? "localchat-server.exe" : "localchat-server");

const major = Number(process.versions.node.split(".")[0]);
if (major !== NODE_MAJOR) {
  console.error(`build-sea: needs Node ${NODE_MAJOR}, this is Node ${process.versions.node}.`);
  process.exit(1);
}

const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const run = (cmd, args) => execFileSync(cmd, args, { cwd: outDir, stdio: "inherit" });

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// A SEA runs one CommonJS script: bundle every dependency into it.
await build({
  entryPoints: [join(root, "server", "cli.ts")],
  outfile: join(outDir, "server.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: `node${NODE_MAJOR}`,
  define: {
    "import.meta.dirname": "__dirname",
    __LOCALCHAT_VERSION__: JSON.stringify(version),
  },
  logLevel: "warning",
});

writeFileSync(
  join(outDir, "sea-config.json"),
  JSON.stringify({
    main: "server.cjs",
    output: "sea-prep.blob",
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    useSnapshot: false,
  }),
);
run(process.execPath, ["--experimental-sea-config", "sea-config.json"]);

copyFileSync(process.execPath, bin);
if (mac) run("codesign", ["--remove-signature", bin]);
await inject(bin, "NODE_SEA_BLOB", readFileSync(join(outDir, "sea-prep.blob")), {
  sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
  ...(mac && { machoSegmentName: "NODE_SEA" }),
});
// Ad-hoc signature so macOS runs it locally; release builds re-sign with the Developer ID.
if (mac) run("codesign", ["--sign", "-", bin]);

const reported = execFileSync(bin, ["--version"], { encoding: "utf8" }).trim();
if (reported !== version) {
  console.error(`build-sea: ${bin} --version printed "${reported}", expected "${version}".`);
  process.exit(1);
}
console.log(reported);
