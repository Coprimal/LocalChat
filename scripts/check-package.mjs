#!/usr/bin/env node

// Checks what `npm publish` would upload: the files the CLI needs are there,
// sources and dev files are not, and dist/cli.js runs as a command.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const cacheDir = mkdtempSync(join(tmpdir(), "localchat-npm-cache-"));
const win = process.platform === "win32";
const npm = win ? "npm.cmd" : "npm";

try {
  const result = spawnSync(
    npm,
    // npm.cmd only runs through a shell on Windows; the temp path is quoted for it.
    ["pack", "--dry-run", "--json", "--silent", "--cache", win ? `"${cacheDir}"` : cacheDir],
    {
      cwd: packageRoot,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      shell: win,
    },
  );

  if (result.error) {
    console.error(result.error);
    process.exitCode = 1;
  } else if (result.status !== 0) {
    process.stderr.write(result.stderr);
    process.exitCode = result.status ?? 1;
  } else {
    check(JSON.parse(result.stdout));
  }
} finally {
  // process.exit() would skip this cleanup, so failures set process.exitCode.
  rmSync(cacheDir, { recursive: true, force: true });
}

function check([artifact]) {
  const paths = artifact.files.map((file) => file.path).sort();
  console.log(`Tarball files:\n${paths.map((p) => `  ${p}`).join("\n")}`);

  const forbiddenPrefixes = ["server/", "web/", "docs/", ".github/"];
  const forbidden = paths.filter(
    (file) =>
      forbiddenPrefixes.some((prefix) => file.startsWith(prefix)) ||
      /(^|\/)node_modules\//.test(file) ||
      /\.test\./.test(file),
  );

  const required = ["dist/cli.js", "dist/web/index.html", "README.md", "LICENSE"];
  const missing = required.filter((file) => !paths.includes(file));

  let badShebang = false;
  if (!missing.includes("dist/cli.js")) {
    const cli = readFileSync(join(packageRoot, "dist/cli.js"), "utf8");
    badShebang = !cli.startsWith("#!/usr/bin/env node");
  }

  if (forbidden.length > 0 || missing.length > 0 || badShebang) {
    if (forbidden.length > 0) {
      console.error(`Forbidden package files:\n${forbidden.join("\n")}`);
    }
    if (missing.length > 0) {
      console.error(`Missing package files:\n${missing.join("\n")}`);
    }
    if (badShebang) {
      console.error('dist/cli.js does not start with "#!/usr/bin/env node"');
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `Package check passed: ${artifact.entryCount} files, ${artifact.size} bytes`,
  );
}
