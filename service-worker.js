// Bump this whenever any cached file changes, so the new version replaces
// the old cache instead of serving stale assets. This must change on every
// deploy - a byte-identical service-worker.js never triggers a browser
// update check, so the old cache (and old app code) would be served forever.
const CACHE_NAME = "questify-cache-v196";

const APP_SHELL = [
  "./",
  "./index.html",
  "./about.html",
  "./privacy.html",
  "./terms.html",
  "./style.css",
  "./device-sync.js",
  "./script.js",
  "./legal-theme.js",
  "./manifest.json",
  "./favicon.ico",
  "./logo.svg",
  "./hydev-logo.png",
  "./favicon.png",
  "./favicon-32.png",
  "./apple-touch-icon.png",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-192-maskable.png",
  "./icon-512-maskable.png",
  "./social-preview.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("periodicsync", (event) => {
  if (event.tag !== "questify-daily-reminder") return;
  event.waitUntil(
    self.registration.showNotification("Questify", {
      body: "Take a moment to check in on your habits and challenges today.",
      icon: "./favicon.png",
      badge: "./favicon-32.png",
      tag: "questify-daily-reminder",
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const requestedUrl = new URL(event.notification.data?.url || "./", self.registration.scope);
  const targetUrl = requestedUrl.origin === self.location.origin
    ? requestedUrl
    : new URL("./", self.registration.scope);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      const appClient = clients.find((client) =>
        new URL(client.url).origin === targetUrl.origin
      );
      if (appClient) {
        if (typeof appClient.navigate !== "function") return appClient.focus();
        return appClient.navigate(targetUrl.href).then((navigatedClient) =>
          (navigatedClient || appClient).focus()
        );
      }
      return self.clients.openWindow(targetUrl.href);
    })
  );
});

// Cache-first for the app shell (instant offline load), falling back to the
// network for anything not precached, and finally back to the cached
// index.html for navigation requests so the app still opens offline.
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;

      return fetch(event.request)
        .then((response) => {
          if (response && response.status === 200 && response.type === "basic") {
            const responseClone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, responseClone));
          }
          return response;
        })
        .catch(() => {
          if (event.request.mode === "navigate") {
            return caches.match("./index.html");
          }
          return undefined;
        });
    })
  );
});
