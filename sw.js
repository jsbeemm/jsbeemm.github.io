/* Keeps a copy of the app on the phone, so it opens straight away — with no internet, a slow one,
   or when the site's address is blocked (the data itself comes from Firestore's copy on the phone).
   - opening or refreshing the app checks for the latest page, with a cached fallback.
     An already open page still offers updates through the notification bell.
   - the very first visit (nothing saved yet): the internet
   - libraries, fonts, pictures: the saved copy first, else the internet
   - the app's own "is there a newer version?" check (index.html?b=…) always goes to the internet and is never saved
   - database traffic (googleapis.com) is never touched */
const CACHE = "golden-bee-v160";
const CORE = [
  "index.html", "manifest.json", "icon-192.png", "icon-512.png",
  "https://www.gstatic.com/firebasejs/10.12.5/firebase-app-compat.js",
  "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth-compat.js",
  "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore-compat.js",
  "lib/html2canvas-1.4.1.min.js", "lib/zxing-0.21.3.min.js", "lib/xlsx-0.18.5.full.min.js"
];
const STATIC_HOSTS = ["www.gstatic.com", "fonts.googleapis.com", "fonts.gstatic.com", "cdnjs.cloudflare.com", "cdn.jsdelivr.net"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(CORE.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
const appPage = () => new URL("index.html", self.registration.scope).href;
const isAppCache = key => /^golden-bee-v\d+$/.test(key);
const priorAppCaches = async () => (await caches.keys()).filter(key => key !== CACHE && isAppCache(key)).reverse();

async function savedPage(cache) {
  const root = self.registration.scope;
  const current = await cache.match(appPage()) || await cache.match(root);
  if (current) return current;
  for (const key of await priorAppCaches()) {
    const older = await caches.open(key);
    const page = await older.match(appPage()) || await older.match(root);
    if (page) return page;
  }
  return undefined;
}

self.addEventListener("activate", e => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Retain the last usable offline copy if this installation loses the connection.
    if (await cache.match(appPage())) {
      const old = await priorAppCaches();
      let keep;
      for (const key of old) {
        const prior = await caches.open(key);
        if (await prior.match(appPage()) || await prior.match(self.registration.scope)) { keep=key;break }
      }
      await Promise.all(old.filter(key => key !== keep).map(key => caches.delete(key)));
    }
    await self.clients.claim();
  })());
});

/* fetch the newest published page (skipping the browser's own cache) and keep it for the next opening */
async function refreshPage(signal) {
  const c = await caches.open(CACHE);
  const res = await fetch(appPage(), { cache: "no-store", credentials: "same-origin", signal });
  if (res.ok) {
    try {
      await c.put(appPage(), res.clone());
    } catch (error) {
      if (signal.aborted) throw error;
      // A quota error can leave the response usable. A broken transfer cannot.
      await res.clone().arrayBuffer();
    }
  }
  if (signal.aborted) throw signal.reason;
  return res;
}

async function appFirst(req) {
  const c = await caches.open(CACHE);
  // only the app page itself is kept as the offline copy (other pages, e.g. keytest.html, are just loaded)
  const appUrls = [self.registration.scope, appPage()];
  if (!appUrls.includes(req.url.split("?")[0].split("#")[0])) return fetch(req).catch(() => c.match(req).then(r => r || Response.error()));
  const saved = await savedPage(c);
  const controller = new AbortController();
  const timeout = saved ? setTimeout(() => controller.abort(), 4000) : null;
  try {
    const response = await refreshPage(controller.signal);
    return response.ok ? response : saved || response;
  } catch {
    return saved || Response.error();
  } finally {
    clearTimeout(timeout);
  }
}
async function cacheFirst(req) {
  const c = await caches.open(CACHE);
  const hit = await c.match(req);
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res.ok || res.type === "opaque") c.put(req, res.clone()).catch(() => {});
    return res;
  } catch (error) {
    for (const key of await priorAppCaches()) {
      const prior = await (await caches.open(key)).match(req);
      if (prior) return prior;
    }
    throw error;
  }
}

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (req.mode === "navigate" && url.origin === location.origin) { e.respondWith(appFirst(req)); return; }
  // the version check reads the live page: straight to the internet, and the answer also refreshes the saved copy
  if (url.origin === location.origin && url.pathname.endsWith("/index.html") && url.search) {
    e.respondWith(fetch(req, {cache:"no-store"}).then(res => { if (res.ok) { const copy = res.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(appPage(), copy))) } return res }));
    return;
  }
  if (url.origin === location.origin || STATIC_HOSTS.includes(url.hostname)) { e.respondWith(cacheFirst(req)); return; }
});
