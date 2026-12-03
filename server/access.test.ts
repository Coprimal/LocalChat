import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { io, type Socket } from 'socket.io-client';
import { buildApp } from './app.ts';
import { SNIP_END, SNIP_START } from './db.ts';
import { attachSocket } from './socket.ts';

type Client = { id: number; cookie: string; socket: Socket };
type Ack = { ok: true; data: any } | { ok: false; error: string };

const dir = mkdtempSync(join(tmpdir(), 'localchat-access-'));
const { app, db, events } = buildApp({ dataDir: dir, maxUploadMB: 1 });
attachSocket(app, db, events);
let url = '';
const sockets: Socket[] = [];
let alice: Client, bob: Client, eve: Client;
let groupId = 0;

async function signUp(handle: string): Promise<Client> {
  const res = await fetch(`${url}/api/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ displayName: handle, handle }),
  });
  assert.equal(res.status, 200);
  const { id } = (await res.json()) as { id: number };
  const cookie = res.headers.getSetCookie()[0].split(';')[0];
  const socket = io(url, { extraHeaders: { cookie }, transports: ['websocket'], reconnection: false, forceNew: true });
  sockets.push(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(null));
    socket.once('connect_error', reject);
  });
  return { id, cookie, socket };
}

const emit = (c: Client, event: string, args: unknown): Promise<Ack> => c.socket.timeout(2000).emitWithAck(event, args);

async function ok(c: Client, event: string, args: unknown) {
  const res = await emit(c, event, args);
  assert.ok(res.ok, `${event} failed: ${!res.ok && res.error}`);
  return res.data;
}

async function upload(c: Client, conversationId: number, name: string, type: string, content: string) {
  const form = new FormData();
  form.append('file', new Blob([content], { type }), name);
  const res = await fetch(`${url}/api/upload/${conversationId}`, { method: 'POST', headers: { cookie: c.cookie }, body: form });
  assert.equal(res.status, 200);
  return (await res.json()) as { id: string; name: string };
}

async function getFile(c: Client, path: string) {
  const res = await fetch(url + path, { headers: { cookie: c.cookie } });
  await res.arrayBuffer();
  return res;
}

before(async () => {
  await app.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  alice = await signUp('alice');
  bob = await signUp('bob');
  eve = await signUp('eve');
  groupId = (await ok(alice, 'conv:create-group', { name: 'secret', memberIds: [bob.id] })).id;
});

after(async () => {
  for (const s of sockets) s.disconnect();
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a non-member cannot send to or read a group's history", async () => {
  await ok(alice, 'msg:send', { conversationId: groupId, body: 'members only' });
  assert.deepEqual(await emit(eve, 'msg:send', { conversationId: groupId, body: 'let me in' }), {
    ok: false,
    error: 'not found',
  });
  assert.deepEqual(await emit(eve, 'conv:history', { conversationId: groupId }), { ok: false, error: 'not found' });
  const history = await ok(alice, 'conv:history', { conversationId: groupId });
  assert.ok(history.every((m: { body: string }) => m.body !== 'let me in'));
});

test("search covers only the caller's conversations and folds đ", async () => {
  const msg = await ok(alice, 'msg:send', { conversationId: groupId, body: 'Đi đường xa' });
  const hits = await ok(alice, 'search', { q: 'duong' });
  assert.deepEqual(
    hits.map((h: { id: number }) => h.id),
    [msg.id],
  );
  assert.deepEqual(await ok(eve, 'search', { q: 'duong' }), []);
});

test('search tolerates typos, after the exact matches, in the caller\'s conversations only', async () => {
  const exact = await ok(alice, 'msg:send', { conversationId: groupId, body: 'Quarterly meeting moved' });
  const typo = await ok(alice, 'msg:send', { conversationId: groupId, body: 'Notes from the meetnig, attached' });
  const ids = async (c: Client, q: string) => (await ok(c, 'search', { q })).map((h: { id: number }) => h.id);

  // Exact first even though the typo is newer; a swap of two letters is one typo.
  assert.deepEqual(await ids(alice, 'meeting'), [exact.id, typo.id]);
  assert.deepEqual(await ids(alice, 'meetnig'), [typo.id, exact.id]);
  assert.deepEqual(await ids(alice, 'quartrly meetign'), [exact.id]);
  const [hit] = (await ok(alice, 'search', { q: 'meeting' })).filter((h: { id: number }) => h.id === typo.id);
  assert.ok(hit.snippet.includes(`${SNIP_START}meetnig${SNIP_END}`));
  assert.deepEqual(await ids(eve, 'meetign'), []);

  // Words of 3 letters or fewer take no typo.
  const cat = await ok(alice, 'msg:send', { conversationId: groupId, body: 'the cat' });
  assert.ok(!(await ids(alice, 'cot')).includes(cat.id));

  await ok(alice, 'msg:delete', { messageId: typo.id });
  assert.deepEqual(await ids(alice, 'meeting'), [exact.id]);
});

test("a member cannot edit or delete another member's message", async () => {
  const msg = await ok(alice, 'msg:send', { conversationId: groupId, body: 'original' });
  assert.deepEqual(await emit(bob, 'msg:edit', { messageId: msg.id, body: 'hacked' }), {
    ok: false,
    error: 'not the author',
  });
  assert.deepEqual(await emit(bob, 'msg:delete', { messageId: msg.id }), { ok: false, error: 'not the author' });
  const history: { id: number; body: string; deletedAt: number | null }[] = await ok(alice, 'conv:history', {
    conversationId: groupId,
  });
  const stored = history.find((m) => m.id === msg.id);
  assert.equal(stored?.body, 'original');
  assert.equal(stored?.deletedAt, null);
});

test("a non-member's GET /files of a group attachment is 404", async () => {
  const att = await upload(alice, groupId, 'notes.txt', 'text/plain', 'hello');
  await ok(alice, 'msg:send', { conversationId: groupId, body: '', attachmentIds: [att.id] });
  const path = `/files/${att.id}/notes.txt`;
  assert.equal((await getFile(bob, path)).status, 200);
  assert.equal((await getFile(eve, path)).status, 404);
});

test('an uploaded ../x\\u0000.svg is served as an attachment with a cleaned name and nosniff', async () => {
  const att = await upload(alice, groupId, '../x\u0000.svg', 'image/svg+xml', '<svg onload="alert(1)"/>');
  await ok(alice, 'msg:send', { conversationId: groupId, body: 'svg', attachmentIds: [att.id] });
  const res = await getFile(bob, `/files/${att.id}/x.svg`);
  assert.equal(res.status, 200);
  const disposition = res.headers.get('content-disposition') ?? '';
  assert.match(disposition, /^attachment;/);
  assert.match(disposition, /filename="x\.svg"/);
  assert.doesNotMatch(disposition, /\.\.|\/|\\|\u0000/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.notEqual(res.headers.get('content-type'), 'image/svg+xml');
});

test("after conv:leave the user no longer receives the group's msg:new", async () => {
  const received: { conversationId: number; body: string }[] = [];
  bob.socket.on('msg:new', (m) => received.push(m));

  await ok(alice, 'msg:send', { conversationId: groupId, body: 'before leave' });
  await ok(bob, 'conv:list', {}); // round trip: earlier broadcasts to bob have arrived
  assert.ok(received.some((m) => m.conversationId === groupId && m.body === 'before leave'));

  await ok(bob, 'conv:leave', { conversationId: groupId });
  received.length = 0;
  await ok(alice, 'msg:send', { conversationId: groupId, body: 'after leave' });
  await ok(alice, 'msg:send', { conversationId: db.generalId, body: 'in general' });
  await ok(bob, 'conv:list', {});
  assert.ok(received.some((m) => m.conversationId === db.generalId), 'bob still gets #general');
  assert.ok(received.every((m) => m.conversationId !== groupId), 'no group message after leaving');
});
