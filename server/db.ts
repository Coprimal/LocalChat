import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

// All timestamps are milliseconds since epoch; all returned fields are camelCase.

export type User = {
  id: number;
  handle: string;
  displayName: string;
  passwordHash: string | null;
  avatar: string | null;
  createdAt: number;
};
/** avatar: the file id under <dataDir>/avatars, new on every change (so it can be cached forever), or null. */
export type PublicUser = { id: number; handle: string; displayName: string; avatar: string | null };
export type ConversationKind = 'channel' | 'group' | 'dm';
export type LastMessage = { id: number; userId: number; body: string; createdAt: number; deletedAt: number | null };
export type Conversation = {
  id: number;
  kind: ConversationKind;
  name: string;
  createdBy: number | null;
  createdAt: number;
  /** Channels only: the file id under <dataDir>/avatars (like a user's), or null for the "#". */
  avatar: string | null;
  memberIds: number[];
  lastMessage: LastMessage | null;
};
export type Attachment = {
  id: string;
  uploaderId: number;
  conversationId: number;
  messageId: number | null;
  name: string;
  mime: string;
  size: number;
  createdAt: number;
};
export type AttachmentInfo = { id: string; name: string; mime: string; size: number };
export type Reply = { id: number; userId: number; body: string; deletedAt: number | null };
export type Reaction = { emoji: string; userIds: number[] };
export type Message = {
  id: number;
  conversationId: number;
  userId: number;
  body: string;
  replyToId: number | null;
  createdAt: number;
  editedAt: number | null;
  deletedAt: number | null;
  pinnedAt: number | null;
  pinnedBy: number | null;
  reply: Reply | null;
  attachments: AttachmentInfo[];
  reactions: Reaction[];
};
export type SearchHit = {
  id: number;
  conversationId: number;
  userId: number;
  createdAt: number;
  body: string;
  // FTS5 snippet over the folded text (lowercase, no diacritics), hits (typo-tolerant ones too) wrapped in SNIP_START/SNIP_END.
  snippet: string;
};
/** A user as the admin page lists it: no password hash, plus counts. */
export type AdminUser = {
  id: number;
  handle: string;
  displayName: string;
  avatar: string | null;
  hasPassword: boolean;
  createdAt: number;
  /** Set while the handle is freed by a reset and not yet claimed again. */
  freedAt: number | null;
  devices: number;
  lastSignIn: number | null;
  messages: number;
};
/** A channel or group as the admin page lists it (DMs are not listed). */
export type AdminConversation = {
  id: number;
  kind: 'channel' | 'group';
  name: string;
  avatar: string | null;
  createdAt: number;
  members: number;
  messages: number;
};
export type Db = ReturnType<typeof openDb>;

export const HANDLE_RE = /^[a-z0-9_.-]{1,32}$/;
export const SNIP_START = '\u0002';
export const SNIP_END = '\u0003';

export function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
}

export function ftsQuery(q: string): string {
  return fold(q)
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => `"${t.replace(/"/g, '""')}"*`)
    .join(' ');
}

/** The words of a query, split as the unicode61 tokenizer splits text (so "hello," still meets "hello"). */
const queryWords = (q: string) => fold(q).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Typos a query word may hold: none up to 3 letters, 1 up to 7, 2 beyond. */
const maxEdits = (len: number) => (len <= 3 ? 0 : len <= 7 ? 1 : 2);
/** Most vocabulary words one query word expands to, closest first. */
const MAX_EXPANSIONS = 30;

/** Optimal string alignment distance (a swap of two neighbours is one edit); any value above max means "too far". */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2] + 1);
      row.push(d);
      best = Math.min(best, d);
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = row;
  }
  return prev[b.length];
}

/**
 * The typo-tolerant form of ftsQuery: each query word also matches the indexed words (`vocab`, with their
 * document counts) within maxEdits of it. '' when no word has any such neighbour.
 */
export function fuzzyQuery(q: string, vocab: { term: string; doc: number }[]): string {
  let expanded = false;
  const groups = queryWords(q).map((w) => {
    const max = maxEdits(w.length);
    const near: { term: string; doc: number; d: number }[] = [];
    if (max) {
      for (const { term, doc } of vocab) {
        if (term.startsWith(w)) continue; // already matched by "w"*
        const d = editDistance(w, term, max);
        if (d <= max) near.push({ term, doc, d });
      }
      near.sort((a, b) => a.d - b.d || b.doc - a.doc).splice(MAX_EXPANSIONS);
    }
    if (near.length) expanded = true;
    return `("${w}"*${near.map((v) => ` OR "${v.term}"`).join('')})`;
  });
  return expanded ? groups.join(' AND ') : '';
}

// May return '' (caller validates with HANDLE_RE).
export function handleFromName(displayName: string): string {
  return fold(displayName).replace(/[^a-z0-9_.-]/g, '').slice(0, 32);
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  handle TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT,
  created_at INTEGER NOT NULL,
  freed_at INTEGER,
  avatar TEXT
);
CREATE TABLE IF NOT EXISTS devices (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS known (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('channel', 'group', 'dm')),
  name TEXT NOT NULL,
  dm_key TEXT UNIQUE,
  created_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  avatar TEXT
);
CREATE TABLE IF NOT EXISTS members (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS members_user ON members(user_id);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  reply_to_id INTEGER REFERENCES messages(id),
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  deleted_at INTEGER,
  pinned_at INTEGER,
  pinned_by INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS messages_conv ON messages(conversation_id, id);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  uploader_id INTEGER NOT NULL REFERENCES users(id),
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id INTEGER REFERENCES messages(id),
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_msg ON attachments(message_id);
CREATE TABLE IF NOT EXISTS reactions (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  emoji TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(norm, tokenize = 'unicode61 remove_diacritics 2');
-- Every indexed word with the number of messages holding it: the words a typo in a search may stand for.
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts_vocab USING fts5vocab(messages_fts, row);
`;

const USER_COLS = `id, handle, display_name AS displayName, password_hash AS passwordHash, avatar, created_at AS createdAt`;

const CONV_SELECT = `
SELECT c.id, c.kind, c.name, c.created_by AS createdBy, c.created_at AS createdAt, c.avatar,
  (SELECT json_group_array(user_id) FROM members WHERE conversation_id = c.id) AS memberIds,
  (SELECT json_object('id', id, 'userId', user_id, 'body', substr(body, 1, 120), 'createdAt', created_at, 'deletedAt', deleted_at)
     FROM messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1) AS lastMessage
FROM conversations c`;

const MSG_SELECT = `
SELECT m.id, m.conversation_id AS conversationId, m.user_id AS userId, m.body, m.reply_to_id AS replyToId,
  m.created_at AS createdAt, m.edited_at AS editedAt, m.deleted_at AS deletedAt,
  m.pinned_at AS pinnedAt, m.pinned_by AS pinnedBy,
  CASE WHEN r.id IS NULL THEN NULL
    ELSE json_object('id', r.id, 'userId', r.user_id, 'body', substr(r.body, 1, 200), 'deletedAt', r.deleted_at) END AS reply,
  (SELECT json_group_array(json_object('id', a.id, 'name', a.name, 'mime', a.mime, 'size', a.size))
     FROM attachments a WHERE a.message_id = m.id) AS attachments,
  (SELECT json_group_array(json_object('emoji', x.emoji, 'userIds', json(x.ids)))
     FROM (SELECT emoji, json_group_array(user_id) AS ids, min(rowid) AS first
             FROM reactions WHERE message_id = m.id GROUP BY emoji ORDER BY first) x) AS reactions
FROM messages m LEFT JOIN messages r ON r.id = m.reply_to_id`;

type Row = Record<string, unknown>;

function toConversation(row: Row): Conversation {
  return {
    ...(row as Omit<Conversation, 'memberIds' | 'lastMessage'>),
    memberIds: JSON.parse(row.memberIds as string),
    lastMessage: row.lastMessage ? JSON.parse(row.lastMessage as string) : null,
  };
}

function toMessage(row: Row): Message {
  return {
    ...(row as Omit<Message, 'reply' | 'attachments' | 'reactions'>),
    reply: row.reply ? JSON.parse(row.reply as string) : null,
    attachments: JSON.parse(row.attachments as string),
    reactions: JSON.parse(row.reactions as string),
  };
}

const sha256 = (token: string) => createHash('sha256').update(token).digest('hex');

export function openDb(dataDir: string) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, 'localchat.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // Databases made before avatars (of users, then of channels) lack the column.
  for (const table of ['users', 'conversations']) {
    if (!(db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === 'avatar')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN avatar TEXT`);
    }
  }

  // Do not nest: a tx() function must not call another tx() function.
  function tx<T>(fn: () => T): T {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const q = {
    userById: db.prepare(`SELECT ${USER_COLS} FROM users WHERE id = ?`),
    userByHandle: db.prepare(`SELECT ${USER_COLS} FROM users WHERE handle = ?`),
    userByToken: db.prepare(
      `SELECT ${USER_COLS} FROM users WHERE id = (SELECT user_id FROM devices WHERE token_hash = ?)`,
    ),
    listUsers: db.prepare(
      `SELECT id, handle, display_name AS displayName, avatar FROM users ORDER BY display_name COLLATE NOCASE`,
    ),
    insertUser: db.prepare(`INSERT INTO users (handle, display_name, created_at) VALUES (?, ?, ?)`),
    adminUsers: db.prepare(
      `SELECT u.id, u.handle, u.display_name AS displayName, u.avatar, u.password_hash IS NOT NULL AS hasPassword,
         u.created_at AS createdAt, u.freed_at AS freedAt,
         (SELECT count(*) FROM devices WHERE user_id = u.id) AS devices,
         (SELECT max(created_at) FROM devices WHERE user_id = u.id) AS lastSignIn,
         (SELECT count(*) FROM messages WHERE user_id = u.id AND deleted_at IS NULL) AS messages
       FROM users u ORDER BY u.display_name COLLATE NOCASE, u.handle`,
    ),
    setPassword: db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`),
    setDisplayName: db.prepare(`UPDATE users SET display_name = ? WHERE id = ?`),
    setAvatar: db.prepare(`UPDATE users SET avatar = ? WHERE id = ?`),
    avatarExists: db.prepare(`SELECT 1 FROM users WHERE avatar = ?1 UNION ALL SELECT 1 FROM conversations WHERE avatar = ?1`),
    freeUser: db.prepare(`UPDATE users SET password_hash = NULL, freed_at = ? WHERE id = ?`),
    claimUser: db.prepare(`UPDATE users SET freed_at = NULL, display_name = ?, avatar = NULL WHERE id = ? AND freed_at IS NOT NULL AND password_hash IS NULL`),

    insertDevice: db.prepare(`INSERT INTO devices (token_hash, user_id, created_at) VALUES (?, ?, ?)`),
    deleteDevice: db.prepare(`DELETE FROM devices WHERE token_hash = ?`),
    deleteUserDevices: db.prepare(`DELETE FROM devices WHERE user_id = ?`),

    userByKnown: db.prepare(`SELECT ${USER_COLS} FROM users WHERE id = (SELECT user_id FROM known WHERE token_hash = ?)`),
    insertKnown: db.prepare(`INSERT INTO known (token_hash, user_id, created_at) VALUES (?, ?, ?)`),
    deleteKnown: db.prepare(`DELETE FROM known WHERE token_hash = ?`),
    deleteUserKnown: db.prepare(`DELETE FROM known WHERE user_id = ?`),

    generalId: db.prepare(`SELECT id FROM conversations WHERE kind = 'channel' AND name = 'general'`),
    insertConv: db.prepare(
      `INSERT INTO conversations (kind, name, dm_key, created_by, created_at) VALUES (?, ?, ?, ?, ?)`,
    ),
    convById: db.prepare(`${CONV_SELECT} WHERE c.id = ?`),
    convByDmKey: db.prepare(`SELECT id FROM conversations WHERE dm_key = ?`),
    convsOfUser: db.prepare(
      `${CONV_SELECT} JOIN members mb ON mb.conversation_id = c.id AND mb.user_id = ?
       ORDER BY coalesce((SELECT max(id) FROM messages WHERE conversation_id = c.id), 0) DESC, c.id DESC`,
    ),
    convIdsOfUser: db.prepare(`SELECT conversation_id AS id FROM members WHERE user_id = ?`),
    adminConvs: db.prepare(
      `SELECT c.id, c.kind, c.name, c.avatar, c.created_at AS createdAt,
         (SELECT count(*) FROM members WHERE conversation_id = c.id) AS members,
         (SELECT count(*) FROM messages WHERE conversation_id = c.id AND deleted_at IS NULL) AS messages
       FROM conversations c WHERE c.kind != 'dm' ORDER BY c.kind = 'group', c.name COLLATE NOCASE`,
    ),
    channelByName: db.prepare(`SELECT id FROM conversations WHERE kind = 'channel' AND name = ?`),
    renameChannel: db.prepare(`UPDATE conversations SET name = ? WHERE id = ? AND kind = 'channel'`),
    setChannelAvatar: db.prepare(`UPDATE conversations SET avatar = ? WHERE id = ? AND kind = 'channel'`),
    deleteConv: db.prepare(`DELETE FROM conversations WHERE id = ?`),
    convAttachmentIds: db.prepare(`SELECT id FROM attachments WHERE conversation_id = ?`),
    ftsDeleteConv: db.prepare(`DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE conversation_id = ?)`),
    // Removing users (`?` is a JSON array of user ids): what still points at them, so the delete passes the FKs.
    removedConvIds: db.prepare(
      `SELECT c.id FROM conversations c WHERE c.kind != 'channel'
         AND EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = c.id AND m.user_id IN (SELECT value FROM json_each(?1)))
         AND (c.kind = 'dm' OR NOT EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = c.id
           AND m.user_id NOT IN (SELECT value FROM json_each(?1))))`,
    ),
    usersAttachmentIds: db.prepare(`SELECT id FROM attachments WHERE uploader_id IN (SELECT value FROM json_each(?))`),
    deleteUsersAttachments: db.prepare(`DELETE FROM attachments WHERE uploader_id IN (SELECT value FROM json_each(?))`),
    unlinkRepliesToUsers: db.prepare(
      `UPDATE messages SET reply_to_id = NULL
       WHERE reply_to_id IN (SELECT id FROM messages WHERE user_id IN (SELECT value FROM json_each(?)))`,
    ),
    ftsDeleteUsers: db.prepare(
      `DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE user_id IN (SELECT value FROM json_each(?)))`,
    ),
    deleteUsersReactions: db.prepare(`DELETE FROM reactions WHERE user_id IN (SELECT value FROM json_each(?))`),
    unpinByUsers: db.prepare(
      `UPDATE messages SET pinned_at = NULL, pinned_by = NULL WHERE pinned_by IN (SELECT value FROM json_each(?))`,
    ),
    deleteUsersMessages: db.prepare(`DELETE FROM messages WHERE user_id IN (SELECT value FROM json_each(?))`),
    unsetCreatedBy: db.prepare(`UPDATE conversations SET created_by = NULL WHERE created_by IN (SELECT value FROM json_each(?))`),
    usersToRemove: db.prepare(`SELECT id, avatar FROM users WHERE id IN (SELECT value FROM json_each(?))`),
    deleteUsers: db.prepare(`DELETE FROM users WHERE id IN (SELECT value FROM json_each(?))`),
    // Every channel holds every user: a new user joins them all, a new channel gets everyone.
    joinChannels: db.prepare(
      `INSERT OR IGNORE INTO members (conversation_id, user_id, joined_at) SELECT id, ?, ? FROM conversations WHERE kind = 'channel'`,
    ),
    addEveryone: db.prepare(`INSERT OR IGNORE INTO members (conversation_id, user_id, joined_at) SELECT ?, id, ? FROM users`),
    stats: db.prepare(
      `SELECT (SELECT count(*) FROM users) AS users,
         (SELECT count(*) FROM messages WHERE deleted_at IS NULL) AS messages,
         (SELECT count(*) FROM conversations WHERE kind = 'channel') AS channels,
         (SELECT count(*) FROM conversations WHERE kind = 'group') AS groups,
         (SELECT count(*) FROM conversations WHERE kind = 'dm') AS dms,
         (SELECT count(*) FROM attachments) AS files`,
    ),
    // Inserts nothing when the user does not exist (no FK error).
    addMember: db.prepare(
      `INSERT OR IGNORE INTO members (conversation_id, user_id, joined_at) SELECT ?, id, ? FROM users WHERE id = ?`,
    ),
    removeMember: db.prepare(`DELETE FROM members WHERE conversation_id = ? AND user_id = ?`),
    isMember: db.prepare(`SELECT 1 FROM members WHERE conversation_id = ? AND user_id = ?`),

    insertAttachment: db.prepare(
      `INSERT INTO attachments (id, uploader_id, conversation_id, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ),
    attachmentById: db.prepare(
      `SELECT id, uploader_id AS uploaderId, conversation_id AS conversationId, message_id AS messageId,
         name, mime, size, created_at AS createdAt FROM attachments WHERE id = ?`,
    ),
    linkAttachment: db.prepare(
      `UPDATE attachments SET message_id = ?
       WHERE id = ? AND uploader_id = ? AND conversation_id = ? AND message_id IS NULL`,
    ),
    unlinkAttachments: db.prepare(`UPDATE attachments SET message_id = NULL WHERE message_id = ?`),

    // Inserts nothing when replyToId is set but not a message of the same conversation.
    insertMessage: db.prepare(
      `INSERT INTO messages (conversation_id, user_id, body, reply_to_id, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5
       WHERE ?4 IS NULL OR EXISTS (SELECT 1 FROM messages WHERE id = ?4 AND conversation_id = ?1)`,
    ),
    editMessage: db.prepare(`UPDATE messages SET body = ?, edited_at = ? WHERE id = ? AND deleted_at IS NULL`),
    deleteMessage: db.prepare(
      `UPDATE messages SET body = '', deleted_at = ?, pinned_at = NULL, pinned_by = NULL
       WHERE id = ? AND deleted_at IS NULL`,
    ),
    setPin: db.prepare(`UPDATE messages SET pinned_at = ?, pinned_by = ? WHERE id = ? AND deleted_at IS NULL`),
    msgById: db.prepare(`${MSG_SELECT} WHERE m.id = ?`),
    msgLatest: db.prepare(`${MSG_SELECT} WHERE m.conversation_id = ? ORDER BY m.id DESC LIMIT ?`),
    msgBefore: db.prepare(`${MSG_SELECT} WHERE m.conversation_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`),
    msgUpTo: db.prepare(`${MSG_SELECT} WHERE m.conversation_id = ? AND m.id <= ? ORDER BY m.id DESC LIMIT ?`),
    msgAfter: db.prepare(`${MSG_SELECT} WHERE m.conversation_id = ? AND m.id > ? ORDER BY m.id ASC LIMIT ?`),
    pins: db.prepare(
      `${MSG_SELECT} WHERE m.conversation_id = ? AND m.pinned_at IS NOT NULL AND m.deleted_at IS NULL
       ORDER BY m.pinned_at DESC`,
    ),

    deleteReaction: db.prepare(`DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?`),
    insertReaction: db.prepare(`INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)`),
    deleteReactions: db.prepare(`DELETE FROM reactions WHERE message_id = ?`),

    ftsInsert: db.prepare(`INSERT INTO messages_fts (rowid, norm) VALUES (?, ?)`),
    ftsUpdate: db.prepare(`UPDATE messages_fts SET norm = ? WHERE rowid = ?`),
    ftsDelete: db.prepare(`DELETE FROM messages_fts WHERE rowid = ?`),
    ftsVocab: db.prepare(`SELECT term, doc FROM messages_fts_vocab WHERE length(term) BETWEEN ? AND ?`),
    search: db.prepare(
      `SELECT m.id, m.conversation_id AS conversationId, m.user_id AS userId, m.created_at AS createdAt, m.body,
         snippet(messages_fts, 0, '${SNIP_START}', '${SNIP_END}', '…', 12) AS snippet
       FROM messages_fts
       JOIN messages m ON m.id = messages_fts.rowid
       JOIN members mb ON mb.conversation_id = m.conversation_id AND mb.user_id = ?1
       WHERE messages_fts MATCH ?2 AND (?3 IS NULL OR m.conversation_id = ?3) AND m.deleted_at IS NULL
       ORDER BY m.id DESC LIMIT 50`,
    ),
  };

  if (!q.generalId.get()) q.insertConv.run('channel', 'general', null, null, Date.now());
  const generalId = (q.generalId.get() as { id: number }).id;

  const getUser = (id: number) => q.userById.get(id) as User | undefined;
  const getConversation = (id: number) => {
    const row = q.convById.get(id);
    return row ? toConversation(row) : undefined;
  };
  const getMessage = (id: number) => {
    const row = q.msgById.get(id);
    return row ? toMessage(row) : undefined;
  };
  const messages = (rows: Row[]) => rows.map(toMessage);
  /** Returns the new raw device token (32 random bytes, base64url). */
  const createDevice = (userId: number): string => {
    const token = randomBytes(32).toString('base64url');
    q.insertDevice.run(sha256(token), userId, Date.now());
    return token;
  };
  const run = (stmt: { run: (...a: SQLInputValue[]) => { changes: number | bigint } }, ...a: SQLInputValue[]) =>
    Number(stmt.run(...a).changes);

  return {
    generalId,
    close: () => db.close(),

    // Users and devices. Device tokens are passed raw; only their SHA-256 is stored.
    getUser,
    getUserByHandle: (handle: string) => q.userByHandle.get(handle) as User | undefined,
    getUserByToken: (token: string) => q.userByToken.get(sha256(token)) as User | undefined,
    listUsers: () => q.listUsers.all() as PublicUser[],
    /** Creates the user and adds them to every channel. Throws if the handle is taken. */
    createUser: (handle: string, displayName: string): User =>
      tx(() => {
        const now = Date.now();
        const id = Number(q.insertUser.run(handle, displayName, now).lastInsertRowid);
        q.joinChannels.run(id, now);
        return getUser(id)!;
      }),
    setPasswordHash: (userId: number, hash: string) => run(q.setPassword, hash, userId) > 0,
    setDisplayName: (userId: number, displayName: string) => run(q.setDisplayName, displayName, userId) > 0,
    setAvatar: (userId: number, avatar: string | null) => run(q.setAvatar, avatar, userId) > 0,
    /** True when some user or channel has this avatar id (a replaced or removed one is no longer served). */
    avatarExists: (avatar: string) => q.avatarExists.get(avatar) !== undefined,
    createDevice,
    deleteDevice: (token: string) => run(q.deleteDevice, sha256(token)) > 0,
    /** Signs the user out of every device. Returns how many devices were signed out. */
    deleteUserDevices: (userId: number) => run(q.deleteUserDevices, userId),
    listAdminUsers: () =>
      (q.adminUsers.all() as (Omit<AdminUser, 'hasPassword'> & { hasPassword: number })[]).map((u) => ({
        ...u,
        hasPassword: u.hasPassword === 1,
      })) as AdminUser[],
    listAdminConversations: () => q.adminConvs.all() as AdminConversation[],
    stats: () => q.stats.get() as { users: number; messages: number; channels: number; groups: number; dms: number; files: number },
    /** Clears the password and devices of the user and marks it claimable. False when the handle does not exist. */
    resetUser: (handle: string): boolean =>
      tx(() => {
        const user = q.userByHandle.get(handle) as User | undefined;
        if (!user) return false;
        q.freeUser.run(Date.now(), user.id);
        q.deleteUserDevices.run(user.id);
        q.deleteUserKnown.run(user.id);
        return true;
      }),
    /**
     * Deletes these users for good, with their messages, reactions, uploads, DMs and the groups only they are in.
     * Replies to their messages lose the quote; messages they pinned are unpinned. Returns what was removed, the
     * conversations deleted, and the attachment files and avatars to unlink.
     */
    removeUsers: (userIds: number[]) =>
      tx(() => {
        const users = q.usersToRemove.all(JSON.stringify(userIds)) as { id: number; avatar: string | null }[];
        const ids = JSON.stringify(users.map((u) => u.id));
        const convIds = (q.removedConvIds.all(ids) as { id: number }[]).map((r) => r.id);
        const files: string[] = [];
        for (const id of convIds) {
          files.push(...(q.convAttachmentIds.all(id) as { id: string }[]).map((r) => r.id));
          q.ftsDeleteConv.run(id);
          q.deleteConv.run(id);
        }
        files.push(...(q.usersAttachmentIds.all(ids) as { id: string }[]).map((r) => r.id));
        q.deleteUsersAttachments.run(ids);
        q.unlinkRepliesToUsers.run(ids);
        q.ftsDeleteUsers.run(ids);
        q.deleteUsersReactions.run(ids);
        q.unpinByUsers.run(ids);
        q.deleteUsersMessages.run(ids);
        q.unsetCreatedBy.run(ids);
        q.deleteUsers.run(ids);
        return {
          userIds: users.map((u) => u.id),
          conversationIds: convIds,
          files,
          avatars: users.flatMap((u) => (u.avatar ? [u.avatar] : [])),
        };
      }),
    // Nicks logged out on a browser: their tokens only list the nick on the Join screen, they never sign in.
    getUserByKnown: (token: string) => q.userByKnown.get(sha256(token)) as User | undefined,
    createKnown: (userId: number): string => {
      const token = randomBytes(32).toString('base64url');
      q.insertKnown.run(sha256(token), userId, Date.now());
      return token;
    },
    deleteKnown: (token: string) => run(q.deleteKnown, sha256(token)) > 0,
    /** Claims a handle freed by resetUser: sets the name, clears the mark and avatar, returns a new device token. */
    claimUser: (userId: number, displayName: string): string | undefined =>
      tx(() => (run(q.claimUser, displayName, userId) > 0 ? createDevice(userId) : undefined)),

    // Conversations and members.
    getConversation,
    listConversations: (userId: number) => q.convsOfUser.all(userId).map(toConversation),
    conversationIdsOf: (userId: number) => (q.convIdsOfUser.all(userId) as { id: number }[]).map((r) => r.id),
    isMember: (conversationId: number, userId: number) => q.isMember.get(conversationId, userId) !== undefined,
    createGroup: (name: string, createdBy: number, memberIds: number[]): Conversation =>
      tx(() => {
        const now = Date.now();
        const id = Number(q.insertConv.run('group', name, null, createdBy, now).lastInsertRowid);
        for (const userId of new Set([createdBy, ...memberIds])) q.addMember.run(id, now, userId);
        return getConversation(id)!;
      }),
    /** Finds or creates the DM between two users. Undefined when the other user does not exist. */
    openDm: (userId: number, otherId: number): Conversation | undefined =>
      tx(() => {
        if (!getUser(otherId)) return undefined;
        const key = [userId, otherId].sort((a, b) => a - b).join(':');
        const found = q.convByDmKey.get(key) as { id: number } | undefined;
        if (found) return getConversation(found.id);
        const now = Date.now();
        const id = Number(q.insertConv.run('dm', '', key, userId, now).lastInsertRowid);
        q.addMember.run(id, now, userId);
        q.addMember.run(id, now, otherId);
        return getConversation(id);
      }),
    /** Creates a channel with every user in it. Undefined when a channel already has this name. */
    createChannel: (name: string): Conversation | undefined =>
      tx(() => {
        if (q.channelByName.get(name)) return undefined;
        const now = Date.now();
        const id = Number(q.insertConv.run('channel', name, null, null, now).lastInsertRowid);
        q.addEveryone.run(id, now);
        return getConversation(id);
      }),
    /** False when it is not a channel or another channel has the name. */
    renameChannel: (id: number, name: string): boolean =>
      tx(() => {
        const other = q.channelByName.get(name) as { id: number } | undefined;
        if (other && other.id !== id) return false;
        return run(q.renameChannel, name, id) > 0;
      }),
    /** False when it is not a channel. */
    setChannelAvatar: (id: number, avatar: string | null) => run(q.setChannelAvatar, avatar, id) > 0,
    /** Deletes a conversation with its messages. Returns the ids of its attachment files (to unlink), or undefined. */
    deleteConversation: (id: number): string[] | undefined =>
      tx(() => {
        const files = (q.convAttachmentIds.all(id) as { id: string }[]).map((r) => r.id);
        q.ftsDeleteConv.run(id);
        return run(q.deleteConv, id) > 0 ? files : undefined;
      }),
    /** Returns the ids that were actually added (existing users not yet members). */
    addMembers: (conversationId: number, userIds: number[]): number[] =>
      tx(() => {
        const now = Date.now();
        return [...new Set(userIds)].filter((id) => run(q.addMember, conversationId, now, id) > 0);
      }),
    removeMember: (conversationId: number, userId: number) => run(q.removeMember, conversationId, userId) > 0,

    // Attachments. The id is chosen by the caller (also the file name under <dataDir>/files).
    createAttachment: (a: Omit<Attachment, 'messageId' | 'createdAt'>): Attachment => {
      q.insertAttachment.run(a.id, a.uploaderId, a.conversationId, a.name, a.mime, a.size, Date.now());
      return q.attachmentById.get(a.id) as Attachment;
    },
    getAttachment: (id: string) => q.attachmentById.get(id) as Attachment | undefined,

    // Messages.
    getMessage,
    /**
     * Throws 'invalid reply' when replyToId is not in the same conversation, and 'invalid attachment'
     * unless every attachment is an unlinked upload of this user in this conversation.
     */
    insertMessage: (m: {
      conversationId: number;
      userId: number;
      body: string;
      replyToId?: number | null;
      attachmentIds?: string[];
    }): Message =>
      tx(() => {
        const res = q.insertMessage.run(m.conversationId, m.userId, m.body, m.replyToId ?? null, Date.now());
        if (Number(res.changes) === 0) throw new Error('invalid reply');
        const id = Number(res.lastInsertRowid);
        for (const aid of new Set(m.attachmentIds ?? [])) {
          if (run(q.linkAttachment, id, aid, m.userId, m.conversationId) === 0) throw new Error('invalid attachment');
        }
        q.ftsInsert.run(id, fold(m.body));
        return getMessage(id)!;
      }),
    /** False when the message does not exist or is deleted. */
    editMessage: (id: number, body: string): boolean =>
      tx(() => {
        if (run(q.editMessage, body, Date.now(), id) === 0) return false;
        q.ftsUpdate.run(fold(body), id);
        return true;
      }),
    /** Soft delete: clears the body, pin, reactions and attachment links, drops the FTS row. */
    deleteMessage: (id: number): boolean =>
      tx(() => {
        if (run(q.deleteMessage, Date.now(), id) === 0) return false;
        q.unlinkAttachments.run(id);
        q.deleteReactions.run(id);
        q.ftsDelete.run(id);
        return true;
      }),
    setPinned: (id: number, userId: number, pinned: boolean) =>
      run(q.setPin, pinned ? Date.now() : null, pinned ? userId : null, id) > 0,
    /** Adds the reaction, or removes it when already there. Returns true when added. */
    toggleReaction: (messageId: number, userId: number, emoji: string): boolean => {
      if (run(q.deleteReaction, messageId, userId, emoji) > 0) return false;
      q.insertReaction.run(messageId, userId, emoji);
      return true;
    },
    /** Oldest first. Latest page by default; `before` pages back; `around` centres on a message id. */
    history: (conversationId: number, opts: { before?: number; around?: number; limit?: number } = {}): Message[] => {
      const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 100);
      if (opts.around != null) {
        const after = Math.floor(limit / 2);
        const older = messages(q.msgUpTo.all(conversationId, opts.around, limit - after)).reverse();
        return [...older, ...messages(q.msgAfter.all(conversationId, opts.around, after))];
      }
      const rows =
        opts.before != null
          ? q.msgBefore.all(conversationId, opts.before, limit)
          : q.msgLatest.all(conversationId, limit);
      return messages(rows).reverse();
    },
    listPins: (conversationId: number) => messages(q.pins.all(conversationId)),
    /**
     * Messages matching q in the user's conversations (optionally one), max 50: exact and prefix matches newest
     * first, then the ones that match only with typos tolerated (fuzzyQuery), newest first.
     */
    search: (userId: number, query: string, conversationId?: number | null): SearchHit[] => {
      const match = ftsQuery(query);
      if (!match) return [];
      const cid = conversationId ?? null;
      const hits = q.search.all(userId, match, cid) as SearchHit[];
      if (hits.length >= 50) return hits;
      const lengths = queryWords(query).map((w) => w.length);
      const longest = Math.max(...lengths);
      if (!maxEdits(longest)) return hits;
      const shortest = Math.min(...lengths.filter((n) => maxEdits(n) > 0));
      const vocab = q.ftsVocab.all(shortest - 2, longest + 2) as { term: string; doc: number }[];
      const fuzzy = fuzzyQuery(query, vocab);
      if (!fuzzy) return hits;
      const seen = new Set(hits.map((h) => h.id));
      for (const h of q.search.all(userId, fuzzy, cid) as SearchHit[]) {
        if (hits.length >= 50) break;
        if (!seen.has(h.id)) hits.push(h);
      }
      return hits;
    },
  };
}
