'use strict';
// Offline shell for the Master Control Panel. Live data always comes from the local server, so this
// only keeps the interface available offline after a first visit: navigations are network-first and
// fall back to the cached shell, static assets are cache-first, and every /api/ request goes straight
// to the network. A running panel is never served stale, because the network is tried first.
const CACHE = 'mcp-shell-v5';
const SHELL = [
  '/', '/app.css', '/panel-extras.css', '/personal.css', '/extras.css', '/pc-performance.css', '/pc-stability.css', '/pc-extra.css',
  '/addons.js', '/navigation.js', '/addon-host.js', '/app.js', '/settings.js', '/panel-tools.js', '/my-pc.js', '/turbo.js', '/daily-hub.js', '/charts.js',
  '/pc-performance.js', '/pc-stability.js', '/pc-network.js', '/pc-disk.js', '/pc-hardware.js', '/pc-apps.js', '/repo-sizes.js',
  '/system-tools.js', '/project-backups.js', '/pc-records.js', '/favicon.svg', '/manifest.webmanifest'
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE)
    .then(cache => Promise.allSettled(SHELL.map(url => cache.add(url))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key))))
    .then(() => self.clients.claim()));
});

function put(request, response) {
  if (!response || !response.ok) return;
  const copy = response.clone();
  caches.open(CACHE).then(cache => cache.put(request, copy)).catch(() => { });
}

// Network-first everywhere: a running panel is always fresh, and the cache is only a fallback for
// offline. /api/ live data is never cached. Navigations fall back to the cached shell (/).
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith(fetch(request).then(response => {
    if (response.ok) put(request, response.clone());
    return response;
  }).catch(async () =>
    (await caches.match(request)) ||
    (request.mode === 'navigate' ? await caches.match('/') : null) ||
    new Response('', { status: 504, statusText: 'Offline' })));
});
