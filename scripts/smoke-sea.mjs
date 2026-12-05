#!/usr/bin/env node

// Smoke test for the desktop sidecar: node scripts/smoke-sea.mjs <bin> <webDir>
// Starts it in app mode, waits for the ready line, loads the chat and admin pages and the chat over HTTPS
// (trusting the server's own CA), then closes stdin and expects a clean exit.

import { spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { get } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const [bin, webDir] = process.argv.slice(2);
if (!bin || !webDir) {
  console.error("usage: node scripts/smoke-sea.mjs <bin> <webDir>");
  process.exit(2);
}

const data = mkdtempSync(join(tmpdir(), "localchat-smoke-"));
const child = spawn(resolve(bin), ["--port", "0", "--https-port", "0", "--data", data, "--name", "chat-smoke"], {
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

async function expectHttps(httpUrl) {
  const { port } = await (await fetch(new URL("/api/https", httpUrl))).json();
  if (!port) throw new Error("HTTPS is off");
  const der = Buffer.from(await (await fetch(new URL("/localchat-ca.crt", httpUrl))).arrayBuffer());
  const ca = new X509Certificate(der).toString();
  const url = `https://localhost:${port}/`;
  const { status, body } = await new Promise((done, fail) =>
    get(url, { ca }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (chunk) => (body += chunk)).on("end", () => done({ status: res.statusCode, body }));
    }).on("error", fail),
  );
  if (status !== 200 || !body.includes("<html")) throw new Error(`${url} → ${status}, not an HTML page`);
  console.log(`ok   ${url} (trusted by the server's CA)`);
}

try {
  const ready = await Promise.race([waitReady(), timeout(15_000, "ready line")]);
  console.log(`ok   ready on port ${ready.port}, version ${ready.version}`);
  await expectPage(ready.urls.local);
  await expectPage(ready.urls.admin);
  await expectHttps(ready.urls.local);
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
