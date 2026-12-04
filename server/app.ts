import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createReadStream, createWriteStream, existsSync, mkdirSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { isIP } from 'node:net';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { fastifyCookie } from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { isLocal, registerAdmin } from './admin.ts';
import { HANDLE_RE, handleFromName, openDb, type Db, type User } from './db.ts';

export const COOKIE = 'lc_token';
/** Tokens of the nicks logged out on this browser (db `known`, never a sign-in), newest first, joined by ".". */
const KNOWN = 'lc_known';
const MAX_KNOWN = 10;
const COOKIE_OPTS = { httpOnly: true, sameSite: 'lax', path: '/', maxAge: 365 * 24 * 3600 } as const;

const INLINE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
// Avatars: the file extension in the id gives the type served back. The web UI downscales to 256 px first.
const AVATAR_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const AVATAR_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const AVATAR_ID_RE = /^[\w-]{22}\.(png|jpg|gif|webp)$/;
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const BUILD_PAGE =
  '<!doctype html><meta charset="utf-8"><title>LocalChat</title>' +
  '<p>The web UI is not built. Run <code>pnpm build</code>, then restart the server.</p>';

// Served from LOCALCHAT_WEB_DIR when set (desktop app), else dist/web: next to the bundled dist/cli.js,
// or ../dist/web from server/app.ts.
const WEB_DIR = [
  process.env.LOCALCHAT_WEB_DIR,
  join(import.meta.dirname, 'web'),
  join(import.meta.dirname, '..', 'dist', 'web'),
].find((d): d is string => !!d && existsSync(join(d, 'index.html')));

/** The raw `lc_token` of a Cookie header (HTTP request or Socket.IO handshake). */
export const tokenOf = (cookieHeader: string | undefined) =>
  cookieHeader ? fastifyCookie.parse(cookieHeader)[COOKIE] : undefined;

/** True when the Host header names this server: an IP, localhost, a .local name or this machine's name (DNS rebinding). */
function allowedHost(host = ''): boolean {
  const name = host.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1').toLowerCase();
  const me = hostname().toLowerCase().replace(/\.local$/, '');
  return isIP(name) !== 0 || name === 'localhost' || name.endsWith('.local') || name === me;
}

/** False for a foreign Host, or a page of another site: an Origin header that is not http://<Host>. */
export function sameOrigin(headers: { origin?: string; host?: string }): boolean {
  return (
    allowedHost(headers.host) &&
    (headers.origin === undefined || headers.origin.toLowerCase() === `http://${headers.host ?? ''}`.toLowerCase())
  );
}

/** The user of the `lc_token` cookie in a raw Cookie header. */
export function authUser(db: Db, cookieHeader: string | undefined): User | undefined {
  const token = tokenOf(cookieHeader);
  return token ? db.getUserByToken(token) : undefined;
}

/**
 * user: a user was created, claimed or renamed (the socket layer broadcasts it).
 * logout: this raw token was signed out; claim: a freed handle of this user id was claimed
 * (the socket layer disconnects the old sockets, so they stop receiving broadcasts).
 * From the admin page: kick: the user was signed out everywhere (reset, sign out); conv: a channel was created or
 * renamed; convRemoved: a conversation was deleted; message: a message was deleted.
 * clients: the number of connected sockets changed (app mode reports it).
 */
export type AppEvents = {
  user: [User];
  logout: [string];
  claim: [number];
  kick: [number];
  conv: [number];
  convRemoved: [number];
  message: [number];
  clients: [number];
};

export const publicUser = (u: User) => ({
  id: u.id,
  handle: u.handle,
  displayName: u.displayName,
  avatar: u.avatar,
  hasPassword: u.passwordHash != null,
});

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const validName = (s: string) => s.length >= 1 && s.length <= 64;
const validPassword = (s: string) => s.length >= 6 && s.length <= 256;
const MAX_FAILS = 5;
const MAX_USER_FAILS = 20;
const LOCK_MS = 30_000;
const MAX_LOCK_MS = 15 * 60_000;

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key))));
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await scryptAsync(password, salt)).toString('base64')}`;
}

async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [kind, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64'));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Strips directories, control and bidi characters from an uploaded file name. */
function cleanName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return clean.slice(0, 200) || 'file';
}

function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function buildApp({
  dataDir,
  maxUploadMB,
  baseDir = dataDir,
  relocate,
  relocateError,
}: {
  dataDir: string;
  maxUploadMB: number;
  /** The --data folder, when the data lives elsewhere (see storage.ts). */
  baseDir?: string;
  /** Moves the data to another folder and restarts there (the admin page's Storage). */
  relocate?: (path: string) => void;
  relocateError?: string;
}) {
  const db = openDb(dataDir);
  const filesDir = join(dataDir, 'files');
  const avatarsDir = join(dataDir, 'avatars');
  mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  mkdirSync(avatarsDir, { recursive: true, mode: 0o700 });
  const dropAvatar = (avatar: string | null) => avatar && unlink(join(avatarsDir, avatar)).catch(() => {});

  /** Stores the uploaded image as a new avatar file and returns its id, or sends the error and returns undefined. */
  async function saveAvatar(req: FastifyRequest, reply: FastifyReply): Promise<string | undefined> {
    const part = await req.file({ limits: { fileSize: AVATAR_MAX_BYTES, files: 1 } });
    if (!part) return void reply.code(400).send({ error: 'no file' });
    const ext = AVATAR_EXT[part.mimetype.toLowerCase()];
    if (!ext) {
      part.file.resume();
      return void reply.code(400).send({ error: 'not an image' });
    }
    const avatar = `${randomBytes(16).toString('base64url')}.${ext}`;
    const path = join(avatarsDir, avatar);
    try {
      await pipeline(part.file, createWriteStream(path));
    } catch (err) {
      await unlink(path).catch(() => {});
      throw err;
    }
    if (part.file.truncated) {
      await unlink(path).catch(() => {});
      return void reply.code(413).send({ error: 'file too large' });
    }
    return avatar;
  }

  const app = Fastify();
  const events = new EventEmitter<AppEvents>();
  app.register(fastifyCookie);
  app.register(multipart, { limits: { fileSize: maxUploadMB * 1024 * 1024, files: 1 } });
  if (WEB_DIR) app.register(fastifyStatic, { root: WEB_DIR });

  const userOf = (req: FastifyRequest) => authUser(db, req.headers.cookie);
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
  const unauthorized = (reply: FastifyReply) => reply.code(401).send({ error: 'unauthorized' });

  // Wrong password attempts, counted per user and client IP (locks one guessing device after MAX_FAILS) and per user
  // across all IPs (locks after MAX_USER_FAILS, so changing IP doesn't help). Each lock lasts LOCK_MS, doubling per
  // further failure. A signed-in password change counts per device instead (`device`: its token), so rotating IPs
  // doesn't help a stolen cookie and other devices can't lock the owner out of it.
  const failures = new Map<string, { count: number; until: number }>();

  /** Checks the user's password, or sends 429 while locked / 401 when wrong. True when it matches. */
  async function verifyPassword(reply: FastifyReply, user: User, password: string, device?: string): Promise<boolean> {
    const limits: [string, number][] = device
      ? [[`${user.id}|device|${device}`, MAX_FAILS]]
      : [[`${user.id}|${reply.request.ip}`, MAX_FAILS], [`${user.id}`, MAX_USER_FAILS]];
    const counters = limits.map(([key]) => failures.get(key) ?? { count: 0, until: 0 });
    const until = Math.max(...counters.map((f) => f.until));
    if (until > Date.now()) {
      reply.code(429).send({ error: 'too many attempts', retryAfter: Math.ceil((until - Date.now()) / 1000) });
      return false;
    }
    // Count before the await, so parallel attempts cannot all pass the lock check.
    limits.forEach(([key, max], i) => {
      const f = counters[i];
      f.count++;
      if (f.count >= max) f.until = Date.now() + Math.min(LOCK_MS * 2 ** (f.count - max), MAX_LOCK_MS);
      failures.set(key, f);
    });
    if (await checkPassword(password, user.passwordHash ?? '')) {
      for (const [key] of limits) failures.delete(key);
      return true;
    }
    reply.code(401).send({ error: 'wrong password' });
    return false;
  }

  // Foreign Hosts (DNS rebinding) and cross-site writes (CSRF) are refused; Socket.IO checks both in allowRequest.
  app.addHook('onRequest', async (req, reply) => {
    const safe = req.method === 'GET' || req.method === 'HEAD';
    if (safe ? !allowedHost(req.headers.host) : !sameOrigin(req.headers)) {
      return reply.code(403).send({ error: 'forbidden' });
    }
  });

  function signIn(reply: FastifyReply, user: User, token = db.createDevice(user.id)) {
    // Signing in over another nick's session keeps that nick on this browser, like a logout.
    const old = reply.request.cookies[COOKIE];
    const current = old ? db.getUserByToken(old) : undefined;
    const parked = current && current.id !== user.id ? current : undefined;
    if (old && parked) {
      db.deleteDevice(old);
      events.emit('logout', old);
    }
    updateKnown(reply.request, reply, { add: parked, remove: user.id });
    reply.setCookie(COOKIE, token, COOKIE_OPTS);
    return publicUser(db.getUser(user.id)!);
  }

  /** The nicks logged out on this browser that still sign in, newest first, one token per user. */
  function knownOf(req: FastifyRequest): { token: string; user: User }[] {
    const seen = new Set<number>();
    const known: { token: string; user: User }[] = [];
    for (const token of (req.cookies[KNOWN] ?? '').split('.').slice(0, MAX_KNOWN)) {
      const user = token ? db.getUserByKnown(token) : undefined;
      if (user && !seen.has(user.id)) {
        seen.add(user.id);
        known.push({ token, user });
      }
    }
    return known;
  }

  /**
   * Rewrites this browser's list: drops `remove`, then puts `add` first. Past MAX_KNOWN, nicks with a password go first
   * (they can sign in again), oldest first.
   */
  function updateKnown(req: FastifyRequest, reply: FastifyReply, { add, remove }: { add?: User; remove?: number }) {
    const known = knownOf(req);
    const dropped = (k: { user: User }) => k.user.id === add?.id || k.user.id === remove;
    for (const k of known) if (dropped(k)) db.deleteKnown(k.token);
    const rest = known.filter((k) => !dropped(k));
    while (rest.length > MAX_KNOWN - (add ? 1 : 0)) {
      const i = rest.findLastIndex((k) => k.user.passwordHash != null);
      db.deleteKnown(rest.splice(i >= 0 ? i : rest.length - 1, 1)[0].token);
    }
    const tokens = [...(add ? [db.createKnown(add.id)] : []), ...rest.map((k) => k.token)];
    if (tokens.length) reply.setCookie(KNOWN, tokens.join('.'), COOKIE_OPTS);
    else if (req.cookies[KNOWN] !== undefined) reply.clearCookie(KNOWN, { path: '/' });
  }

  /** Signs in again as a nick without a password logged out on this browser; undefined when it is not one. */
  function resume(req: FastifyRequest, reply: FastifyReply, userId: number) {
    const hit = knownOf(req).find((k) => k.user.id === userId && k.user.passwordHash == null);
    return hit && signIn(reply, hit.user);
  }

  app.post('/api/join', async (req, reply) => {
    const b = body(req);
    const displayName = str(b.displayName).trim();
    const password = str(b.password);
    if (!validName(displayName)) return reply.code(400).send({ error: 'invalid name' });
    const handle = str(b.handle).trim().toLowerCase() || handleFromName(displayName);
    if (!HANDLE_RE.test(handle)) return reply.code(400).send({ error: 'invalid handle' });

    const existing = db.getUserByHandle(handle);
    if (!existing) {
      if (password && !validPassword(password)) return reply.code(400).send({ error: 'invalid password' });
      const hash = password ? await hashPassword(password) : null;
      let user: User;
      try {
        user = db.createUser(handle, displayName);
      } catch {
        return reply.code(409).send({ error: 'taken', hasPassword: false });
      }
      if (hash) db.setPasswordHash(user.id, hash);
      events.emit('user', user);
      return signIn(reply, user);
    }

    if (userOf(req)?.id === existing.id) return publicUser(existing);
    const resumed = resume(req, reply, existing.id);
    if (resumed) return resumed;
    if (existing.passwordHash && password) {
      return (await verifyPassword(reply, existing, password)) ? signIn(reply, existing) : reply;
    }
    // A handle freed by `reset-user` can be claimed with its history.
    if (password && !validPassword(password)) return reply.code(400).send({ error: 'invalid password' });
    const hash = password ? await hashPassword(password) : null;
    const token = db.claimUser(existing.id, displayName);
    if (token) {
      if (hash) db.setPasswordHash(existing.id, hash);
      void dropAvatar(existing.avatar);
      events.emit('claim', existing.id);
      events.emit('user', db.getUser(existing.id)!);
      return signIn(reply, existing, token);
    }
    return reply.code(409).send({ error: 'taken', hasPassword: existing.passwordHash != null });
  });

  app.get('/api/known', async (req) => knownOf(req).map((k) => publicUser(k.user)));

  app.post('/api/resume', async (req, reply) => {
    return resume(req, reply, Number(body(req).userId)) ?? reply.code(404).send({ error: 'not found' });
  });

  // Removes a nick from this browser for good: its token stops working.
  app.post('/api/forget', async (req, reply) => {
    updateKnown(req, reply, { remove: Number(body(req).userId) });
    return { ok: true };
  });

  app.get('/api/me', async (req, reply) => {
    const user = userOf(req);
    return user ? publicUser(user) : unauthorized(reply);
  });

  app.patch('/api/me', async (req, reply) => {
    const user = userOf(req);
    if (!user) return unauthorized(reply);
    const displayName = str(body(req).displayName).trim();
    if (!validName(displayName)) return reply.code(400).send({ error: 'invalid name' });
    db.setDisplayName(user.id, displayName);
    const updated = db.getUser(user.id)!;
    events.emit('user', updated);
    return publicUser(updated);
  });

  app.post('/api/me/avatar', async (req, reply) => {
    const user = userOf(req);
    if (!user) return unauthorized(reply);
    const avatar = await saveAvatar(req, reply);
    if (!avatar) return reply;
    // Reread: a parallel upload may have replaced the avatar since `user` was read.
    const old = db.getUser(user.id)!.avatar;
    db.setAvatar(user.id, avatar);
    await dropAvatar(old);
    const updated = db.getUser(user.id)!;
    events.emit('user', updated);
    return publicUser(updated);
  });

  app.delete('/api/me/avatar', async (req, reply) => {
    const user = userOf(req);
    if (!user) return unauthorized(reply);
    if (user.avatar) {
      db.setAvatar(user.id, null);
      await dropAvatar(user.avatar);
    }
    const updated = db.getUser(user.id)!;
    events.emit('user', updated);
    return publicUser(updated);
  });

  app.get<{ Params: { id: string } }>('/api/avatar/:id', async (req, reply) => {
    const { id } = req.params;
    const path = join(avatarsDir, id);
    const allowed = userOf(req) || knownOf(req).some((k) => k.user.avatar === id) || isLocal(req);
    if (!allowed || !AVATAR_ID_RE.test(id) || !db.avatarExists(id) || !existsSync(path)) {
      return reply.code(404).send({ error: 'not found' });
    }
    // The id changes with every new avatar, so a copy never goes stale.
    return reply
      .header('Content-Type', AVATAR_MIME[id.split('.')[1]])
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .send(createReadStream(path));
  });

  app.post('/api/password', async (req, reply) => {
    const user = userOf(req);
    if (!user) return unauthorized(reply);
    const password = str(body(req).password);
    if (!validPassword(password)) return reply.code(400).send({ error: 'invalid password' });
    if (user.passwordHash && !(await verifyPassword(reply, user, str(body(req).currentPassword), tokenOf(req.headers.cookie)))) return reply;
    db.setPasswordHash(user.id, await hashPassword(password));
    return publicUser(db.getUser(user.id)!);
  });

  app.post('/api/logout', async (req, reply) => {
    const token = req.cookies[COOKIE];
    const user = token ? db.getUserByToken(token) : undefined;
    if (token) {
      db.deleteDevice(token);
      events.emit('logout', token);
    }
    reply.clearCookie(COOKIE, { path: '/' });
    // The nick stays listed on this browser, first.
    if (user) updateKnown(req, reply, { add: user });
    return { ok: true };
  });

  app.post<{ Params: { conversationId: string } }>('/api/upload/:conversationId', async (req, reply) => {
    const user = userOf(req);
    if (!user) return unauthorized(reply);
    const conversationId = Number(req.params.conversationId);
    if (!Number.isInteger(conversationId) || !db.isMember(conversationId, user.id)) {
      return reply.code(404).send({ error: 'not found' });
    }
    const part = await req.file();
    if (!part) return reply.code(400).send({ error: 'no file' });

    const id = randomBytes(16).toString('base64url');
    const path = join(filesDir, id);
    const out = createWriteStream(path);
    try {
      await pipeline(part.file, out);
    } catch (err) {
      await unlink(path).catch(() => {});
      throw err; // multipart's size-limit error carries statusCode 413
    }
    if (part.file.truncated) {
      await unlink(path).catch(() => {});
      return reply.code(413).send({ error: 'file too large' });
    }
    const mime = /^[\w.+-]+\/[\w.+-]+$/.test(part.mimetype) ? part.mimetype.toLowerCase() : 'application/octet-stream';
    return db.createAttachment({
      id,
      uploaderId: user.id,
      conversationId,
      name: cleanName(part.filename ?? ''),
      mime,
      size: out.bytesWritten,
    });
  });

  app.get<{ Params: { id: string; name: string } }>('/files/:id/:name', async (req, reply) => {
    const user = userOf(req);
    const att = db.getAttachment(req.params.id);
    const path = att && join(filesDir, att.id);
    // Unlinked uploads (pending or of a deleted message) stay visible to their uploader only.
    if (
      !user ||
      !att ||
      !path ||
      !db.isMember(att.conversationId, user.id) ||
      (att.messageId == null && att.uploaderId !== user.id) ||
      !existsSync(path)
    ) {
      return reply.code(404).send({ error: 'not found' });
    }
    const inline = INLINE_MIME.has(att.mime);
    return reply
      .header('Content-Type', inline ? att.mime : 'application/octet-stream')
      .header('Content-Disposition', contentDisposition(inline ? 'inline' : 'attachment', cleanName(att.name)))
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Content-Length', att.size)
      .send(createReadStream(path));
  });

  registerAdmin(app, { db, events, dataDir, baseDir, filesDir, avatarsDir, maxUploadMB, saveAvatar, dropAvatar, relocate, relocateError });

  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0];
    if (req.method !== 'GET' || path.startsWith('/api/') || path.startsWith('/files/')) {
      return reply.code(404).send({ error: 'not found' });
    }
    return WEB_DIR ? reply.sendFile('index.html') : reply.type('text/html; charset=utf-8').send(BUILD_PAGE);
  });

  return { app, db, events };
}
