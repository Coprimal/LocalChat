import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { io } from 'socket.io-client';
import { buildApp } from './app.ts';
import { attachSocket } from './socket.ts';
import { checkTarget, copyData, resolveDataDir, setDataDir, StorageError } from './storage.ts';

const own = Object.values(networkInterfaces()).flat().find((a) => a && !a.internal)?.address;
const dir = mkdtempSync(join(tmpdir(), 'localchat-admin-'));
const relocated: string[] = [];
const { app, db, events } = buildApp({ dataDir: join(dir, 'data'), maxUploadMB: 1, relocate: (p) => relocated.push(p) });
attachSocket(app, db, events);
const emitted: [string, unknown][] = [];
for (const name of ['kick', 'conv', 'convRemoved', 'message', 'user', 'usersRemoved'] as const) {
  events.on(name, (arg: unknown) => emitted.push([name, arg]));
}

after(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

type Opts = { method?: string; body?: unknown; remoteAddress?: string; headers?: Record<string, string> };
const admin = (path: string, { method = 'GET', body, remoteAddress, headers = {} }: Opts = {}) =>
  app.inject({ method: method as 'GET', url: `/api/admin${path}`, payload: body as object, remoteAddress, headers: { host: 'localhost', ...headers } });

test('the admin API answers only this machine', async () => {
  assert.equal((await admin('/overview')).statusCode, 200);
  assert.equal((await admin('/overview', { remoteAddress: '::1' })).statusCode, 200);
  assert.equal((await admin('/overview', { remoteAddress: '192.0.2.9' })).statusCode, 403);
  assert.equal((await admin('/overview', { remoteAddress: '::ffff:192.0.2.9' })).statusCode, 403);
  // DNS rebinding: another name re-pointed at this machine.
  assert.equal((await admin('/overview', { headers: { host: 'evil.local' } })).statusCode, 403);
  assert.equal((await admin('/overview', { headers: { host: 'chat.local.evil.com' } })).statusCode, 403);
  assert.equal((await admin('/overview', { headers: { host: 'localhost.evil.com' } })).statusCode, 403);
  assert.equal((await admin('/overview', { headers: { host: '127.evil.com' } })).statusCode, 403);
  assert.equal((await admin('/overview', { headers: { host: '127.0.0.1:3000' } })).statusCode, 200);
  assert.equal((await admin('/overview', { headers: { host: '[::1]:3000' } })).statusCode, 200);
  // No *.local name is trusted, not even this server's own: another device can answer mDNS for it.
  assert.equal((await admin('/overview', { headers: { host: 'chat.local' } })).statusCode, 403);
  assert.equal((await admin('/overview', { headers: { host: 'CHAT.local:5173' } })).statusCode, 403);
  assert.equal((await admin('/overview', { headers: { host: '192.0.2.9' } })).statusCode, 403);
  if (own) {
    // This machine's own address works as a Host (an IP can't be re-pointed by another device).
    assert.equal((await admin('/overview', { remoteAddress: own, headers: { host: own } })).statusCode, 200);
    assert.equal((await admin('/overview', { remoteAddress: own, headers: { host: 'chat.local' } })).statusCode, 403);
    // `pnpm dev`: Vite on this machine passes on a request from this machine's own address.
    assert.equal((await admin('/overview', { headers: { 'x-forwarded-for': own } })).statusCode, 200);
  }
  // A proxy on this machine (Vite in `pnpm dev`) names the real client: forwarding headers can only deny.
  assert.equal((await admin('/overview', { headers: { 'x-forwarded-for': '192.0.2.9' } })).statusCode, 403);
  assert.equal((await admin('/overview', { headers: { 'x-forwarded-for': '127.0.0.1, 192.0.2.9' } })).statusCode, 403);
  assert.equal((await admin('/overview', { headers: { forwarded: 'for=192.0.2.9' } })).statusCode, 403);
  assert.equal((await admin('/overview', { headers: { 'x-forwarded-for': '127.0.0.1' } })).statusCode, 200);
  assert.equal((await admin('/users', { remoteAddress: '192.0.2.9', headers: { 'x-forwarded-for': '127.0.0.1' } })).statusCode, 403);
  // Writes from another site are refused (CSRF), like every other write.
  const res = await admin('/channels', { method: 'POST', body: { name: 'x' }, headers: { origin: 'http://evil.example' } });
  assert.equal(res.statusCode, 403);
});

test('the welcome screen links to the admin page only on this machine', async () => {
  const link = async (remoteAddress?: string, headers: Record<string, string> = {}) =>
    (await app.inject({ url: '/api/admin-link', remoteAddress, headers: { host: 'chat.local', ...headers } })).json().show;
  assert.equal(await link(), true);
  // This machine through its own network address (http://chat.local) too: the link then points at localhost.
  if (own) assert.equal(await link(own), true);
  assert.equal(await link('192.0.2.7'), false);
  assert.equal(await link(undefined, { 'x-forwarded-for': '192.0.2.7' }), false);
});

test('channels hold every user, and new users join them all', async () => {
  const alice = db.createUser('alice', 'Alice');
  const res = await admin('/channels', { method: 'POST', body: { name: '  Random Stuff ' } });
  assert.equal(res.statusCode, 200);
  const id = res.json().id as number;
  assert.equal(db.getConversation(id)!.name, 'random-stuff');
  assert.ok(db.isMember(id, alice.id));
  assert.deepEqual(emitted.at(-1), ['conv', id]);
  const bob = db.createUser('bob', 'Bob');
  assert.ok(db.isMember(id, bob.id) && db.isMember(db.generalId, bob.id));

  assert.equal((await admin('/channels', { method: 'POST', body: { name: 'random-stuff' } })).statusCode, 409);
  assert.equal((await admin('/channels', { method: 'POST', body: { name: '#x' } })).statusCode, 400);
  assert.equal((await admin(`/channels/${id}`, { method: 'PATCH', body: { name: 'general' } })).statusCode, 409);
  assert.equal((await admin(`/channels/${id}`, { method: 'PATCH', body: { name: 'fun' } })).statusCode, 200);
  assert.equal(db.getConversation(id)!.name, 'fun');
  // #general is found by name: it can't be renamed or deleted.
  assert.equal((await admin(`/channels/${db.generalId}`, { method: 'PATCH', body: { name: 'x' } })).statusCode, 404);
  assert.equal((await admin(`/channels/${db.generalId}`, { method: 'DELETE' })).statusCode, 404);
});

test('deleting a channel drops its messages, search rows and files', async () => {
  const alice = db.getUserByHandle('alice')!;
  const id = (await admin('/channels', { method: 'POST', body: { name: 'doomed' } })).json().id as number;
  const filesDir = join(dir, 'data', 'files');
  writeFileSync(join(filesDir, 'f1'), 'x');
  db.createAttachment({ id: 'f1', uploaderId: alice.id, conversationId: id, name: 'a.txt', mime: 'text/plain', size: 1 });
  const first = db.insertMessage({ conversationId: id, userId: alice.id, body: 'zebra crossing', attachmentIds: ['f1'] });
  db.insertMessage({ conversationId: id, userId: alice.id, body: 'reply', replyToId: first.id });
  assert.equal(db.search(alice.id, 'zebra').length, 1);

  assert.equal((await admin(`/channels/${id}`, { method: 'DELETE' })).statusCode, 200);
  assert.equal(db.getConversation(id), undefined);
  assert.equal(db.getMessage(first.id), undefined);
  assert.equal(db.getAttachment('f1'), undefined);
  assert.equal(existsSync(join(filesDir, 'f1')), false);
  assert.equal(db.search(alice.id, 'zebra').length, 0);
  assert.deepEqual(emitted.at(-1), ['convRemoved', id]);
});

test('messages: browse channels and groups, delete any message, never DMs', async () => {
  const alice = db.getUserByHandle('alice')!;
  const bob = db.getUserByHandle('bob')!;
  const msg = db.insertMessage({ conversationId: db.generalId, userId: alice.id, body: 'spam' });
  const list = (await admin(`/conversations/${db.generalId}/messages`)).json() as { id: number }[];
  assert.ok(list.some((m) => m.id === msg.id));
  assert.equal((await admin(`/messages/${msg.id}`, { method: 'DELETE' })).statusCode, 200);
  assert.ok(db.getMessage(msg.id)!.deletedAt != null);
  assert.deepEqual(emitted.at(-1), ['message', msg.id]);

  const dm = db.openDm(alice.id, bob.id)!;
  const secret = db.insertMessage({ conversationId: dm.id, userId: alice.id, body: 'secret' });
  assert.equal((await admin(`/conversations/${dm.id}/messages`)).statusCode, 404);
  assert.equal((await admin(`/messages/${secret.id}`, { method: 'DELETE' })).statusCode, 404);
  assert.ok(!(await admin('/conversations')).json().some((c: { id: number }) => c.id === dm.id));
});

test('users: rename, sign out (password only) and reset', async () => {
  const bob = db.getUserByHandle('bob')!;
  db.createDevice(bob.id);
  assert.equal((await admin(`/users/${bob.id}`, { method: 'PATCH', body: { displayName: 'Robert' } })).statusCode, 200);
  assert.equal(db.getUser(bob.id)!.displayName, 'Robert');
  // Without a password, a signed-out nick could not come back.
  assert.equal((await admin(`/users/${bob.id}/sign-out`, { method: 'POST' })).statusCode, 400);
  db.setPasswordHash(bob.id, 'scrypt$x$y');
  const out = await admin(`/users/${bob.id}/sign-out`, { method: 'POST' });
  assert.equal(out.json().devices, 1);
  assert.deepEqual(emitted.at(-1), ['kick', bob.id]);

  assert.equal((await admin(`/users/${bob.id}/reset`, { method: 'POST' })).statusCode, 200);
  const listed = (await admin('/users')).json().find((u: { id: number }) => u.id === bob.id);
  assert.equal(listed.hasPassword, false);
  assert.ok(listed.freedAt != null);
  assert.equal('passwordHash' in listed, false);
  assert.equal((await admin('/users/9999/reset', { method: 'POST' })).statusCode, 404);
});

test('users: remove deletes them for good, with what they wrote and what points at them', async () => {
  const data = join(dir, 'data');
  const keep = db.createUser('keeper', 'Keeper');
  const gone = db.createUser('anon-0042', 'Anonymous #0042');
  const other = db.createUser('anon-0043', 'Anonymous #0043');
  db.createDevice(gone.id);
  writeFileSync(join(data, 'avatars', 'gone.png'), 'x');
  db.setAvatar(gone.id, 'gone.png');
  // A channel message of theirs, replied to, reacted to and pinned by the keeper, with a file.
  writeFileSync(join(data, 'files', 'g1'), 'x');
  writeFileSync(join(data, 'files', 'g2'), 'x');
  db.createAttachment({ id: 'g1', uploaderId: gone.id, conversationId: db.generalId, name: 'a.txt', mime: 'text/plain', size: 1 });
  db.createAttachment({ id: 'g2', uploaderId: gone.id, conversationId: db.generalId, name: 'b.txt', mime: 'text/plain', size: 1 });
  const theirs = db.insertMessage({ conversationId: db.generalId, userId: gone.id, body: 'quokka', attachmentIds: ['g1'] });
  const reply = db.insertMessage({ conversationId: db.generalId, userId: keep.id, body: 'reply', replyToId: theirs.id });
  db.toggleReaction(theirs.id, keep.id, '👍');
  db.setPinned(theirs.id, keep.id, true);
  // Their reaction and pin on the keeper's message.
  db.toggleReaction(reply.id, gone.id, '🎉');
  db.setPinned(reply.id, gone.id, true);
  // A DM, a group with the keeper, and a group of only removed users.
  const dm = db.openDm(gone.id, keep.id)!;
  db.insertMessage({ conversationId: dm.id, userId: keep.id, body: 'hi' });
  const shared = db.createGroup('shared', gone.id, [keep.id]);
  const lonely = db.createGroup('lonely', gone.id, [other.id]);

  assert.equal((await admin('/users/remove', { method: 'POST', body: { ids: [] } })).statusCode, 400);
  const res = await admin('/users/remove', { method: 'POST', body: { ids: [gone.id, other.id, other.id, 9999] } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().removed, 2);

  assert.equal(db.getUser(gone.id), undefined);
  assert.equal(db.getUser(other.id), undefined);
  assert.equal(db.getMessage(theirs.id), undefined);
  const kept = db.getMessage(reply.id)!;
  assert.equal(kept.replyToId, null);
  assert.equal(kept.pinnedAt, null);
  assert.deepEqual(kept.reactions, []);
  assert.equal(db.getConversation(dm.id), undefined);
  assert.equal(db.getConversation(lonely.id), undefined);
  assert.deepEqual(db.getConversation(shared.id)!.memberIds, [keep.id]);
  assert.equal(db.getConversation(shared.id)!.createdBy, null);
  assert.equal(db.search(keep.id, 'quokka').length, 0);
  for (const f of ['files/g1', 'files/g2', 'avatars/gone.png']) assert.equal(existsSync(join(data, f)), false);
  const raw = new DatabaseSync(join(data, 'localchat.db'));
  assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), []);
  raw.close();
  assert.ok(emitted.some(([n, a]) => n === 'kick' && a === gone.id));
  assert.ok(emitted.some(([n, a]) => n === 'convRemoved' && a === dm.id));
  assert.deepEqual(emitted.at(-1), ['usersRemoved', [gone.id, other.id]]);
  // The handle is free again.
  assert.ok(db.createUser('anon-0042', 'Anonymous #0042'));
});

test('storage: checks the target, then answers before relocating', async () => {
  const data = join(dir, 'data');
  assert.equal((await admin('/storage', { method: 'POST', body: { path: 'relative/path' } })).statusCode, 400);
  assert.equal((await admin('/storage', { method: 'POST', body: { path: data } })).statusCode, 400);
  assert.equal((await admin('/storage', { method: 'POST', body: { path: join(data, 'files', 'x') } })).statusCode, 400);
  const full = join(dir, 'full');
  mkdirSync(full);
  writeFileSync(join(full, 'notes.txt'), 'x');
  assert.equal((await admin('/storage', { method: 'POST', body: { path: full } })).statusCode, 400);

  const target = join(dir, 'cloud', 'LocalChat');
  const checked = await admin('/storage', { method: 'POST', body: { path: target, check: true } });
  assert.deepEqual(checked.json(), { path: target, mode: 'copy' });
  assert.deepEqual(relocated, []);
  const res = await admin('/storage', { method: 'POST', body: { path: target } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { path: target, mode: 'copy' });
  assert.deepEqual(relocated, [target]);
});

test('storage helpers: copy the data, remember the folder', async () => {
  const base = join(dir, 'base');
  const from = join(dir, 'from');
  mkdirSync(join(from, 'files'), { recursive: true });
  writeFileSync(join(from, 'localchat.db'), 'db');
  writeFileSync(join(from, 'files', 'abc'), 'file');
  mkdirSync(base);
  assert.equal(resolveDataDir(base), base);

  const to = join(dir, 'to', 'LocalChat');
  assert.deepEqual(await checkTarget(from, to), { path: to, mode: 'copy' });
  await copyData(from, to);
  assert.equal(readFileSync(join(to, 'files', 'abc'), 'utf8'), 'file');
  assert.ok(existsSync(join(from, 'localchat.db')), 'the old copy stays');
  assert.deepEqual(await checkTarget(from, to), { path: to, mode: 'existing' });

  await setDataDir(base, to);
  assert.equal(resolveDataDir(base), to);
  await setDataDir(base, base);
  assert.equal(resolveDataDir(base), base);
  await assert.rejects(checkTarget(from, from), StorageError);
});

test('signed-in clients see admin changes at once', async () => {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const join = await fetch(`${url}/api/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ displayName: 'Carol', handle: 'carol' }),
  });
  const carol = (await join.json()) as { id: number };
  const cookie = join.headers.getSetCookie()[0].split(';')[0];
  const socket = io(url, { extraHeaders: { cookie }, transports: ['websocket'], reconnection: false, forceNew: true });
  await new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(null));
    socket.once('connect_error', reject);
  });
  const next = <T>(event: string) => new Promise<T>((resolve) => socket.once(event, resolve));

  try {
    const upsert = next<{ id: number; name: string }>('conv:upsert');
    const id = (await admin('/channels', { method: 'POST', body: { name: 'live' } })).json().id as number;
    assert.equal((await upsert).name, 'live');

    const msg = db.insertMessage({ conversationId: id, userId: carol.id, body: 'hello' });
    const updated = next<{ id: number; deletedAt: number | null }>('msg:updated');
    await admin(`/messages/${msg.id}`, { method: 'DELETE' });
    const m = await updated;
    assert.equal(m.id, msg.id);
    assert.ok(m.deletedAt != null);

    const removed = next<{ conversationId: number }>('conv:removed');
    await admin(`/channels/${id}`, { method: 'DELETE' });
    assert.deepEqual(await removed, { conversationId: id });

    const gone = next<string>('disconnect');
    await admin(`/users/${carol.id}/reset`, { method: 'POST' });
    assert.equal(await gone, 'io server disconnect');
  } finally {
    socket.disconnect();
  }
});
