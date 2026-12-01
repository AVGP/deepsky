/**
 * deepsky Service Worker
 * Caching strategy following modern web performance guidance:
 *  - HTML navigations & same-origin code/CSS/metadata: NetworkFirst (prevents HTML/CSS/JS version skew online, instant offline fallback)
 *  - Same-origin icons: CacheFirst (versioned precache)
 *  - Bluesky public API (GET): StaleWhileRevalidate with entry limit
 *  - Bluesky CDN avatar thumbnails (opaque): StaleWhileRevalidate with strict entry cap
 */

const SHELL_CACHE = 'deepsky-shell-v15';
const API_CACHE = 'deepsky-api-v1';
const AVATAR_CACHE = 'deepsky-avatars-v1';

const MAX_API_ENTRIES = 250;
const MAX_AVATAR_ENTRIES = 120;

const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './client-metadata.json',
  './styles/main.css?v=15',
  './js/app.js?v=15',
  './js/atproto.js',
  './js/auth.js',
  './js/config.js',
  './js/physics.js',
  './js/renderer.js',
  './js/storage.js',
  './js/ui.js',
  './js/utils.js',
  './icons/icon.svg',
  './icons/icon-192.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  const validCaches = new Set([SHELL_CACHE, API_CACHE, AVATAR_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('deepsky-') && !validCaches.has(key))
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

async function trimCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= maxEntries) return;
  const excess = keys.length - maxEntries;
  await Promise.all(keys.slice(0, excess).map((req) => cache.delete(req)));
}

async function networkFirstNavigation(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const fresh = await fetch(request);
    if (fresh && fresh.ok) {
      cache.put('./index.html', fresh.clone());
    }
    return fresh;
  } catch {
    return (await cache.match('./index.html')) || (await cache.match('./'));
  }
}

async function cacheFirstShell(request) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const fresh = await fetch(request);
  if (fresh && fresh.ok) {
    cache.put(request, fresh.clone());
  }
  return fresh;
}

async function networkFirstShell(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const fresh = await fetch(request, { cache: 'no-cache' });
    if (fresh && fresh.ok) {
      cache.put(request, fresh.clone());
    }
    return fresh;
  } catch {
    return (await cache.match(request)) || (await cache.match(request, { ignoreSearch: true }));
  }
}

async function staleWhileRevalidate(request, cacheName, maxEntries, { allowOpaque = false } = {}) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);

  const networkPromise = fetch(request)
    .then(async (response) => {
      const canStore = response && (response.ok || (allowOpaque && response.type === 'opaque'));
      if (canStore) {
        await cache.put(request, response.clone());
        await trimCache(cacheName, maxEntries);
      }
      return response;
    })
    .catch(() => null);

  if (cached) {
    return cached;
  }

  const fresh = await networkPromise;
  if (fresh) return fresh;

  return new Response(JSON.stringify({ error: 'Offline', message: 'Resource not available offline' }), {
    status: 503,
    headers: { 'Content-Type': 'application/json' },
  });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || request.cache === 'no-store') return;

  const url = new URL(request.url);

  // 1. HTML document navigations: NetworkFirst with cached shell fallback
  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  // 2. Same-origin app shell files: CacheFirst for icons, NetworkFirst for CSS/JS/JSON to prevent version skew
  if (url.origin === self.location.origin) {
    if (url.pathname.includes('/icons/')) {
      event.respondWith(cacheFirstShell(request));
    } else {
      event.respondWith(networkFirstShell(request));
    }
    return;
  }

  // 3. Bluesky public API GET responses: StaleWhileRevalidate
  if (url.origin === 'https://public.api.bsky.app') {
    event.respondWith(staleWhileRevalidate(request, API_CACHE, MAX_API_ENTRIES));
    return;
  }

  // 4. Bluesky CDN avatars (opaque): StaleWhileRevalidate with strict entry cap
  if (url.origin === 'https://cdn.bsky.app' && url.pathname.startsWith('/img/avatar')) {
    event.respondWith(
      staleWhileRevalidate(request, AVATAR_CACHE, MAX_AVATAR_ENTRIES, { allowOpaque: true }),
    );
  }
});
