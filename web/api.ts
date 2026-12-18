import { io } from 'socket.io-client';
import type { Attachment, Conversation, Message, PublicUser, SearchHit } from '../server/db.ts';

export type { Attachment, Conversation, Message, PublicUser, SearchHit };

/** The signed-in user, as the HTTP routes return it. */
export type Me = PublicUser & { hasPassword: boolean };

/** A non-2xx HTTP answer: `body` is the parsed JSON error ({ error, hasPassword?, retryAfter? }). */
export class ApiError extends Error {
  status: number;
  body: { error?: string; hasPassword?: boolean; retryAfter?: number; [key: string]: unknown };

  constructor(status: number, body: unknown) {
    const b = body && typeof body === 'object' ? (body as ApiError['body']) : {};
    super(typeof b.error === 'string' ? b.error : `HTTP ${status}`);
    this.status = status;
    this.body = b;
  }
}

/* HTTP */

export async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    // Fastify refuses an empty body sent as JSON, so the header goes only with a body.
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data);
  return data as T;
}

export const getMe = () => request<Me>('GET', '/api/me');

/** The desktop app's downloaded update (only a page at localhost may ask): `available` is null when there is none. */
export const getAppUpdate = () =>
  request<{ current: string; available: string | null }>('GET', '/api/admin/app-update');

/** Asks the desktop app to apply it: the server stops, the app updates and starts again. */
export const applyAppUpdate = () => request<{ ok: true }>('POST', '/api/admin/app-update');

/**
 * On the machine that runs the server: the admin page's address, at http://localhost (it opens only there); null
 * elsewhere. On an HTTPS page `location.port` is the TLS port, so the HTTP one comes from the server.
 */
export async function getAdminLink(): Promise<string | null> {
  const { show } = await request<{ show: boolean }>('GET', '/api/admin-link');
  if (!show) return null;
  const port = location.protocol === 'https:' ? (await getHttps()).httpPort : Number(location.port);
  return `http://localhost${port && port !== 80 ? `:${port}` : ''}/admin`;
}

export const join = (input: { displayName: string; handle?: string; password?: string }) =>
  request<Me>('POST', '/api/join', input);

/** The nicks logged out on this browser, newest first: they sign in again with resume(). */
export const getKnown = () => request<Me[]>('GET', '/api/known');

export const resume = (userId: number) => request<Me>('POST', '/api/resume', { userId });

/** Removes a nick from this browser for good. */
export const forget = (userId: number) => request<{ ok: true }>('POST', '/api/forget', { userId });

/** Whether the server also listens on HTTPS, and on which port (null: HTTP only). */
export const getHttps = () =>
  request<{ port: number | null; httpPort: number; fingerprint?: string }>('GET', '/api/https');

/** A one-time token (5 min, plain HTTP only) that carries this session to the HTTPS page. */
export const handoff = () => request<{ token: string }>('POST', '/api/handoff').then((r) => r.token);

/** Whose session a handoff token carries (HTTPS only); it stays valid. */
export const peekHandoff = (t: string) =>
  request<{ handle: string; name: string }>('GET', `/api/handoff?t=${encodeURIComponent(t)}`);

/** Signs in with a handoff token, or adds its nick to this browser when a session is already here. */
export const redeemHandoff = (token: string) => request<{ ok: true }>('POST', '/api/handoff/redeem', { token });

export const updateMe = (displayName: string) => request<Me>('PATCH', '/api/me', { displayName });

export const setPassword = (password: string, currentPassword?: string) =>
  request<Me>('POST', '/api/password', { password, currentPassword });

/** The URL of an avatar id, or null for none. */
export const avatarUrl = (avatar: string | null | undefined) => (avatar ? `/api/avatar/${avatar}` : null);

/** Uploads the user's photo, or another avatar (a channel's on the admin page) at `path`. */
export async function uploadAvatar<T = Me>(image: Blob, path = '/api/me/avatar'): Promise<T> {
  const form = new FormData();
  form.append('file', image, 'avatar');
  const res = await fetch(path, { method: 'POST', credentials: 'same-origin', body: form });
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data);
  return data as T;
}

export const removeAvatar = () => request<Me>('DELETE', '/api/me/avatar');

/** Centre-crops an image to a square of at most `size` px: WebP, or PNG where the browser can't encode WebP. */
export async function squareImage(file: Blob, size = 256): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const out = Math.min(size, side);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = out;
  canvas.getContext('2d')!.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, out, out);
  bitmap.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('encode failed'))), 'image/webp', 0.9),
  );
}

/** Signs this device out: drops the socket first, so it does not try to reconnect. */
export async function logout(): Promise<void> {
  disconnectSocket();
  await request<{ ok: true }>('POST', '/api/logout');
}

/**
 * Uploads one file to a conversation; onProgress gets 0..1, `signal` aborts it.
 * Resolves with the (not yet attached) record.
 */
export function upload(
  conversationId: number,
  file: File,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<Attachment> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.open('POST', `/api/upload/${conversationId}`);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => {
      let data: unknown = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data as Attachment);
      else reject(new ApiError(xhr.status, data));
    };
    xhr.onerror = () => reject(new ApiError(0, { error: 'network error' }));
    xhr.onabort = () => reject(new ApiError(0, { error: 'aborted' }));
    const form = new FormData();
    form.append('file', file, file.name);
    xhr.send(form);
  });
}

/* Socket.IO */

/** Socket events with an ack: the payload the client sends and the data the server acks with. */
export type Requests = {
  'users:list': { payload: void; data: PublicUser[] };
  'conv:list': { payload: void; data: Conversation[] };
  'conv:history': {
    payload: { conversationId: number; before?: number; around?: number; limit?: number };
    data: Message[];
  };
  'conv:pins': { payload: { conversationId: number }; data: Message[] };
  'conv:create-group': { payload: { name: string; memberIds: number[] }; data: Conversation };
  'conv:open-dm': { payload: { userId: number }; data: Conversation };
  'conv:add-members': { payload: { conversationId: number; userIds: number[] }; data: Conversation };
  'conv:leave': { payload: { conversationId: number }; data: null };
  'msg:send': {
    payload: { conversationId: number; body: string; replyToId?: number; attachmentIds?: string[] };
    data: Message;
  };
  'msg:edit': { payload: { messageId: number; body: string }; data: Message };
  'msg:delete': { payload: { messageId: number }; data: Message };
  'msg:pin': { payload: { messageId: number; pinned: boolean }; data: Message };
  'msg:react': { payload: { messageId: number; emoji: string }; data: Message };
  typing: { payload: { conversationId: number }; data: null };
  search: { payload: { q: string; conversationId?: number | null }; data: SearchHit[] };
};

/** Events the server pushes. */
export type ServerEvents = {
  'user:upsert': PublicUser;
  'conv:upsert': Conversation;
  'conv:removed': { conversationId: number };
  'users:removed': { userIds: number[] };
  'msg:new': Message;
  'msg:updated': Message;
  typing: { conversationId: number; userId: number };
};

type Ack<T> = { ok: true; data: T } | { ok: false; error: string };

/** The one shared socket; it carries the HttpOnly cookie and reconnects on its own after network drops. */
export const socket = io({ withCredentials: true, autoConnect: false });

let wanted = false;

// The server drops sockets on shutdown, logout or a reset handle (reason "io server disconnect"), and
// socket.io does not retry those. Try again: a signed-out device then gets connect_error "unauthorized".
socket.on('disconnect', (reason) => {
  if (reason === 'io server disconnect') {
    setTimeout(() => {
      if (wanted && !socket.connected) socket.connect();
    }, 1000);
  }
});

export function connectSocket(): void {
  wanted = true;
  if (!socket.connected) socket.connect();
}

export function disconnectSocket(): void {
  wanted = false;
  socket.disconnect();
}

/** Sends a request event; resolves with the ack data, rejects on `{ ok: false }` or after 10 s. */
export async function emit<E extends keyof Requests>(
  event: E,
  ...payload: Requests[E]['payload'] extends void ? [] : [Requests[E]['payload']]
): Promise<Requests[E]['data']> {
  const res = (await socket.timeout(10000).emitWithAck(event, ...payload)) as Ack<Requests[E]['data']>;
  if (!res.ok) throw new Error(res.error);
  return res.data;
}

export function on<E extends keyof ServerEvents>(event: E, handler: (data: ServerEvents[E]) => void): void {
  socket.on(event as string, handler as (data: unknown) => void);
}

export function off<E extends keyof ServerEvents>(event: E, handler: (data: ServerEvents[E]) => void): void {
  socket.off(event as string, handler as (data: unknown) => void);
}

/* Helpers */

/** Copies text with a hidden textarea: the async Clipboard API is missing on plain-HTTP LAN pages. */
export function copyText(text: string): boolean {
  const active = document.activeElement as HTMLElement | null;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '0';
  ta.style.left = '-9999px';
  ta.style.opacity = '0';
  ta.style.fontSize = '16px'; // no iOS zoom
  document.body.appendChild(ta);
  let ok = false;
  try {
    ta.select();
    ta.setSelectionRange(0, text.length); // iOS
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  active?.focus?.();
  return ok;
}

/** Mirror of the server's handle rule: fold (NFD, strip marks, đ→d, lowercase), keep [a-z0-9_.-], max 32. */
export function handleFromName(displayName: string): string {
  return displayName
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, '')
    .slice(0, 32);
}

export const HANDLE_RE = /^[a-z0-9_.-]{1,32}$/;
