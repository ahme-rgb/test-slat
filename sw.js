/* Bump VERSION whenever any cached app file changes. */
const VERSION = '1';
const scope = self.registration.scope;
const prefix = `slate:${scope}:`;
const cacheName = `${prefix}${VERSION}`;

const files = [
  './index.html', './styles.css', './app.js', './manifest.json',
  './icon-180.png', './icon-192.png', './icon-512.png'
];
const urls = new Set(files.map(path => new URL(path, scope).href));
const shell = new URL('./index.html', scope).href;

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll([...urls].map(url => new Request(url, { cache: 'reload' })));
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith(prefix) && key !== cacheName)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const navigation = request.mode === 'navigate' &&
    (url.pathname === new URL(scope).pathname || url.pathname === new URL(shell).pathname);
  if (!navigation && !urls.has(url.href)) return;

  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    return (await cache.match(navigation ? shell : request)) ?? fetch(request);
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = clients.find(client => client.url.startsWith(scope));
    if (app) await app.focus();
    else await self.clients.openWindow(scope);
  })());
});