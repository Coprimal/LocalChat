import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { avatarUrl, emit, type Conversation, type PublicUser } from './api.ts';
import { exitAnimated } from './motion.ts';
import { Avatar, conversationTitle } from './Sidebar.tsx';

/* Generic in-app modal: Esc and a backdrop click close it; the first field gets the focus on open. */

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Esc while an IME is composing cancels the composition, not the dialog.
      if (e.key === 'Escape' && !e.isComposing) closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Focus the first field (unless an autoFocus element already has it); give the focus back on close.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const el = ref.current;
    if (el && !el.contains(document.activeElement)) {
      el.querySelector<HTMLElement>('input, select, textarea, [type="submit"]')?.focus();
    }
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, []);

  return (
    <div className="modal-backdrop" ref={exitAnimated} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <h2 className="modal-title">{title}</h2>
        {children}
      </div>
    </div>
  );
}

/* Helpers */

/** Case- and diacritic-insensitive text (NFD, strip marks, đ→d, lowercase), as the server folds for search. */
export function fold(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function matches(user: PublicUser, query: string): boolean {
  const q = fold(query.trim().replace(/^@/, ''));
  return !q || fold(user.displayName).includes(q) || user.handle.includes(q);
}

const byName = (a: PublicUser, b: PublicUser) => a.displayName.localeCompare(b.displayName) || a.handle.localeCompare(b.handle);

/** Enter that only commits an IME composition (Vietnamese Telex, Safari's keyCode 229). */
const composing = (e: ReactKeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

/** Keeps a form from submitting on the Enter that commits an IME composition. */
function guardIme(e: ReactKeyboardEvent) {
  if (e.key === 'Enter' && composing(e)) e.preventDefault();
}

/** An ack error as a sentence for the dialog. */
function errorText(err: unknown, notFound: string): string {
  const code = err instanceof Error ? err.message : '';
  if (code === 'invalid name') return 'Enter a group name of 1-64 characters.';
  if (code === 'not found') return notFound;
  if (code === 'not a group' || code === 'cannot leave') return 'Only groups can do that.';
  if (code === 'unauthorized') return 'You are signed out. Reload the page.';
  if (/timed? ?out/i.test(code)) return "LocalChat didn't answer. Check your connection.";
  return 'Something went wrong. Please try again.';
}

function UserNames({ user }: { user: PublicUser }) {
  return (
    <span className="pick-names">
      <span className="pick-name">{user.displayName}</span>
      <span className="hint">@{user.handle}</span>
    </span>
  );
}

function Search({
  value,
  onChange,
  onKeyDown,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (e: ReactKeyboardEvent<HTMLInputElement>) => void;
  label: string;
}) {
  return (
    <input
      className="input"
      type="search"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={onKeyDown}
      placeholder="Search by name or @handle"
      aria-label={label}
      autoComplete="off"
      spellCheck={false}
    />
  );
}

/* Member multi-select: chips for the picked users, a search box and checkbox rows. */

function MemberPicker({
  candidates,
  picked,
  onChange,
  emptyText,
}: {
  candidates: PublicUser[];
  picked: number[];
  onChange: (ids: number[]) => void;
  emptyText: string;
}) {
  const [query, setQuery] = useState('');
  const shown = candidates.filter((u) => matches(u, query));
  const pickedUsers = picked.map((id) => candidates.find((u) => u.id === id)).filter((u) => u != null);

  const toggle = (id: number) => onChange(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);

  // Enter with a query adds the first match not picked yet (and clears the query); otherwise it submits.
  function onKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'Enter' || composing(e) || !query.trim()) return;
    const first = shown.find((u) => !picked.includes(u.id));
    if (!first) return;
    e.preventDefault();
    onChange([...picked, first.id]);
    setQuery('');
  }

  return (
    <div className="field">
      <span className="label">Members</span>
      {pickedUsers.length > 0 && (
        <ul className="chips" aria-label="Selected members">
          {pickedUsers.map((u) => (
            <li className="chip" key={u.id}>
              <Avatar name={u.displayName} colorKey={u.handle} size="sm" src={avatarUrl(u.avatar)} />
              <span className="chip-name">{u.displayName}</span>
              <button
                className="chip-remove"
                type="button"
                onClick={() => toggle(u.id)}
                aria-label={`Remove ${u.displayName}`}
                title="Remove"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <Search value={query} onChange={setQuery} onKeyDown={onKeyDown} label="Search people" />
      {candidates.length === 0 ? (
        <p className="hint pick-empty">{emptyText}</p>
      ) : shown.length === 0 ? (
        <p className="hint pick-empty">No one matches "{query.trim()}".</p>
      ) : (
        <ul className="pick-list">
          {shown.map((u) => (
            <li key={u.id}>
              <label className="pick-row">
                <input type="checkbox" checked={picked.includes(u.id)} onChange={() => toggle(u.id)} />
                <Avatar name={u.displayName} colorKey={u.handle} src={avatarUrl(u.avatar)} />
                <UserNames user={u} />
              </label>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* Dialogs */

type Common = {
  meId: number;
  users: Map<number, PublicUser>;
  onClose: () => void;
};

function NewGroupDialog({ meId, users, onClose, onOpen }: Common & { onOpen: (conv: Conversation) => void }) {
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const candidates = [...users.values()].filter((u) => u.id !== meId).sort(byName);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const groupName = name.trim();
    if (groupName.length < 1 || groupName.length > 64) return setError('Enter a group name of 1-64 characters.');
    setBusy(true);
    setError(null);
    try {
      onOpen(await emit('conv:create-group', { name: groupName, memberIds: picked }));
    } catch (err) {
      setError(errorText(err, 'Someone you picked is no longer here.'));
      setBusy(false);
    }
  }

  return (
    <Modal title="New group" onClose={onClose}>
      <form className="modal-form" onSubmit={submit} onKeyDown={guardIme} noValidate>
        <label className="field">
          <span className="label">Group name</span>
          <input
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={64}
            autoComplete="off"
            aria-invalid={error != null}
          />
        </label>
        <MemberPicker
          candidates={candidates}
          picked={picked}
          onChange={setPicked}
          emptyText="No one else has joined yet. You can add people later."
        />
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
            Create group
          </button>
        </div>
      </form>
    </Modal>
  );
}

function NewMessageDialog({
  meId,
  users,
  conversations,
  onClose,
  onOpen,
}: Common & { conversations: Conversation[]; onOpen: (conv: Conversation) => void }) {
  const [query, setQuery] = useState('');
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shown = [...users.values()].filter((u) => u.id !== meId && matches(u, query)).sort(byName);

  async function pick(user: PublicUser) {
    if (busyId != null) return;
    // An existing DM opens at once, without a round trip.
    const existing = conversations.find((c) => c.kind === 'dm' && c.memberIds.includes(user.id));
    if (existing) return onOpen(existing);
    setBusyId(user.id);
    setError(null);
    try {
      onOpen(await emit('conv:open-dm', { userId: user.id }));
    } catch (err) {
      setError(errorText(err, `${user.displayName} is no longer here.`));
      setBusyId(null);
    }
  }

  // Enter while searching opens the first match (highlighted).
  function onKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'Enter' || composing(e)) return;
    e.preventDefault();
    if (query.trim() && shown[0]) void pick(shown[0]);
  }

  return (
    <Modal title="New message" onClose={onClose}>
      <div className="modal-form">
        <div className="field">
          <Search value={query} onChange={setQuery} onKeyDown={onKeyDown} label="Search people" />
          {users.size <= 1 ? (
            <p className="hint pick-empty">No one else has joined yet.</p>
          ) : shown.length === 0 ? (
            <p className="hint pick-empty">No one matches "{query.trim()}".</p>
          ) : (
            <ul className="pick-list">
              {shown.map((u, i) => (
                <li key={u.id}>
                  <button
                    className={i === 0 && query.trim() ? 'pick-row active' : 'pick-row'}
                    type="button"
                    onClick={() => void pick(u)}
                    disabled={busyId != null}
                    aria-busy={busyId === u.id}
                  >
                    <Avatar name={u.displayName} colorKey={u.handle} src={avatarUrl(u.avatar)} />
                    <UserNames user={u} />
                    {busyId === u.id && <span className="spinner pick-spinner" aria-hidden="true" />}
                  </button>
                </li>
              ))}
            </ul>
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
        </div>
      </div>
    </Modal>
  );
}

function AddMembersDialog({
  meId,
  users,
  conv,
  onClose,
  onUpdated,
}: Common & { conv: Conversation; onUpdated: (conv: Conversation) => void }) {
  const [picked, setPicked] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const candidates = [...users.values()].filter((u) => !conv.memberIds.includes(u.id)).sort(byName);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (picked.length === 0) return setError('Pick at least one person.');
    setBusy(true);
    setError(null);
    try {
      onUpdated(await emit('conv:add-members', { conversationId: conv.id, userIds: picked }));
    } catch (err) {
      setError(errorText(err, 'This group no longer exists, or you left it.'));
      setBusy(false);
    }
  }

  return (
    <Modal title={`Add members to ${conversationTitle(conv, meId, users)}`} onClose={onClose}>
      <form className="modal-form" onSubmit={submit} onKeyDown={guardIme} noValidate>
        <MemberPicker
          candidates={candidates}
          picked={picked}
          onChange={setPicked}
          emptyText="Everyone is already in this group."
        />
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
            {picked.length > 1 ? `Add ${picked.length} people` : 'Add'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function LeaveGroupDialog({ meId, users, conv, onClose }: Common & { conv: Conversation }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = conversationTitle(conv, meId, users);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // The server then sends conv:removed: the conversation disappears and the selection falls back.
      await emit('conv:leave', { conversationId: conv.id });
      onClose();
    } catch (err) {
      setError(errorText(err, 'You already left this group.'));
      setBusy(false);
    }
  }

  return (
    <Modal title={`Leave ${title}?`} onClose={onClose}>
      <form className="modal-form" onSubmit={submit} noValidate>
        <p className="modal-text">You won't see its messages anymore. A member can add you back later.</p>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-danger" type="submit" disabled={busy} autoFocus>
            Leave group
          </button>
        </div>
      </form>
    </Modal>
  );
}

/* The one dialog App shows at a time */

export type DialogRequest =
  | { kind: 'group' }
  | { kind: 'dm' }
  | { kind: 'add-members'; conversationId: number }
  | { kind: 'leave'; conversationId: number };

export function ConversationDialog({
  request,
  meId,
  users,
  conversations,
  onClose,
  onOpen,
  onUpdated,
}: {
  request: DialogRequest;
  meId: number;
  users: Map<number, PublicUser>;
  conversations: Conversation[];
  onClose: () => void;
  /** A created or opened conversation: App adds it and selects it. */
  onOpen: (conv: Conversation) => void;
  /** A changed conversation (new members): App updates it. */
  onUpdated: (conv: Conversation) => void;
}) {
  const common = { meId, users, onClose };
  if (request.kind === 'group') return <NewGroupDialog {...common} onOpen={onOpen} />;
  if (request.kind === 'dm') return <NewMessageDialog {...common} conversations={conversations} onOpen={onOpen} />;
  // Left or removed meanwhile (e.g. from another device): nothing to show.
  const conv = conversations.find((c) => c.id === request.conversationId && c.kind === 'group');
  if (!conv) return null;
  if (request.kind === 'add-members') return <AddMembersDialog {...common} conv={conv} onUpdated={onUpdated} />;
  return <LeaveGroupDialog {...common} conv={conv} />;
}
