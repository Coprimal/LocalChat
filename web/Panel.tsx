import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { avatarUrl, emit, off, on, socket, type Conversation, type Message, type PublicUser, type SearchHit } from './api.ts';
import { fold } from './Dialogs.tsx';
import { plainText } from './markdown.ts';
import { exitAnimated } from './motion.ts';
import { Avatar, conversationTitle } from './Sidebar.tsx';

export type PanelTab = 'pins' | 'search' | 'members';

const TABS: { tab: PanelTab; label: string }[] = [
  { tab: 'pins', label: 'Pins' },
  { tab: 'search', label: 'Search' },
  { tab: 'members', label: 'Members' },
];

// Mirrors of the server's FTS snippet markers (server/db.ts SNIP_START / SNIP_END).
const SNIP_START = '\u0002';
const SNIP_END = '\u0003';
const DEBOUNCE_MS = 250;

const stamp = (ms: number) =>
  new Date(ms).toLocaleString([], {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

const byName = (a: PublicUser, b: PublicUser) =>
  a.displayName.localeCompare(b.displayName) || a.handle.localeCompare(b.handle);

type Props = {
  tab: PanelTab;
  /** Bumped by Cmd/Ctrl+Shift+F: focuses the search field again. */
  searchFocus: number;
  conv: Conversation | undefined;
  meId: number;
  users: Map<number, PublicUser>;
  conversations: Conversation[];
  onTab: (tab: PanelTab) => void;
  onClose: () => void;
  onOpenMessage: (conversationId: number, messageId: number) => void;
  onOpenDm: (user: PublicUser) => Promise<void>;
};

/** Right-side drawer (full screen on mobile): pinned messages, search, members. Esc closes it. */
export function Panel({
  tab,
  searchFocus,
  conv,
  meId,
  users,
  conversations,
  onTab,
  onClose,
  onOpenMessage,
  onOpenDm,
}: Props) {
  const ref = useRef<HTMLElement>(null);
  // Also fades the panel out when it closes.
  const setRef = useCallback((el: HTMLElement | null) => {
    ref.current = el;
    const leave = exitAnimated(el);
    return () => {
      ref.current = null;
      leave?.();
    };
  }, []);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  // Esc closes the panel when the focus is in it or nowhere; the composer, menus and dialogs keep their own Esc.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return;
      if (document.querySelector('.modal-backdrop:not(.is-leaving)')) return;
      const t = e.target as Node | null;
      if (t === document.body || t === document.documentElement || ref.current?.contains(t)) closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <aside className="panel" aria-label="Details" ref={setRef}>
      <header className="panel-header">
        <button className="btn btn-icon panel-back" type="button" onClick={onClose} aria-label="Close panel">
          <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
            <path d="M12.5 4 6.5 10l6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </button>
        <div className="panel-tabs" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.tab}
              className={t.tab === tab ? 'panel-tab active' : 'panel-tab'}
              type="button"
              role="tab"
              aria-selected={t.tab === tab}
              onClick={() => onTab(t.tab)}
            >
              {t.label}
            </button>
          ))}
        </div>
        <button
          className="btn btn-icon panel-close"
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          title="Close (Esc)"
        >
          <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
            <path d="M5 5l10 10M15 5 5 15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
        </button>
      </header>

      <div className="panel-body" role="tabpanel">
        {tab === 'search' ? (
          <SearchTab
            focus={searchFocus}
            conv={conv}
            meId={meId}
            users={users}
            conversations={conversations}
            onOpenMessage={onOpenMessage}
          />
        ) : !conv ? (
          <p className="panel-empty hint">Select a conversation</p>
        ) : tab === 'pins' ? (
          <PinsTab key={conv.id} conv={conv} users={users} onOpenMessage={onOpenMessage} />
        ) : (
          <MembersTab conv={conv} meId={meId} users={users} onOpenDm={onOpenDm} />
        )}
      </div>
    </aside>
  );
}

/* Pins: newest pin first, kept live by msg:updated (pinned, unpinned, edited, deleted). */

function PinsTab({
  conv,
  users,
  onOpenMessage,
}: {
  conv: Conversation;
  users: Map<number, PublicUser>;
  onOpenMessage: Props['onOpenMessage'];
}) {
  const [pins, setPins] = useState<Message[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<Set<number>>(() => new Set());

  useEffect(() => {
    let live = true;
    const load = () => {
      setFailed(false);
      emit('conv:pins', { conversationId: conv.id })
        .then((list) => live && setPins(list))
        .catch(() => live && setFailed(true));
    };
    const onUpdated = (m: Message) => {
      if (m.conversationId !== conv.id) return;
      setPins((prev) => {
        if (!prev) return prev;
        const rest = prev.filter((x) => x.id !== m.id);
        if (m.pinnedAt == null || m.deletedAt != null) return rest.length === prev.length ? prev : rest;
        return [...rest, m].sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || b.id - a.id);
      });
    };
    load();
    socket.on('connect', load);
    on('msg:updated', onUpdated);
    return () => {
      live = false;
      socket.off('connect', load);
      off('msg:updated', onUpdated);
    };
  }, [conv.id]);

  function unpin(m: Message) {
    setBusy((prev) => new Set(prev).add(m.id));
    emit('msg:pin', { messageId: m.id, pinned: false })
      .then(() => setPins((prev) => prev && prev.filter((x) => x.id !== m.id)))
      .catch(() => {})
      .finally(() =>
        setBusy((prev) => {
          const next = new Set(prev);
          next.delete(m.id);
          return next;
        }),
      );
  }

  if (failed) return <p className="panel-empty error">Couldn't load pinned messages.</p>;
  if (!pins) return <PanelSpinner label="Loading pinned messages" />;
  if (pins.length === 0) return <p className="panel-empty hint">No pinned messages yet.</p>;
  return (
    <ul className="panel-list">
      {pins.map((m) => (
        <li className="panel-item" key={m.id}>
          <button className="panel-hit" type="button" onClick={() => onOpenMessage(m.conversationId, m.id)}>
            <HitHead user={users.get(m.userId)} time={m.createdAt} />
            <span className="panel-snippet">{plainText(m.body) || 'Attachment'}</span>
          </button>
          <button
            className="btn btn-ghost panel-item-action"
            type="button"
            disabled={busy.has(m.id)}
            onClick={() => unpin(m)}
          >
            Unpin
          </button>
        </li>
      ))}
    </ul>
  );
}

/* Search: debounced, this conversation or everywhere, hits grouped by conversation. */

type SearchState =
  { status: 'idle' } | { status: 'loading' } | { status: 'error' } | { status: 'done'; q: string; hits: SearchHit[] };

function SearchTab({
  focus,
  conv,
  meId,
  users,
  conversations,
  onOpenMessage,
}: {
  focus: number;
  conv: Conversation | undefined;
  meId: number;
  users: Map<number, PublicUser>;
  conversations: Conversation[];
  onOpenMessage: Props['onOpenMessage'];
}) {
  const [query, setQuery] = useState('');
  const [everywhere, setEverywhere] = useState(false);
  const [state, setState] = useState<SearchState>({ status: 'idle' });
  const inputRef = useRef<HTMLInputElement>(null);
  const seq = useRef(0);
  const scopeId = everywhere || !conv ? null : conv.id;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focus]);

  useEffect(() => {
    const q = query.trim();
    const n = ++seq.current;
    if (!q) {
      setState({ status: 'idle' });
      return;
    }
    setState((s) => (s.status === 'done' ? s : { status: 'loading' }));
    const timer = setTimeout(() => {
      setState({ status: 'loading' });
      emit('search', { q, conversationId: scopeId })
        .then((hits) => n === seq.current && setState({ status: 'done', q, hits }))
        .catch(() => n === seq.current && setState({ status: 'error' }));
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, scopeId]);

  const byConv = new Map(conversations.map((c) => [c.id, c]));
  const groups: { conv: Conversation; hits: SearchHit[] }[] = [];
  if (state.status === 'done') {
    const index = new Map<number, SearchHit[]>();
    for (const h of state.hits) {
      const c = byConv.get(h.conversationId);
      if (!c) continue;
      let list = index.get(c.id);
      if (!list) {
        list = [];
        index.set(c.id, list);
        groups.push({ conv: c, hits: list });
      }
      list.push(h);
    }
  }

  return (
    <div className="panel-search">
      <div className="panel-search-head">
        <input
          ref={inputRef}
          className="input"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search messages"
          aria-label="Search messages"
          autoComplete="off"
          spellCheck={false}
        />
        <div className="segmented" role="radiogroup" aria-label="Search scope">
          <button
            type="button"
            role="radio"
            aria-checked={!everywhere && conv != null}
            className={!everywhere && conv ? 'active' : ''}
            disabled={!conv}
            onClick={() => setEverywhere(false)}
          >
            This conversation
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={everywhere || !conv}
            className={everywhere || !conv ? 'active' : ''}
            onClick={() => setEverywhere(true)}
          >
            Everywhere
          </button>
        </div>
      </div>

      <div className="panel-search-results">
        {state.status === 'idle' ? (
          <p className="panel-empty hint">
            Search messages
            {scopeId != null && conv ? ` in ${conversationTitle(conv, meId, users)}` : ''}.
          </p>
        ) : state.status === 'loading' ? (
          <PanelSpinner label="Searching" />
        ) : state.status === 'error' ? (
          <p className="panel-empty error">Couldn't search. Check your connection.</p>
        ) : groups.length === 0 ? (
          <p className="panel-empty hint">No messages match "{state.q}".</p>
        ) : (
          groups.map((g) => (
            <section className="panel-group" key={g.conv.id}>
              <h3 className="panel-group-title">{conversationTitle(g.conv, meId, users)}</h3>
              <ul className="panel-list">
                {g.hits.map((h) => (
                  <li className="panel-item" key={h.id}>
                    <button className="panel-hit" type="button" onClick={() => onOpenMessage(h.conversationId, h.id)}>
                      <HitHead user={users.get(h.userId)} time={h.createdAt} />
                      <span className="panel-snippet">{highlight(h.body, h.snippet)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
      </div>
    </div>
  );
}

/* Members: the conversation's members (every user for a channel), "Message" opens a DM. */

function MembersTab({
  conv,
  meId,
  users,
  onOpenDm,
}: {
  conv: Conversation;
  meId: number;
  users: Map<number, PublicUser>;
  onOpenDm: Props['onOpenDm'];
}) {
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Joining doesn't push #general again, so its member list lags: every user is in the channel.
  const list = (
    conv.kind === 'channel' ? [...users.values()] : conv.memberIds.flatMap((id) => users.get(id) ?? [])
  ).sort((a, b) => Number(b.id === meId) - Number(a.id === meId) || byName(a, b));

  async function message(user: PublicUser) {
    setBusyId(user.id);
    setError(null);
    try {
      await onOpenDm(user);
    } catch {
      setError(`Couldn't open a conversation with ${user.displayName}.`);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <>
      {error && <p className="panel-empty error">{error}</p>}
      <ul className="panel-list">
        {list.map((u) => (
          <li className="panel-item panel-member" key={u.id}>
            <Avatar name={u.displayName} colorKey={u.handle} src={avatarUrl(u.avatar)} />
            <span className="pick-names">
              <span className="pick-name">
                {u.displayName}
                {u.id === meId && <span className="hint"> (you)</span>}
              </span>
              <span className="hint">@{u.handle}</span>
            </span>
            {u.id !== meId && (
              <button
                className="btn panel-item-action"
                type="button"
                disabled={busyId != null}
                onClick={() => void message(u)}
              >
                Message
              </button>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

/* Shared bits */

function HitHead({ user, time }: { user: PublicUser | undefined; time: number }) {
  return (
    <span className="panel-hit-head">
      <Avatar name={user?.displayName ?? '?'} colorKey={user?.handle ?? '?'} size="sm" src={avatarUrl(user?.avatar)} />
      <strong>{user?.displayName ?? 'Unknown'}</strong>
      <span className="hint">{stamp(time)}</span>
    </span>
  );
}

/** A cheap placeholder; its spinner fades in only after 150 ms (CSS delay). */
function PanelSpinner({ label }: { label: string }) {
  return (
    <div className="panel-loading" role="status" aria-label={label}>
      <span className="spinner" aria-hidden="true" />
    </div>
  );
}

/**
 * The server's snippet is cut from the folded body (lowercase, no diacritics) with the hits between
 * SNIP_START and SNIP_END. Map that fragment back onto the original body, so "duong" shows as "đường",
 * and return React text + <mark> nodes (never HTML). Falls back to the folded snippet if it can't be found.
 */
function highlight(body: string, snippet: string): ReactNode[] {
  // Fragment text without markers, and the marked ranges in it.
  let plain = '';
  const marks: [number, number][] = [];
  let start = -1;
  for (const ch of snippet) {
    if (ch === SNIP_START) start = plain.length;
    else if (ch === SNIP_END) {
      if (start >= 0) marks.push([start, plain.length]);
      start = -1;
    } else plain += ch;
  }

  // Fold the body one code point at a time, remembering where each folded code unit comes from.
  let folded = '';
  const from: number[] = [];
  let i = 0;
  for (const cp of body) {
    const f = fold(cp);
    for (let k = 0; k < f.length; k++) from.push(i);
    folded += f;
    i += cp.length;
  }
  // Where folded index k starts in the body (combining marks stay with the letter before them).
  const pos = (k: number) => (k < from.length ? from[k] : body.length);

  // FTS adds "…" where it cut the text.
  let lead = 0;
  let trail = plain.length;
  let at = folded.indexOf(plain);
  if (at < 0) {
    if (plain.startsWith('…')) lead = 1;
    if (plain.endsWith('…') && trail > lead) trail--;
    at = trail > lead ? folded.indexOf(plain.slice(lead, trail)) : -1;
  }
  if (at < 0) return renderMarks(plain, marks, (a, b) => plain.slice(a, b));

  const offset = at - lead;
  const orig = (a: number, b: number) => {
    // Clamp to the part that was found in the body (marks never cover the "…").
    const s = Math.max(a, lead);
    const e = Math.min(b, trail);
    if (e <= s) return plain.slice(a, b);
    const head = a < s ? plain.slice(a, s) : '';
    const tail = b > e ? plain.slice(e, b) : '';
    return head + body.slice(pos(s + offset), pos(e + offset)) + tail;
  };
  return renderMarks(plain, marks, orig);
}

function renderMarks(plain: string, marks: [number, number][], text: (a: number, b: number) => string): ReactNode[] {
  const out: ReactNode[] = [];
  let pos = 0;
  for (const [a, b] of marks) {
    if (a > pos) out.push(text(pos, a));
    out.push(<mark key={a}>{text(a, b)}</mark>);
    pos = b;
  }
  if (pos < plain.length) out.push(text(pos, plain.length));
  return out;
}
