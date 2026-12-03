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
import { HANDLE_RE, handleFromName, openDb, type Db, type User } from './db.ts';

export const COOKIE = 'lc_token';

const INLINE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const BUILD_PAGE =
  '<!doctype html><meta charset="utf-8"><title>LocalChat</title>' +
  '<p>The web UI is not built. Run <code>pnpm build</code>, then restart the server.</p>';

// Served from dist/web: next to the bundled dist/cli.js, or ../dist/web from server/app.ts.
const WEB_DIR = [join(import.meta.dirname, 'web'), join(import.meta.dirname, '..', 'dist', 'web')].find((d) =>
  existsSync(join(d, 'index.html')),
);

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
 */
export type AppEvents = { user: [User]; logout: [string]; claim: [number] };

export const publicUser = (u: User) => ({
  id: u.id,
  handle: u.handle,
  displayName: u.displayName,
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

export function buildApp({ dataDir, maxUploadMB }: { dataDir: string; maxUploadMB: number }) {
  const db = openDb(dataDir);
  const filesDir = join(dataDir, 'files');
  mkdirSync(filesDir, { recursive: true, mode: 0o700 });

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
    reply.setCookie(COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 365 * 24 * 3600,
    });
    return publicUser(db.getUser(user.id)!);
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
    if (existing.passwordHash && password) {
      return (await verifyPassword(reply, existing, password)) ? signIn(reply, existing) : reply;
    }
    // A handle freed by `reset-user` can be claimed with its history.
    if (password && !validPassword(password)) return reply.code(400).send({ error: 'invalid password' });
    const hash = password ? await hashPassword(password) : null;
    const token = db.claimUser(existing.id, displayName);
    if (token) {
      if (hash) db.setPasswordHash(existing.id, hash);
      events.emit('claim', existing.id);
      events.emit('user', db.getUser(existing.id)!);
      return signIn(reply, existing, token);
    }
    return reply.code(409).send({ error: 'taken', hasPassword: existing.passwordHash != null });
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
    if (token) {
      db.deleteDevice(token);
      events.emit('logout', token);
    }
    reply.clearCookie(COOKIE, { path: '/' });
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

  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0];
    if (req.method !== 'GET' || path.startsWith('/api/') || path.startsWith('/files/')) {
      return reply.code(404).send({ error: 'not found' });
    }
    return WEB_DIR ? reply.sendFile('index.html') : reply.type('text/html; charset=utf-8').send(BUILD_PAGE);
  });

  return { app, db, events };
}
