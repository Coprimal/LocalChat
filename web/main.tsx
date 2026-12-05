import { lazy, StrictMode, Suspense, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import logoUrl from '../assets/logo_512.png';
import { ApiError, connectSocket, disconnectSocket, getMe, socket, type Me } from './api.ts';
import { App } from './App.tsx';
import { clearDrafts } from './Composer.tsx';
import { Join } from './Join.tsx';
import { HandoffPrompt, SetupBanner } from './Upgrade.tsx';
import './styles.css';

// The admin page (local only) and the setup guide load on their own: chat users never download them.
const Admin = lazy(() => import('./Admin.tsx'));
const Setup = lazy(() => import('./Setup.tsx'));
const page = location.pathname.replace(/\/+$/, '');
const isAdmin = page === '/admin';
const isSetup = page === '/setup';

type Session = { status: 'loading' } | { status: 'error' } | { status: 'out' } | { status: 'in'; me: Me };

function Splash({ onRetry }: { onRetry?: () => void }) {
  return (
    <main className="splash">
      <img className="splash-logo" src={logoUrl} alt="" width={96} height={96} />
      <h1>LocalChat</h1>
      {onRetry ? (
        <>
          <p className="error">Can't reach LocalChat. Is the server still running?</p>
          <button className="btn" type="button" onClick={onRetry}>
            Try again
          </button>
        </>
      ) : (
        <div className="spinner" role="status" aria-label="Loading" />
      )}
    </main>
  );
}

function Root() {
  const [session, setSession] = useState<Session>({ status: 'loading' });

  function load() {
    setSession({ status: 'loading' });
    getMe()
      .then((me) => setSession({ status: 'in', me }))
      .catch((err) => setSession({ status: err instanceof ApiError && err.status === 401 ? 'out' : 'error' }));
  }

  useEffect(load, []);

  const signedIn = session.status === 'in';
  useEffect(() => {
    if (!signedIn) return;
    connectSocket();
    // The server refuses the socket once this device is signed out (logout elsewhere, reset-user).
    const onError = (err: Error) => {
      if (err.message === 'unauthorized') {
        clearDrafts();
        setSession({ status: 'out' });
      }
    };
    socket.on('connect_error', onError);
    return () => {
      socket.off('connect_error', onError);
    };
  }, [signedIn]);

  function signedOut() {
    disconnectSocket();
    clearDrafts();
    setSession({ status: 'out' });
  }

  function screen() {
    switch (session.status) {
      case 'loading':
        return <Splash />;
      case 'error':
        return <Splash onRetry={load} />;
      case 'out':
        return <Join onJoined={(me) => setSession({ status: 'in', me })} />;
      case 'in':
        // The user menu calls logout() first; a session ended elsewhere also lands here.
        return <App me={session.me} onSignedOut={signedOut} />;
    }
  }

  return (
    <>
      {screen()}
      <HandoffPrompt
        me={session.status === 'in' ? session.me : session.status === 'out' ? null : undefined}
        onSignedIn={load}
      />
    </>
  );
}

// Notifications go through a service worker (Android's Chrome shows them only from one); it needs a secure context.
if (isSecureContext && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((err) => console.warn('Service worker:', err));
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isAdmin || isSetup ? (
      <Suspense fallback={<Splash />}>{isAdmin ? <Admin /> : <Setup />}</Suspense>
    ) : (
      <>
        <SetupBanner />
        <Root />
      </>
    )}
  </StrictMode>,
);
