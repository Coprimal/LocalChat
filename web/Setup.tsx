import { useEffect, useState, type ReactNode } from 'react';
import { renderSVG } from 'uqr';
import logoUrl from '../assets/logo_512.png';
import { getHttps } from './api.ts';
import { probeHttps, upgradeTo } from './Upgrade.tsx';

/* The setup guide (/setup): installs the server's CA on a device, so the HTTPS page (app, notifications) opens. */

type Platform = 'ios' | 'android' | 'macos' | 'windows' | 'linux';

// Phones first: Android's user agent also says Linux, and an iPad's says Macintosh (told apart by touch).
function detectPlatform(): Platform | null {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ios';
  if (/Android/.test(ua)) return 'android';
  if (/Macintosh/.test(ua)) return 'macos';
  if (/Windows/.test(ua)) return 'windows';
  if (/Linux|CrOS/.test(ua)) return 'linux';
  return null;
}

const FIREFOX = 'Firefox keeps its own list: if it still warns, import the certificate there as in the Linux steps.';

const PLATFORMS: { id: Platform; label: string; steps: ReactNode[]; remove: ReactNode }[] = [
  {
    id: 'ios',
    label: 'iPhone and iPad',
    steps: [
      <>Open this page in Safari, tap Download certificate, then Allow.</>,
      <>
        Open Settings › General › VPN &amp; Device Management, tap the LocalChat CA profile, then Install (your passcode
        is asked).
      </>,
      <>
        Open Settings › General › About › Certificate Trust Settings and turn on LocalChat CA under "Enable full
        trust for root certificates".
      </>,
      <>Come back here and tap Check again.</>,
    ],
    remove: <>Settings › General › VPN &amp; Device Management › LocalChat CA › Remove Profile.</>,
  },
  {
    id: 'android',
    label: 'Android',
    steps: [
      <>The phone needs a screen lock (PIN, pattern or password): Android asks for one before it installs a CA.</>,
      <>Open this page in Chrome and tap Download certificate.</>,
      <>
        Open Settings › Security › Encryption &amp; credentials › Install a certificate › CA certificate, tap Install
        anyway and pick LocalChat-CA.crt from Downloads. The menu names vary by brand: search Settings for "CA
        certificate".
      </>,
      <>Use Chrome: it trusts the certificates you install, Firefox doesn&rsquo;t by default. Then tap Check again.</>,
    ],
    remove: (
      <>Settings › Security › Encryption &amp; credentials › User credentials (or Trusted credentials › User) › LocalChat CA › Remove.</>
    ),
  },
  {
    id: 'macos',
    label: 'Mac',
    steps: [
      <>Download the certificate and double-click LocalChat-CA.crt: Keychain Access adds it to the login (or System) keychain.</>,
      <>
        In Keychain Access, double-click LocalChat CA, open Trust and set only "Secure Sockets Layer (SSL)" to
        Always Trust. Close the window and enter your password.
      </>,
      <>
        Or in Terminal, for every account on this Mac:{' '}
        <code>sudo security add-trusted-cert -d -r trustRoot -p ssl -k /Library/Keychains/System.keychain ~/Downloads/LocalChat-CA.crt</code>
      </>,
      <>Restart the browser. {FIREFOX}</>,
    ],
    remove: <>Keychain Access › select LocalChat CA › Delete.</>,
  },
  {
    id: 'windows',
    label: 'Windows',
    steps: [
      <>
        Download the certificate, open LocalChat-CA.crt and click Install Certificate. Its Thumbprint is SHA-1: for the
        SHA-256 fingerprint, run <code>certutil -hashfile LocalChat-CA.crt SHA256</code> in a terminal in the download
        folder.
      </>,
      <>Choose Current User (or Local Machine for every account on this PC).</>,
      <>
        Choose "Place all certificates in the following store" › Browse › Trusted Root Certification
        Authorities, then Next › Finish, and Yes on the security warning.
      </>,
      <>Restart the browser (Edge and Chrome use it). {FIREFOX}</>,
    ],
    remove: (
      <>
        Run <code>certmgr.msc</code> (Current User) or <code>certlm.msc</code> (Local Machine) › Trusted Root
        Certification Authorities › Certificates › LocalChat CA › Delete.
      </>
    ),
  },
  {
    id: 'linux',
    label: 'Linux (and Firefox anywhere)',
    steps: [
      <>Download the certificate.</>,
      <>
        Firefox: Settings › Privacy &amp; Security › Certificates › Manage certificates (older versions: View
        Certificates; or search Settings for "certificates") › Authorities › Import, pick LocalChat-CA.crt and tick only
        "Trust this CA to identify websites".
      </>,
      <>
        Chrome: Settings › Privacy and security › Security › Manage certificates › Authorities › Import, pick
        LocalChat-CA.crt and tick only "Trust this certificate for identifying websites".
      </>,
    ],
    remove: <>The same Authorities list › LocalChat CA › Delete.</>,
  },
];

const platform = detectPlatform();
const desktop = platform === 'macos' || platform === 'windows' || platform === 'linux';
// A phone can't reach this computer as localhost: the admin page's card has a QR code with the network address.
const loopback = /^(localhost|127\.[\d.]+|\[::1\])$/.test(location.hostname);

function Qr() {
  const src = `data:image/svg+xml,${encodeURIComponent(renderSVG(`${location.origin}/setup`, { border: 2 }))}`;
  return (
    <section className="admin-section setup-qr">
      <img src={src} alt="QR code of this page" width={160} height={160} />
      <p>Setting up a phone? Scan this code with its camera to open this guide there.</p>
    </section>
  );
}

function Check() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  function check() {
    setBusy(true);
    setMessage(null);
    probeHttps().then((p) => {
      // Stays busy while the page moves to HTTPS.
      if (p?.trusted) return upgradeTo(p.origin);
      setBusy(false);
      setMessage(p ? 'Not trusted yet: finish the steps above, then try again.' : "Couldn't reach LocalChat. Try again.");
    });
  }

  return (
    <div className="setup-check">
      <button className="btn btn-primary" type="button" onClick={check} disabled={busy}>
        {busy ? 'Checking…' : 'Check again'}
      </button>
      {message && <span role="status">{message}</span>}
    </div>
  );
}

export default function Setup() {
  const [https, setHttps] = useState<{ port: number | null; fingerprint?: string } | 'loading' | 'error'>('loading');

  useEffect(() => {
    document.title = 'LocalChat setup';
    getHttps().then(setHttps, () => setHttps('error'));
  }, []);

  function certificate() {
    if (https === 'loading') return <div className="spinner" role="status" aria-label="Loading" />;
    if (https === 'error') return <p className="error">Can&rsquo;t reach LocalChat. Is the server still running?</p>;
    if (!https.port) {
      return (
        <p>
          HTTPS is off on this LocalChat server, so there is nothing to install: the chat works over plain HTTP, without
          the app or notifications. Ask whoever runs LocalChat to restart it.
        </p>
      );
    }
    return (
      <>
        <p>
          <a className="btn btn-primary" href="/localchat-ca.crt">
            Download certificate
          </a>
        </p>
        <p>Its fingerprint (SHA-256):</p>
        <p className="admin-mono setup-fingerprint">{https.fingerprint}</p>
        <p>
          <strong>Before you trust it,</strong> compare the SHA-256 fingerprint your device shows in the downloaded
          certificate&rsquo;s details with the one on the computer that runs LocalChat: its admin page, or the terminal
          it runs in. This page and the certificate come over plain HTTP, so the number above alone proves nothing. The
          letters and digits must match (colons and case don&rsquo;t matter): don&rsquo;t trust the certificate if they
          differ, or remove it if it is already installed.
        </p>
      </>
    );
  }

  return (
    <div className="admin">
      <header className="admin-header">
        <div className="admin-brand">
          <img src={logoUrl} alt="" width={28} height={28} />
          <span>LocalChat setup</span>
        </div>
        <a className="btn btn-ghost admin-open" href="/">
          Open chat
        </a>
      </header>
      <main className="admin-main">
        <section className="admin-section">
          <h2>Install the app and turn on notifications</h2>
          <p>
            Browsers allow the app and notifications only on a secure (HTTPS) page. LocalChat has its own certificate
            authority (CA) for this network: install it once on this device and LocalChat opens over HTTPS. It can only
            vouch for local addresses (.local names and private IPs), never for other websites.
          </p>
        </section>
        <section className="admin-section">
          <h2>1. Get the certificate</h2>
          {certificate()}
        </section>
        {desktop && !loopback && <Qr />}
        <section className="admin-section">
          <h2>2. Trust it on this device</h2>
          {PLATFORMS.map((p) => (
            <details className="setup-platform" key={p.id} open={p.id === platform}>
              <summary>{p.label}</summary>
              <ol className="guide-steps">
                {p.steps.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ol>
              <p className="admin-muted">To remove it: {p.remove}</p>
            </details>
          ))}
        </section>
        {typeof https === 'object' && !!https.port && (
          <section className="admin-section">
            <h2>3. Check</h2>
            {location.protocol === 'https:' ? <p>This browser already trusts LocalChat.</p> : <Check />}
          </section>
        )}
        <section className="admin-section">
          <h2>About notifications</h2>
          <p>
            Notifications come only while LocalChat is open, in a tab or as the installed app: on a local network there
            is no push service to wake it. On iPhone and iPad (iOS 16.4 or later), add LocalChat to the Home Screen
            (Share › Add to Home Screen) and open it from there.
          </p>
        </section>
      </main>
    </div>
  );
}
