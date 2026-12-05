import { useEffect, useState, type FormEvent } from 'react';
import { ApiError, getHttps, handoff, peekHandoff, redeemHandoff, type Me } from './api.ts';
import { Modal } from './Dialogs.tsx';

// Notifications and the installable app need a secure context: over plain HTTP the page moves to HTTPS once this
// browser trusts the server's certificate, else a banner offers the setup guide. The HTTPS page never probes.

const path = location.pathname.replace(/\/+$/, '');
const DISMISSED = 'localchat:setup-banner-dismissed';

/** This host's HTTPS origin and whether this browser trusts its certificate; null when HTTPS is off. */
export async function probeHttps(): Promise<{ origin: string; trusted: boolean } | null> {
  const port = await getHttps().then(
    (r) => r.port,
    () => null,
  );
  if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port >= 65536) return null;
  // The same host name as this page: a handoff token only works from the IP it was issued to.
  const origin = `https://${location.hostname}${port === 443 ? '' : `:${port}`}`;
  const url = new URL(origin);
  if (url.hostname !== location.hostname || url.username) return null;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 2500);
  try {
    // An opaque answer is enough: the fetch fails when the certificate isn't trusted or nothing answers.
    await fetch(`${origin}/api/https`, { mode: 'no-cors', cache: 'no-store', signal: abort.signal });
    return { origin, trusted: true };
  } catch {
    return { origin, trusted: false };
  } finally {
    clearTimeout(timer);
  }
}

/** Opens the HTTPS page; a signed-in session goes along as a one-time token in the fragment (never sent to a server). */
export async function upgradeTo(origin: string): Promise<void> {
  const token = await handoff().catch(() => null);
  location.replace(`${origin}/${token ? `#handoff=${token}` : ''}`);
}

// Once per page load, beside getMe: the first render never waits for it. Not in a secure context, on the admin page or
// on the setup guide (it stays readable; its Check again button probes).
const probe = !isSecureContext && path !== '/admin' && path !== '/setup' ? probeHttps() : Promise.resolve(null);
void probe.then((p) => {
  if (p?.trusted) void upgradeTo(p.origin);
});

// The HTTPS page reads the token once and drops it from the address bar and history at once.
const handoffToken = /^#handoff=([\w-]+)$/.exec(location.hash)?.[1];
if (handoffToken) history.replaceState(history.state, '', location.pathname + location.search);
const offer =
  handoffToken && location.protocol === 'https:' ? peekHandoff(handoffToken).catch(() => null) : Promise.resolve(null);

function dismissed(): boolean {
  try {
    return localStorage.getItem(DISMISSED) === '1';
  } catch {
    return false;
  }
}

/** Over plain HTTP when this browser doesn't trust the HTTPS certificate: a link to the setup guide, until dismissed. */
export function SetupBanner() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    let live = true;
    void probe.then((p) => {
      if (live && p && !p.trusted && !dismissed()) setShow(true);
    });
    return () => {
      live = false;
    };
  }, []);

  function dismiss() {
    setShow(false);
    try {
      localStorage.setItem(DISMISSED, '1');
    } catch {
      // Storage disabled (private mode): it comes back on the next load.
    }
  }

  if (!show) return null;
  return (
    <div className="setup-banner" role="status">
      <a className="setup-banner-link" href="/setup">
        Enable app &amp; notifications
      </a>
      <button className="btn btn-icon" type="button" onClick={dismiss} aria-label="Dismiss">
        <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true">
          <path d="m5 5 10 10M15 5 5 15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}

/**
 * On the HTTPS page opened from the HTTP one: asks before signing in with the session it carries, or adding it to
 * this browser's names. `me` is undefined while the session loads, null when signed out.
 */
export function HandoffPrompt({ me, onSignedIn }: { me: Me | null | undefined; onSignedIn: () => void }) {
  const [from, setFrom] = useState<{ handle: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // An expired or used token can't be tried again; a network error can.
  const [error, setError] = useState<'expired' | 'network' | null>(null);

  useEffect(() => {
    let live = true;
    void offer.then((o) => live && setFrom(o));
    return () => {
      live = false;
    };
  }, []);

  if (!handoffToken || !from || me === undefined || me?.handle === from.handle) return null;
  const token = handoffToken;
  const signedIn = me !== null;

  function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    redeemHandoff(token).then(
      () => {
        setFrom(null);
        if (!signedIn) onSignedIn();
      },
      (err) => {
        setBusy(false);
        setError(err instanceof ApiError && err.status === 400 ? 'expired' : 'network');
      },
    );
  }

  const close = () => !busy && setFrom(null);

  return (
    <Modal title={signedIn ? `Add @${from.handle} to this browser?` : `Continue as @${from.handle}?`} onClose={close}>
      <form className="modal-form" onSubmit={submit} noValidate>
        <p className="modal-text">
          {signedIn
            ? `${from.name} joins the names used in this browser. You stay signed in as @${me.handle}.`
            : `You are signed in as ${from.name} on the page you came from.`}
        </p>
        {error && (
          <p className="error" role="alert">
            {error === 'expired'
              ? "That didn't work: the session from the other page has expired."
              : "Couldn't reach LocalChat. Try again."}
          </p>
        )}
        <div className="modal-actions">
          {/* The focus starts here: a stray Enter must not sign in. */}
          <button className="btn" type="button" onClick={close} autoFocus>
            Not now
          </button>
          <button className="btn btn-primary" type="submit" disabled={busy || error === 'expired'}>
            Continue
          </button>
        </div>
      </form>
    </Modal>
  );
}
