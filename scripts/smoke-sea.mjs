#!/usr/bin/env node

// Smoke test for the desktop sidecar: node scripts/smoke-sea.mjs <bin> <webDir>
// Starts it in app mode, waits for the ready line, loads the chat and admin pages,
// then closes stdin and expects a clean exit.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const [bin, webDir] = process.argv.slice(2);
if (!bin || !webDir) {
  console.error("usage: node scripts/smoke-sea.mjs <bin> <webDir>");
  process.exit(2);
}

const data = mkdtempSync(join(tmpdir(), "localchat-smoke-"));
const child = spawn(resolve(bin), ["--port", "0", "--data", data, "--name", "chat-smoke"], {
  env: { ...process.env, LOCALCHAT_APP: "1", LOCALCHAT_WEB_DIR: resolve(webDir) },
  stdio: ["pipe", "pipe", "inherit"],
});
const exited = new Promise((done) => child.on("exit", (code) => done(code)));

const timeout = (ms, what) =>
  new Promise((_, fail) => setTimeout(() => fail(new Error(`timed out after ${ms} ms: ${what}`)), ms).unref());

async function waitReady() {
  for await (const text of createInterface({ input: child.stdout })) {
    if (!text.startsWith("{")) continue;
    const msg = JSON.parse(text);
    if (msg.event === "ready") return msg;
  }
  throw new Error("sidecar exited before the ready line");
}

async function expectPage(url) {
  const res = await fetch(url);
  const body = await res.text();
  if (res.status !== 200 || !body.includes("<html")) throw new Error(`${url} → ${res.status}, not an HTML page`);
  console.log(`ok   ${url}`);
}

try {
  const ready = await Promise.race([waitReady(), timeout(15_000, "ready line")]);
  console.log(`ok   ready on port ${ready.port}, version ${ready.version}`);
  await expectPage(ready.urls.local);
  await expectPage(ready.urls.admin);
  child.stdin.end();
  const code = await Promise.race([exited, timeout(5_000, "exit after stdin closed")]);
  if (code !== 0) throw new Error(`exit code ${code} after stdin closed`);
  console.log("ok   clean exit");
} catch (err) {
  console.error(`FAIL ${err.message}`);
  child.kill();
  process.exitCode = 1;
} finally {
  rmSync(data, { recursive: true, force: true });
}
