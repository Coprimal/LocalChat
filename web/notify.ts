/**
 * Notifications and the app badge for messages that arrive while the user isn't looking at the page.
 * Both need a secure context (HTTPS or localhost): on a plain-HTTP network address they stay off, and the
 * count shows only in the tab's title and icon.
 */

export const canNotify = typeof Notification !== 'undefined' && window.isSecureContext;

/**
 * On a plain-HTTP page in desktop Chrome or Edge: the flags page whose "Insecure origins treated as secure"
 * entry turns notifications on for this address. Null elsewhere.
 */
export const flagsPage = (() => {
  const ua = navigator.userAgent;
  if (window.isSecureContext || !/Chrome\//.test(ua) || /Mobile|Android/.test(ua)) return null;
  return `${/Edg\//.test(ua) ? 'edge' : 'chrome'}://flags/#unsafely-treat-insecure-origin-as-secure`;
})();

/** Messages from others since the user last looked at the page: the installed app's badge. */
let unseen = 0;
const shown = new Set<Notification>();

/** The tab is showing and its window has the focus. */
const watching = () => document.visibilityState === 'visible' && document.hasFocus();

const title = document.title;
const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
const plainIcon = icon?.href;
let dotIcon: Promise<string> | undefined;

/** The page's icon with a dot in its corner, as a data URL. */
function drawDot(src: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const size = 64;
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0, size, size);
      ctx.beginPath();
      ctx.arc(size * 0.76, size * 0.76, size * 0.22, 0, 2 * Math.PI);
      ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--color-danger').trim() || 'red';
      ctx.fill();
      resolve(canvas.toDataURL('image/png'));
    };
    img.onerror = reject;
    img.src = src;
  });
}

/** The count on the installed app's badge (elsewhere that call does nothing), in the title and as a dot on the icon. */
function setBadge(count: number) {
  if ('setAppBadge' in navigator) (count ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(() => {});
  document.title = count ? `(${count}) ${title}` : title;
  if (!icon || !plainIcon) return;
  if (!count) icon.href = plainIcon;
  else
    (dotIcon ??= drawDot(plainIcon)).then(
      (url) => {
        if (unseen) icon.href = url;
      },
      () => {},
    );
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
