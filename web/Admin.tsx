import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { renderSVG } from 'uqr';
import logoUrl from '../assets/logo_512.png';
import type { AdminConversation, AdminUser } from '../server/db.ts';
import { ApiError, avatarUrl, request, squareImage, uploadAvatar, type Message } from './api.ts';
import { Modal } from './Dialogs.tsx';
import { Avatar, UpdateButton } from './Sidebar.tsx';

/* The admin page (/admin): opens only on the machine that runs the server (the API refuses other devices). */

type Overview = {
  version: string;
  node: string;
  startedAt: number;
  dataDir: string;
  maxUploadMB: number;
  urls: string[];
  https: { urls: string[]; fingerprint: string } | null;
  stats: { users: number; messages: number; channels: number; groups: number; dms: number; files: number };
  sizes: { database: number; files: number; avatars: number };
};
type Storage = {
  dataDir: string;
  baseDir: string;
  canMove: boolean;
  error: string | null;
  suggestions: { label: string; path: string }[];
};
type Folders = { path: string; parent: string | null; folders: string[] };

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'users', label: 'Users' },
  { id: 'channels', label: 'Channels' },
  { id: 'messages', label: 'Messages' },
  { id: 'storage', label: 'Storage' },
] as const;
type Tab = (typeof TABS)[number]['id'];

const tabOfHash = (): Tab => TABS.find((t) => `#${t.id}` === location.hash)?.id ?? 'overview';

const ERRORS: Record<string, string> = {
  'invalid name': 'Enter a name (channels: up to 32 characters, no "#").',
  taken: 'A channel already has this name.',
  'no password': 'This user has no password: reset the name instead.',
  'not found': 'It no longer exists. Reload the list.',
  'no users': 'Select at least one user.',
};
const messageOf = (err: unknown) =>
  err instanceof ApiError ? (ERRORS[err.message] ?? err.message) : 'Can’t reach LocalChat. Is the server running?';

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

const formatDate = (ms: number | null) =>
  ms == null ? '—' : new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** Loads `fetcher` on mount and on reload(); `data` stays while a reload runs. */
function useLoad<T>(fetcher: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    fetcher().then(
      (d) => live && setData(d),
      (err) => live && setError(messageOf(err)),
    );
    return () => {
      live = false;
    };
  }, [tick]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { data, error, reload, setData };
}

function Loading({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  return error ? (
    <div className="admin-state">
      <p className="error">{error}</p>
      <button className="btn" type="button" onClick={onRetry}>
        Try again
      </button>
    </div>
  ) : (
    <div className="admin-state">
      <div className="spinner" role="status" aria-label="Loading" />
    </div>
  );
}

/** A confirm or one-field dialog: `run` does the work; its error stays in the dialog. */
function ActionDialog({
  title,
  text,
  action,
  danger,
  field,
  onClose,
  run,
}: {
  title: string;
  text?: ReactNode;
  action: string;
  danger?: boolean;
  field?: { label: string; initial: string };
  onClose: () => void;
  run: (value: string) => Promise<unknown>;
}) {
  const [value, setValue] = useState(field?.initial ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await run(value);
      onClose();
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
    }
  }

  return (
    <Modal title={title} onClose={onClose}>
      <form className="modal-form" onSubmit={submit} noValidate>
        {text && <div className="modal-text">{text}</div>}
        {field && (
          <label className="field">
            <span className="label">{field.label}</span>
            <input className="input" value={value} onChange={(e) => setValue(e.target.value)} maxLength={64} />
          </label>
        )}
        {error && <p className="error">{error}</p>}
        <div className="modal-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className={danger ? 'btn btn-danger' : 'btn btn-primary'} type="submit" disabled={busy} autoFocus={!field}>
            {action}
          </button>
        </div>
      </form>
    </Modal>
  );
}

type DialogState = Parameters<typeof ActionDialog>[0] | null;

/* Overview */

function OverviewTab() {
  const { data, error, reload } = useLoad(() => request<Overview>('GET', '/api/admin/overview'));
  if (!data) return <Loading error={error} onRetry={reload} />;
  const { stats, sizes, https } = data;
  // For a phone: the setup guide at an http address whose host the certificate also names (where its HTTPS page lives);
  // no code when there is none.
  const hostOf = (u: string) => new URL(u).hostname;
  const phoneUrl = https && data.urls.find((u) => https.urls.some((h) => hostOf(h) === hostOf(u)));
  const tiles: [string, number][] = [
    ['Users', stats.users],
    ['Messages', stats.messages],
    ['Channels', stats.channels],
    ['Groups', stats.groups],
    ['Direct messages', stats.dms],
    ['Files', stats.files],
  ];
  return (
    <>
      <section className="admin-section">
        <div className="admin-tiles">
          {tiles.map(([label, n]) => (
            <div className="admin-tile" key={label}>
              <span className="admin-tile-value">{n.toLocaleString()}</span>
              <span className="admin-tile-label">{label}</span>
            </div>
          ))}
        </div>
      </section>
      <section className="admin-section">
        <h2>Server</h2>
        <dl className="admin-facts">
          <dt>Open on the network</dt>
          <dd>
            {data.urls.length
              ? data.urls.map((u) => (
                  <a key={u} href={u} className="admin-mono">
                    {u}
                  </a>
                ))
              : 'No network connection'}
          </dd>
          <dt>Running since</dt>
          <dd>{formatDate(data.startedAt)}</dd>
          <dt>Version</dt>
          <dd className="admin-version">
            LocalChat {data.version || '?'} · Node {data.node}
            <UpdateButton />
          </dd>
          <dt>Largest upload</dt>
          <dd>{data.maxUploadMB} MB</dd>
          <dt>Data folder</dt>
          <dd className="admin-mono">{data.dataDir}</dd>
          <dt>Disk use</dt>
          <dd>
            Database {formatBytes(sizes.database)} · Files {formatBytes(sizes.files)} · Photos {formatBytes(sizes.avatars)}
          </dd>
        </dl>
      </section>
      {https && (
        <section className="admin-section">
          <h2>HTTPS</h2>
          <dl className="admin-facts">
            <dt>Secure addresses</dt>
            <dd>
              {https.urls.length
                ? https.urls.map((u) => (
                    <a key={u} href={u} className="admin-mono">
                      {u}
                    </a>
                  ))
                : 'No network connection'}
            </dd>
            <dt>Certificate</dt>
            <dd>
              <a href="/localchat-ca.crt">Download the LocalChat CA</a>
            </dd>
            <dt>Fingerprint (SHA-256)</dt>
            <dd className="admin-mono">{https.fingerprint}</dd>
          </dl>
          {phoneUrl && (
            <div className="setup-qr">
              <img
                src={`data:image/svg+xml,${encodeURIComponent(renderSVG(`${phoneUrl}/setup`, { border: 2 }))}`}
                alt="QR code of the setup guide"
                width={160}
                height={160}
              />
              <p>
                Setting up a phone? Scan this code with its camera to open the setup guide. Check that the SHA-256
                fingerprint the phone shows for the certificate matches the one above (on Android, right after
                installing it; remove it if it differs).
              </p>
            </div>
          )}
        </section>
      )}
    </>
  );
}

/* Users */

/** Handles made by "Join anonymously" on the Join screen. */
const ANON_HANDLE = /^anon-\d{4}$/;

function UsersTab() {
  const { data, error, reload } = useLoad(() => request<AdminUser[]>('GET', '/api/admin/users'));
  const [dialog, setDialog] = useState<DialogState>(null);
  const [checked, setChecked] = useState<Set<number>>(() => new Set());
  if (!data) return <Loading error={error} onRetry={reload} />;

  const act = (opts: NonNullable<DialogState>) => setDialog({ ...opts, run: async (v) => (await opts.run(v), reload()) });
  // Only users still in the list count: a reload drops the removed ones.
  const selected = data.filter((u) => checked.has(u.id));
  const anonymous = data.filter((u) => ANON_HANDLE.test(u.handle));
  const allChecked = selected.length === data.length;

  function toggle(id: number) {
    setChecked((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function remove(users: AdminUser[], title: string) {
    const messages = users.reduce((n, u) => n + u.messages, 0);
    act({
      title,
      text: (
        <>
          {users.length === 1 ? (
            <>
              Deletes <strong>{users[0].displayName}</strong> (@{users[0].handle})
            </>
          ) : (
            <>
              Deletes <strong>{users.length} users</strong>
            </>
          )}{' '}
          for good, with their {messages.toLocaleString()} {messages === 1 ? 'message' : 'messages'}, reactions, files,
          direct messages and the groups only they are in. They are signed out everywhere. This can't be undone.
        </>
      ),
      action: users.length === 1 ? 'Remove' : `Remove ${users.length}`,
      danger: true,
      onClose: () => setDialog(null),
      run: async () => {
        await request('POST', '/api/admin/users/remove', { ids: users.map((u) => u.id) });
        setChecked(new Set());
      },
    });
  }

  return (
    <section className="admin-section">
      <h2>
        Users <span className="admin-count">{data.length}</span>
      </h2>
      {data.length === 0 ? (
        <p className="hint">Nobody has joined yet.</p>
      ) : (
        <>
          <div className="admin-bulk">
            <label className="admin-check">
              <input
                type="checkbox"
                checked={allChecked}
                ref={(el) => {
                  if (el) el.indeterminate = selected.length > 0 && !allChecked;
                }}
                onChange={() => setChecked(allChecked ? new Set() : new Set(data.map((u) => u.id)))}
              />
              {selected.length > 0 ? `${selected.length} selected` : 'Select all'}
            </label>
            <div className="admin-row-actions">
              {anonymous.length > 0 && (
                <button
                  className="btn"
                  type="button"
                  onClick={() => remove(anonymous, `Remove ${anonymous.length} anonymous ${anonymous.length === 1 ? 'user' : 'users'}`)}
                >
                  Remove anonymous ({anonymous.length})
                </button>
              )}
              <button
                className="btn btn-danger"
                type="button"
                disabled={selected.length === 0}
                onClick={() => remove(selected, `Remove ${selected.length} ${selected.length === 1 ? 'user' : 'users'}`)}
              >
                Remove selected{selected.length > 0 && ` (${selected.length})`}
              </button>
            </div>
          </div>
          <ul className="admin-list">
            {data.map((u) => (
              <li className="admin-row" key={u.id}>
                <input
                  className="admin-row-check"
                  type="checkbox"
                  checked={checked.has(u.id)}
                  onChange={() => toggle(u.id)}
                  aria-label={`Select ${u.displayName} (@${u.handle})`}
                />
                <Avatar name={u.displayName} colorKey={u.handle} src={avatarUrl(u.avatar)} />
                <div className="admin-row-main">
                  <div className="admin-row-title">
                    <strong>{u.displayName}</strong> <span className="admin-muted">@{u.handle}</span>
                    {u.freedAt != null ? (
                      <span className="admin-badge">Reset, free to claim</span>
                    ) : u.hasPassword ? (
                      <span className="admin-badge">Password</span>
                    ) : null}
                  </div>
                  <div className="admin-row-meta">
                    {u.messages.toLocaleString()} messages · {u.devices} {u.devices === 1 ? 'device' : 'devices'} · last
                    sign-in {formatDate(u.lastSignIn)} · joined {formatDate(u.createdAt)}
                  </div>
                </div>
                <div className="admin-row-actions">
                  <button
                    className="btn"
                    type="button"
                    onClick={() =>
                      act({
                        title: `Rename @${u.handle}`,
                        action: 'Save',
                        field: { label: 'Display name', initial: u.displayName },
                        onClose: () => setDialog(null),
                        run: (displayName) => request('PATCH', `/api/admin/users/${u.id}`, { displayName }),
                      })
                    }
                  >
                    Rename
                  </button>
                  {u.avatar && (
                    <button
                      className="btn"
                      type="button"
                      onClick={() =>
                        act({
                          title: 'Remove photo',
                          text: `Remove the profile photo of ${u.displayName}?`,
                          action: 'Remove',
                          danger: true,
                          onClose: () => setDialog(null),
                          run: () => request('DELETE', `/api/admin/users/${u.id}/avatar`),
                        })
                      }
                    >
                      Remove photo
                    </button>
                  )}
                  {u.hasPassword && u.devices > 0 && (
                    <button
                      className="btn"
                      type="button"
                      onClick={() =>
                        act({
                          title: 'Sign out everywhere',
                          text: `${u.displayName} is signed out on all ${u.devices} ${u.devices === 1 ? 'device' : 'devices'}, and signs in again with their password.`,
                          action: 'Sign out',
                          danger: true,
                          onClose: () => setDialog(null),
                          run: () => request('POST', `/api/admin/users/${u.id}/sign-out`),
                        })
                      }
                    >
                      Sign out
                    </button>
                  )}
                  {u.freedAt == null && (
                    <button
                      className="btn"
                      type="button"
                      onClick={() =>
                        act({
                          title: `Reset @${u.handle}`,
                          text: (
                            <>
                              Clears the password and signs <strong>{u.displayName}</strong> out everywhere. The next person
                              who joins as <strong>{u.handle}</strong> gets its conversations and history.
                            </>
                          ),
                          action: 'Reset',
                          danger: true,
                          onClose: () => setDialog(null),
                          run: () => request('POST', `/api/admin/users/${u.id}/reset`),
                        })
                      }
                    >
                      Reset
                    </button>
                  )}
                  <button className="btn btn-danger" type="button" onClick={() => remove([u], `Remove @${u.handle}`)}>
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {dialog && <ActionDialog {...dialog} />}
    </section>
  );
}

/* Channels */

function ChannelsTab() {
  const { data, error, reload } = useLoad(() => request<AdminConversation[]>('GET', '/api/admin/conversations'));
  const [dialog, setDialog] = useState<DialogState>(null);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  // The channel whose photo the file picker sets, and the one uploading.
  const photoFor = useRef<number | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState<number | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  if (!data) return <Loading error={error} onRetry={reload} />;

  const channels = data.filter((c) => c.kind === 'channel');
  const groups = data.filter((c) => c.kind === 'group');
  const act = (opts: NonNullable<DialogState>) => setDialog({ ...opts, run: async (v) => (await opts.run(v), reload()) });

  async function create(e: FormEvent) {
    e.preventDefault();
    setCreating(true);
    setCreateError(null);
    try {
      await request('POST', '/api/admin/channels', { name });
      setName('');
      reload();
    } catch (err) {
      setCreateError(messageOf(err));
    }
    setCreating(false);
  }

  function choosePhoto(id: number) {
    photoFor.current = id;
    fileRef.current?.click();
  }

  async function setPhoto(id: number, file: File) {
    setPhotoError(null);
    setUploading(id);
    let image: Blob | undefined;
    try {
      image = await squareImage(file);
    } catch {
      setPhotoError("Can't read this image. Pick a PNG, JPEG, GIF or WebP.");
    }
    if (image) {
      try {
        await uploadAvatar(image, `/api/admin/channels/${id}/avatar`);
        reload();
      } catch (err) {
        setPhotoError(err instanceof ApiError && err.status === 413 ? 'This image is too large.' : messageOf(err));
      }
    }
    setUploading(null);
  }

  const meta = (c: AdminConversation) =>
    `${c.members} ${c.members === 1 ? 'member' : 'members'} · ${c.messages.toLocaleString()} messages · created ${formatDate(c.createdAt)}`;

  return (
    <>
      <section className="admin-section">
        <h2>
          Channels <span className="admin-count">{channels.length}</span>
        </h2>
        <p className="hint">Everyone is in every channel, people who join later too.</p>
        <form className="admin-inline-form" onSubmit={create} noValidate>
          <input
            className="input"
            placeholder="new-channel"
            aria-label="New channel name"
            value={name}
            maxLength={32}
            onChange={(e) => setName(e.target.value)}
          />
          <button className="btn btn-primary" type="submit" disabled={creating || !name.trim()}>
            Create channel
          </button>
        </form>
        {createError && <p className="error">{createError}</p>}
        {photoError && <p className="error">{photoError}</p>}
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          hidden
          tabIndex={-1}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file && photoFor.current != null) void setPhoto(photoFor.current, file);
            e.target.value = '';
          }}
        />
        <ul className="admin-list">
          {channels.map((c) => (
            <li className="admin-row" key={c.id}>
              {c.avatar ? (
                <Avatar name={c.name} colorKey={`conv:${c.id}`} src={avatarUrl(c.avatar)} />
              ) : (
                <span className="admin-hash" aria-hidden="true">
                  #
                </span>
              )}
              <div className="admin-row-main">
                <div className="admin-row-title">
                  <strong>{c.name}</strong>
                </div>
                <div className="admin-row-meta">{meta(c)}</div>
              </div>
              <div className="admin-row-actions">
                <button className="btn" type="button" onClick={() => choosePhoto(c.id)} disabled={uploading === c.id}>
                  {uploading === c.id ? 'Uploading…' : c.avatar ? 'Change photo' : 'Set photo'}
                </button>
                {c.avatar && (
                  <button
                    className="btn"
                    type="button"
                    onClick={() =>
                      act({
                        title: 'Remove photo',
                        text: `Remove the photo of #${c.name}? The channel shows "#" again.`,
                        action: 'Remove',
                        danger: true,
                        onClose: () => setDialog(null),
                        run: () => request('DELETE', `/api/admin/channels/${c.id}/avatar`),
                      })
                    }
                  >
                    Remove photo
                  </button>
                )}
                {c.name !== 'general' && (
                  <>
                    <button
                      className="btn"
                      type="button"
                      onClick={() =>
                        act({
                          title: `Rename #${c.name}`,
                          action: 'Save',
                          field: { label: 'Channel name', initial: c.name },
                          onClose: () => setDialog(null),
                          run: (n) => request('PATCH', `/api/admin/channels/${c.id}`, { name: n }),
                        })
                      }
                    >
                      Rename
                    </button>
                    <button
                      className="btn"
                      type="button"
                      onClick={() =>
                        act({
                          title: `Delete #${c.name}`,
                          text: `Its ${c.messages.toLocaleString()} messages and files are deleted for everyone. This can't be undone.`,
                          action: 'Delete',
                          danger: true,
                          onClose: () => setDialog(null),
                          run: () => request('DELETE', `/api/admin/channels/${c.id}`),
                        })
                      }
                    >
                      Delete
                    </button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>
      <section className="admin-section">
        <h2>
          Groups <span className="admin-count">{groups.length}</span>
        </h2>
        {groups.length === 0 ? (
          <p className="hint">No groups yet.</p>
        ) : (
          <ul className="admin-list">
            {groups.map((c) => (
              <li className="admin-row" key={c.id}>
                <div className="admin-row-main">
                  <div className="admin-row-title">
                    <strong>{c.name}</strong>
                  </div>
                  <div className="admin-row-meta">{meta(c)}</div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      {dialog && <ActionDialog {...dialog} />}
    </>
  );
}

/* Messages */

function MessagesTab() {
  const convs = useLoad(() => request<AdminConversation[]>('GET', '/api/admin/conversations'));
  const users = useLoad(() => request<AdminUser[]>('GET', '/api/admin/users'));
  const [selected, setSelected] = useState<number | null>(null);
  // Newest first; `done` once the oldest page came back short.
  const [page, setPage] = useState<{ id: number; messages: Message[]; done: boolean; loading: boolean; error: string | null } | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);

  const convId = selected ?? convs.data?.[0]?.id ?? null;

  const load = useCallback((id: number, before?: number) => {
    setPage((p) => (p && p.id === id && before ? { ...p, loading: true, error: null } : { id, messages: [], done: false, loading: true, error: null }));
    request<Message[]>('GET', `/api/admin/conversations/${id}/messages${before ? `?before=${before}` : ''}`).then(
      (list) => {
        const newest = [...list].reverse();
        const done = list.length < 50;
        // A first page replaces (StrictMode loads it twice); an older page only follows the row it was asked after.
        setPage((p) =>
          !p || p.id !== id
            ? p
            : !before
              ? { ...p, messages: newest, done, loading: false }
              : p.messages.at(-1)?.id === before
                ? { ...p, messages: [...p.messages, ...newest], done, loading: false }
                : p,
        );
      },
      (err) => setPage((p) => (p && p.id === id ? { ...p, loading: false, error: messageOf(err) } : p)),
    );
  }, []);

  useEffect(() => {
    if (convId != null) load(convId);
  }, [convId, load]);

  if (!convs.data || !users.data) {
    return <Loading error={convs.error ?? users.error} onRetry={() => (convs.reload(), users.reload())} />;
  }
  if (convs.data.length === 0) return <p className="hint admin-section">No channels or groups.</p>;
  const byId = new Map(users.data.map((u) => [u.id, u]));
  const shown = page && page.id === convId ? page : null;

  return (
    <section className="admin-section">
      <div className="admin-inline-form">
        <select
          className="input admin-select"
          aria-label="Conversation"
          value={convId ?? ''}
          onChange={(e) => setSelected(Number(e.target.value))}
        >
          {convs.data.map((c) => (
            <option key={c.id} value={c.id}>
              {c.kind === 'channel' ? `#${c.name}` : `${c.name} (group)`}
            </option>
          ))}
        </select>
      </div>
      <p className="hint">Direct messages stay private and are not listed.</p>
      <ul className="admin-list">
        {shown?.messages.map((m) => {
          const u = byId.get(m.userId);
          return (
            <li className="admin-row admin-message" key={m.id}>
              <Avatar name={u?.displayName ?? '?'} colorKey={u?.handle ?? String(m.userId)} src={avatarUrl(u?.avatar)} size="sm" />
              <div className="admin-row-main">
                <div className="admin-row-title">
                  <strong>{u?.displayName ?? 'Unknown'}</strong>{' '}
                  <span className="admin-muted">{formatDate(m.createdAt)}</span>
                  {m.editedAt != null && m.deletedAt == null && <span className="admin-muted"> · edited</span>}
                </div>
                {m.deletedAt != null ? (
                  <p className="admin-body admin-muted">Message deleted</p>
                ) : (
                  <>
                    {m.body && <p className="admin-body">{m.body}</p>}
                    {m.attachments.length > 0 && (
                      <p className="admin-row-meta">
                        {m.attachments.map((a) => `${a.name} (${formatBytes(a.size)})`).join(', ')}
                      </p>
                    )}
                  </>
                )}
              </div>
              {m.deletedAt == null && (
                <div className="admin-row-actions">
                  <button
                    className="btn"
                    type="button"
                    onClick={() =>
                      setDialog({
                        title: 'Delete message',
                        text: 'The message is deleted for everyone, with its files.',
                        action: 'Delete',
                        danger: true,
                        onClose: () => setDialog(null),
                        run: async () => {
                          const updated = await request<{ ok: true }>('DELETE', `/api/admin/messages/${m.id}`);
                          setPage((p) =>
                            p && {
                              ...p,
                              messages: p.messages.map((x) =>
                                x.id === m.id ? { ...x, body: '', attachments: [], deletedAt: Date.now() } : x,
                              ),
                            },
                          );
                          return updated;
                        },
                      })
                    }
                  >
                    Delete
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {!shown || (shown.loading && shown.messages.length === 0) ? (
        <Loading error={null} onRetry={() => {}} />
      ) : shown.error ? (
        <Loading error={shown.error} onRetry={() => load(shown.id, shown.messages.at(-1)?.id)} />
      ) : shown.messages.length === 0 ? (
        <p className="hint">No messages yet.</p>
      ) : (
        !shown.done && (
          <div className="admin-state">
            <button className="btn" type="button" disabled={shown.loading} onClick={() => load(shown.id, shown.messages.at(-1)?.id)}>
              Load older
            </button>
          </div>
        )
      )}
      {dialog && <ActionDialog {...dialog} />}
    </section>
  );
}

/* Storage */

const sepOf = (path: string) => (path.includes('\\') && !path.includes('/') ? '\\' : '/');
const joinPath = (dir: string, name: string) => (dir.endsWith(sepOf(dir)) ? dir + name : dir + sepOf(dir) + name);

function StorageTab() {
  const { data, error, reload, setData } = useLoad(() => request<Storage>('GET', '/api/admin/storage'));
  const [browse, setBrowse] = useState<{ folders: Folders | null; error: string | null; loading: boolean }>({
    folders: null,
    error: null,
    loading: false,
  });
  const [target, setTarget] = useState('');
  const [confirming, setConfirming] = useState<{ path: string; mode: 'copy' | 'existing' } | null>(null);
  const [checking, setChecking] = useState(false);
  const [moving, setMoving] = useState<{ from: string; to: string } | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);

  const open = useCallback((path: string, setAsTarget = true) => {
    setBrowse((b) => ({ ...b, loading: true, error: null }));
    request<Folders>('GET', `/api/admin/folders?path=${encodeURIComponent(path)}`).then(
      (folders) => {
        setBrowse({ folders, error: null, loading: false });
        if (setAsTarget) setTarget(joinPath(folders.path, 'LocalChat'));
      },
      (err) => setBrowse((b) => ({ ...b, loading: false, error: messageOf(err) })),
    );
  }, []);

  // Start the picker in the first suggestion (home).
  const home = data?.suggestions[0]?.path;
  useEffect(() => {
    if (home) open(home, false);
  }, [home, open]);

  // While the server moves the data and restarts, ask until it answers with the new folder (or an error).
  useEffect(() => {
    if (!moving) return;
    let stopped = false;
    const started = Date.now();
    const poll = async () => {
      while (!stopped) {
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const s = await request<Storage>('GET', '/api/admin/storage');
          if (s.dataDir !== moving.from || s.error) {
            setData(s);
            setMoving(null);
            return;
          }
        } catch {}
        if (Date.now() - started > 10 * 60_000) {
          setMoving(null);
          setMoveError('The server has not come back. Check the terminal where LocalChat runs.');
          return;
        }
      }
    };
    void poll();
    return () => {
      stopped = true;
    };
  }, [moving, setData]);

  if (!data) return <Loading error={error} onRetry={reload} />;

  // Asks the server first whether the folder gets a copy or already holds data, so the dialog can say which.
  async function check(e: FormEvent) {
    e.preventDefault();
    setMoveError(null);
    setChecking(true);
    try {
      setConfirming(await request<{ path: string; mode: 'copy' | 'existing' }>('POST', '/api/admin/storage', { path: target.trim(), check: true }));
    } catch (err) {
      setMoveError(messageOf(err));
    }
    setChecking(false);
  }

  async function move(path: string) {
    const from = data!.dataDir;
    const res = await request<{ path: string }>('POST', '/api/admin/storage', { path });
    setMoving({ from, to: res.path });
  }

  return (
    <>
      <section className="admin-section">
        <h2>Data folder</h2>
        <p className="admin-mono admin-path">{data.dataDir}</p>
        {data.dataDir !== data.baseDir && (
          <p className="hint">
            Remembered in <span className="admin-mono">{data.baseDir}</span>. Start LocalChat with the same{' '}
            <code>--data</code> (or none) to keep using this folder.
          </p>
        )}
        {data.error && <p className="error">{data.error}</p>}
        {moving && (
          <div className="admin-notice" role="status">
            <div className="spinner" aria-hidden="true" />
            Moving the data to <span className="admin-mono">{moving.to}</span> and restarting. Everyone reconnects on
            their own.
          </div>
        )}
      </section>
      <section className="admin-section">
        <h2>Move the data</h2>
        <p className="hint">
          Pick a folder that iCloud Drive, Google Drive, Dropbox or OneDrive syncs, and they keep a copy in the cloud.
          The data is copied into it; the current folder is kept until you delete it.
        </p>
        {!data.canMove ? (
          <p className="error">Moving the data is not available on this server.</p>
        ) : (
          <>
            <div className="admin-chips">
              {data.suggestions.map((s) => (
                <button key={s.path} className="btn" type="button" onClick={() => open(s.path)}>
                  {s.label}
                </button>
              ))}
            </div>
            <div className="admin-picker">
              <div className="admin-picker-bar">
                <button
                  className="btn"
                  type="button"
                  disabled={!browse.folders?.parent}
                  onClick={() => browse.folders?.parent && open(browse.folders.parent)}
                >
                  Up
                </button>
                <span className="admin-mono admin-picker-path">{browse.folders?.path ?? ''}</span>
              </div>
              {browse.error ? (
                <p className="error admin-picker-empty">{browse.error}</p>
              ) : !browse.folders ? (
                <Loading error={null} onRetry={() => {}} />
              ) : browse.folders.folders.length === 0 ? (
                <p className="hint admin-picker-empty">No folders inside.</p>
              ) : (
                <ul className="admin-picker-list">
                  {browse.folders.folders.map((name) => (
                    <li key={name}>
                      <button type="button" onClick={() => open(joinPath(browse.folders!.path, name))}>
                        {name}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <form className="admin-inline-form" onSubmit={check} noValidate>
              <label className="field admin-grow">
                <span className="label">Move the data to</span>
                <input
                  className="input admin-mono"
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                  placeholder="/full/path/to/LocalChat"
                  spellCheck={false}
                />
              </label>
              <button className="btn btn-primary" type="submit" disabled={!target.trim() || moving != null || checking}>
                Move…
              </button>
            </form>
            <p className="hint">
              A new or empty folder gets a copy of the data. A folder that already holds LocalChat data is used as it
              is.
            </p>
            {moveError && <p className="error">{moveError}</p>}
          </>
        )}
      </section>
      {confirming && (
        <ActionDialog
          title="Move the data"
          text={
            <>
              {confirming.mode === 'existing' ? (
                <p>
                  <span className="admin-mono">{confirming.path}</span> already holds LocalChat data, maybe older than
                  the current one. LocalChat switches to it <strong>as it is</strong>: nothing is copied, and the
                  current data stays in <span className="admin-mono">{data.dataDir}</span>.
                </p>
              ) : (
                <p>
                  The data is copied to <span className="admin-mono">{confirming.path}</span>, and the copy in{' '}
                  <span className="admin-mono">{data.dataDir}</span> is kept.
                </p>
              )}
              <p>LocalChat stops for a moment and starts again there. Everyone reconnects on their own.</p>
              <p>
                With a synced folder: run only one LocalChat on it at a time, and keep the folder downloaded on this
                Mac (&ldquo;Keep Downloaded&rdquo; in iCloud Drive, &ldquo;Available offline&rdquo; in Google Drive).
              </p>
            </>
          }
          action={confirming.mode === 'existing' ? 'Switch' : 'Move'}
          danger={confirming.mode === 'existing'}
          onClose={() => setConfirming(null)}
          run={() => move(confirming.path)}
        />
      )}
    </>
  );
}

/* Page */

export default function Admin() {
  const [tab, setTab] = useState<Tab>(tabOfHash);
  // Probe once: other devices get 403 and a short explanation instead of the tabs.
  const [access, setAccess] = useState<'checking' | 'ok' | 'denied' | 'error'>('checking');

  useEffect(() => {
    document.title = 'LocalChat admin';
    request('GET', '/api/admin/overview').then(
      () => setAccess('ok'),
      (err) => setAccess(err instanceof ApiError && err.status === 403 ? 'denied' : 'error'),
    );
    const onHash = () => setTab(tabOfHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  if (access !== 'ok') {
    return (
      <main className="splash">
        <img className="splash-logo" src={logoUrl} alt="" width={96} height={96} />
        <h1>LocalChat admin</h1>
        {access === 'checking' ? (
          <div className="spinner" role="status" aria-label="Loading" />
        ) : access === 'denied' ? (
          <p className="admin-denied">
            The admin page opens only on the computer that runs LocalChat, at <code>http://localhost/admin</code> (add
            the HTTP port if the server printed one).
          </p>
        ) : (
          <>
            <p className="error">Can&rsquo;t reach LocalChat. Is the server still running?</p>
            <button className="btn" type="button" onClick={() => location.reload()}>
              Try again
            </button>
          </>
        )}
      </main>
    );
  }

  return (
    <div className="admin">
      <header className="admin-header">
        <div className="admin-brand">
          <img src={logoUrl} alt="" width={28} height={28} />
          <span>LocalChat admin</span>
        </div>
        <nav className="admin-tabs" aria-label="Sections">
          {TABS.map((t) => (
            <a
              key={t.id}
              href={`#${t.id}`}
              className="admin-tab"
              aria-current={t.id === tab ? 'page' : undefined}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </a>
          ))}
        </nav>
        <a className="btn btn-ghost admin-open" href="/">
          Open chat
        </a>
      </header>
      <main className="admin-main">
        {tab === 'overview' && <OverviewTab />}
        {tab === 'users' && <UsersTab />}
        {tab === 'channels' && <ChannelsTab />}
        {tab === 'messages' && <MessagesTab />}
        {tab === 'storage' && <StorageTab />}
      </main>
    </div>
  );
}
