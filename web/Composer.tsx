import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import emojiDataUrl from 'emoji-picker-element-data/en/emojibase/data.json?url';
import { ApiError, avatarUrl, emit, off, on, upload, type Message, type PublicUser } from './api.ts';
import { fold } from './Dialogs.tsx';
import { plainText } from './markdown.ts';
import { Avatar } from './Sidebar.tsx';

/** Reply to or edit one message; set by the message toolbar, cleared by the composer. */
export type ComposeAction = { kind: 'reply' | 'edit'; message: Message };

/** Lets the conversation pane hand dropped files to the composer. */
export type ComposerHandle = { addFiles: (files: File[]) => void };

type Props = {
  conversationId: number;
  placeholder: string;
  meId: number;
  users: Map<number, PublicUser>;
  /** Who can be mentioned here (without the signed-in user). */
  members: PublicUser[];
  action: ComposeAction | null;
  onCancelAction: () => void;
  /** Up arrow in an empty composer: edit the last own message; false when there is none. */
  onEditLast: () => boolean;
  onSent: (m: Message) => void;
  ref?: Ref<ComposerHandle>;
};

// Unsent text per conversation, kept for the whole page session.
const drafts = new Map<number, string>();
// Bumped on sign-out so a send that fails later can't write its text back.
let draftsEpoch = 0;

/** Drafts must not survive into the next account signed in on this tab. */
export function clearDrafts() {
  drafts.clear();
  draftsEpoch++;
}

const finePointer = () => window.matchMedia('(pointer: fine)').matches;

export const IS_MAC = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
/** "Mod+Shift+X" as the platform writes it: ⌘⇧X on Apple, Ctrl+Shift+X elsewhere. */
export const keyLabel = (keys: string) =>
  IS_MAC ? keys.replace('Mod+', '⌘').replace('Shift+', '⇧') : keys.replace('Mod+', 'Ctrl+');

const TYPING_EVERY_MS = 2000;
const TYPING_SHOWN_MS = 4000;
// The server takes at most 20 attachment ids per message.
const MAX_FILES = 20;
// Same list as the server's INLINE_MIME: only these get a thumbnail.
const PREVIEW_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/* Markdown toolbar */

type Format = 'bold' | 'italic' | 'strike' | 'code' | 'codeblock' | 'link' | 'quote' | 'list';

const icon = (children: ReactNode) => (
  <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
    <g fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      {children}
    </g>
  </svg>
);

const FORMATS: { id: Format; label: string; keys?: string; icon: ReactNode }[] = [
  { id: 'bold', label: 'Bold', keys: 'Mod+B', icon: icon(<path d="M6 4h5a3 3 0 0 1 0 6H6zM6 10h6a3 3 0 0 1 0 6H6z" strokeWidth="2" />) },
  { id: 'italic', label: 'Italic', keys: 'Mod+I', icon: icon(<path d="M9 4h6M5 16h6M12 4 8 16" />) },
  { id: 'strike', label: 'Strikethrough', keys: 'Mod+Shift+X', icon: icon(<path d="M3.5 10h13M13.5 6.5C13 5 11.7 4 10 4 8 4 6.5 5 6.5 6.6c0 1 .6 1.8 1.7 2.3M6.5 13.5C7 15 8.4 16 10.2 16c2 0 3.5-1.1 3.5-2.7 0-.7-.3-1.3-.8-1.8" />) },
  { id: 'code', label: 'Code', keys: 'Mod+E', icon: icon(<path d="M7.5 6 3.5 10l4 4M12.5 6l4 4-4 4" />) },
  { id: 'codeblock', label: 'Code block', keys: 'Mod+Shift+C', icon: icon(<path d="M3.5 4.5h13v11h-13zM7 8.5 5.5 10 7 11.5M13 8.5l1.5 1.5-1.5 1.5M10.8 8l-1.6 4" />) },
  { id: 'link', label: 'Link', keys: 'Mod+K', icon: icon(<path d="M8.5 11.5a3 3 0 0 0 4.2 0l2.6-2.6a3 3 0 0 0-4.2-4.2l-.9.9M11.5 8.5a3 3 0 0 0-4.2 0l-2.6 2.6a3 3 0 0 0 4.2 4.2l.9-.9" />) },
  { id: 'quote', label: 'Quote', icon: icon(<path d="M4.5 4v12M8.5 6h7M8.5 10h7M8.5 14h5" />) },
  { id: 'list', label: 'Bulleted list', icon: icon(<path d="M8 5.5h8.5M8 10h8.5M8 14.5h8.5M4 5.5h.01M4 10h.01M4 14.5h.01" strokeWidth="2" />) },
];

/** The format a Cmd (Apple) or Ctrl (elsewhere) shortcut stands for; a Mac's Ctrl keys keep their text bindings. */
function shortcutOf(e: KeyboardEvent): Format | null {
  if (!(IS_MAC ? e.metaKey : e.ctrlKey) || e.altKey) return null;
  const k = e.key.toLowerCase();
  if (e.shiftKey) return k === 'x' ? 'strike' : k === 'c' ? 'codeblock' : null;
  return k === 'b' ? 'bold' : k === 'i' ? 'italic' : k === 'e' ? 'code' : k === 'k' ? 'link' : null;
}

/**
 * Replaces [start, end) with `text` and selects [selStart, selEnd]. Goes through execCommand when the
 * browser supports it, so native undo works; otherwise setRangeText plus an input event for React.
 */
function replaceRange(
  ta: HTMLTextAreaElement,
  start: number,
  end: number,
  text: string,
  selStart = start + text.length,
  selEnd = selStart,
) {
  ta.focus();
  ta.setSelectionRange(start, end);
  let done = false;
  try {
    done = document.execCommand('insertText', false, text);
  } catch {
    done = false;
  }
  if (!done || ta.value.slice(start, start + text.length) !== text) {
    ta.setRangeText(text, start, end, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  ta.setSelectionRange(selStart, selEnd);
}

/** Wraps the selection in `mark` (spaces at its edges stay outside), or unwraps it when already wrapped. */
function wrap(ta: HTMLTextAreaElement, mark: string) {
  const v = ta.value;
  let s = ta.selectionStart;
  let e = ta.selectionEnd;
  while (s < e && /\s/.test(v[s])) s++;
  while (e > s && /\s/.test(v[e - 1])) e--;
  const sel = v.slice(s, e);
  const n = mark.length;
  if (v.slice(s - n, s) === mark && v.slice(e, e + n) === mark) {
    replaceRange(ta, s - n, e + n, sel, s - n, e - n);
  } else {
    replaceRange(ta, s, e, mark + sel + mark, s + n, e + n);
  }
}

/** Adds `prefix` to every selected line, or removes it when all of them have it. */
function prefixLines(ta: HTMLTextAreaElement, prefix: string) {
  const v = ta.value;
  const { selectionStart: s, selectionEnd: e } = ta;
  const start = v.lastIndexOf('\n', s - 1) + 1;
  let end = v.indexOf('\n', e);
  if (end < 0) end = v.length;
  // A selection that ends right after a newline doesn't take the next line.
  if (e > s && v[e - 1] === '\n') end = e - 1;
  const lines = v.slice(start, end).split('\n');
  const all = lines.every((l) => l.startsWith(prefix));
  const out = lines.map((l) => (all ? l.slice(prefix.length) : prefix + l)).join('\n');
  if (s === e) {
    const caret = Math.max(start, s + out.length - (end - start));
    replaceRange(ta, start, end, out, caret, caret);
  } else {
    replaceRange(ta, start, end, out, start, start + out.length);
  }
}

function applyFormat(ta: HTMLTextAreaElement, f: Format) {
  const v = ta.value;
  const { selectionStart: s, selectionEnd: e } = ta;
  const sel = v.slice(s, e);
  switch (f) {
    case 'bold':
      return wrap(ta, '**');
    case 'italic':
      return wrap(ta, '_');
    case 'strike':
      return wrap(ta, '~~');
    case 'code':
      return wrap(ta, '`');
    case 'quote':
      return prefixLines(ta, '> ');
    case 'list':
      return prefixLines(ta, '- ');
    case 'link':
      if (/^(https?:\/\/|www\.)\S+$/i.test(sel)) return replaceRange(ta, s, e, `[text](${sel})`, s + 1, s + 5);
      if (!sel) return replaceRange(ta, s, e, '[text](url)', s + 1, s + 5);
      return replaceRange(ta, s, e, `[${sel}](url)`, s + sel.length + 3, s + sel.length + 6);
    case 'codeblock': {
      // The fence lines need lines of their own.
      const before = s > 0 && v[s - 1] !== '\n' ? '\n' : '';
      const after = e < v.length && v[e] !== '\n' ? '\n' : '';
      const inner = s + before.length + 4;
      return replaceRange(ta, s, e, `${before}\`\`\`\n${sel}\n\`\`\`${after}`, inner, inner + sel.length);
    }
  }
}

/** True when the caret is inside a ``` fence that isn't closed before it. */
function inOpenFence(v: string, caret: number): boolean {
  let open = false;
  for (const line of v.slice(0, caret).split('\n')) if (/^ {0,3}```/.test(line)) open = !open;
  return open;
}

/* Mentions */

// "@query" right before the caret, after the start, whitespace or "(".
const MENTION_AT = /(?:^|[\s(])@([\p{L}\p{N}_.-]{0,32})$/u;

function mentionAt(v: string, caret: number): { start: number; query: string } | null {
  if (caret < 0) return null;
  const m = MENTION_AT.exec(v.slice(0, caret));
  return m ? { start: caret - m[1].length - 1, query: m[1] } : null;
}

const isSubsequence = (s: string, q: string) => {
  let i = 0;
  for (const c of s) if (c === q[i]) i++;
  return i === q.length;
};

/** Best first: handle prefix, word prefix of the name, substring, then letters in order (all on folded text). */
function rankMembers(members: PublicUser[], query: string): PublicUser[] {
  const q = fold(query);
  const score = (u: PublicUser) => {
    if (!q) return 1;
    const name = fold(u.displayName);
    if (u.handle.startsWith(q)) return 5;
    if (name.split(/\s+/).some((w) => w.startsWith(q))) return 4;
    if (u.handle.includes(q) || name.includes(q)) return 3;
    return isSubsequence(u.handle, q) || isSubsequence(name.replace(/\s+/g, ''), q) ? 1 : 0;
  };
  return members
    .map((u) => ({ u, s: score(u) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.u.displayName.localeCompare(b.u.displayName))
    .slice(0, 8)
    .map((x) => x.u);
}

/* Typing */

function typingText(ids: number[], users: Map<number, PublicUser>): string {
  const names = ids.map((id) => users.get(id)?.displayName ?? 'Someone');
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  return `${names.length} people are typing…`;
}

/* Attachments */

type Pending = {
  key: number;
  file: File;
  /** Object URL of an image thumbnail; revoked when the chip goes away. */
  preview?: string;
  progress: number;
  status: 'uploading' | 'done' | 'error';
  error?: string;
  attachmentId?: string;
  abort: AbortController;
};

let chipSeq = 0;

const dropPending = (p: Pending) => {
  p.abort.abort();
  if (p.preview) URL.revokeObjectURL(p.preview);
};

function uploadError(err: unknown): string {
  if (err instanceof ApiError && err.status === 413) return 'Too large';
  return err instanceof Error ? err.message : 'Upload failed';
}

export function Composer({
  conversationId,
  placeholder,
  meId,
  users,
  members,
  action,
  onCancelAction,
  onEditLast,
  onSent,
  ref: handleRef,
}: Props) {
  const [text, setText] = useState(() => drafts.get(conversationId) ?? '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const emojiBtn = useRef<HTMLButtonElement>(null);
  const [formatOpen, setFormatOpen] = useState(false);
  const [emojiAnchor, setEmojiAnchor] = useState<DOMRect | null>(null);
  // Caret position for the mention popup; -1 when text is selected or the textarea lost focus.
  const [caret, setCaret] = useState(-1);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionClosedAt, setMentionClosedAt] = useState<number | null>(null);
  const [pending, setPending] = useState<Pending[]>([]);
  const [typers, setTypers] = useState<Map<number, number>>(() => new Map());
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const actionRef = useRef(action);
  actionRef.current = action;
  const lastTyping = useRef(0);
  const mounted = useRef(true);

  // Edit mode works on its own copy, so the conversation's draft survives an edit.
  const editing = action?.kind === 'edit' ? action.message : null;
  const [editFor, setEditFor] = useState<number | null>(null);
  const [editText, setEditText] = useState('');
  if ((editing?.id ?? null) !== editFor) {
    setEditFor(editing?.id ?? null);
    setEditText(editing?.body ?? '');
  }

  const value = editing ? editText : text;

  const mention = mentionAt(value, caret);
  if (mentionClosedAt != null && mention?.start !== mentionClosedAt) setMentionClosedAt(null);
  const matches = mention && mention.start !== mentionClosedAt ? rankMembers(members, mention.query) : [];
  const mentionPick = Math.min(mentionIndex, matches.length - 1);

  function syncCaret(ta: HTMLTextAreaElement) {
    setCaret(ta.selectionStart === ta.selectionEnd ? ta.selectionStart : -1);
  }

  function change(ta: HTMLTextAreaElement) {
    const v = ta.value;
    setError('');
    syncCaret(ta);
    setMentionIndex(0);
    if (editing) return setEditText(v);
    setText(v);
    if (v) drafts.set(conversationId, v);
    else drafts.delete(conversationId);
    // At most one typing event every 2 s; receivers show it for 4 s.
    if (v && Date.now() - lastTyping.current > TYPING_EVERY_MS) {
      lastTyping.current = Date.now();
      emit('typing', { conversationId }).catch(() => {});
    }
  }

  // Grows with the text; CSS caps it at about 40% of the viewport, then it scrolls.
  useLayoutEffect(() => {
    const ta = ref.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }, [value]);

  // Focus on open (not on touch screens: that would pop the keyboard up) and when reply/edit starts.
  useEffect(() => {
    if (finePointer()) ref.current?.focus();
  }, []);

  useEffect(() => {
    const ta = ref.current;
    if (!action || !ta) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }, [action]);

  /* Typing indicator: other people's typing events, each shown for 4 s after the last one. */

  useEffect(() => {
    const onTyping = (t: { conversationId: number; userId: number }) => {
      if (t.conversationId !== conversationId || t.userId === meId) return;
      setTypers((prev) => new Map(prev).set(t.userId, Date.now() + TYPING_SHOWN_MS));
    };
    // Their message arrived: they are done typing it.
    const onMessage = (m: Message) => {
      if (m.conversationId !== conversationId) return;
      setTypers((prev) => {
        if (!prev.has(m.userId)) return prev;
        const next = new Map(prev);
        next.delete(m.userId);
        return next;
      });
    };
    on('typing', onTyping);
    on('msg:new', onMessage);
    return () => {
      off('typing', onTyping);
      off('msg:new', onMessage);
    };
  }, [conversationId, meId]);

  useEffect(() => {
    if (typers.size === 0) return;
    const next = Math.min(...typers.values());
    const t = window.setTimeout(
      () => setTypers((prev) => new Map([...prev].filter(([, until]) => until > Date.now()))),
      Math.max(0, next - Date.now()) + 50,
    );
    return () => window.clearTimeout(t);
  }, [typers]);

  /* Attachments */

  function patchPending(key: number, patch: Partial<Pending>) {
    setPending((list) => list.map((p) => (p.key === key ? { ...p, ...patch } : p)));
  }

  function addFiles(files: File[]) {
    if (files.length === 0) return;
    if (editing) return setError("Files can't be added while editing a message.");
    const room = MAX_FILES - pendingRef.current.length;
    if (files.length > room) setError(`Up to ${MAX_FILES} files per message.`);
    for (const file of files.slice(0, Math.max(0, room))) {
      const key = ++chipSeq;
      const abort = new AbortController();
      const preview = PREVIEW_TYPES.has(file.type) ? URL.createObjectURL(file) : undefined;
      const item: Pending = { key, file, preview, progress: 0, status: 'uploading', abort };
      pendingRef.current = [...pendingRef.current, item];
      setPending((list) => [...list, item]);
      upload(conversationId, file, (f) => patchPending(key, { progress: f }), abort.signal)
        .then((a) => patchPending(key, { status: 'done', progress: 1, attachmentId: a.id }))
        .catch((err: unknown) => {
          if (abort.signal.aborted) return;
          const msg = uploadError(err);
          patchPending(key, { status: 'error', error: msg });
          setError(
            msg === 'Too large' ? `"${file.name}" is too large to upload.` : `"${file.name}" was not uploaded: ${msg}`,
          );
        });
    }
  }

  function removeFile(key: number) {
    const p = pendingRef.current.find((x) => x.key === key);
    if (p) dropPending(p);
    setPending((list) => list.filter((x) => x.key !== key));
    setError('');
  }

  useImperativeHandle(handleRef, () => ({ addFiles }));

  // Unmount (conversation switch, sign-out): stop the uploads and free the thumbnails.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pendingRef.current.forEach(dropPending);
    };
  }, []);

  // Send waits until every file is uploaded (or failed or removed).
  const uploading = pending.some((p) => p.status === 'uploading');

  function onFileInput(e: ChangeEvent<HTMLInputElement>) {
    const files = [...(e.target.files ?? [])];
    e.target.value = '';
    addFiles(files);
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = [...e.clipboardData.files];
    // Office apps (Excel, Word) copy text, HTML and an image of it: paste the text then.
    // A browser "Copy image" (HTML only) or a Finder file (plain name only) still uploads.
    const types = e.clipboardData.types;
    if (files.length === 0 || (types.includes('text/plain') && types.includes('text/html'))) return;
    e.preventDefault();
    addFiles(files);
  }

  /* Sending */

  function submit() {
    if (saving) return;
    if (editing) {
      if (!editText.trim()) return;
      if (editText === editing.body) return onCancelAction();
      setSaving(true);
      emit('msg:edit', { messageId: editing.id, body: editText })
        .then(() => onCancelAction())
        .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not save'))
        .finally(() => setSaving(false));
      return;
    }

    const files = pending;
    if ((!text.trim() && files.length === 0) || uploading) return;
    if (files.some((p) => p.status === 'error')) return setError('Remove the files that could not be uploaded first.');
    sendNow(text, action?.kind === 'reply' ? action.message.id : undefined, files);
  }

  /** Sends a new message; the text (and the files) come back if the server refuses it. */
  function sendNow(body: string, replyToId: number | undefined, files: Pending[]) {
    const epoch = draftsEpoch;
    const sent = new Set(files.map((p) => p.key));
    setText('');
    drafts.delete(conversationId);
    pendingRef.current = pendingRef.current.filter((p) => !sent.has(p.key));
    setPending((list) => list.filter((p) => !sent.has(p.key)));
    lastTyping.current = 0;
    const attachmentIds = files.map((p) => p.attachmentId!);
    emit('msg:send', {
      conversationId,
      body,
      ...(replyToId != null ? { replyToId } : {}),
      ...(attachmentIds.length ? { attachmentIds } : {}),
    })
      .then((m) => {
        files.forEach(dropPending);
        const cur = actionRef.current;
        if (mounted.current && replyToId != null && cur?.kind === 'reply' && cur.message.id === replyToId) onCancelAction();
        onSent(m);
      })
      .catch((err: unknown) => {
        if (epoch !== draftsEpoch) return files.forEach(dropPending);
        // The composer is gone (conversation switch): keep the text as that conversation's draft, free the files.
        if (!mounted.current) {
          files.forEach(dropPending);
          if (body && !drafts.has(conversationId)) drafts.set(conversationId, body);
          return;
        }
        setText((cur) => {
          const restored = cur.trim() ? cur : body;
          drafts.set(conversationId, restored);
          return restored;
        });
        pendingRef.current = [...files, ...pendingRef.current];
        setPending((cur) => [...files, ...cur]);
        setError(err instanceof Error ? `Not sent: ${err.message}` : 'Not sent');
      });
  }

  function pickMention(u: PublicUser) {
    const ta = ref.current;
    if (!ta || !mention) return;
    replaceRange(ta, mention.start, caret, `@${u.handle} `);
  }

  function insertEmoji(emoji: string) {
    const ta = ref.current;
    if (!ta) return;
    replaceRange(ta, ta.selectionStart, ta.selectionEnd, emoji);
    setEmojiAnchor(null);
  }

  function closeEmoji() {
    setEmojiAnchor(null);
    if (finePointer()) ref.current?.focus();
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // An IME (e.g. Vietnamese Telex) uses Enter and Esc to commit or cancel its composition.
    // Safari sends the commit keydown with isComposing false but keyCode 229.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const ta = e.currentTarget;

    if (matches.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setMentionIndex((mentionPick + step + matches.length) % matches.length);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        pickMention(matches[mentionPick]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionClosedAt(mention!.start);
        return;
      }
    }

    const format = shortcutOf(e);
    if (format) {
      e.preventDefault();
      applyFormat(ta, format);
    } else if (e.key === 'Enter' && !e.shiftKey) {
      // Inside an unclosed ``` fence, Enter is a newline (the native one, so undo keeps working).
      if (inOpenFence(ta.value, ta.selectionStart)) return;
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape') {
      if (emojiAnchor) {
        e.preventDefault();
        closeEmoji();
      } else if (action) {
        e.preventDefault();
        onCancelAction();
      }
    } else if (e.key === 'ArrowUp' && !value && !action && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      if (onEditLast()) e.preventDefault();
    }
  }

  const author = action ? (users.get(action.message.userId)?.displayName ?? 'Unknown') : '';
  const typingIds = [...typers.keys()];
  const canSend = editing ? !!editText.trim() : !!text.trim() || pending.length > 0;
  const keep = (e: { preventDefault: () => void }) => e.preventDefault();

  return (
    <div className={formatOpen ? 'composer format-open' : 'composer'}>
      <div className="composer-typing" aria-live="polite">
        {typingIds.length > 0 && typingText(typingIds, users)}
      </div>

      {matches.length > 0 && (
        <ul className="mention-list" role="listbox" aria-label="Mention someone">
          {matches.map((u, i) => (
            <li
              key={u.id}
              role="option"
              aria-selected={i === mentionPick}
              className={i === mentionPick ? 'mention-item active' : 'mention-item'}
              onMouseDown={keep}
              onMouseEnter={() => setMentionIndex(i)}
              onClick={() => pickMention(u)}
            >
              <Avatar name={u.displayName} colorKey={u.handle} size="sm" src={avatarUrl(u.avatar)} />
              <span className="mention-name">{u.displayName}</span>
              <span className="mention-handle">@{u.handle}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="composer-box">
        {action && (
          <div className="composer-bar">
            <div className="composer-bar-text">
              {action.kind === 'edit' ? (
                <strong>Editing message</strong>
              ) : (
                <>
                  <strong>Replying to {author}</strong>
                  <span className="composer-bar-snippet">{plainText(action.message.body)}</span>
                </>
              )}
            </div>
            <button className="btn btn-icon composer-bar-close" type="button" onClick={onCancelAction} aria-label="Cancel" title="Cancel (Esc)">
              ✕
            </button>
          </div>
        )}
        {pending.length > 0 && (
          <div className="composer-files">
            {pending.map((p) => (
              <div className={`file-chip ${p.status}`} key={p.key} title={p.error ? `${p.file.name}: ${p.error}` : p.file.name}>
                {p.preview ? (
                  <img className="file-chip-thumb" src={p.preview} alt="" />
                ) : (
                  <span className="file-chip-thumb file-chip-icon" aria-hidden="true">
                    {icon(<path d="M11.5 3H6a1.5 1.5 0 0 0-1.5 1.5v11A1.5 1.5 0 0 0 6 17h8a1.5 1.5 0 0 0 1.5-1.5V7zM11.5 3v4h4" />)}
                  </span>
                )}
                <span className="file-chip-text">
                  <span className="file-chip-name">{p.file.name}</span>
                  <span className="file-chip-meta">
                    {p.status === 'uploading' ? `${Math.round(p.progress * 100)}%` : p.status === 'error' ? p.error : 'Ready'}
                  </span>
                </span>
                <button
                  className="file-chip-remove"
                  type="button"
                  onMouseDown={keep}
                  onClick={() => removeFile(p.key)}
                  aria-label={`Remove ${p.file.name}`}
                  title="Remove"
                >
                  ✕
                </button>
                {p.status === 'uploading' && <span className="file-chip-bar" style={{ transform: `scaleX(${p.progress})` }} />}
              </div>
            ))}
          </div>
        )}

        <textarea
          ref={ref}
          className="composer-input"
          rows={1}
          value={value}
          placeholder={placeholder}
          aria-label={placeholder}
          onChange={(e) => change(e.target)}
          onSelect={(e) => syncCaret(e.currentTarget)}
          onBlur={() => setCaret(-1)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          enterKeyHint="send"
          aria-autocomplete="list"
          aria-expanded={matches.length > 0}
        />

        <div className="composer-tools">
          <button
            className="tool-btn composer-aa"
            type="button"
            onMouseDown={keep}
            onClick={() => setFormatOpen((o) => !o)}
            aria-label="Formatting"
            aria-pressed={formatOpen}
            title="Formatting"
          >
            Aa
          </button>
          <div className="composer-format" role="toolbar" aria-label="Formatting">
            {FORMATS.map((f) => {
              const title = f.keys ? `${f.label} (${keyLabel(f.keys)})` : f.label;
              return (
                <button
                  key={f.id}
                  className="tool-btn"
                  type="button"
                  onMouseDown={keep}
                  onClick={() => ref.current && applyFormat(ref.current, f.id)}
                  aria-label={title}
                  title={title}
                >
                  {f.icon}
                </button>
              );
            })}
          </div>
          <span className="composer-tools-gap" />
          <button
            ref={emojiBtn}
            className="tool-btn"
            type="button"
            onMouseDown={keep}
            onClick={() => (emojiAnchor ? closeEmoji() : setEmojiAnchor(emojiBtn.current!.getBoundingClientRect()))}
            aria-label="Emoji"
            aria-expanded={emojiAnchor != null}
            title="Emoji"
          >
            {icon(<path d="M10 17.5a7.5 7.5 0 1 1 0-15 7.5 7.5 0 0 1 0 15ZM7 11.5s1 1.8 3 1.8 3-1.8 3-1.8M7.5 8h.01M12.5 8h.01" />)}
          </button>
          <button
            className="tool-btn"
            type="button"
            onMouseDown={keep}
            onClick={() => fileRef.current?.click()}
            disabled={editing != null}
            aria-label="Attach files"
            title="Attach files (or paste, or drop them here)"
          >
            {icon(<path d="m16 9.5-5.8 5.8a3.8 3.8 0 0 1-5.4-5.4l6.3-6.3a2.5 2.5 0 0 1 3.6 3.6l-6.2 6.2a1.3 1.3 0 0 1-1.8-1.8L12 6.3" />)}
          </button>
          <input ref={fileRef} className="composer-file-input" type="file" multiple hidden onChange={onFileInput} tabIndex={-1} />
          <button
            className="btn btn-primary composer-send"
            type="button"
            onClick={submit}
            onMouseDown={keep}
            disabled={!canSend || saving || (!editing && uploading)}
            aria-label={editing ? 'Save' : 'Send'}
            title={editing ? 'Save (Enter)' : 'Send (Enter)'}
          >
            <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
              <path d="M3 10 17 3l-4 14-3-6zM10 11l7-8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
      </div>
      {uploading && !editing && <p className="hint composer-hint">Uploading… you can send when the files are ready.</p>}
      {error && <p className="error composer-error">{error}</p>}

      {emojiAnchor && <EmojiPopover anchor={emojiAnchor} toggle={emojiBtn} onPick={insertEmoji} onClose={closeEmoji} />}
    </div>
  );
}

/* Emoji picker */

let pickerModule: Promise<typeof import('emoji-picker-element')> | null = null;
const POPOVER_W = 344;
const POPOVER_H = 400;

/**
 * emoji-picker-element in a floating panel next to `anchor` (a bottom sheet on narrow screens). Its data
 * is the JSON bundled with the app, so it works offline. Closes on Esc and on a press outside it
 * (except on `toggle`, the button that opened it, which closes it itself).
 */
export function EmojiPopover({
  anchor,
  toggle,
  onPick,
  onClose,
}: {
  anchor: DOMRect;
  toggle?: RefObject<HTMLElement | null>;
  onPick: (emoji: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [pos, setPos] = useState<CSSProperties | null>(null);
  const cb = useRef({ onPick, onClose, toggle });
  cb.current = { onPick, onClose, toggle };

  useEffect(() => {
    let alive = true;
    let picker: HTMLElement | null = null;
    pickerModule ??= import('emoji-picker-element');
    pickerModule
      .then(({ Picker }) => {
        const host = hostRef.current;
        if (!alive || !host) return;
        const p = new Picker({ dataSource: emojiDataUrl });
        p.addEventListener('emoji-click', (e) => {
          if (e.detail.unicode) cb.current.onPick(e.detail.unicode);
        });
        host.appendChild(p);
        picker = p;
        setLoaded(true);
        if (finePointer()) requestAnimationFrame(() => p.shadowRoot?.querySelector<HTMLInputElement>('input')?.focus());
      })
      .catch(() => {
        pickerModule = null;
      });
    return () => {
      alive = false;
      picker?.remove();
    };
  }, []);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (ref.current?.contains(t) || cb.current.toggle?.current?.contains(t)) return;
      cb.current.onClose();
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') cb.current.onClose();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  // Above the anchor when it fits, else below; right-aligned with it, kept inside the viewport.
  useLayoutEffect(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (vw < 480) return setPos(null);
    const w = Math.min(POPOVER_W, vw - 16);
    const h = Math.min(POPOVER_H, vh - 16);
    const left = Math.min(Math.max(8, anchor.right - w), vw - w - 8);
    const top = anchor.top - h - 8 >= 8 ? anchor.top - h - 8 : Math.max(8, Math.min(anchor.bottom + 8, vh - h - 8));
    setPos({ left, top, width: w, height: h });
  }, [anchor]);

  return createPortal(
    <div
      ref={ref}
      className={pos ? 'emoji-popover' : 'emoji-popover sheet'}
      style={pos ?? undefined}
      role="dialog"
      aria-label="Emoji"
    >
      {!loaded && <div className="spinner emoji-popover-spinner" aria-hidden="true" />}
      <div className="emoji-popover-host" ref={hostRef} />
    </div>,
    document.body,
  );
}
