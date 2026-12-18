import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import logoUrl from '../assets/logo_512.png';
import {
  ApiError,
  applyAppUpdate,
  avatarUrl,
  getAdminLink,
  getAppUpdate,
  getMe,
  logout,
  removeAvatar,
  setPassword,
  socket,
  squareImage,
  updateMe,
  uploadAvatar,
  type Conversation,
  type Me,
  type PublicUser,
} from './api.ts';
import { Modal } from './Dialogs.tsx';
import { plainText } from './markdown.ts';
import { exitAnimated } from './motion.ts';
import { canNotify } from './notify.ts';
import { QUICK_ACTIONS, setQuickActions, setTheme, THEMES, useQuickActions, useTheme } from './settings.ts';

/* Shared helpers (App.tsx and later the message list use them too) */

/** The avatar tones in styles.css (--avatar-1 to --avatar-8), each re-derived for dark mode. */
const AVATAR_TONES = 8;

/** A stable colour per user, from a hash of its handle (or any key). */
export function avatarColor(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
  return `var(--avatar-${(Math.abs(h) % AVATAR_TONES) + 1})`;
}

/** Up to two initials: first letters of the first two words. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return words
    .slice(0, 2)
    .map((w) => [...w][0])
    .join('')
    .toUpperCase();
}

/** The picture at `src` when set (an avatarUrl or a local preview), else coloured initials. */
export function Avatar({
  name,
  colorKey,
  size,
  src,
}: {
  name: string;
  colorKey: string;
  size?: 'sm' | 'lg';
  src?: string | null;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <span
      className={size ? `avatar avatar-${size}` : 'avatar'}
      style={{ '--avatar-bg': avatarColor(colorKey) } as CSSProperties}
      aria-hidden="true"
    >
      {src && src !== failed ? <img src={src} alt="" onError={() => setFailed(src)} /> : initials(name) || '?'}
    </span>
  );
}

/** The other member of a DM (undefined while users are still loading). */
export function dmPartner(conv: Conversation, meId: number, users: Map<number, PublicUser>): PublicUser | undefined {
  const otherId = conv.memberIds.find((id) => id !== meId);
  return otherId == null ? undefined : users.get(otherId);
}

/** DM → the other user's display name; group → name; channel → #name. */
export function conversationTitle(conv: Conversation, meId: number, users: Map<number, PublicUser>): string {
  if (conv.kind === 'channel') return `#${conv.name}`;
  if (conv.kind === 'dm') return dmPartner(conv, meId, users)?.displayName ?? 'Direct message';
  return conv.name;
}

function previewOf(conv: Conversation, meId: number): string {
  const last = conv.lastMessage;
  if (!last) return 'No messages yet';
  const text = last.deletedAt != null ? 'Message deleted' : plainText(last.body) || 'Attachment';
  return last.userId === meId ? `You: ${text}` : text;
}

function shortTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (now.getTime() - ms < 6 * 24 * 3600 * 1000) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

/** A failed /api/me or /api/password call as a form message; null when the session is gone. */
function messageOf(err: unknown): string | null {
  if (!(err instanceof ApiError)) return "Can't reach LocalChat. Check your connection.";
  if (err.status === 401) return err.body.error === 'wrong password' ? 'Wrong current password.' : null;
  if (err.status === 429) return `Too many attempts, try again in ${err.body.retryAfter ?? 30} s`;
  if (err.body.error === 'invalid name') return 'Enter a name of 1-64 characters.';
  if (err.body.error === 'invalid password') return 'Use at least 6 characters.';
  return 'Something went wrong. Please try again.';
}

function NameDialog({
  me,
  onDone,
  onClose,
  onSignedOut,
}: {
  me: Me;
  onDone: (me: Me) => void;
  onClose: () => void;
  onSignedOut: () => void;
}) {
  const [name, setName] = useState(me.displayName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const displayName = name.trim();
    if (!displayName) return setError('Enter your name.');
    setBusy(true);
    setError(null);
    try {
      onDone(await updateMe(displayName));
    } catch (err) {
      const message = messageOf(err);
      if (message === null) return onSignedOut();
      setError(message);
      setBusy(false);
    }
  }

  return (
    <Modal title="Change display name" onClose={onClose}>
      <form className="modal-form" onSubmit={submit} noValidate>
        <label className="field">
          <span className="label">Display name</span>
          <input
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={64}
            autoFocus
            aria-invalid={error != null}
          />
          {error ? (
            <p className="error" role="alert">
              {error}
            </p>
          ) : (
            <span className="hint">Your handle stays @{me.handle}.</span>
          )}
        </label>
        <div className="modal-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" type="submit" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}

function PhotoDialog({
  me,
  onDone,
  onClose,
  onSignedOut,
}: {
  me: Me;
  onDone: (me: Me) => void;
  onClose: () => void;
  onSignedOut: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<{ image: Blob; url: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (picked) return () => URL.revokeObjectURL(picked.url);
  }, [picked]);

  async function pick(file: File | undefined) {
    if (!file) return;
    setError(null);
    try {
      const image = await squareImage(file);
      setPicked({ image, url: URL.createObjectURL(image) });
    } catch {
      setError("Can't read this image. Pick a PNG, JPEG, GIF or WebP.");
    }
  }

  async function save(action: () => Promise<Me>) {
    setBusy(true);
    setError(null);
    try {
      onDone(await action());
    } catch (err) {
      const message = messageOf(err);
      if (message === null) return onSignedOut();
      setError(err instanceof ApiError && err.status === 413 ? 'This image is too large.' : message);
      setBusy(false);
    }
  }

  return (
    <Modal title="Profile photo" onClose={onClose}>
      <div className="modal-form">
        <div className="photo-edit">
          <Avatar name={me.displayName} colorKey={me.handle} size="lg" src={picked?.url ?? avatarUrl(me.avatar)} />
          <button className="btn" type="button" onClick={() => fileRef.current?.click()} autoFocus>
            Choose photo
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            hidden
            tabIndex={-1}
            onChange={(e) => {
              void pick(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          {me.avatar && !picked && (
            <button className="btn btn-danger" type="button" onClick={() => save(removeAvatar)} disabled={busy}>
              Remove
            </button>
          )}
        </div>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            type="button"
            onClick={() => picked && save(() => uploadAvatar(picked.image))}
            disabled={busy || !picked}
          >
            Save
          </button>
        </div>
      </div>
    </Modal>
  );
}

function PasswordDialog({
  me,
  onDone,
  onRefresh,
  onClose,
  onSignedOut,
}: {
  me: Me;
  onDone: (me: Me) => void;
  onRefresh: (me: Me) => void;
  onClose: () => void;
  onSignedOut: () => void;
}) {
  const [current, setCurrent] = useState('');
  const [password, setNew] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // hasPassword may be stale: another device of this user can set one meanwhile.
  useEffect(() => {
    getMe()
      .then((fresh) => {
        if (fresh.hasPassword !== me.hasPassword) onRefresh(fresh);
      })
      .catch(() => {});
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (me.hasPassword && !current) return setError('Enter your current password.');
    if (password.length < 6) return setError('Use at least 6 characters.');
    setBusy(true);
    setError(null);
    try {
      onDone(await setPassword(password, me.hasPassword ? current : undefined));
    } catch (err) {
      const message = messageOf(err);
      if (message === null) return onSignedOut();
      setError(message);
      setBusy(false);
    }
  }

  return (
    <Modal title={me.hasPassword ? 'Change password' : 'Set a password'} onClose={onClose}>
      <form className="modal-form" onSubmit={submit} noValidate>
        {me.hasPassword && (
          <label className="field">
            <span className="label">Current password</span>
            <input
              className="input"
              type="password"
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
              autoComplete="current-password"
              autoFocus
            />
          </label>
        )}
        <label className="field">
          <span className="label">New password (min 6)</span>
          <input
            className="input"
            type="password"
            value={password}
            onChange={(e) => setNew(e.target.value)}
            autoComplete="new-password"
            autoFocus={!me.hasPassword}
          />
          <span className="hint">Lets you sign in as @{me.handle} from other devices. LAN only: don't reuse a real password.</span>
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" type="submit" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Preferences of this browser: the theme, and which message actions sit in the hover toolbar. Changes apply at once. */
function SettingsDialog({ onClose }: { onClose: () => void }) {
  const quick = useQuickActions();
  const theme = useTheme();
  const toggle = (id: (typeof QUICK_ACTIONS)[number]['id']) =>
    setQuickActions(quick.includes(id) ? quick.filter((q) => q !== id) : [...quick, id]);
  return (
    <Modal title="Settings" onClose={onClose}>
      <p className="modal-text">Theme</p>
      <div className="segmented" role="radiogroup" aria-label="Theme">
        {THEMES.map((t) => (
          <button
            key={t.id}
            type="button"
            role="radio"
            aria-checked={theme === t.id}
            className={theme === t.id ? 'active' : ''}
            onClick={() => setTheme(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <p className="modal-text">Quick actions shown when you hover a message. The others stay in its "..." menu.</p>
      <ul className="pick-list">
        {QUICK_ACTIONS.map((a) => (
          <li key={a.id}>
            <label className="pick-row">
              <input type="checkbox" checked={quick.includes(a.id)} onChange={() => toggle(a.id)} />
              {a.label}
            </label>
          </li>
        ))}
      </ul>
      <div className="modal-actions">
        <button className="btn btn-primary" type="button" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  );
}

/* Current user menu */

type MenuDialog = 'name' | 'photo' | 'password' | 'logout' | 'settings' | null;

function UserMenu({
  me,
  onMeChange,
  onSignedOut,
}: {
  me: Me;
  onMeChange: (me: Me) => void;
  onSignedOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<MenuDialog>(null);
  const [leaving, setLeaving] = useState(false);
  // On the server machine only: a shortcut to the admin page (hidden until its address is known).
  const [adminLink, setAdminLink] = useState<string | null>(null);
  // Asked once, from a click (browsers refuse to ask otherwise); the item goes once answered.
  const [permission, setPermission] = useState(() => (canNotify ? Notification.permission : 'denied'));
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    getAdminLink()
      .then(setAdminLink)
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  function pick(next: MenuDialog) {
    setOpen(false);
    setDialog(next);
  }

  async function signOut() {
    setLeaving(true);
    try {
      await logout();
    } catch {
      // Already signed out or unreachable: show the join screen either way.
    }
    onSignedOut();
  }

  const close = () => setDialog(null);
  const done = (next: Me) => {
    onMeChange(next);
    setDialog(null);
  };

  return (
    <div className="user-menu" ref={rootRef}>
      <button
        className="user-menu-button"
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`${me.displayName} (@${me.handle})`}
      >
        <Avatar name={me.displayName} colorKey={me.handle} src={avatarUrl(me.avatar)} />
      </button>

      {open && (
        <div className="popover user-popover" role="menu" ref={exitAnimated}>
          <div className="user-popover-head">
            <Avatar name={me.displayName} colorKey={me.handle} src={avatarUrl(me.avatar)} />
            <div className="user-popover-names">
              <strong>{me.displayName}</strong>
              <span className="hint">@{me.handle}</span>
            </div>
          </div>
          <button className="menu-item" type="button" role="menuitem" onClick={() => pick('name')}>
            Change display name
          </button>
          <button className="menu-item" type="button" role="menuitem" onClick={() => pick('photo')}>
            Change photo
          </button>
          <button className="menu-item" type="button" role="menuitem" onClick={() => pick('password')}>
            {me.hasPassword ? 'Change password' : 'Set a password'}
          </button>
          {permission === 'default' && (
            <button
              className="menu-item"
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                Notification.requestPermission().then(setPermission, () => {});
              }}
            >
              Turn on notifications
            </button>
          )}
          {!isSecureContext && (
            // Plain HTTP blocks notifications: the setup guide moves this browser to HTTPS.
            <a className="menu-item" role="menuitem" href="/setup">
              Turn on notifications…
            </a>
          )}
          {adminLink && (
            // In a new tab, at localhost: the admin page opens only there (not at the network address of this page).
            <a
              className="menu-item"
              role="menuitem"
              href={adminLink}
              target="_blank"
              rel="noopener"
              onClick={() => setOpen(false)}
            >
              Open admin page
            </a>
          )}
          <button className="menu-item" type="button" role="menuitem" onClick={() => pick('settings')}>
            Settings
          </button>
          <button
            className="menu-item danger"
            type="button"
            role="menuitem"
            onClick={() => {
              if (!me.hasPassword) return pick('logout');
              setOpen(false);
              void signOut();
            }}
          >
            Log out
          </button>
        </div>
      )}

      {dialog === 'name' && <NameDialog me={me} onDone={done} onClose={close} onSignedOut={onSignedOut} />}
      {dialog === 'photo' && <PhotoDialog me={me} onDone={done} onClose={close} onSignedOut={onSignedOut} />}
      {dialog === 'password' && <PasswordDialog me={me} onDone={done} onRefresh={onMeChange} onClose={close} onSignedOut={onSignedOut} />}
      {dialog === 'settings' && <SettingsDialog onClose={close} />}
      {dialog === 'logout' && (
        <Modal title="Log out?" onClose={close}>
          <p className="modal-text">
            Without a password, only this browser can open this name again. Set a password to use it on other devices?
          </p>
          <div className="modal-actions">
            <button className="btn" type="button" onClick={close}>
              Cancel
            </button>
            <button className="btn btn-danger" type="button" onClick={signOut} disabled={leaving}>
              Log out anyway
            </button>
            <button className="btn btn-primary" type="button" onClick={() => setDialog('password')} autoFocus>
              Set password
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/* Sidebar */

export type NewKind = 'group' | 'dm';

type Props = {
  me: Me;
  users: Map<number, PublicUser>;
  conversations: Conversation[];
  loading: boolean;
  selectedId: number | null;
  onSelect: (id: number) => void;
  onMeChange: (me: Me) => void;
  onSignedOut: () => void;
  onNew?: (kind: NewKind) => void;
};

const SECTIONS: { kind: Conversation['kind']; title: string; empty: string; newKind?: NewKind; newLabel?: string }[] = [
  { kind: 'channel', title: 'Channels', empty: '' },
  { kind: 'group', title: 'Groups', empty: 'No groups yet', newKind: 'group', newLabel: 'New group' },
  { kind: 'dm', title: 'Direct messages', empty: 'No direct messages yet', newKind: 'dm', newLabel: 'New message' },
];

// Only the server's own machine may update the app, at localhost (the admin API refuses any other page).
const LOCAL_PAGE = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

/**
 * "Update" when the desktop app has downloaded a new version: it restarts the app for everyone, so it asks first.
 * Once the server answers with the new version, the page reloads to get its new web UI.
 */
export function UpdateButton({ className = '' }: { className?: string }) {
  const [update, setUpdate] = useState<{ current: string; available: string | null } | null>(null);
  const [asking, setAsking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!LOCAL_PAGE) return;
    const check = () => getAppUpdate().then(setUpdate, () => {});
    check();
    // The app downloads in the background: a new version can turn up while the page is open.
    const timer = setInterval(check, 10 * 60_000);
    socket.on('connect', check);
    return () => {
      clearInterval(timer);
      socket.off('connect', check);
    };
  }, []);

  useEffect(() => {
    if (!updating || !update) return;
    const from = update.current;
    const timer = setInterval(() => {
      getAppUpdate().then(
        (now) => {
          if (now.current !== from) location.reload();
          else if (!now.available) {
            // The app restarted the old version: the update failed (the tray's log says why).
            setUpdating(false);
            setUpdate(now);
            setError('The update failed. Try again from the LocalChat menu.');
          }
        },
        () => {}, // Down while it updates.
      );
    }, 2000);
    return () => clearInterval(timer);
  }, [updating]);

  if (!update?.available && !updating && !error) return null;

  async function apply() {
    setAsking(false);
    setUpdating(true);
    setError(null);
    try {
      await applyAppUpdate();
    } catch (err) {
      setUpdating(false);
      setError(err instanceof ApiError && err.status === 409 ? 'No update to apply any more.' : "Couldn't start the update.");
    }
  }

  return (
    <>
      {error ? (
        <span className={`update-app-error ${className}`} role="alert" title={error}>
          Update failed
        </span>
      ) : (
        <button
          className={`btn btn-primary update-app ${className}`}
          type="button"
          onClick={() => setAsking(true)}
          disabled={updating}
          title={update?.available ? `Update LocalChat to v${update.available}` : undefined}
        >
          {updating && <span className="spinner" aria-hidden="true" />}
          {updating ? 'Updating…' : 'Update'}
        </button>
      )}
      {asking && update?.available && (
        <Modal title={`Update to v${update.available}?`} onClose={() => setAsking(false)}>
          <p className="modal-text">
            LocalChat restarts to install v{update.available} (you have v{update.current}). Everyone is disconnected for
            a few seconds, then reconnects by itself.
          </p>
          <div className="modal-actions">
            <button className="btn" type="button" onClick={() => setAsking(false)}>
              Cancel
            </button>
            <button className="btn btn-primary" type="button" onClick={apply} autoFocus>
              Update now
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

export function Sidebar({ me, users, conversations, loading, selectedId, onSelect, onMeChange, onSignedOut, onNew }: Props) {
  return (
    <nav className="sidebar" aria-label="Conversations">
      <header className="sidebar-header">
        <img className="sidebar-logo" src={logoUrl} alt="" width={32} height={32} />
        <h1 className="sidebar-title">LocalChat</h1>
        <UpdateButton />
        <UserMenu me={me} onMeChange={onMeChange} onSignedOut={onSignedOut} />
      </header>

      <div className="sidebar-scroll">
        {SECTIONS.map((section) => {
          const items = conversations.filter((c) => c.kind === section.kind);
          return (
            <section className="sidebar-section" key={section.kind}>
              <div className="sidebar-section-head">
                <h2>{section.title}</h2>
                {section.newKind && (
                  <button
                    className="btn btn-icon section-add"
                    type="button"
                    onClick={() => onNew?.(section.newKind!)}
                    aria-label={section.newLabel}
                    title={section.newLabel}
                  >
                    +
                  </button>
                )}
              </div>
              {loading ? (
                <div className="conv-item-skeleton">
                  <span className="skeleton skeleton-avatar" />
                  <span className="skeleton skeleton-line medium" />
                </div>
              ) : items.length === 0 ? (
                section.empty && <p className="sidebar-empty hint">{section.empty}</p>
              ) : (
                <ul className="conv-list">
                  {items.map((conv) => (
                    <li key={conv.id}>
                      <ConversationItem
                        conv={conv}
                        me={me}
                        users={users}
                        selected={conv.id === selectedId}
                        onSelect={onSelect}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
      <footer className="sidebar-footer">LocalChat v{__APP_VERSION__}</footer>
    </nav>
  );
}

function ConversationItem({
  conv,
  me,
  users,
  selected,
  onSelect,
}: {
  conv: Conversation;
  me: Me;
  users: Map<number, PublicUser>;
  selected: boolean;
  onSelect: (id: number) => void;
}) {
  const partner = conv.kind === 'dm' ? dmPartner(conv, me.id, users) : undefined;
  const name = conv.kind === 'channel' ? conv.name : conversationTitle(conv, me.id, users);
  return (
    <button
      className={selected ? 'conv-item selected' : 'conv-item'}
      type="button"
      onClick={() => onSelect(conv.id)}
      aria-current={selected ? 'page' : undefined}
    >
      {conv.kind === 'channel' && conv.avatar ? (
        <Avatar name={conv.name} colorKey={`conv:${conv.id}`} src={avatarUrl(conv.avatar)} />
      ) : conv.kind === 'channel' ? (
        <span className="conv-icon" aria-hidden="true">
          #
        </span>
      ) : (
        <Avatar name={name} colorKey={partner?.handle ?? `conv:${conv.id}`} src={avatarUrl(partner?.avatar)} />
      )}
      <span className="conv-text">
        <span className="conv-top">
          <span className="conv-name">{name}</span>
          {conv.lastMessage && <time className="conv-time">{shortTime(conv.lastMessage.createdAt)}</time>}
        </span>
        <span className="conv-preview">{previewOf(conv, me.id)}</span>
      </span>
    </button>
  );
}
