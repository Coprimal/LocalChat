import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { avatarUrl, emit, off, on, socket, type Conversation, type Me, type Message, type PublicUser } from './api.ts';
import { Composer, IS_MAC, keyLabel, type ComposeAction, type ComposerHandle } from './Composer.tsx';
import { ConversationDialog, type DialogRequest } from './Dialogs.tsx';
import { plainText } from './markdown.ts';
import { MessageList, type JumpTarget } from './MessageList.tsx';
import { notifyMessage, onNotificationOpen, watchSeen } from './notify.ts';
import { Panel, type PanelTab } from './Panel.tsx';
import { Avatar, conversationTitle, dmPartner, Sidebar } from './Sidebar.tsx';

/**
 * One conversation's loaded messages (oldest first), a contiguous window: `hasMore` = older pages exist,
 * `hasNewer` = the window was loaded around a message and newer ones exist (live messages are not appended then).
 */
export type History = { loaded: boolean; messages: Message[]; hasMore: boolean; hasNewer: boolean };

const PAGE = 50;
const MOBILE = '(max-width: 767.98px)';
const isMobile = () => window.matchMedia(MOBILE).matches;

/** Same order as the server's conv:list: latest message first, then newest conversation. */
const byActivity = (a: Conversation, b: Conversation) => (b.lastMessage?.id ?? 0) - (a.lastMessage?.id ?? 0) || b.id - a.id;

/** Adds or replaces one conversation (null = list not loaded yet). */
const withConversation = (list: Conversation[] | null, conv: Conversation) =>
  list && [...list.filter((c) => c.id !== conv.id), conv].sort(byActivity);

const storageKey = (userId: number) => `localchat:selected:${userId}`;

function readSelected(userId: number): number | null {
  try {
    const id = Number(localStorage.getItem(storageKey(userId)));
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

function saveSelected(userId: number, id: number) {
  try {
    localStorage.setItem(storageKey(userId), String(id));
  } catch {
    // Storage disabled (private mode): selection just isn't remembered.
  }
}

const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files');

const lastOf = (m: Message): Conversation['lastMessage'] => ({
  id: m.id,
  userId: m.userId,
  body: m.body,
  createdAt: m.createdAt,
  deletedAt: m.deletedAt,
});

export function App({ me: initialMe, onSignedOut }: { me: Me; onSignedOut: () => void }) {
  const [me, setMe] = useState(initialMe);
  const [users, setUsers] = useState<Map<number, PublicUser>>(() => new Map());
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  // Mobile starts on the conversation list; desktop reopens the last conversation (#general by default).
  const [selectedId, setSelectedId] = useState<number | null>(() => (isMobile() ? null : readSelected(initialMe.id)));
  const [paneOpen, setPaneOpen] = useState(false);
  const [cache, setCache] = useState<Map<number, History>>(() => new Map());
  const [failed, setFailed] = useState<Set<number>>(() => new Set());
  const [dialog, setDialog] = useState<DialogRequest | null>(null);
  const [action, setAction] = useState<ComposeAction | null>(null);
  const [target, setTarget] = useState<JumpTarget | null>(null);
  const [dragging, setDragging] = useState(false);
  const [panel, setPanel] = useState<PanelTab | null>(null);
  const [searchFocus, setSearchFocus] = useState(0);
  const dragDepth = useRef(0);
  const composerRef = useRef<ComposerHandle>(null);
  const nonce = useRef(0);
  const inFlight = useRef(new Set<number>());
  // msg:new that arrive while a history request is pending (e.g. in the same polling payload as its ack).
  const early = useRef(new Map<number, Message[]>());
  // What a notification needs from the latest render: the socket handlers below are set up once.
  const latest = useRef({ users, conversations, select });
  useEffect(() => {
    latest.current = { users, conversations, select };
  });

  useEffect(watchSeen, []);
  useEffect(() => onNotificationOpen((id) => latest.current.select(id)), []);

  // Users and conversations: loaded on every (re)connect, then kept live by server events.
  useEffect(() => {
    let connectedBefore = false;
    const load = () => {
      if (connectedBefore) {
        // Events were missed while offline: cached messages may be stale, so reload them on demand.
        inFlight.current.clear();
        early.current.clear();
        setCache(new Map());
        setFailed(new Set());
        // The list remounts: an old jump target must not scroll it again.
        setTarget(null);
      }
      connectedBefore = true;
      emit('users:list')
        .then((list) => setUsers(new Map(list.map((u) => [u.id, u]))))
        .catch(() => {});
      emit('conv:list')
        .then((list) => setConversations([...list].sort(byActivity)))
        .catch(() => {});
    };

    const onUser = (u: PublicUser) => {
      setUsers((prev) => new Map(prev).set(u.id, u));
      if (u.id === initialMe.id) setMe((m) => ({ ...m, handle: u.handle, displayName: u.displayName, avatar: u.avatar }));
    };
    const onConv = (conv: Conversation) => setConversations((prev) => withConversation(prev, conv));
    const onRemoved = ({ conversationId }: { conversationId: number }) => {
      setConversations((prev) => prev && prev.filter((c) => c.id !== conversationId));
      // An Add members / Leave dialog for it must not come back if the user is added again later.
      setDialog((d) => (d && 'conversationId' in d && d.conversationId === conversationId ? null : d));
      setCache((prev) => {
        if (!prev.has(conversationId)) return prev;
        const next = new Map(prev);
        next.delete(conversationId);
        return next;
      });
    };
    const onNewMessage = (m: Message) => {
      if (m.userId !== initialMe.id) {
        const { users, conversations } = latest.current;
        const sender = users.get(m.userId)?.displayName ?? 'Someone';
        const conv = conversations?.find((c) => c.id === m.conversationId);
        const title = !conv || conv.kind === 'dm' ? sender : `${sender} in ${conversationTitle(conv, initialMe.id, users)}`;
        notifyMessage(title, plainText(m.body) || 'Sent an attachment', m.conversationId, () =>
          latest.current.select(m.conversationId),
        );
      }
      setConversations(
        (prev) =>
          prev &&
          prev
            .map((c) =>
              c.id === m.conversationId && (c.lastMessage?.id ?? 0) < m.id ? { ...c, lastMessage: lastOf(m) } : c,
            )
            .sort(byActivity),
      );
      if (inFlight.current.has(m.conversationId)) {
        early.current.set(m.conversationId, [...(early.current.get(m.conversationId) ?? []), m]);
      }
      setCache((prev) => {
        const h = prev.get(m.conversationId);
        // Not loaded yet: its pending history answer plus `early` cover the message.
        // A window in the middle of the history (hasNewer) would get a gap: it reloads the latest page instead.
        if (!h?.loaded || h.hasNewer || h.messages.some((x) => x.id === m.id)) return prev;
        return new Map(prev).set(m.conversationId, { ...h, messages: [...h.messages, m] });
      });
    };
    const onUpdated = (m: Message) => {
      setConversations(
        (prev) =>
          prev &&
          prev.map((c) => (c.id === m.conversationId && c.lastMessage?.id === m.id ? { ...c, lastMessage: lastOf(m) } : c)),
      );
      setCache((prev) => {
        const h = prev.get(m.conversationId);
        if (!h || !h.messages.some((x) => x.id === m.id)) return prev;
        return new Map(prev).set(m.conversationId, { ...h, messages: h.messages.map((x) => (x.id === m.id ? m : x)) });
      });
    };

    socket.on('connect', load);
    on('user:upsert', onUser);
    on('conv:upsert', onConv);
    on('conv:removed', onRemoved);
    // Removed users took their messages along: reload everything, as after a reconnect.
    on('users:removed', load);
    on('msg:new', onNewMessage);
    on('msg:updated', onUpdated);
    if (socket.connected) load();
    return () => {
      socket.off('connect', load);
      off('user:upsert', onUser);
      off('conv:upsert', onConv);
      off('conv:removed', onRemoved);
      off('users:removed', load);
      off('msg:new', onNewMessage);
      off('msg:updated', onUpdated);
    };
  }, [initialMe.id]);

  // Cmd+Shift+F (Apple) or Ctrl+Shift+F opens search anywhere (Cmd/Ctrl+K is Link inside the composer).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(IS_MAC ? e.metaKey : e.ctrlKey) || !e.shiftKey || e.altKey || e.isComposing) return;
      if (e.key.toLowerCase() !== 'f' && e.code !== 'KeyF') return;
      e.preventDefault();
      setPanel('search');
      setSearchFocus((n) => n + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Files dropped outside the conversation pane must not make the browser open them (and lose the drafts).
  useEffect(() => {
    const stop = (e: globalThis.DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'none';
    };
    window.addEventListener('dragover', stop);
    window.addEventListener('drop', stop);
    return () => {
      window.removeEventListener('dragover', stop);
      window.removeEventListener('drop', stop);
    };
  }, []);

  const selected = selectedId == null ? undefined : conversations?.find((c) => c.id === selectedId);

  // A remembered or removed conversation that isn't ours: fall back to #general (desktop) or the list (mobile).
  useEffect(() => {
    if (!conversations || selected) return;
    const general = conversations.find((c) => c.kind === 'channel' && c.name === 'general')?.id ?? null;
    const next = isMobile() ? null : general;
    if (next === selectedId) return;
    setSelectedId(next);
    if (next == null) setPaneOpen(false);
  }, [conversations, selected, selectedId]);

  // History of the selected conversation, once per conversation (cached afterwards). The placeholder shows
  // meanwhile: it is derived from the cache at render, so it paints in the click's own frame.
  const selectedKnown = selected != null;
  useEffect(() => {
    if (!selectedKnown || selectedId == null) return;
    const id = selectedId;
    if (cache.has(id) || failed.has(id) || inFlight.current.has(id)) return;
    inFlight.current.add(id);
    emit('conv:history', { conversationId: id, limit: PAGE })
      .then((messages) => {
        const lastId = messages.at(-1)?.id ?? 0;
        const extra = (early.current.get(id) ?? []).filter((m) => m.id > lastId);
        setCache((prev) =>
          new Map(prev).set(id, {
            loaded: true,
            messages: [...messages, ...extra],
            hasMore: messages.length === PAGE,
            hasNewer: false,
          }),
        );
      })
      .catch(() => setFailed((prev) => new Set(prev).add(id)))
      .finally(() => {
        inFlight.current.delete(id);
        early.current.delete(id);
      });
  }, [selectedKnown, selectedId, cache, failed]);

  // Synchronous on purpose: the selection and the pane's placeholder render in the click's frame.
  function select(id: number) {
    if (id !== selectedId) {
      setAction(null);
      setTarget(null);
    }
    setSelectedId(id);
    setPaneOpen(true);
    saveSelected(me.id, id);
  }

  // A dialog's ack: apply the conversation now (its conv:upsert may come later), so the selection doesn't fall back.
  function opened(conv: Conversation) {
    setConversations((prev) => withConversation(prev, conv));
    setDialog(null);
    select(conv.id);
  }

  /** A pin or search hit: the selection switches now, the jump follows once its window is loaded. */
  function openMessage(id: number, messageId: number) {
    const cached = cache.has(id);
    select(id);
    if (isMobile()) setPanel(null);
    jumpTo(id, messageId).catch(() => {
      // Nothing else loads it while the jump was in flight: offer the Retry instead of a stuck placeholder.
      if (!cached) setFailed((prev) => new Set(prev).add(id));
    });
  }

  /** Members' "Message": an existing DM opens at once, a new one after the server's ack. */
  async function openDm(user: PublicUser) {
    const existing = conversations?.find((c) => c.kind === 'dm' && c.memberIds.includes(user.id));
    if (existing) select(existing.id);
    else opened(await emit('conv:open-dm', { userId: user.id }));
    if (isMobile()) setPanel(null);
  }

  /** Header buttons: open that tab, or close the panel when it is already showing. */
  function togglePanel(tab: PanelTab) {
    setPanel((p) => (p === tab ? null : tab));
    if (tab === 'search') setSearchFocus((n) => n + 1);
  }

  function updated(conv: Conversation) {
    setConversations((prev) => withConversation(prev, conv));
    setDialog(null);
  }

  function retry(id: number) {
    setFailed((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }

  /** Prepends the page before `before`; ignored if the window changed meanwhile (reconnect, jump). */
  async function loadOlder(id: number, before: number) {
    const older = await emit('conv:history', { conversationId: id, before, limit: PAGE });
    setCache((prev) => {
      const h = prev.get(id);
      if (!h || h.messages[0]?.id !== before) return prev;
      const known = new Set(h.messages.map((m) => m.id));
      return new Map(prev).set(id, {
        ...h,
        messages: [...older.filter((m) => !known.has(m.id)), ...h.messages],
        hasMore: older.length === PAGE,
      });
    });
  }

  /** Scrolls to a message; outside the cached window, the window around it replaces the cache first. */
  async function jumpTo(id: number, messageId: number) {
    const next = { conversationId: id, messageId, nonce: ++nonce.current };
    if (cache.get(id)?.messages.some((m) => m.id === messageId)) {
      setTarget(next);
      return;
    }
    inFlight.current.add(id);
    try {
      const messages = await emit('conv:history', { conversationId: id, around: messageId, limit: PAGE });
      // The server returns PAGE - PAGE/2 messages up to the target and PAGE/2 after it, when there are that many.
      const after = Math.floor(PAGE / 2);
      const newer = messages.filter((m) => m.id > messageId).length;
      const older = messages.length - newer;
      const hasNewer = newer === after;
      const lastId = messages.at(-1)?.id ?? 0;
      // Read now: the finally below clears it before React may run the updater.
      const arrived = early.current.get(id) ?? [];
      setCache((prev) => {
        let list = messages;
        if (!hasNewer) {
          // At the tail: keep the live messages that arrived meanwhile.
          const h = prev.get(id);
          const tail = [...(h && !h.hasNewer ? h.messages : []), ...arrived];
          const extra = new Map(tail.filter((m) => m.id > lastId).map((m) => [m.id, m]));
          list = [...messages, ...[...extra.values()].sort((a, b) => a.id - b.id)];
        }
        return new Map(prev).set(id, { loaded: true, messages: list, hasMore: older === PAGE - after, hasNewer });
      });
      setTarget(next);
    } finally {
      inFlight.current.delete(id);
      early.current.delete(id);
    }
  }

  /** Leaves a jumped-to window: the history effect loads the latest page again. */
  function showLatest(id: number) {
    setTarget(null);
    setCache((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  }

  /** Up arrow in an empty composer: edit the last own message (not from a jumped-to window, which may miss it). */
  function editLast(): boolean {
    const h = selectedId == null ? undefined : cache.get(selectedId);
    if (!h || h.hasNewer) return false;
    const m = h.messages.findLast((x) => x.userId === me.id && x.deletedAt == null);
    if (m) setAction({ kind: 'edit', message: m });
    return m != null;
  }

  /* Files dragged over the conversation pane go to the composer. */

  function onDragEnter(e: DragEvent) {
    if (!selected || !hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current++;
    setDragging(true);
  }

  function onDragOver(e: DragEvent) {
    if (!selected || !hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }

  function onDragLeave() {
    if (dragDepth.current === 0) return;
    if (--dragDepth.current === 0) setDragging(false);
  }

  function onDrop(e: DragEvent) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    composerRef.current?.addFiles([...e.dataTransfer.files]);
  }

  const handles = useMemo(() => new Set([...users.values()].map((u) => u.handle.toLowerCase())), [users]);
  const history = selectedId == null ? undefined : cache.get(selectedId);
  // Who can be mentioned: a channel's member list lags (joining doesn't push it), and every user is in it.
  const members = useMemo(() => {
    if (!selected) return [];
    const list =
      selected.kind === 'channel'
        ? [...users.values()]
        : selected.memberIds.flatMap((id) => users.get(id) ?? []);
    return list.filter((u) => u.id !== me.id);
  }, [selected, users, me.id]);
  const composeAction = action && action.message.conversationId === selectedId ? action : null;
  const placeholder = selected
    ? `Message ${selected.kind === 'channel' ? `#${selected.name}` : conversationTitle(selected, me.id, users)}`
    : 'Message';

  return (
    <div className={`app${paneOpen ? ' pane-open' : ''}${panel ? ' panel-open' : ''}`}>
      <Sidebar
        me={me}
        users={users}
        conversations={conversations ?? []}
        loading={conversations == null}
        selectedId={selectedId}
        onSelect={select}
        onMeChange={setMe}
        onSignedOut={onSignedOut}
        onNew={(kind) => setDialog({ kind })}
      />

      <main
        className="pane"
        aria-label="Conversation"
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {selectedId == null ? (
          <>
            <GitHubLink className="pane-github-corner" />
            <div className="pane-empty hint">Select a conversation</div>
          </>
        ) : (
          <>
            <header className="pane-header">
              <button className="btn btn-icon pane-back" type="button" onClick={() => setPaneOpen(false)} aria-label="Back">
                <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
                  <path d="M12.5 4 6.5 10l6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                </svg>
              </button>
              {selected ? (
                <PaneTitle conv={selected} me={me} users={users} />
              ) : (
                <span className="skeleton skeleton-line pane-title-skeleton" />
              )}
              {selected && (
                <div className="pane-actions">
                  <PanelButton tab="pins" label="Pinned messages" current={panel} onClick={togglePanel}>
                    <path d="M12.5 3 17 7.5l-3 1.5-3 3 .5 3.5L4.5 8.5 8 9l3-3zM7.5 12.5 3 17" />
                  </PanelButton>
                  <PanelButton tab="search" label={`Search (${keyLabel('Mod+Shift+F')})`} current={panel} onClick={togglePanel}>
                    <circle cx="8.5" cy="8.5" r="5" />
                    <path d="m12.5 12.5 4.5 4.5" />
                  </PanelButton>
                  <PanelButton tab="members" label="Members" current={panel} onClick={togglePanel}>
                    <circle cx="7.5" cy="7" r="3" />
                    <path d="M2 16.5c.6-3 2.7-4.5 5.5-4.5s4.9 1.5 5.5 4.5M13 4.2a3 3 0 0 1 0 5.6M15 12.3c1.5.6 2.6 2 3 4.2" />
                  </PanelButton>
                  {selected.kind === 'group' && (
                    <>
                      <button
                        className="btn btn-icon"
                        type="button"
                        onClick={() => setDialog({ kind: 'add-members', conversationId: selected.id })}
                        aria-label="Add members"
                        title="Add members"
                      >
                        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
                          <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                            <circle cx="8" cy="7" r="3" />
                            <path d="M2.5 16.5c.6-3 2.8-4.5 5.5-4.5s4.9 1.5 5.5 4.5M16 6v6M13 9h6" />
                          </g>
                        </svg>
                      </button>
                      <button
                        className="btn btn-icon"
                        type="button"
                        onClick={() => setDialog({ kind: 'leave', conversationId: selected.id })}
                        aria-label="Leave group"
                        title="Leave group"
                      >
                        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
                          <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M8 3.5H4.5v13H8M12.5 6.5 16 10l-3.5 3.5M16 10H8" />
                          </g>
                        </svg>
                      </button>
                    </>
                  )}
                </div>
              )}
              <GitHubLink />
            </header>

            {/* Keys differ from the Composer's: duplicate sibling keys left the old list in the DOM. */}
            <div className="pane-body" key={`body:${selectedId}`}>
              {history?.loaded ? (
                <MessageList
                  history={history}
                  me={me}
                  users={users}
                  handles={handles}
                  target={target?.conversationId === selectedId ? target : null}
                  onLoadOlder={(before) => loadOlder(selectedId, before)}
                  onJump={(messageId) => jumpTo(selectedId, messageId)}
                  onLatest={() => showLatest(selectedId)}
                  onReply={(m) => setAction({ kind: 'reply', message: m })}
                  onEdit={(m) => setAction({ kind: 'edit', message: m })}
                />
              ) : failed.has(selectedId) ? (
                <div className="pane-error">
                  <p className="error">Couldn't load messages.</p>
                  <button className="btn" type="button" onClick={() => retry(selectedId)}>
                    Retry
                  </button>
                </div>
              ) : (
                <MessagesPlaceholder />
              )}
            </div>

            {selected && (
              <Composer
                key={`composer:${selectedId}`}
                ref={composerRef}
                conversationId={selectedId}
                placeholder={placeholder}
                meId={me.id}
                users={users}
                members={members}
                action={composeAction}
                onCancelAction={() => setAction(null)}
                onEditLast={editLast}
                onSent={(m) => {
                  if (cache.get(m.conversationId)?.hasNewer) showLatest(m.conversationId);
                }}
              />
            )}
          </>
        )}
        {dragging && (
          <div className="drop-overlay" aria-hidden="true">
            <div className="drop-overlay-box">Drop files to attach them</div>
          </div>
        )}
      </main>

      {panel && (
        <Panel
          tab={panel}
          searchFocus={searchFocus}
          conv={selected}
          meId={me.id}
          users={users}
          conversations={conversations ?? []}
          onTab={(tab) => {
            setPanel(tab);
            if (tab === 'search') setSearchFocus((n) => n + 1);
          }}
          onClose={() => setPanel(null)}
          onOpenMessage={openMessage}
          onOpenDm={openDm}
        />
      )}

      {dialog && (
        <ConversationDialog
          request={dialog}
          meId={me.id}
          users={users}
          conversations={conversations ?? []}
          onClose={() => setDialog(null)}
          onOpen={opened}
          onUpdated={updated}
        />
      )}
    </div>
  );
}

function GitHubLink({ className = '' }: { className?: string }) {
  return (
    <a
      className={`btn btn-icon pane-github ${className}`}
      href="https://github.com/Coprimal/LocalChat"
      target="_blank"
      rel="noreferrer"
      aria-label="LocalChat on GitHub"
      title="LocalChat on GitHub"
    >
      <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
        <path
          fill="currentColor"
          d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z"
        />
      </svg>
    </a>
  );
}

function PanelButton({
  tab,
  label,
  current,
  onClick,
  children,
}: {
  tab: PanelTab;
  label: string;
  current: PanelTab | null;
  onClick: (tab: PanelTab) => void;
  children: ReactNode;
}) {
  return (
    <button
      className="btn btn-icon"
      type="button"
      onClick={() => onClick(tab)}
      aria-label={label}
      aria-pressed={current === tab}
      title={label}
    >
      <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
        <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          {children}
        </g>
      </svg>
    </button>
  );
}

function PaneTitle({ conv, me, users }: { conv: Conversation; me: Me; users: Map<number, PublicUser> }) {
  const title = conversationTitle(conv, me.id, users);
  // Joining doesn't push #general again, so its member list lags: every user is in the channel.
  const count = conv.kind === 'channel' ? Math.max(users.size, conv.memberIds.length) : conv.memberIds.length;
  const partner = conv.kind === 'dm' ? dmPartner(conv, me.id, users) : undefined;
  return (
    <div className="pane-title">
      {conv.kind === 'channel' && conv.avatar ? (
        <Avatar name={conv.name} colorKey={`conv:${conv.id}`} src={avatarUrl(conv.avatar)} />
      ) : conv.kind === 'channel' ? (
        <span className="conv-icon" aria-hidden="true">
          #
        </span>
      ) : (
        <Avatar name={title} colorKey={partner?.handle ?? `conv:${conv.id}`} src={avatarUrl(partner?.avatar)} />
      )}
      <div className="pane-title-text">
        <h2>{conv.kind === 'channel' ? conv.name : title}</h2>
        <span className="hint">
          {count} {count === 1 ? 'member' : 'members'}
        </span>
      </div>
    </div>
  );
}

/** Rows shaped like messages, plus a spinner that only fades in after 150 ms (CSS delay). */
function MessagesPlaceholder() {
  const widths = ['medium', 'short', 'medium', '', 'short', 'medium'];
  return (
    <div className="messages-placeholder" role="status" aria-label="Loading messages">
      {widths.map((w, i) => (
        <div className="skeleton-row" key={i}>
          <span className="skeleton skeleton-avatar" />
          <span className="skeleton-lines">
            <span className="skeleton skeleton-line short" />
            <span className={`skeleton skeleton-line ${w}`} />
          </span>
        </div>
      ))}
      <div className="spinner messages-spinner" aria-hidden="true" />
    </div>
  );
}
