// Only for notifications (Android's Chrome shows them only from a service worker): no fetch handler, no caching.

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// A click focuses the chat and tells it which conversation to show, or opens one with that conversation in its URL.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { conversationId } = event.notification.data ?? {};
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windows) => {
      // The chat lives at /; other pages (the admin page) can't select a conversation.
      const chat = windows.find((w) => new URL(w.url).pathname === '/');
      if (chat) (await chat.focus())?.postMessage({ conversationId });
      else await self.clients.openWindow(Number.isInteger(conversationId) ? `/#c=${conversationId}` : '/');
    }),
  );
});
