import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { io, type Socket } from 'socket.io-client';
import { buildApp } from './app.ts';
import { attachSocket } from './socket.ts';

const dir = mkdtempSync(join(tmpdir(), 'localchat-auth-'));
const { app, db, events } = buildApp({ dataDir: dir, maxUploadMB: 1 });
attachSocket(app, db, events);
let url = '';
const sockets: Socket[] = [];

before(async () => {
  await app.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

after(async () => {
  for (const s of sockets) s.disconnect();
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function post(path: string, body: unknown, cookie = '') {
  const res = await fetch(url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  });
  const setCookie = res.headers.getSetCookie().find((c) => c.startsWith('lc_token='));
  const known = res.headers.getSetCookie().find((c) => c.startsWith('lc_known='))?.split(';')[0] ?? '';
  return { status: res.status, json: await res.json(), setCookie, cookie: setCookie?.split(';')[0] ?? '', known };
}

/** An lc_known cookie sent as lc_token: must never sign in. */
const asToken = (known: string) => known.replace(/^lc_known=/, 'lc_token=');

const getJson = async (path: string, cookie: string) => (await fetch(url + path, { headers: { cookie } })).json();

// node:http, so the Origin and Host headers and a percent-encoded path are sent as written.
function raw(method: string, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url + path, { method, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

function connect(cookie: string, headers: Record<string, string> = {}): Promise<Socket> {
  const s = io(url, { extraHeaders: { cookie, ...headers }, transports: ['websocket'], reconnection: false, forceNew: true });
  sockets.push(s);
  return new Promise((resolve, reject) => {
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
}

function waitFor(s: Socket, event: string, ms = 2000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms);
    s.once(event, (arg: unknown) => {
      clearTimeout(timer);
      resolve(arg);
    });
  });
}

test('a new handle gets 200 and an HttpOnly lc_token cookie', async () => {
  const res = await post('/api/join', { displayName: 'Alice', handle: 'alice' });
  assert.equal(res.status, 200);
  assert.equal(res.json.handle, 'alice');
  assert.ok(res.setCookie, 'lc_token cookie set');
  assert.match(res.setCookie, /;\s*HttpOnly/i);
});

test('a taken handle without its cookie or a password is refused with 409', async () => {
  assert.equal((await post('/api/join', { displayName: 'Ann', handle: 'ann' })).status, 200);
  const res = await post('/api/join', { displayName: 'Impostor', handle: 'ann' });
  assert.equal(res.status, 409);
  assert.equal(res.setCookie, undefined);
});

test('with a password set, a wrong password gets 401 and the right one 200', async () => {
  const bob = await post('/api/join', { displayName: 'Bob', handle: 'bob' });
  assert.equal((await post('/api/password', { password: 'secret-1' }, bob.cookie)).status, 200);

  const wrong = await post('/api/join', { displayName: 'Bob', handle: 'bob', password: 'nope-nope' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.setCookie, undefined);

  const right = await post('/api/join', { displayName: 'Bob', handle: 'bob', password: 'secret-1' });
  assert.equal(right.status, 200);
  assert.ok(right.cookie && right.cookie !== bob.cookie, 'new device token');
});

test('logging out does not free a handle without a password', async () => {
  const dave = await post('/api/join', { displayName: 'Dave', handle: 'dave' });
  assert.equal(dave.status, 200);
  assert.equal((await post('/api/logout', {}, dave.cookie)).status, 200);
  const other = await post('/api/join', { displayName: 'Not Dave', handle: 'dave' });
  assert.equal(other.status, 409);
  assert.equal(other.setCookie, undefined);
});

test('a nick logged out stays on this browser: listed, resumed without a password, and forgotten', async () => {
  const fay = await post('/api/join', { displayName: 'Fay', handle: 'fay' });
  const out = await post('/api/logout', {}, fay.cookie);
  assert.ok(out.known, 'lc_known cookie set');
  assert.equal((await fetch(`${url}/api/me`, { headers: { cookie: asToken(out.known) } })).status, 401, 'a known token never signs in');
  assert.equal((await post('/api/password', { password: 'secret-9' }, fay.cookie)).status, 401, 'old token is dead');
  assert.deepEqual((await getJson('/api/known', out.known)).map((u: { handle: string }) => u.handle), ['fay']);
  assert.deepEqual(await getJson('/api/known', ''), []);

  // Typing the same handle on this browser opens the same user; another browser still gets 409.
  const again = await post('/api/join', { displayName: 'Fay', handle: 'fay' }, out.known);
  assert.equal(again.status, 200);
  assert.equal(again.json.id, fay.json.id);
  assert.equal((await post('/api/join', { displayName: 'Fay', handle: 'fay' })).status, 409);

  const out2 = await post('/api/logout', {}, again.cookie);
  const resumed = await post('/api/resume', { userId: fay.json.id }, out2.known);
  assert.equal(resumed.status, 200);
  assert.equal(resumed.json.id, fay.json.id);
  assert.equal((await post('/api/resume', { userId: fay.json.id }, '')).status, 404);

  const out3 = await post('/api/logout', {}, resumed.cookie);
  assert.equal((await post('/api/forget', { userId: fay.json.id }, out3.known)).status, 200);
  assert.equal((await post('/api/resume', { userId: fay.json.id }, out3.known)).status, 404);
});

test('signing in over another nick keeps that nick on this browser', async () => {
  const hal = await post('/api/join', { displayName: 'Hal', handle: 'hal' });
  const ivy = await post('/api/join', { displayName: 'Ivy', handle: 'ivy' }, hal.cookie);
  assert.equal(ivy.status, 200);
  assert.equal((await fetch(`${url}/api/me`, { headers: { cookie: hal.cookie } })).status, 401, 'parked session ended');
  assert.equal((await fetch(`${url}/api/me`, { headers: { cookie: asToken(ivy.known) } })).status, 401);
  assert.deepEqual((await getJson('/api/known', ivy.known)).map((u: { handle: string }) => u.handle), ['hal']);
  assert.equal((await post('/api/resume', { userId: hal.json.id }, ivy.known)).json.id, hal.json.id);
});

test('a nick with a password in the list still needs its password', async () => {
  const jo = await post('/api/join', { displayName: 'Jo', handle: 'jo', password: 'secret-7' });
  const out = await post('/api/logout', {}, jo.cookie);
  assert.deepEqual((await getJson('/api/known', out.known)).map((u: { handle: string }) => u.handle), ['jo']);
  assert.equal((await fetch(`${url}/api/me`, { headers: { cookie: asToken(out.known) } })).status, 401);
  assert.equal((await post('/api/resume', { userId: jo.json.id }, out.known)).status, 404);
  assert.equal((await post('/api/join', { displayName: 'Jo', handle: 'jo' }, out.known)).status, 409);
  const right = await post('/api/join', { displayName: 'Jo', handle: 'jo', password: 'secret-7' }, out.known);
  assert.equal(right.status, 200);
  assert.deepEqual(await getJson('/api/known', right.known), []);
});

test('resetUser removes the nick from the browsers that logged out of it', async () => {
  const gil = await post('/api/join', { displayName: 'Gil', handle: 'gil' });
  const out = await post('/api/logout', {}, gil.cookie);
  assert.equal(db.resetUser('gil'), true);
  assert.deepEqual(await getJson('/api/known', out.known), []);
  assert.equal((await post('/api/resume', { userId: gil.json.id }, out.known)).status, 404);
});

test('resetUser frees the handle and disconnects the old device', async () => {
  const carol = await post('/api/join', { displayName: 'Carol', handle: 'carol' });
  assert.equal((await post('/api/password', { password: 'secret-2' }, carol.cookie)).status, 200);
  const oldSocket = await connect(carol.cookie);
  const disconnected = waitFor(oldSocket, 'disconnect');

  assert.equal(db.resetUser('carol'), true);
  const claim = await post('/api/join', { displayName: 'Carol 2', handle: 'carol', password: 'secret-6' });
  assert.equal(claim.status, 200);
  assert.equal(claim.json.hasPassword, true);
  assert.ok(claim.cookie);
  await disconnected;
  assert.equal(oldSocket.connected, false);
  assert.equal((await post('/api/join', { displayName: 'Carol 2', handle: 'carol', password: 'secret-6' })).status, 200);
});

test('after 5 wrong passwords the handle is locked, even for the right password', async () => {
  const erin = await post('/api/join', { displayName: 'Erin', handle: 'erin' });
  assert.equal((await post('/api/password', { password: 'secret-3' }, erin.cookie)).status, 200);
  for (let i = 0; i < 5; i++) {
    assert.equal((await post('/api/join', { displayName: 'Erin', handle: 'erin', password: 'wrong-pass' })).status, 401);
  }
  assert.equal((await post('/api/join', { displayName: 'Erin', handle: 'erin', password: 'wrong-pass' })).status, 429);
  const right = await post('/api/join', { displayName: 'Erin', handle: 'erin', password: 'secret-3' });
  assert.equal(right.status, 429);
  assert.equal(right.setCookie, undefined);
});

test('a cross-site POST or a foreign Host is refused with 403, also on a percent-encoded /api path', async () => {
  const frank = await post('/api/join', { displayName: 'Frank', handle: 'frank' });
  const headers = { origin: 'http://evil.example', cookie: frank.cookie };
  assert.equal(await raw('POST', '/api/logout', headers), 403);
  assert.equal(await raw('POST', '/%61pi/logout', headers), 403);
  // DNS rebinding: evil.example resolves to this server, so Origin matches Host; the Host itself is refused.
  const rebound = { host: 'evil.example', origin: 'http://evil.example', cookie: frank.cookie };
  assert.equal(await raw('POST', '/api/logout', rebound), 403);
  assert.equal(await raw('GET', '/chat', { host: 'evil.example' }), 403);
  // The HTTPS page of this same host is another origin for the HTTP listener.
  assert.equal(await raw('POST', '/api/logout', { origin: url.replace('http:', 'https:'), cookie: frank.cookie }), 403);
  assert.equal((await fetch(`${url}/api/me`, { headers: { cookie: frank.cookie } })).status, 200, 'still signed in');
});

test('a Socket.IO handshake from another origin or a foreign Host fails', async () => {
  const gina = await post('/api/join', { displayName: 'Gina', handle: 'gina' });
  await assert.rejects(connect(gina.cookie, { origin: 'http://evil.example' }));
  await assert.rejects(connect(gina.cookie, { host: 'evil.example', origin: 'http://evil.example' }));
});

test('changing a password needs the current one', async () => {
  const hank = await post('/api/join', { displayName: 'Hank', handle: 'hank' });
  assert.equal((await post('/api/password', { password: 'secret-4' }, hank.cookie)).status, 200);
  assert.equal((await post('/api/password', { password: 'secret-5' }, hank.cookie)).status, 401);
  const wrong = await post('/api/password', { password: 'secret-5', currentPassword: 'nope-nope' }, hank.cookie);
  assert.equal(wrong.status, 401);
});

// Not tested: the 5 s sweep that drops sockets of devices signed out by another process (would need a >5 s test).
