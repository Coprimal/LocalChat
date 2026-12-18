import { useEffect, useRef, useState, type FormEvent } from 'react';
import logoUrl from '../assets/logo_512.png';
import { ApiError, avatarUrl, forget, getAdminLink, getKnown, HANDLE_RE, handleFromName, join, resume, type Me } from './api.ts';
import { Avatar } from './Sidebar.tsx';

type Field = 'name' | 'handle' | 'password' | 'known';
type Problem = { field: Field | null; message: string };

const TAKEN =
  'This handle is taken. Enter its password, or open LocalChat in the browser and address you joined with.';
const BAD_HANDLE = 'Use 1-32 letters a-z, digits, "_", "." or "-".';

/** A random 4-digit number for an anonymous join (getRandomValues also works over http). */
const anonNumber = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, '0');

/** Turns a failed join into a message and the field it belongs to. */
function problemOf(err: unknown): Problem & { focusPassword?: boolean } {
  if (!(err instanceof ApiError)) return { field: null, message: "Can't reach LocalChat. Check your connection." };
  const { status, body } = err;
  if (status === 409) return { field: 'handle', message: TAKEN, focusPassword: body.hasPassword === true };
  if (status === 401) return { field: 'password', message: 'Wrong password', focusPassword: true };
  if (status === 429) return { field: 'password', message: `Too many attempts, try again in ${body.retryAfter ?? 30} s` };
  if (status === 400) {
    if (body.error === 'invalid name') return { field: 'name', message: 'Enter a name of 1-64 characters.' };
    if (body.error === 'invalid handle') return { field: 'handle', message: BAD_HANDLE };
    if (body.error === 'invalid password') return { field: 'password', message: 'Use at least 6 characters.' };
  }
  return { field: null, message: 'Something went wrong. Please try again.' };
}

export function Join({ onJoined }: { onJoined: (me: Me) => void }) {
  const [displayName, setDisplayName] = useState('');
  const [typedHandle, setTypedHandle] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  // Nicks logged out on this browser: one click opens them again.
  const [known, setKnown] = useState<Me[]>([]);
  const [opening, setOpening] = useState<number | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);

  // On the server machine only: a shortcut to the admin page (hidden until its address is known).
  const [adminLink, setAdminLink] = useState<string | null>(null);

  useEffect(() => {
    getKnown()
      .then(setKnown)
      .catch(() => {});
    getAdminLink()
      .then(setAdminLink)
      .catch(() => {});
  }, []);

  // Derived from the name until the handle is edited by hand.
  const handle = typedHandle ?? handleFromName(displayName);

  function edit<T>(setter: (v: T) => void, value: T) {
    setter(value);
    if (problem) setProblem(null);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || opening !== null) return;
    const name = displayName.trim();
    if (!name) return setProblem({ field: 'name', message: 'Enter your name.' });
    if (!HANDLE_RE.test(handle)) return setProblem({ field: 'handle', message: BAD_HANDLE });
    if (password && password.length < 6) return setProblem({ field: 'password', message: 'Use at least 6 characters.' });

    setBusy(true);
    setProblem(null);
    try {
      onJoined(await join({ displayName: name, handle, password: password || undefined }));
    } catch (err) {
      const p = problemOf(err);
      setProblem({ field: p.field, message: p.message });
      if (p.focusPassword) requestAnimationFrame(() => passwordRef.current?.focus());
    } finally {
      setBusy(false);
    }
  }

  // One click, nothing to type: a new nick "Anonymous #4821" (@anon-4821) with no password.
  async function joinAnonymously() {
    if (busy || opening !== null) return;
    setBusy(true);
    setProblem(null);
    try {
      // A number whose handle is taken answers 409: try another one.
      for (let attempt = 1; ; attempt++) {
        try {
          const n = anonNumber();
          return onJoined(await join({ displayName: `Anonymous #${n}`, handle: `anon-${n}` }));
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 409) || attempt === 3) throw err;
        }
      }
    } catch (err) {
      setProblem({ field: null, message: problemOf(err).message });
    } finally {
      setBusy(false);
    }
  }

  async function open(user: Me) {
    if (busy || opening !== null) return;
    if (user.hasPassword) {
      // A nick with a password still needs it: fill in the form and ask for it.
      setDisplayName(user.displayName);
      setTypedHandle(user.handle);
      setPassword('');
      setProblem({ field: 'password', message: `Enter the password of @${user.handle}.` });
      requestAnimationFrame(() => passwordRef.current?.focus());
      return;
    }
    setOpening(user.id);
    setProblem(null);
    try {
      onJoined(await resume(user.id));
    } catch (err) {
      setOpening(null);
      if (err instanceof ApiError && err.status === 404) {
        setKnown((list) => list.filter((u) => u.id !== user.id));
        setProblem({ field: 'known', message: `@${user.handle} can no longer be opened from this browser.` });
      } else {
        setProblem({ field: 'known', message: problemOf(err).message });
      }
    }
  }

  function remove(user: Me) {
    setRemoving(null);
    setKnown((list) => list.filter((u) => u.id !== user.id));
    forget(user.id).catch(() => {});
  }

  const errorFor = (field: Field) =>
    problem?.field === field ? (
      <p className="error" role="alert">
        {problem.message}
      </p>
    ) : null;

  return (
    <main className="join">
      {adminLink && (
        // The admin page opens only at localhost (not at the network address this page may have been opened with).
        <a className="btn join-admin" href={adminLink}>
          <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">
            <path
              d="M10 2.5 3.5 5v4.6c0 4 2.8 7 6.5 7.9 3.7-.9 6.5-3.9 6.5-7.9V5L10 2.5Z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinejoin="round"
            />
          </svg>
          Admin
        </a>
      )}
      <form className="join-card" onSubmit={submit} noValidate>
        <img className="join-logo" src={logoUrl} alt="" width={120} height={120} />
        <h1 className="join-title">LocalChat</h1>
        <p className="join-tagline">Chat with everyone on your Wi-Fi.</p>

        {known.length > 0 && (
          <section className="known" aria-label="Names used in this browser">
            <span className="label">Continue as</span>
            <ul className="known-list">
              {known.map((u) =>
                removing === u.id ? (
                  <li key={u.id} className="known-confirm">
                    <p className="hint">
                      {u.hasPassword
                        ? `Remove ${u.displayName} from this browser? You can sign in again with its password.`
                        : `Remove ${u.displayName} from this browser? It has no password, so no one can open it again.`}
                    </p>
                    <div className="known-confirm-actions">
                      <button className="btn" type="button" onClick={() => setRemoving(null)} autoFocus>
                        Cancel
                      </button>
                      <button className="btn btn-danger" type="button" onClick={() => remove(u)}>
                        Remove
                      </button>
                    </div>
                  </li>
                ) : (
                  <li key={u.id} className="known-item">
                    <button
                      className="known-open"
                      type="button"
                      onClick={() => open(u)}
                      disabled={opening !== null || busy}
                      aria-busy={opening === u.id}
                    >
                      <Avatar name={u.displayName} colorKey={u.handle} src={avatarUrl(u.avatar)} />
                      <span className="known-names">
                        <span className="known-name">{u.displayName}</span>
                        <span className="hint">@{u.handle}</span>
                      </span>
                      {opening === u.id && <span className="spinner" aria-hidden="true" />}
                    </button>
                    <button
                      className="btn btn-icon"
                      type="button"
                      onClick={() => setRemoving(u.id)}
                      disabled={opening !== null}
                      aria-label={`Remove ${u.displayName} from this browser`}
                    >
                      <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">
                        <path d="m5 5 10 10M15 5 5 15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                      </svg>
                    </button>
                  </li>
                ),
              )}
            </ul>
            {errorFor('known')}
            <p className="join-or">or join with another name</p>
          </section>
        )}
        {known.length === 0 && errorFor('known')}

        <label className="field">
          <span className="label">Your name</span>
          <input
            className="input"
            value={displayName}
            onChange={(e) => edit(setDisplayName, e.target.value)}
            placeholder="e.g. Thi"
            maxLength={64}
            autoComplete="nickname"
            autoFocus
            aria-invalid={problem?.field === 'name'}
          />
          {errorFor('name')}
        </label>

        <label className="field">
          <span className="label">Handle</span>
          <span className="handle-input">
            <span className="handle-at">@</span>
            <input
              className="input"
              value={handle}
              onChange={(e) => {
                edit<string | null>(setTypedHandle, handleFromName(e.target.value));
              }}
              placeholder="thi"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={problem?.field === 'handle'}
            />
          </span>
          {errorFor('handle') ?? <span className="hint">Others mention you with @{handle || 'handle'}.</span>}
        </label>

        <label className="field">
          <span className="label">Password (optional, min 6)</span>
          <input
            ref={passwordRef}
            className="input"
            type="password"
            value={password}
            onChange={(e) => edit(setPassword, e.target.value)}
            autoComplete="current-password"
            aria-invalid={problem?.field === 'password'}
          />
          {errorFor('password') ?? <span className="hint">Lets you sign in from other devices.</span>}
        </label>

        {problem?.field === null && (
          <p className="error" role="alert">
            {problem.message}
          </p>
        )}

        <button className="btn btn-primary join-submit" type="submit" disabled={busy || opening !== null}>
          {busy && <span className="spinner" aria-hidden="true" />}
          {busy ? 'Joining…' : 'Join'}
        </button>
        <button className="btn join-anon" type="button" onClick={joinAnonymously} disabled={busy || opening !== null}>
          Join anonymously
        </button>

        <p className="hint join-note">LAN only: don't reuse a real password.</p>
      </form>
    </main>
  );
}
