import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { io, type Socket } from 'socket.io-client';
import { buildApp } from './app.ts';
import { attachSecure, attachSocket } from './socket.ts';
import { caDer, caFingerprint, issueLeaf, loadCa } from './tls.ts';

const dir = mkdtempSync(join(tmpdir(), 'localchat-https-'));
const ca = await loadCa(join(dir, 'tls'));
const der = caDer(ca);
const pem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
const leaf = () => issueLeaf(ca, ['chat.local', 'localhost'], ['127.0.0.1']);
const { app, db, events, secureServer } = buildApp({
  dataDir: join(dir, 'data'),
  maxUploadMB: 1,
  tls: { caDer: der, fingerprint: caFingerprint(ca), leaf },
});
const ioServer = attachSocket(app, db, events);
let http = '';
let port = 0;
let host = '';
const sockets: Socket[] = [];

before(async () => {
  assert.ok(secureServer);
  await app.listen({ port: 0, host: '127.0.0.1' });
  http = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const { key, cert } = await leaf();
  secureServer.setSecureContext({ key, cert });
  await new Promise<void>((resolve) => secureServer.listen(0, '127.0.0.1', resolve));
  attachSecure(ioServer, secureServer);
  port = (secureServer.address() as AddressInfo).port;
  host = `localhost:${port}`;
});

after(async () => {
  for (const s of sockets) s.disconnect();
  await app.close(); // also closes secureServer (onClose hook)
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

type Res = { status: number; cookies: string[]; cache?: string; json: any };

/** A request to the HTTPS listener, trusting only the test CA. */
function tls(method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        host: '127.0.0.1', port, path, method, ca: pem, servername: 'localhost', agent: false,
        headers: { host, ...(data && { 'content-type': 'application/json' }), ...headers },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode!, cookies: res.headers['set-cookie'] ?? [], cache: res.headers['cache-control'], json });
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

/** A request to the HTTP listener. */
async function plain(method: string, path: string, cookie = '', body?: unknown): Promise<Res> {
  const res = await fetch(http + path, {
    method,
    redirect: 'manual',
    headers: { ...(cookie && { cookie }), ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, cookies: res.headers.getSetCookie(), cache: res.headers.get('cache-control') ?? undefined, json };
}

const find = (cookies: string[], name: string) => cookies.find((c) => c.startsWith(`${name}=`));
/** The `name=value` pair of a Set-Cookie, '' when not set. */
const pair = (cookies: string[], name: string) => find(cookies, name)?.split(';')[0] ?? '';
const handles = (r: Res) => (r.json as { handle: string }[]).map((u) => u.handle).sort();

/** Joins over TLS: the `__Host-lc_token` pair. */
async function tlsJoin(handle: string) {
  const res = await tls('POST', '/api/join', { origin: `https://${host}` }, { displayName: handle, handle });
  assert.equal(res.status, 200);
  return pair(res.cookies, '__Host-lc_token');
}

/** An HTTP browser signed in as `handle`, with `parked` logged out on it (its lc_known), and a handoff minter. */
async function httpBrowser(handle: string, parked: string) {
  const first = await plain('POST', '/api/join', '', { displayName: parked, handle: parked });
  const out = await plain('POST', '/api/logout', pair(first.cookies, 'lc_token'));
  const known = pair(out.cookies, 'lc_known');
  const me = await plain('POST', '/api/join', known, { displayName: handle, handle });
  const cookie = `${pair(me.cookies, 'lc_token')}; ${known}`;
  const mint = async () => (await plain('POST', '/api/handoff', cookie)).json.token as string;
  return { cookie, mint };
}

const peek = (token: string) => tls('GET', `/api/handoff?t=${token}`);
/** Confirms a handoff on the HTTPS page: a POST from `origin` (the HTTPS one by default). */
const redeem = (token: string, cookie = '', origin = `https://${host}`) =>
  tls('POST', '/api/handoff/redeem', { origin, ...(cookie && { cookie }) }, { token });

function connect(cookie: string, origin?: string): Promise<Socket> {
  const s = io(`https://${host}`, {
    ca: pem, extraHeaders: { cookie, ...(origin && { origin }) }, transports: ['websocket'], reconnection: false, forceNew: true,
  });
  sockets.push(s);
  return new Promise((resolve, reject) => {
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
}

test('sign-in over TLS sets a Secure __Host-lc_token, a plain lc_token does not authenticate there, logout clears it', async () => {
  const join = await tls('POST', '/api/join', { origin: `https://${host}` }, { displayName: 'Tia', handle: 'tia' });
  assert.equal(join.status, 200);
  const set = find(join.cookies, '__Host-lc_token');
  assert.ok(set && /;\s*Secure/i.test(set) && /;\s*HttpOnly/i.test(set) && /Path=\//.test(set) && !/Domain=/i.test(set), set);
  assert.equal(find(join.cookies, 'lc_token'), undefined);
  const cookie = set.split(';')[0];
  assert.equal((await tls('GET', '/api/me', { cookie })).status, 200);

  const httpJoin = await plain('POST', '/api/join', '', { displayName: 'Pia', handle: 'pia' });
  const plainCookie = pair(httpJoin.cookies, 'lc_token');
  assert.equal((await plain('GET', '/api/me', plainCookie)).status, 200);
  assert.equal((await tls('GET', '/api/me', { cookie: plainCookie })).status, 401, 'lc_token is not read on TLS');

  const out = await tls('POST', '/api/logout', { origin: `https://${host}`, cookie });
  assert.equal(out.status, 200);
  const cleared = find(out.cookies, '__Host-lc_token');
  assert.ok(cleared && /;\s*Secure/i.test(cleared) && /Expires=Thu, 01 Jan 1970/i.test(cleared), cleared);
  assert.equal((await tls('GET', '/api/me', { cookie })).status, 401);
});

test('the TLS listener refuses an http:// Origin (requests and socket handshake) and accepts https://', async () => {
  const cookie = await tlsJoin('oli');
  assert.equal((await tls('POST', '/api/logout', { origin: `http://${host}`, cookie })).status, 403);
  assert.equal((await tls('GET', '/api/me', { cookie })).status, 200, 'still signed in');

  await assert.rejects(connect(cookie, `http://${host}`));
  assert.equal((await connect(cookie, `https://${host}`)).connected, true);
  assert.equal((await connect(cookie)).connected, true);
});

test('a handoff token is peeked without cookies, then redeems once by a POST from the HTTPS origin', async () => {
  const browser = await httpBrowser('hana', 'hugo');
  const token = await browser.mint();

  // None of these signs in or burns the token: the redeem below still works.
  const httpRedeem = await plain('POST', '/api/handoff/redeem', '', { token });
  assert.equal(httpRedeem.status, 404);
  assert.deepEqual(httpRedeem.cookies, []);
  assert.equal((await plain('GET', `/api/handoff?t=${token}`)).status, 404);
  const peeked = await peek(token);
  assert.equal(peeked.status, 200);
  assert.deepEqual(peeked.json, { handle: 'hana', name: 'hana' });
  assert.deepEqual(peeked.cookies, []);
  assert.equal(peeked.cache, 'no-store');
  const foreign = await redeem(token, '', `http://${host}`);
  assert.equal(foreign.status, 403);
  assert.deepEqual(foreign.cookies, []);

  const first = await redeem(token);
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { ok: true });
  assert.equal(first.cache, 'no-store');
  const session = pair(first.cookies, '__Host-lc_token');
  const known = pair(first.cookies, '__Host-lc_known');
  assert.equal((await tls('GET', '/api/me', { cookie: session })).json.handle, 'hana');
  assert.deepEqual(handles(await tls('GET', '/api/known', { cookie: known })), ['hugo']);
  assert.deepEqual(handles(await plain('GET', '/api/known', browser.cookie)), ['hugo'], 'HTTP list kept');

  const second = await redeem(token);
  assert.equal(second.status, 400);
  assert.deepEqual(second.cookies, []);
  assert.equal((await peek(token)).status, 404);
});

test('a redeem on a TLS browser with a session keeps that session and its known nicks', async () => {
  // This TLS browser: signed in as tom, with tess logged out on it.
  const tess = await tlsJoin('tess');
  const out = await tls('POST', '/api/logout', { origin: `https://${host}`, cookie: tess });
  const tlsKnown = pair(out.cookies, '__Host-lc_known');
  const tom = await tlsJoin('tom');

  const browser = await httpBrowser('kai', 'kim');
  const res = await redeem(await browser.mint(), `${tom}; ${tlsKnown}`);
  assert.equal(res.status, 200);
  assert.equal(find(res.cookies, '__Host-lc_token'), undefined, 'no sign-in over the session');
  assert.equal((await tls('GET', '/api/me', { cookie: tom })).json.handle, 'tom');
  const known = pair(res.cookies, '__Host-lc_known');
  assert.deepEqual(handles(await tls('GET', '/api/known', { cookie: known })), ['kai', 'kim', 'tess']);
});

test('an expired handoff token or one redeemed from another IP does not sign in', async () => {
  const browser = await httpBrowser('eli', 'eva');
  const expired = await browser.mint();
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 5 * 60_000 + 1000 });
  try {
    assert.equal((await peek(expired)).status, 404);
    const res = await redeem(expired);
    assert.equal(res.status, 400);
    assert.deepEqual(res.cookies, []);
  } finally {
    mock.timers.reset();
  }

  // Minted from 192.168.1.50 (inject sets the client address), redeemed from 127.0.0.1.
  const minted = await app.inject({ method: 'POST', url: '/api/handoff', remoteAddress: '192.168.1.50', headers: { cookie: browser.cookie } });
  assert.equal(minted.statusCode, 200);
  assert.equal((await peek(minted.json().token)).status, 404);
  const res = await redeem(minted.json().token);
  assert.equal(res.status, 400);
  assert.deepEqual(res.cookies, []);

  // Control: a fresh token from this IP still signs in.
  assert.ok(find((await redeem(await browser.mint())).cookies, '__Host-lc_token'));
});

test('a handoff token dies with the HTTP session that minted it', async () => {
  const browser = await httpBrowser('lia', 'lou');
  const token = await browser.mint();
  assert.equal((await plain('POST', '/api/logout', browser.cookie)).status, 200);
  assert.equal((await peek(token)).status, 404);
  const res = await redeem(token);
  assert.equal(res.status, 400);
  assert.deepEqual(res.cookies, []);
});
