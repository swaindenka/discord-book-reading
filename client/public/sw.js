// Keeps the app's own files on the device so it starts faster and can be installed.
// Pages, books, chat and everything else always come from the server.
const CACHE = 'assets-v1';
const MAX_FILES = 80;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Files in /assets/ have a content hash in their name, so a cached copy is never out of date.
  if (url.pathname.startsWith('/assets/')) event.respondWith(fromCache(event.request));
  else if (event.request.mode === 'navigate' && !url.pathname.startsWith('/auth/') && !url.pathname.startsWith('/api/')) {
    event.respondWith(fetch(event.request).catch(offline));
  }
});

async function fromCache(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    await cache.put(request, response.clone()).catch(() => {});
    // Entries are listed oldest first; drop files of earlier versions.
    const keys = await cache.keys();
    await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_FILES)).map((key) => cache.delete(key)));
  }
  return response;
}

function offline() {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Offline</title>
<body style="font-family:system-ui;display:grid;place-items:center;min-height:90vh;text-align:center;color-scheme:dark light">
<div><h1>You're offline</h1><p>Reading together needs a connection.</p><p><a href="">Try again</a></p></div>`,
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );
}
