import type { EventEmitter } from 'node:events';
import type { Server as HttpsServer } from 'node:https';
import type { TLSSocket } from 'node:tls';
import type { FastifyInstance } from 'fastify';
import { Server, type Socket } from 'socket.io';
import { authUser, sameOrigin, tokenOf, type AppEvents } from './app.ts';
import type { Conversation, Db, User } from './db.ts';

type Args = Record<string, unknown>;
type Ack = (res: { ok: true; data: unknown } | { ok: false; error: string }) => void;

/** An error whose message is safe to send back to the client. */
class Refused extends Error {}

const MAX_BODY = 10000;
const MAX_IDS = 200;

const id = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : undefined);
const optId = (v: unknown) => (v == null ? undefined : (id(v) ?? refuse('invalid id')));
const reqId = (v: unknown) => id(v) ?? refuse('invalid id');
const ids = (v: unknown) =>
  Array.isArray(v) && v.length <= MAX_IDS ? v.map(reqId) : refuse('invalid ids');
const strs = (v: unknown) =>
  v == null
    ? []
    : Array.isArray(v) && v.length <= 20 && v.every((s) => typeof s === 'string')
      ? (v as string[])
      : refuse('invalid attachments');
const text = (v: unknown) => (typeof v === 'string' ? v : '');
function refuse(error: string): never {
  throw new Refused(error);
}
const room = (conversationId: number) => `conv:${conversationId}`;
const userRoom = (userId: number) => `user:${userId}`;
const publicOf = (u: User) => ({ id: u.id, handle: u.handle, displayName: u.displayName, avatar: u.avatar });

export function attachSocket(app: FastifyInstance, db: Db, events: EventEmitter<AppEvents>) {
  const io = new Server(app.server, {
    serveClient: false,
    allowRequest: (req, callback) => callback(null, sameOrigin(req.headers, !!(req.socket as TLSSocket).encrypted)),
  });

  // `reset-user` runs in another process: drop the sockets whose device token no longer signs in.
  const sweep = setInterval(() => {
    for (const s of io.sockets.sockets.values()) {
      if (db.getUserByToken(s.data.token ?? '')?.id !== s.data.userId) s.disconnect(true);
    }
  }, 5000).unref();

  // Fastify waits for open connections on close: drop the sockets first.
  app.addHook('preClose', (done) => {
    clearInterval(sweep);
    io.disconnectSockets(true);
    done();
  });

  events.on('user', (u) => io.emit('user:upsert', publicOf(u)));
  events.on('logout', (token) => {
    for (const s of io.sockets.sockets.values()) if (s.data.token === token) s.disconnect(true);
  });
  events.on('claim', (userId) => io.in(userRoom(userId)).disconnectSockets(true));

  events.on('kick', (userId) => io.in(userRoom(userId)).disconnectSockets(true));

  /** The conversation id when the user is a member, else refuses (same error as a missing one). */
  function requireMember(userId: number, conversationId: unknown): number {
    const cid = reqId(conversationId);
    if (!db.isMember(cid, userId)) refuse('not found');
    return cid;
  }
  const requireConversation = (userId: number, conversationId: unknown) =>
    db.getConversation(requireMember(userId, conversationId))!;

  /** A live (not deleted) message in one of the user's conversations. */
  function requireMessage(userId: number, messageId: unknown) {
    const msg = db.getMessage(reqId(messageId));
    if (!msg) refuse('not found');
    requireMember(userId, msg.conversationId);
    if (msg.deletedAt != null) refuse('not found');
    return msg;
  }

  function body(v: unknown, hasAttachments: boolean) {
    const s = text(v);
    if (s.length > MAX_BODY) refuse('message too long');
    if (!s.trim() && !hasAttachments) refuse('empty message');
    return s;
  }

  /** Joins every member's sockets to the room, then sends them the conversation. */
  function publishConversation(conv: Conversation) {
    for (const uid of conv.memberIds) io.in(userRoom(uid)).socketsJoin(room(conv.id));
    io.to(room(conv.id)).emit('conv:upsert', conv);
  }

  const messageUpdated = (messageId: number) => {
    const msg = db.getMessage(messageId)!;
    io.to(room(msg.conversationId)).emit('msg:updated', msg);
    return msg;
  };

  events.on('conv', (conversationId) => {
    const conv = db.getConversation(conversationId);
    if (conv) publishConversation(conv);
  });
  events.on('convRemoved', (conversationId) => {
    io.to(room(conversationId)).emit('conv:removed', { conversationId });
    io.in(room(conversationId)).socketsLeave(room(conversationId));
  });
  events.on('message', (messageId) => messageUpdated(messageId));
  // Their messages are gone from every conversation: clients reload users, conversations and history.
  events.on('usersRemoved', (userIds) => io.emit('users:removed', { userIds }));

  io.use((socket, next) => {
    const { headers, secure } = socket.handshake;
    const user = authUser(db, headers.cookie, secure);
    if (!user) return next(new Error('unauthorized'));
    socket.data.userId = user.id;
    socket.data.token = tokenOf(headers.cookie, secure);
    next();
  });

  io.on('connection', (socket: Socket) => {
    const userId = socket.data.userId as number;
    socket.join([userRoom(userId), ...db.conversationIdsOf(userId).map(room)]);
    // The desktop app updates only while nobody is connected. socket.io drops the socket from the map before
    // 'disconnect' fires, so the count reaches 0.
    events.emit('clients', io.sockets.sockets.size);
    socket.on('disconnect', () => events.emit('clients', io.sockets.sockets.size));

    function on(event: string, handler: (args: Args, me: User) => unknown) {
      // The ack is the last argument (the first one when the client sends no payload).
      socket.on(event, (...raw: unknown[]) => {
        const ack = raw.at(-1);
        const reply: Ack = typeof ack === 'function' ? (ack as Ack) : () => {};
        const args = raw[0] && typeof raw[0] === 'object' && !Array.isArray(raw[0]) ? (raw[0] as Args) : {};
        try {
          // Recheck the token on every event, so logout and reset-user take effect at once.
          const me = authUser(db, socket.handshake.headers.cookie, socket.handshake.secure);
          if (me?.id !== userId) {
            reply({ ok: false, error: 'unauthorized' });
            socket.disconnect(true);
            return;
          }
          reply({ ok: true, data: handler(args, me) });
        } catch (err) {
          if (!(err instanceof Refused)) console.error(err);
          reply({ ok: false, error: err instanceof Refused ? err.message : 'server error' });
        }
      });
    }

    on('users:list', () => db.listUsers());

    on('conv:list', (_, me) => db.listConversations(me.id));

    on('conv:history', (a, me) =>
      db.history(requireMember(me.id, a.conversationId), {
        before: optId(a.before),
        around: optId(a.around),
        limit: optId(a.limit),
      }),
    );

    on('conv:pins', (a, me) => db.listPins(requireMember(me.id, a.conversationId)));

    on('conv:create-group', (a, me) => {
      const name = text(a.name).trim();
      if (name.length < 1 || name.length > 64) refuse('invalid name');
      const conv = db.createGroup(name, me.id, ids(a.memberIds ?? []));
      publishConversation(conv);
      return conv;
    });

    on('conv:open-dm', (a, me) => {
      const otherId = reqId(a.userId);
      if (otherId === me.id) refuse('invalid user');
      const conv = db.openDm(me.id, otherId) ?? refuse('not found');
      publishConversation(conv);
      return conv;
    });

    on('conv:add-members', (a, me) => {
      const conv = requireConversation(me.id, a.conversationId);
      if (conv.kind !== 'group') refuse('not a group');
      const userIds = ids(a.userIds);
      if (db.addMembers(conv.id, userIds).length === 0) return conv;
      const updated = db.getConversation(conv.id)!;
      publishConversation(updated);
      return updated;
    });

    on('conv:leave', (a, me) => {
      const conv = requireConversation(me.id, a.conversationId);
      if (conv.kind !== 'group') refuse('cannot leave');
      db.removeMember(conv.id, me.id);
      io.in(userRoom(me.id)).socketsLeave(room(conv.id));
      io.to(userRoom(me.id)).emit('conv:removed', { conversationId: conv.id });
      io.to(room(conv.id)).emit('conv:upsert', db.getConversation(conv.id)!);
      return null;
    });

    on('msg:send', (a, me) => {
      const conversationId = requireMember(me.id, a.conversationId);
      const attachmentIds = strs(a.attachmentIds);
      const msgBody = body(a.body, attachmentIds.length > 0);
      let msg;
      try {
        msg = db.insertMessage({
          conversationId,
          userId: me.id,
          body: msgBody,
          replyToId: optId(a.replyToId),
          attachmentIds,
        });
      } catch (err) {
        if (err instanceof Error && (err.message === 'invalid reply' || err.message === 'invalid attachment')) {
          refuse(err.message);
        }
        throw err;
      }
      io.to(room(conversationId)).emit('msg:new', msg);
      return msg;
    });

    on('msg:edit', (a, me) => {
      const msg = requireMessage(me.id, a.messageId);
      if (msg.userId !== me.id) refuse('not the author');
      if (!db.editMessage(msg.id, body(a.body, msg.attachments.length > 0))) refuse('not found');
      return messageUpdated(msg.id);
    });

    on('msg:delete', (a, me) => {
      const msg = requireMessage(me.id, a.messageId);
      if (msg.userId !== me.id) refuse('not the author');
      if (!db.deleteMessage(msg.id)) refuse('not found');
      return messageUpdated(msg.id);
    });

    on('msg:pin', (a, me) => {
      const msg = requireMessage(me.id, a.messageId);
      db.setPinned(msg.id, me.id, a.pinned === true);
      return messageUpdated(msg.id);
    });

    on('msg:react', (a, me) => {
      const msg = requireMessage(me.id, a.messageId);
      const emoji = text(a.emoji).trim();
      if (!emoji || emoji.length > 16) refuse('invalid emoji');
      db.toggleReaction(msg.id, me.id, emoji);
      return messageUpdated(msg.id);
    });

    on('typing', (a, me) => {
      const conversationId = requireMember(me.id, a.conversationId);
      socket.to(room(conversationId)).except(userRoom(me.id)).emit('typing', { conversationId, userId: me.id });
      return null;
    });

    on('search', (a, me) => {
      const q = text(a.q);
      if (q.length > 200) refuse('query too long');
      const cid = a.conversationId == null ? null : requireMember(me.id, a.conversationId);
      return db.search(me.id, q, cid);
    });
  });

  return io;
}

/**
 * Serves the same socket.io engine on the HTTPS server too (one engine, so rooms and broadcasts span both).
 * Call it only after the HTTPS listen succeeded: attaching ties the engine to this server's `close` event,
 * so closing an HTTPS server that failed to listen would shut the engine the HTTP server still uses.
 */
export function attachSecure(io: Server, secureServer: HttpsServer) {
  io.engine.attach(secureServer, { path: '/socket.io' });
}
