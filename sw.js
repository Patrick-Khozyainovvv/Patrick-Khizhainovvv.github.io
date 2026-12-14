/**
 * ARGON TRADER EXPERIMENT (ATE) v1.0-final — Service Worker
 * Кэширует только статическую оболочку приложения (App Shell).
 * Запросы к Binance API ВСЕГДА идут напрямую в сеть (Network-Only),
 * чтобы исключить подстановку устаревших кэшированных котировок.
 */
const CACHE_NAME = 'ate-v1.0-final5-shell-2026-12';
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './js/config.js',
  './js/indicators.js',
  './js/risk-engine.js',
  './js/storage.js',
  './js/market.js',
  './js/charts.js',
  './js/app.js',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Критическое правило безопасности: рыночные данные Binance НИКОГДА не кэшируются
  if (url.hostname.includes('binance.')) {
    event.respondWith(fetch(event.request));
    return;
  }

  // Для локальных ресурсов оболочки: Network-first с откатом на кэш для офлайн-открытия UI
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response && response.status === 200 && event.request.method === 'GET') {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return response;
        })
        .catch(() => caches.match(event.request))
    );
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow('./index.html');
      }
    })
  );
});
