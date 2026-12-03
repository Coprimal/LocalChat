import { useRef, useState, type FormEvent } from 'react';
import logoUrl from '../assets/logo_512.png';
import { ApiError, HANDLE_RE, handleFromName, join, type Me } from './api.ts';

type Field = 'name' | 'handle' | 'password';
type Problem = { field: Field | null; message: string };

const TAKEN =
  'This handle is taken. Enter its password, or open LocalChat from the device and address you joined with.';
const BAD_HANDLE = 'Use 1-32 letters a-z, digits, "_", "." or "-".';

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

  // Derived from the name until the handle is edited by hand.
  const handle = typedHandle ?? handleFromName(displayName);

  function edit<T>(setter: (v: T) => void, value: T) {
    setter(value);
    if (problem) setProblem(null);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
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

  const errorFor = (field: Field) =>
    problem?.field === field ? (
      <p className="error" role="alert">
        {problem.message}
      </p>
    ) : null;

  return (
    <main className="join">
      <form className="join-card" onSubmit={submit} noValidate>
        <img className="join-logo" src={logoUrl} alt="" width={120} height={120} />
        <h1 className="join-title">LocalChat</h1>
        <p className="join-tagline">Chat with everyone on your Wi-Fi.</p>

        <label className="field">
          <span className="label">Your name</span>
          <input
            className="input"
            value={displayName}
            onChange={(e) => edit(setDisplayName, e.target.value)}
            placeholder="e.g. Anh Thư"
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
              placeholder="handle"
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

        <button className="btn btn-primary join-submit" type="submit" disabled={busy}>
          {busy && <span className="spinner" aria-hidden="true" />}
          {busy ? 'Joining…' : 'Join'}
        </button>

        <p className="hint join-note">LAN only: don't reuse a real password.</p>
      </form>
    </main>
  );
}
