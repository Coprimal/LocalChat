import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type TouchEvent,
} from 'react';
import { avatarUrl, copyText, emit, type Me, type Message, type PublicUser } from './api.ts';
import type { History } from './App.tsx';
import { EmojiPopover } from './Composer.tsx';
import { Modal } from './Dialogs.tsx';
import { plainText, renderMarkdown } from './markdown.ts';
import { exitAnimated } from './motion.ts';
import { previewKind } from './preview.ts';
import { useQuickActions, type QuickAction } from './settings.ts';
import { DocPreview } from './DocPreview.tsx';
import { Avatar } from './Sidebar.tsx';

/** A message to scroll to and highlight; a new nonce scrolls again to the same message. */
export type JumpTarget = { conversationId: number; messageId: number; nonce: number };

type Props = {
  history: History;
  me: Me;
  users: Map<number, PublicUser>;
  handles: Set<string>;
  target: JumpTarget | null;
  /** Loads the page before `beforeId` into the cache. */
  onLoadOlder: (beforeId: number) => Promise<void>;
  /** Scrolls to a message, loading the window around it when it is not in the cache. */
  onJump: (messageId: number) => Promise<void>;
  /** Drops an `around` window and shows the latest page again. */
  onLatest: () => void;
  onReply: (m: Message) => void;
  onEdit: (m: Message) => void;
};

const QUICK_EMOJI = ['👍', '❤️', '😂', '😮', '😢', '🎉'];
const GROUP_MS = 5 * 60 * 1000;
const LONG_PRESS_MS = 500;
const BOTTOM_SLACK = 48;
const TOP_LOAD_PX = 400;
// Same list as the server's INLINE_MIME: only these are served inline.
const INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

type AttachmentInfo = Message['attachments'][number];

/** A popup that opens upwards opens downwards instead when the top of the list would cut it off. */
function flipIfClipped(el: HTMLElement | null) {
  const list = el?.closest('.msg-list');
  if (el && list && el.getBoundingClientRect().top < list.getBoundingClientRect().top) el.classList.add('flip-down');
}

const fileUrl = (a: AttachmentInfo) => `/files/${encodeURIComponent(a.id)}/${encodeURIComponent(a.name)}`;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const timeOf = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fullTime = (ms: number) => new Date(ms).toLocaleString();
const dayKey = (ms: number) => new Date(ms).toDateString();

function dayLabel(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    ...(d.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
  });
}

export function MessageList({ history, me, users, handles, target, onLoadOlder, onJump, onLatest, onReply, onEdit }: Props) {
  const { messages, hasMore, hasNewer } = history;
  // Messages newer than the first ones shown arrived while the list was open: they animate in.
  const liveAfter = useRef<number | null>(null);
  if (liveAfter.current == null && messages.length > 0) liveAfter.current = messages[messages.length - 1].id;
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  // Was the list scrolled to the bottom before the last change? Updated on scroll only.
  const stick = useRef(true);
  // Scroll state at the last scroll/resize/render: a prepend keeps the view where it was.
  const snap = useRef({ top: 0, height: 0 });
  const prev = useRef<{ first: number; last: number } | null>(null);
  const handledNonce = useRef(0);
  const loadingRef = useRef(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [unseen, setUnseen] = useState(0);
  const [flashId, setFlashId] = useState<number | null>(null);
  const [activeId, setActiveId] = useState<number | null>(null);
  const [pickerId, setPickerId] = useState<number | null>(null);
  // The "..." menu of one message: the actions not in its toolbar, then edit, delete.
  const [menuId, setMenuId] = useState<number | null>(null);
  const quick = useQuickActions();
  const [toast, setToast] = useState<{ text: string; key: number } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Message | null>(null);
  const [viewing, setViewing] = useState<AttachmentInfo | null>(null);
  // The full emoji picker for "more reactions", next to the button that opened it.
  const [morePick, setMorePick] = useState<{ m: Message; anchor: DOMRect; button: HTMLElement } | null>(null);
  const press = useRef<{ timer: number; fired: boolean } | null>(null);
  const hasNewerRef = useRef(hasNewer);
  hasNewerRef.current = hasNewer;

  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);

  function showToast(text: string) {
    setToast({ text, key: Date.now() });
  }

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 1600);
    return () => window.clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    if (flashId == null) return;
    const t = window.setTimeout(() => setFlashId(null), 2000);
    return () => window.clearTimeout(t);
  }, [flashId]);

  function takeSnap() {
    const el = scrollRef.current;
    if (el) snap.current = { top: el.scrollTop, height: el.scrollHeight };
  }

  function scrollToBottom() {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stick.current = true;
    setUnseen(0);
  }

  // Every scroll decision in one place, before paint: jump target, first render, prepend, append.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const first = messages[0]?.id ?? 0;
    const last = messages.at(-1)?.id ?? 0;
    const before = prev.current;

    if (target && target.nonce !== handledNonce.current && byId.has(target.messageId)) {
      handledNonce.current = target.nonce;
      el.querySelector(`[data-mid="${target.messageId}"]`)?.scrollIntoView({ block: 'center' });
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SLACK;
      setFlashId(target.messageId);
    } else if (!before) {
      el.scrollTop = el.scrollHeight;
    } else if (first < before.first && byId.has(before.first)) {
      el.scrollTop = snap.current.top + (el.scrollHeight - snap.current.height);
    } else if (last > before.last) {
      const added = messages.filter((m) => m.id > before.last);
      if (stick.current || added.some((m) => m.userId === me.id)) scrollToBottom();
      else setUnseen((n) => n + added.filter((m) => m.userId !== me.id).length);
    }
    prev.current = { first, last };
    takeSnap();
  }, [messages, target, byId, me.id]);

  // Images, edits, reactions and the composer growing change sizes: stay at the bottom when we were.
  useEffect(() => {
    const el = scrollRef.current;
    const inner = innerRef.current;
    if (!el || !inner) return;
    const ro = new ResizeObserver(() => {
      if (stick.current && !hasNewerRef.current) el.scrollTop = el.scrollHeight;
      takeSnap();
    });
    ro.observe(el);
    ro.observe(inner);
    return () => ro.disconnect();
  }, []);

  function loadOlder() {
    const oldest = messages[0]?.id;
    if (!hasMore || loadingRef.current || oldest == null) return;
    loadingRef.current = true;
    setLoadingOlder(true);
    onLoadOlder(oldest)
      .catch(() => showToast("Couldn't load older messages"))
      .finally(() => {
        loadingRef.current = false;
        setLoadingOlder(false);
      });
  }

  // A short first page that doesn't fill the view: load more, as scrolling up can't.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && hasMore && el.scrollHeight <= el.clientHeight) loadOlder();
  }, [messages, hasMore]);

  // An open toolbar (long-press), reaction picker or "..." menu closes on any press outside them
  // (the full emoji picker, portaled to <body>, counts as inside).
  useEffect(() => {
    if (activeId == null && pickerId == null && menuId == null) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Element && e.target.closest('.msg-actions, .msg-react-picker, .emoji-popover'))) closeMenus();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [activeId, pickerId, menuId]);

  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SLACK;
    if (stick.current && unseen > 0) setUnseen(0);
    takeSnap();
    if (el.scrollTop < TOP_LOAD_PX) loadOlder();
  }

  function act(promise: Promise<unknown>) {
    promise.catch((err: unknown) => showToast(err instanceof Error ? `Failed: ${err.message}` : 'Failed'));
  }

  function closeMenus() {
    setActiveId(null);
    setPickerId(null);
    setMenuId(null);
  }

  const actions: RowActions = {
    react(m, emoji) {
      closeMenus();
      act(emit('msg:react', { messageId: m.id, emoji }));
    },
    togglePicker(m) {
      setMenuId(null);
      setPickerId((id) => (id === m.id ? null : m.id));
    },
    toggleMenu(m) {
      setPickerId(null);
      setMenuId((id) => (id === m.id ? null : m.id));
    },
    more(m, button) {
      // The quick picker stays open, so its "+" closes the full picker again.
      setMorePick((cur) => (cur?.m.id === m.id ? null : { m, anchor: button.getBoundingClientRect(), button }));
    },
    reply(m) {
      closeMenus();
      onReply(m);
    },
    copy(m) {
      closeMenus();
      showToast(copyText(m.body) ? 'Copied' : "Couldn't copy");
    },
    pin(m) {
      closeMenus();
      act(emit('msg:pin', { messageId: m.id, pinned: m.pinnedAt == null }));
    },
    edit(m) {
      closeMenus();
      onEdit(m);
    },
    remove(m) {
      closeMenus();
      setConfirmDelete(m);
    },
    jump(id) {
      onJump(id).catch(() => showToast("Couldn't load that message"));
    },
    view(a) {
      closeMenus();
      setViewing(a);
    },
  };

  /* Long-press on touch opens the toolbar of that message. */

  function cancelPress() {
    if (press.current) window.clearTimeout(press.current.timer);
  }

  function onTouchStart(e: TouchEvent) {
    // A new touch starts over: a long-press without a trailing click must not swallow this tap's click.
    cancelPress();
    press.current = null;
    const t = e.target as HTMLElement;
    if (t.closest('.msg-actions, .reactions, a, button')) return;
    const row = t.closest<HTMLElement>('[data-mid]');
    if (!row || row.classList.contains('msg-is-deleted')) return;
    const id = Number(row.dataset.mid);
    const state = { fired: false, timer: 0 };
    state.timer = window.setTimeout(() => {
      state.fired = true;
      setPickerId(null);
      setActiveId(id);
    }, LONG_PRESS_MS);
    press.current = state;
  }

  function onClickCapture(e: MouseEvent) {
    // The click that ends a long-press must not also follow a link or close the toolbar.
    if (press.current?.fired) {
      press.current = null;
      e.preventDefault();
      e.stopPropagation();
    }
  }

  /* Rows: date separators, author groups. */

  const rows: ReactNode[] = [];
  // Does `m` start a new author group after `prevMsg` (new day, other author, long pause)?
  const startsGroup = (m: Message, prevMsg: Message | undefined) =>
    !prevMsg || dayKey(prevMsg.createdAt) !== dayKey(m.createdAt) || prevMsg.userId !== m.userId || m.createdAt - prevMsg.createdAt > GROUP_MS;
  messages.forEach((m, i) => {
    const prevMsg = messages[i - 1];
    const next = messages[i + 1];
    if (!prevMsg || dayKey(prevMsg.createdAt) !== dayKey(m.createdAt)) {
      rows.push(
        <div className="date-sep" key={`d${m.id}`} role="separator">
          <span>{dayLabel(m.createdAt)}</span>
        </div>,
      );
    }
    rows.push(
      <Row
        key={m.id}
        m={m}
        first={startsGroup(m, prevMsg)}
        last={!next || startsGroup(next, m)}
        me={me}
        users={users}
        handles={handles}
        original={m.reply ? byId.get(m.reply.id) : undefined}
        active={activeId === m.id}
        picker={pickerId === m.id}
        menu={menuId === m.id}
        flash={flashId === m.id}
        enter={liveAfter.current != null && m.id > liveAfter.current}
        quick={quick}
        actions={actions}
      />,
    );
  });

  return (
    <>
      <div
        className="msg-list"
        ref={scrollRef}
        onScroll={onScroll}
        onTouchStart={onTouchStart}
        onTouchMove={cancelPress}
        onTouchEnd={cancelPress}
        onTouchCancel={cancelPress}
        onClickCapture={onClickCapture}
        onContextMenu={(e) => {
          if (press.current?.fired) e.preventDefault();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && (activeId != null || pickerId != null || menuId != null)) closeMenus();
        }}
      >
        <div className="msg-list-inner" ref={innerRef}>
          {hasMore ? (
            <div className="msg-loader" aria-hidden={!loadingOlder}>
              {loadingOlder && <span className="spinner" />}
            </div>
          ) : (
            <p className="msg-start hint">This is the beginning of the conversation.</p>
          )}
          {messages.length === 0 ? <div className="pane-empty hint">No messages yet. Say hi!</div> : rows}
        </div>
      </div>

      {hasNewer ? (
        <button className="list-pill" type="button" onClick={onLatest}>
          Jump to latest ↓
        </button>
      ) : (
        unseen > 0 && (
          <button className="list-pill" type="button" onClick={scrollToBottom}>
            New messages ↓
          </button>
        )
      )}

      {toast && (
        <div className="toast" role="status" key={toast.key} ref={exitAnimated}>
          {toast.text}
        </div>
      )}

      {morePick && (
        <EmojiPopover
          anchor={morePick.anchor}
          toggle={{ current: morePick.button }}
          onPick={(emoji) => {
            setMorePick(null);
            actions.react(morePick.m, emoji);
          }}
          onClose={() => setMorePick(null)}
        />
      )}

      {viewing && <FileViewer a={viewing} onClose={() => setViewing(null)} />}

      {confirmDelete && (
        <Modal title="Delete message?" onClose={() => setConfirmDelete(null)}>
          <form
            className="modal-form"
            onSubmit={(e) => {
              e.preventDefault();
              const m = confirmDelete;
              setConfirmDelete(null);
              act(emit('msg:delete', { messageId: m.id }));
            }}
          >
            <p className="modal-text">This message will be deleted for everyone. This can't be undone.</p>
            <div className="modal-actions">
              <button className="btn" type="button" onClick={() => setConfirmDelete(null)}>
                Cancel
              </button>
              <button className="btn btn-danger" type="submit">
                Delete
              </button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}

type RowActions = {
  react: (m: Message, emoji: string) => void;
  togglePicker: (m: Message) => void;
  toggleMenu: (m: Message) => void;
  more: (m: Message, button: HTMLElement) => void;
  reply: (m: Message) => void;
  copy: (m: Message) => void;
  pin: (m: Message) => void;
  edit: (m: Message) => void;
  remove: (m: Message) => void;
  jump: (messageId: number) => void;
  view: (a: AttachmentInfo) => void;
};

type RowProps = {
  m: Message;
  first: boolean;
  /** Last message of its author group: the bubble's corner on the author's side stays round. */
  last: boolean;
  me: Me;
  users: Map<number, PublicUser>;
  handles: Set<string>;
  /** The replied-to message when it is in the cache (fresher than the snippet). */
  original: Message | undefined;
  active: boolean;
  picker: boolean;
  /** The "..." menu is open. */
  menu: boolean;
  flash: boolean;
  /** Arrived while the list was open (styles.css: .msg-enter). */
  enter: boolean;
  /** The actions shown in the toolbar (Settings); the others are in its "..." menu. */
  quick: QuickAction[];
  actions: RowActions;
};

const nameOf = (users: Map<number, PublicUser>, id: number | null) =>
  (id != null && users.get(id)?.displayName) || 'Unknown';

function Row({ m, first, last, me, users, handles, original, active, picker, menu, flash, enter, quick, actions }: RowProps) {
  const deleted = m.deletedAt != null;
  const mine = m.userId === me.id;
  const author = users.get(m.userId);
  const name = author?.displayName ?? 'Unknown';
  // Code blocks wrap by default; the toolbar's Unwrap lines makes them scroll sideways in this message only.
  const [wrap, setWrap] = useState(true);

  const html = useMemo(() => {
    if (deleted) return '';
    const out = renderMarkdown(m.body, { handles, me: me.handle });
    if (m.editedAt == null) return out;
    // "(edited)" sits at the end of the last paragraph when there is one.
    const mark = '<span class="msg-edited">(edited)</span>';
    return /<\/p>\n?$/.test(out) ? out.replace(/<\/p>\n?$/, ` ${mark}</p>\n`) : `${out}${mark}`;
  }, [deleted, m.body, m.editedAt, handles, me.handle]);

  const className = [
    'msg',
    first && 'msg-first',
    last && 'msg-last',
    mine && 'msg-mine',
    deleted && 'msg-is-deleted',
    (active || picker || menu) && 'msg-active',
    flash && 'msg-flash',
    enter && 'msg-enter',
    wrap && 'msg-wrap',
  ]
    .filter(Boolean)
    .join(' ');

  const reply = m.reply;
  const replyDeleted = original ? original.deletedAt != null : reply?.deletedAt != null;
  const replyText = original ? original.body : (reply?.body ?? '');

  // The actions Settings can put in the toolbar, in toolbar order (the first nearest the bubble); the others are in "...".
  const tools: { id: QuickAction; label: string; onClick: () => void; pressed?: boolean; icon: ReactNode }[] = [
    {
      id: 'react',
      label: 'React',
      onClick: () => actions.togglePicker(m),
      pressed: picker,
      icon: <path d="M10 17.5a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15ZM7 11.5s1 1.8 3 1.8 3-1.8 3-1.8M7.5 8h.01M12.5 8h.01" />,
    },
    {
      id: 'reply',
      label: 'Reply',
      onClick: () => actions.reply(m),
      icon: <path d="M8.5 10V5.5h-5v4.5h5c0 2.5-1.2 4-3.5 5M16.5 10V5.5h-5v4.5h5c0 2.5-1.2 4-3.5 5" />,
    },
    {
      id: 'copy',
      label: 'Copy',
      onClick: () => actions.copy(m),
      icon: (
        <path d="M8.5 7h7A1.5 1.5 0 0 1 17 8.5v7a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 15.5v-7A1.5 1.5 0 0 1 8.5 7ZM13 7V4.5A1.5 1.5 0 0 0 11.5 3h-7A1.5 1.5 0 0 0 3 4.5v7A1.5 1.5 0 0 0 4.5 13H7" />
      ),
    },
    {
      id: 'pin',
      label: m.pinnedAt == null ? 'Pin' : 'Unpin',
      onClick: () => actions.pin(m),
      pressed: m.pinnedAt != null,
      icon: <path d="M12.5 3 17 7.5l-3 1.5-3 3 .5 3.5L4.5 8.5 8 9l3-3zM7.5 12.5 3 17" />,
    },
  ];
  // Wrap lines only acts on code blocks.
  if (html.includes('<pre')) {
    tools.push({
      id: 'wrap',
      label: wrap ? 'Unwrap lines' : 'Wrap lines',
      onClick: () => {
        setWrap((w) => !w);
        if (menu) actions.toggleMenu(m);
      },
      pressed: wrap,
      icon: <path d="M3 5h14M3 10h11.5a2.75 2.75 0 0 1 0 5.5H10M12 13.5l-2 2 2 2M3 15.5h3.5" />,
    });
  }

  return (
    <div className={className} data-mid={m.id}>
      {/* Others: the avatar on a group's first message. Own messages: no avatar, as in Messenger and Teams. */}
      <div className="msg-gutter">
        {first ? (
          !mine && <Avatar name={name} colorKey={author?.handle ?? `user:${m.userId}`} src={avatarUrl(author?.avatar)} />
        ) : (
          <time className="msg-side-time" dateTime={new Date(m.createdAt).toISOString()} title={fullTime(m.createdAt)}>
            {timeOf(m.createdAt)}
          </time>
        )}
      </div>

      <div className="msg-main">
        {first && (
          <div className="msg-head">
            {!mine && <strong className="msg-author">{name}</strong>}
            <time className="msg-time" dateTime={new Date(m.createdAt).toISOString()} title={fullTime(m.createdAt)}>
              {timeOf(m.createdAt)}
            </time>
          </div>
        )}

        {m.pinnedAt != null && !deleted && (
          <div className="msg-pinned">
            <svg width="12" height="12" viewBox="0 0 20 20" aria-hidden="true">
              <path
                d="M12.5 3 17 7.5l-3 1.5-3 3 .5 3.5L4.5 8.5 8 9l3-3zM7.5 12.5 3 17"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            Pinned by {nameOf(users, m.pinnedBy)}
          </div>
        )}

        {/* Bubble and files, with the toolbar beside them, centred on their height (Messenger) */}
        <div className="msg-body">
          <div className="msg-content">
            {(deleted || html || reply) && (
              <div className="msg-bubble">
                {reply && !deleted && (
                  <button className="msg-reply" type="button" onClick={() => actions.jump(reply.id)} title="Go to the original message">
                    <strong>{nameOf(users, reply.userId)}</strong>
                    <span className={replyDeleted ? 'msg-reply-text deleted' : 'msg-reply-text'}>
                      {replyDeleted ? 'Message deleted' : plainText(replyText) || 'Attachment'}
                    </span>
                  </button>
                )}

                {deleted ? (
                  <p className="msg-deleted">Message deleted</p>
                ) : (
                  html && <div className="md" dangerouslySetInnerHTML={{ __html: html }} />
                )}
              </div>
            )}

            {!deleted && m.attachments.length > 0 && (
              <div className="msg-files">
                {m.attachments.map((a) =>
                  INLINE_IMAGES.has(a.mime) ? (
                    <a
                      className="msg-image"
                      key={a.id}
                      href={fileUrl(a)}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={a.name}
                      onClick={(e) => {
                        // A modified click still opens the image in a new tab.
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                        e.preventDefault();
                        actions.view(a);
                      }}
                    >
                      <img src={fileUrl(a)} alt={a.name} loading="lazy" decoding="async" />
                    </a>
                  ) : (
                    <a
                      className="file-card"
                      key={a.id}
                      href={fileUrl(a)}
                      download={a.name}
                      title={previewKind(a.name, a.mime) ? a.name : `Download ${a.name}`}
                      onClick={(e) => {
                        // A modified click, or a file the page can't show, still downloads.
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !previewKind(a.name, a.mime)) return;
                        e.preventDefault();
                        actions.view(a);
                      }}
                    >
                      <span className="file-icon" aria-hidden="true">
                        <svg width="18" height="18" viewBox="0 0 24 24">
                          <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
                            <path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8z" />
                            <path d="M14 3v5h5" />
                          </g>
                        </svg>
                      </span>
                      <span className="file-text">
                        <span className="file-name">{a.name}</span>
                        <span className="file-size">{formatSize(a.size)}</span>
                      </span>
                      <span className="file-download" aria-hidden="true">
                        ↓
                      </span>
                    </a>
                  ),
                )}
              </div>
            )}
          </div>

          {/* Beside the bubble as in Messenger: the quick actions picked in Settings, the rest in "...". */}
          {!deleted && (
            <div className="msg-actions" role="toolbar" aria-label="Message actions">
              {tools
                .filter((t) => quick.includes(t.id))
                .map((t) => (
                  <ToolButton key={t.id} label={t.label} onClick={t.onClick} pressed={t.pressed}>
                    {t.icon}
                  </ToolButton>
                ))}
              <span className="msg-more">
                <ToolButton label="More" onClick={() => actions.toggleMenu(m)} pressed={menu}>
                  <path d="M4.5 10a1 1 0 1 0 2 0 1 1 0 1 0-2 0M9 10a1 1 0 1 0 2 0 1 1 0 1 0-2 0M13.5 10a1 1 0 1 0 2 0 1 1 0 1 0-2 0" />
                </ToolButton>
                {menu && (
                  <div className="popover msg-menu" ref={flipIfClipped} role="menu" aria-label="More actions">
                    {tools
                      .filter((t) => !quick.includes(t.id))
                      .map((t) => (
                        <button key={t.id} className="menu-item" type="button" role="menuitem" onClick={t.onClick}>
                          {t.label}
                        </button>
                      ))}
                    {mine && (
                      <>
                        <button className="menu-item" type="button" role="menuitem" onClick={() => actions.edit(m)}>
                          Edit
                        </button>
                        <button className="menu-item danger" type="button" role="menuitem" onClick={() => actions.remove(m)}>
                          Delete
                        </button>
                      </>
                    )}
                  </div>
                )}
              </span>
            </div>
          )}
        </div>

        {!deleted && m.reactions.length > 0 && (
          <div className="reactions">
            {m.reactions.map((r) => {
              const reacted = r.userIds.includes(me.id);
              const names = r.userIds.map((id) => nameOf(users, id)).join(', ');
              return (
                <button
                  key={r.emoji}
                  className={reacted ? 'reaction mine' : 'reaction'}
                  type="button"
                  onClick={() => actions.react(m, r.emoji)}
                  title={`${names} reacted with ${r.emoji}`}
                  aria-pressed={reacted}
                >
                  <span className="reaction-emoji">{r.emoji}</span>
                  <span className="reaction-count">{r.userIds.length}</span>
                </button>
              );
            })}
          </div>
        )}

        {picker && (
          <div className="msg-react-picker" ref={flipIfClipped} role="group" aria-label="Quick reactions">
            {QUICK_EMOJI.map((emoji) => (
              <button key={emoji} type="button" className="quick-emoji" onClick={() => actions.react(m, emoji)} aria-label={`React with ${emoji}`}>
                {emoji}
              </button>
            ))}
            <button
              type="button"
              className="quick-emoji quick-emoji-more"
              onClick={(e) => actions.more(m, e.currentTarget)}
              aria-label="More reactions"
              title="More reactions"
            >
              +
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** One image or document, as large as the window allows; Esc, the backdrop or ✕ closes it. */
function FileViewer({ a, onClose }: { a: AttachmentInfo; onClose: () => void }) {
  const [loaded, setLoaded] = useState(false);
  const image = INLINE_IMAGES.has(a.mime);
  const kind = image ? null : previewKind(a.name, a.mime);
  // Images open from the server; a PDF from its own copy in the page (DocPreview).
  const [docUrl, setDocUrl] = useState<string | null>(null);
  const openUrl = image ? fileUrl(a) : docUrl;
  const closeBtn = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (before?.isConnected) before.focus();
    };
  }, []);

  return (
    <div
      className="lightbox"
      ref={exitAnimated}
      role="dialog"
      aria-modal="true"
      aria-label={a.name}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="lightbox-bar">
        <span className="lightbox-name">{a.name}</span>
        <span className="lightbox-size">{formatSize(a.size)}</span>
        {openUrl && (
          <a className="btn" href={openUrl} target="_blank" rel="noopener noreferrer">
            Open
          </a>
        )}
        <a className="btn" href={fileUrl(a)} download={a.name}>
          Download
        </a>
        <button ref={closeBtn} className="btn btn-icon" type="button" onClick={onClose} aria-label="Close" title="Close (Esc)">
          ✕
        </button>
      </div>
      <div className="lightbox-stage" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        {kind ? (
          <DocPreview url={fileUrl(a)} name={a.name} kind={kind} size={a.size} onOpenUrl={setDocUrl} />
        ) : (
          <>
            {!loaded && <div className="spinner lightbox-spinner" aria-hidden="true" />}
            <img
              className={loaded ? 'lightbox-img' : 'lightbox-img loading'}
              src={fileUrl(a)}
              alt={a.name}
              onLoad={() => setLoaded(true)}
              onError={() => setLoaded(true)}
            />
          </>
        )}
      </div>
    </div>
  );
}

function ToolButton({
  label,
  onClick,
  pressed,
  danger,
  children,
}: {
  label: string;
  onClick: () => void;
  pressed?: boolean;
  danger?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={danger ? 'tool-btn danger' : 'tool-btn'}
      onClick={onClick}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
    >
      <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
        <g fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          {children}
        </g>
      </svg>
    </button>
  );
}
