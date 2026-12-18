import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { io } from 'socket.io-client';

// The contract with the desktop tray app (desktop/src/protocol.rs): JSON lines on stdout, stdin end stops the server.
const dir = mkdtempSync(join(tmpdir(), 'localchat-app-'));
const child = spawn(
  process.execPath,
  ['--disable-warning=ExperimentalWarning', 'server/cli.ts', '--port', '0', '--https-port', '0', '--data', dir, '--name', 'chat-apptest'],
  { cwd: resolve(import.meta.dirname, '..'), env: { ...process.env, LOCALCHAT_APP: '1' }, stdio: 'pipe' },
);
const exited = new Promise<number | null>((res) => child.once('exit', (code) => res(code)));
child.stderr.resume();

type Event = { event: string; [key: string]: unknown };
const queue: Event[] = [];
let wake = () => {};
createInterface({ input: child.stdout }).on('line', (text) => {
  if (!text.startsWith('{')) return;
  queue.push(JSON.parse(text) as Event);
  wake();
});

/** The next event of this type (earlier ones of other types are skipped). */
async function next(type: string, ms = 10_000): Promise<Event> {
  const deadline = Date.now() + ms;
  for (;;) {
    const i = queue.findIndex((e) => e.event === type);
    if (i >= 0) return queue.splice(0, i + 1)[i];
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`no "${type}" event within ${ms} ms`);
    await new Promise<void>((res) => {
      const timer = setTimeout(res, left);
      wake = () => {
        clearTimeout(timer);
        res();
      };
    });
  }
}

const within = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} within ${ms} ms`)), ms).unref())]);

after(() => {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

test('app mode reports ready and clients on stdout, and stops when stdin ends', async () => {
  const ready = await next('ready');
  assert.equal(typeof ready.port, 'number');
  assert.equal(typeof ready.version, 'string');
  assert.ok((ready.version as string).length > 0);

  const url = `http://127.0.0.1:${ready.port}`;
  const joined = await fetch(`${url}/api/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ displayName: 'Dave', handle: 'dave' }),
  });
  assert.equal(joined.status, 200);
  const cookie = joined.headers.getSetCookie()[0].split(';')[0];
  const socket = io(url, { extraHeaders: { cookie }, transports: ['websocket'], reconnection: false, forceNew: true });
  try {
    await new Promise((res, reject) => {
      socket.once('connect', () => res(null));
      socket.once('connect_error', reject);
    });
    assert.equal((await next('clients')).count, 1);
  } finally {
    socket.disconnect();
  }
  assert.equal((await next('clients')).count, 0);

  // The tray tells the server about a downloaded update on stdin; a page at localhost asks to apply it.
  const appUpdate = () => fetch(`${url}/api/admin/app-update`).then((r) => r.json());
  assert.deepEqual(await appUpdate(), { current: ready.version, available: null });
  assert.equal((await fetch(`${url}/api/admin/app-update`, { method: 'POST' })).status, 409);
  child.stdin.write('not json\n{"event":"update","version":"9.9.9"}\n');
  const deadline = Date.now() + 5000;
  while ((await appUpdate()).available !== '9.9.9') {
    assert.ok(Date.now() < deadline, 'the update line was not read');
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal((await fetch(`${url}/api/admin/app-update`, { method: 'POST' })).status, 200);
  await next('apply-update');
  child.stdin.write('{"event":"update","version":null}\n');
  while ((await appUpdate()).available !== null) {
    assert.ok(Date.now() < deadline, 'the update was not withdrawn');
    await new Promise((res) => setTimeout(res, 50));
  }

  child.stdin.end();
  assert.equal(await within(exited, 10_000, 'the server did not exit'), 0);
});
