/* understory app-shell service worker — hand-rolled, zero dependencies.
 *
 * The KB is private, per-caller data, so the caching policy is strict:
 *   - only GET, same-origin requests are considered at all;
 *   - /api and /mcp are never seen or cached — knowledge-base content,
 *     chat streams and tool output never reach the Cache Storage;
 *   - navigations are network-first and fall back to the cached shell, so
 *     the app still opens offline (with the assets cached on first visit);
 *   - static assets have content-hashed filenames → cache-first is safe.
 *
 * Bump CACHE when the shell changes incompatibly; old caches are dropped on
 * activate.
 */
const CACHE = "understory-shell-v1";

// The app may be served from a path prefix (reverse-proxy deployments), so
// data routes are recognised relative to the registration scope.
const scopePath = new URL(self.registration.scope).pathname;

const isDataRoute = (pathname) => {
  const rel = pathname.startsWith(scopePath)
    ? pathname.slice(scopePath.length)
    : pathname.replace(/^\//, "");
  return rel === "api" || rel.startsWith("api/") || rel === "mcp" || rel.startsWith("mcp/");
};

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return; // chat POSTs, MCP calls: untouched
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // cross-origin: untouched
  if (isDataRoute(url.pathname)) return; // KB content: never cached

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
          return res;
        })
        .catch(() =>
          caches
            .match(req)
            .then((hit) => hit || caches.match(new URL("index.html", self.registration.scope)))
            .then((hit) => hit || Response.error())
        )
    );
    return;
  }

  // Static shell assets: cache-first (hashed names are immutable).
  event.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
    )
  );
});
