/**
 * Notifications and the app badge for messages that arrive while the user isn't looking at the page.
 * Both need a secure context (HTTPS or localhost): on a plain-HTTP network address they stay off.
 */

export const canNotify = typeof Notification !== 'undefined' && window.isSecureContext;

/** Messages from others since the user last looked at the page: the installed app's badge. */
let unseen = 0;
const shown = new Set<Notification>();

/** The tab is showing and its window has the focus. */
const watching = () => document.visibilityState === 'visible' && document.hasFocus();

/** Only an installed app shows the badge; elsewhere the call does nothing. */
function setBadge(count: number) {
  if (!('setAppBadge' in navigator)) return;
  (count ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(() => {});
}

function seen() {
  unseen = 0;
  setBadge(0);
  for (const n of shown) n.close();
  shown.clear();
}

/** Clears the badge and the notifications whenever the user comes back to the page; returns the cleanup. */
export function watchSeen(): () => void {
  const onChange = () => {
    if (watching()) seen();
  };
  window.addEventListener('focus', onChange);
  document.addEventListener('visibilitychange', onChange);
  return () => {
    window.removeEventListener('focus', onChange);
    document.removeEventListener('visibilitychange', onChange);
    seen();
  };
}

/** A message from someone else: counted on the badge and shown as a notification, unless the user is looking. */
export function notifyMessage(title: string, body: string, conversationId: number, onClick: () => void) {
  if (watching()) return;
  setBadge(++unseen);
  if (!canNotify || Notification.permission !== 'granted') return;
  try {
    // One notification per conversation: a newer message replaces the previous one.
    const n = new Notification(title, { body, tag: `localchat:${conversationId}`, icon: '/icon-192.png' });
    shown.add(n);
    n.onclose = () => shown.delete(n);
    n.onclick = () => {
      window.focus();
      onClick();
      n.close();
    };
  } catch {
    // Android's Chrome shows notifications only from a service worker.
  }
}
