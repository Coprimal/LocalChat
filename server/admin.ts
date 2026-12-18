import type { EventEmitter } from 'node:events';
import { readdir, stat, unlink } from 'node:fs/promises';
import { isIP, type AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppEvents } from './app.ts';
import type { Db } from './db.ts';
import { httpsSuffix, lanAddresses, urlSuffix } from './mdns.ts';
import { checkTarget, listFolders, StorageError, suggestions } from './storage.ts';
import { permittedIp } from './tls.ts';
import { VERSION } from './version.ts';

// The admin page (/admin) and its API (/api/admin/*): open only to browsers on the machine that runs the server,
// with no sign-in. Writes are never GET, so the app's Origin check (CSRF) covers them.

const isLoopback = (a: string | undefined) => !!a && (/^127\./.test(a) || a === '::1' || /^::ffff:127\./i.test(a));

/**
 * True when the request comes from this machine: every hop (the connection, then the clients named by forwarding
 * headers, e.g. `pnpm dev`'s Vite) is one of this machine's addresses, and the Host is localhost or one of its IPs.
 * No name is trusted but localhost: a `*.local` name (even this server's own) can be answered by another device
 * on the network (mDNS spoofing, DNS rebinding), so it gets nothing.
 */
export function isLocal(req: FastifyRequest): boolean {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (host !== 'localhost' && !(isIP(host) !== 0 && ownAddress(host))) return false;
  const hops = forwardedHops(req);
  return !!hops && [req.socket.remoteAddress ?? '', ...hops].every(ownAddress);
}

/** The clients named by forwarding headers (X-Forwarded-For, X-Real-IP, Forwarded); undefined when unreadable. */
function forwardedHops(req: FastifyRequest): string[] | undefined {
  const h = req.headers;
  const listed = [h['x-forwarded-for'], h['x-real-ip']].flat().filter((v): v is string => typeof v === 'string');
  const hops = listed.flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean);
  for (const [, addr] of String(h.forwarded ?? '').matchAll(/for="?\[?([^\]",;]+)/gi)) hops.push(addr.trim());
  if (h.forwarded !== undefined && !/for=/i.test(String(h.forwarded))) return undefined;
  return hops;
}

/** A loopback address, or one of this machine's network addresses (read fresh). */
function ownAddress(addr: string): boolean {
  const ip = addr.replace(/^::ffff:/i, '');
  if (isLoopback(ip)) return true;
  return Object.values(networkInterfaces()).some((list) => list?.some((a) => a.address === ip));
}

/**
 * Looser than isLocal: also this machine through its own network name (http://chat.local). Decides only
 * whether the chat links to the admin page (at localhost); the page itself still needs isLocal.
 */
export function fromThisMachine(req: FastifyRequest): boolean {
  const hops = forwardedHops(req);
  return !!hops && [req.socket.remoteAddress ?? '', ...hops].every(ownAddress);
}

async function dirSize(dir: string): Promise<number> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const sizes = await Promise.all(names.map((n) => stat(join(dir, n)).then((s) => (s.isFile() ? s.size : 0), () => 0)));
  return sizes.reduce((a, b) => a + b, 0);
}

const fileSize = (path: string) => stat(path).then((s) => s.size, () => 0);

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const validName = (s: string) => s.length >= 1 && s.length <= 64;
/** Channel names: lowercase, spaces become dashes, no '#'. */
const channelName = (v: unknown) => str(v).trim().toLowerCase().replace(/\s+/g, '-');
const validChannel = (s: string) => /^[^\s#]{1,32}$/u.test(s);
const numId = (v: unknown) => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
};

/** The desktop app's updater, as the server sees it through the tray's stdin and its own stdout. */
export type AppUpdate = {
  /** The version the tray has downloaded and offers, or null. */
  available: () => string | null;
  /** Asks the tray to apply it: it stops this server, updates and restarts the app. */
  apply: () => void;
};

export type AdminOptions = {
  db: Db;
  events: EventEmitter<AppEvents>;
  dataDir: string;
  /** The --data folder (default ~/.localchat): it keeps location.json when the data lives elsewhere. */
  baseDir: string;
  filesDir: string;
  avatarsDir: string;
  maxUploadMB: number;
  /** Stores an uploaded avatar image and returns its id, or sends the error and returns undefined. */
  saveAvatar: (req: FastifyRequest, reply: FastifyReply) => Promise<string | undefined>;
  dropAvatar: (avatar: string | null) => unknown;
  /** Moves the data to another folder and restarts the server there; missing when the server can't (tests). */
  relocate?: (path: string) => void;
  /** Why the last move failed, if it did. */
  relocateError?: string;
  /** The final mDNS name (without `.local`), once mDNS answers. */
  mdnsName: () => string | undefined;
  /** Missing outside the desktop app (dev runs, tests): no update is ever offered. */
  appUpdate?: AppUpdate;
  /** The port HTTPS listens on, or null while it doesn't. */
  httpsPort: () => number | null;
  /** The CA's SHA-256 fingerprint, or null without HTTPS. */
  fingerprint: () => string | null;
};

const startedAt = Date.now();

export function registerAdmin(app: FastifyInstance, o: AdminOptions) {
  const { db, events } = o;
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });
  const bad = (reply: FastifyReply, error: string) => reply.code(400).send({ error });
  let moving = false;

  // Outside the local-only scope: anyone may ask, the answer is only true on this machine.
  app.get('/api/admin-link', async (req) => ({ show: fromThisMachine(req) }));

  app.register(
    async (admin) => {
      admin.addHook('onRequest', async (req, reply) => {
        if (!isLocal(req)) return reply.code(403).send({ error: 'local only' });
      });

      admin.get('/overview', async () => {
        const address = app.server.address() as AddressInfo | null;
        const suffix = address ? urlSuffix(address.port) : '';
        const [db_, wal, files, avatars] = await Promise.all([
          fileSize(join(o.dataDir, 'localchat.db')),
          fileSize(join(o.dataDir, 'localchat.db-wal')),
          dirSize(o.filesDir),
          dirSize(o.avatarsDir),
        ]);
        const httpsPort = o.httpsPort();
        const fingerprint = o.fingerprint();
        const name = o.mdnsName();
        // Only the IPs the CA may vouch for: the certificate names no other.
        const httpsUrls = (port: number) => [
          ...(name ? [`https://${name}.local${httpsSuffix(port)}`] : []),
          ...lanAddresses().filter((a) => permittedIp(a.address)).map((a) => `https://${a.address}${httpsSuffix(port)}`),
        ];
        return {
          version: VERSION,
          node: process.versions.node,
          startedAt,
          dataDir: o.dataDir,
          maxUploadMB: o.maxUploadMB,
          urls: lanAddresses().map((a) => `http://${a.address}${suffix}`),
          https: httpsPort && fingerprint ? { urls: httpsUrls(httpsPort), fingerprint } : null,
          stats: db.stats(),
          sizes: { database: db_ + wal, files, avatars },
        };
      });

      /* App update (desktop app): the chat page on this machine and the admin page offer it */

      admin.get('/app-update', async () => ({ current: VERSION, available: o.appUpdate?.available() ?? null }));

      // Answers first: the tray then stops this server, so the reply must be out before the line is.
      admin.post('/app-update', async (req, reply) => {
        const appUpdate = o.appUpdate;
        if (!appUpdate?.available()) return reply.code(409).send({ error: 'no update' });
        reply.raw.once('finish', () => appUpdate.apply());
        return { ok: true };
      });

      /* Users */

      const userOr404 = (req: FastifyRequest<{ Params: { id: string } }>) => db.getUser(numId(req.params.id));

      admin.get('/users', async () => db.listAdminUsers());

      admin.patch<{ Params: { id: string } }>('/users/:id', async (req, reply) => {
        const user = userOr404(req);
        if (!user) return notFound(reply);
        const displayName = str(body(req).displayName).trim();
        if (!validName(displayName)) return bad(reply, 'invalid name');
        db.setDisplayName(user.id, displayName);
        events.emit('user', db.getUser(user.id)!);
        return { ok: true };
      });

      admin.delete<{ Params: { id: string } }>('/users/:id/avatar', async (req, reply) => {
        const user = userOr404(req);
        if (!user) return notFound(reply);
        if (user.avatar) {
          db.setAvatar(user.id, null);
          await o.dropAvatar(user.avatar);
          events.emit('user', db.getUser(user.id)!);
        }
        return { ok: true };
      });

      // Without a password, a signed-out nick could not sign in again (it opens only on its own devices): reset it.
      admin.post<{ Params: { id: string } }>('/users/:id/sign-out', async (req, reply) => {
        const user = userOr404(req);
        if (!user) return notFound(reply);
        if (!user.passwordHash) return bad(reply, 'no password');
        const devices = db.deleteUserDevices(user.id);
        events.emit('kick', user.id);
        return { ok: true, devices };
      });

      admin.post<{ Params: { id: string } }>('/users/:id/reset', async (req, reply) => {
        const user = userOr404(req);
        if (!user) return notFound(reply);
        db.resetUser(user.handle);
        events.emit('kick', user.id);
        return { ok: true };
      });

      // Deletes users for good (one, a selection, or every anonymous one): see db.removeUsers.
      admin.post('/users/remove', async (req, reply) => {
        const raw = body(req).ids;
        const ids = [...new Set((Array.isArray(raw) ? raw : []).map(numId).filter((id) => id > 0))];
        if (ids.length === 0) return bad(reply, 'no users');
        const removed = db.removeUsers(ids);
        for (const id of removed.userIds) events.emit('kick', id);
        for (const id of removed.conversationIds) events.emit('convRemoved', id);
        if (removed.userIds.length) events.emit('usersRemoved', removed.userIds);
        await Promise.all(removed.files.map((id) => unlink(join(o.filesDir, id)).catch(() => {})));
        await Promise.all(removed.avatars.map((a) => o.dropAvatar(a)));
        return { ok: true, removed: removed.userIds.length };
      });

      /* Channels and groups */

      admin.get('/conversations', async () => db.listAdminConversations());

      admin.post('/channels', async (req, reply) => {
        const name = channelName(body(req).name);
        if (!validChannel(name)) return bad(reply, 'invalid name');
        const conv = db.createChannel(name);
        if (!conv) return reply.code(409).send({ error: 'taken' });
        events.emit('conv', conv.id);
        return { id: conv.id };
      });

      /** A channel other than #general (it can't be renamed or deleted: the app finds it by name). */
      const editableChannel = (req: FastifyRequest<{ Params: { id: string } }>) => {
        const conv = db.getConversation(numId(req.params.id));
        return conv?.kind === 'channel' && conv.id !== db.generalId ? conv : undefined;
      };

      admin.patch<{ Params: { id: string } }>('/channels/:id', async (req, reply) => {
        const conv = editableChannel(req);
        if (!conv) return notFound(reply);
        const name = channelName(body(req).name);
        if (!validChannel(name)) return bad(reply, 'invalid name');
        if (!db.renameChannel(conv.id, name)) return reply.code(409).send({ error: 'taken' });
        events.emit('conv', conv.id);
        return { ok: true };
      });

      admin.delete<{ Params: { id: string } }>('/channels/:id', async (req, reply) => {
        const conv = editableChannel(req);
        if (!conv) return notFound(reply);
        const files = db.deleteConversation(conv.id) ?? [];
        events.emit('convRemoved', conv.id);
        await Promise.all(files.map((id) => unlink(join(o.filesDir, id)).catch(() => {})));
        await o.dropAvatar(conv.avatar);
        return { ok: true };
      });

      // Any channel, #general too, can have its own picture in place of the "#".
      const channelOf = (req: FastifyRequest<{ Params: { id: string } }>) => {
        const conv = db.getConversation(numId(req.params.id));
        return conv?.kind === 'channel' ? conv : undefined;
      };

      admin.post<{ Params: { id: string } }>('/channels/:id/avatar', async (req, reply) => {
        if (!channelOf(req)) return notFound(reply);
        const avatar = await o.saveAvatar(req, reply);
        if (!avatar) return reply;
        // Reread: the channel may have been deleted, or got another picture, during the upload.
        const conv = channelOf(req);
        if (!conv) {
          await o.dropAvatar(avatar);
          return notFound(reply);
        }
        db.setChannelAvatar(conv.id, avatar);
        await o.dropAvatar(conv.avatar);
        events.emit('conv', conv.id);
        return { ok: true, avatar };
      });

      admin.delete<{ Params: { id: string } }>('/channels/:id/avatar', async (req, reply) => {
        const conv = channelOf(req);
        if (!conv) return notFound(reply);
        if (conv.avatar) {
          db.setChannelAvatar(conv.id, null);
          await o.dropAvatar(conv.avatar);
          events.emit('conv', conv.id);
        }
        return { ok: true };
      });

      /* Messages (channels and groups only: DMs stay private) */

      admin.get<{ Params: { id: string }; Querystring: { before?: string } }>(
        '/conversations/:id/messages',
        async (req, reply) => {
          const conv = db.getConversation(numId(req.params.id));
          if (!conv || conv.kind === 'dm') return notFound(reply);
          const before = numId(req.query.before) || undefined;
          return db.history(conv.id, { before, limit: 50 });
        },
      );

      admin.delete<{ Params: { id: string } }>('/messages/:id', async (req, reply) => {
        const msg = db.getMessage(numId(req.params.id));
        if (!msg || db.getConversation(msg.conversationId)?.kind === 'dm') return notFound(reply);
        if (db.deleteMessage(msg.id)) events.emit('message', msg.id);
        return { ok: true };
      });

      /* Storage */

      admin.get('/storage', async () => ({
        dataDir: o.dataDir,
        baseDir: o.baseDir,
        canMove: o.relocate !== undefined,
        error: o.relocateError ?? null,
        suggestions: await suggestions(),
      }));

      admin.get<{ Querystring: { path?: string } }>('/folders', async (req, reply) => {
        try {
          return await listFolders(str(req.query.path));
        } catch (err) {
          if (err instanceof StorageError) return bad(reply, err.message);
          throw err;
        }
      });

      // Answers first, then the server stops, copies the data (unless the folder already has some) and starts again.
      // With `check: true` it only says what would happen (mode "copy" or "existing").
      admin.post('/storage', async (req, reply) => {
        const relocate = o.relocate;
        if (!relocate) return bad(reply, 'Moving the data is not available here.');
        if (moving) return reply.code(409).send({ error: 'Already moving.' });
        let target;
        try {
          target = await checkTarget(o.dataDir, str(body(req).path));
        } catch (err) {
          if (err instanceof StorageError) return bad(reply, err.message);
          throw err;
        }
        if (body(req).check === true) return target;
        moving = true;
        reply.raw.once('finish', () => relocate(target.path));
        return target;
      });
    },
    { prefix: '/api/admin' },
  );
}
