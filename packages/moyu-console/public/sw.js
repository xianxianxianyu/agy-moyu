// Moyu Console minimal network-first pass-through Service Worker.
// Enables installable standalone PWA behavior without caching dynamic API, SSE, MCP, Studio, or client routes.

const BYPASS_PREFIXES = ["/api/", "/mcp", "/studio/", "/client/"];

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const pathname = url.pathname;
  if (BYPASS_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix))) {
    return;
  }

  event.respondWith(fetch(req));
});
