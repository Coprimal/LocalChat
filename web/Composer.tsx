import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { emit, type Message, type PublicUser } from './api.ts';
import { plainText } from './markdown.ts';

/** Reply to or edit one message; set by the message toolbar, cleared by the composer. */
export type ComposeAction = { kind: 'reply' | 'edit'; message: Message };

type Props = {
  conversationId: number;
  placeholder: string;
  users: Map<number, PublicUser>;
  action: ComposeAction | null;
  onCancelAction: () => void;
  onSent: (m: Message) => void;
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

export function Composer({ conversationId, placeholder, users, action, onCancelAction, onSent }: Props) {
  const [text, setText] = useState(() => drafts.get(conversationId) ?? '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  // Edit mode works on its own copy, so the conversation's draft survives an edit.
  const editing = action?.kind === 'edit' ? action.message : null;
  const [editFor, setEditFor] = useState<number | null>(null);
  const [editText, setEditText] = useState('');
  if ((editing?.id ?? null) !== editFor) {
    setEditFor(editing?.id ?? null);
    setEditText(editing?.body ?? '');
  }

  const value = editing ? editText : text;

  function change(v: string) {
    setError('');
    if (editing) return setEditText(v);
    setText(v);
    if (v) drafts.set(conversationId, v);
    else drafts.delete(conversationId);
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

  function submit() {
    if (!value.trim() || saving) return;
    if (editing) {
      if (editText === editing.body) return onCancelAction();
      setSaving(true);
      emit('msg:edit', { messageId: editing.id, body: editText })
        .then(() => onCancelAction())
        .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not save'))
        .finally(() => setSaving(false));
      return;
    }

    // The text goes out exactly as typed; it comes back if the server refuses it.
    const body = text;
    const reply = action?.kind === 'reply' ? action : null;
    const epoch = draftsEpoch;
    setText('');
    drafts.delete(conversationId);
    emit('msg:send', { conversationId, body, ...(reply ? { replyToId: reply.message.id } : {}) })
      .then((m) => {
        if (reply) onCancelAction();
        onSent(m);
      })
      .catch((err: unknown) => {
        if (epoch !== draftsEpoch) return;
        setText((cur) => {
          const restored = cur.trim() ? cur : body;
          drafts.set(conversationId, restored);
          return restored;
        });
        setError(err instanceof Error ? `Not sent: ${err.message}` : 'Not sent');
      });
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // An IME (e.g. Vietnamese Telex) uses Enter and Esc to commit or cancel its composition.
    // Safari sends the commit keydown with isComposing false but keyCode 229.
    const composing = e.nativeEvent.isComposing || e.keyCode === 229;
    if (e.key === 'Enter' && !e.shiftKey && !composing) {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape' && action && !composing) {
      e.preventDefault();
      onCancelAction();
    }
  }

  const author = action ? (users.get(action.message.userId)?.displayName ?? 'Unknown') : '';

  return (
    <div className="composer">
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
      <div className="composer-box">
        <textarea
          ref={ref}
          className="composer-input"
          rows={1}
          value={value}
          placeholder={placeholder}
          aria-label={placeholder}
          onChange={(e) => change(e.target.value)}
          onKeyDown={onKeyDown}
          enterKeyHint="send"
        />
        <button
          className="btn btn-primary composer-send"
          type="button"
          onClick={submit}
          onMouseDown={(e) => e.preventDefault()}
          disabled={!value.trim() || saving}
          aria-label={editing ? 'Save' : 'Send'}
          title={editing ? 'Save (Enter)' : 'Send (Enter)'}
        >
          <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
            <path d="M3 10 17 3l-4 14-3-6zM10 11l7-8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
      {error && <p className="error composer-error">{error}</p>}
    </div>
  );
}
