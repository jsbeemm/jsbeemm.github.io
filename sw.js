/* Keeps a copy of the app on the phone, so it opens straight away — with no internet, a slow one,
   or when the site's address is blocked (the data itself comes from Firestore's copy on the phone).
   - opening or refreshing a cached app checks version.json before downloading a new page.
     An idle Home page updates automatically after the published build is ready.
   - the very first visit (nothing saved yet): the internet
   - libraries, fonts, pictures: the saved copy first, else the internet
   - version.json always goes to the internet and is never saved
   - database traffic (googleapis.com) is never touched */
const CACHE = "golden-bee-v162";
const CORE = [
  "manifest.json", "icon-192.png", "icon-512.png",
  "https://www.gstatic.com/firebasejs/10.12.5/firebase-app-compat.js",
  "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth-compat.js",
  "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore-compat.js",
  "lib/html2canvas-1.4.1.min.js", "lib/zxing-0.21.3.min.js", "lib/xlsx-0.18.5.full.min.js"
];
const STATIC_HOSTS = ["www.gstatic.com", "fonts.googleapis.com", "fonts.gstatic.com", "cdnjs.cloudflare.com", "cdn.jsdelivr.net"];

self.addEventListener("install", e => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const warm = CORE.map(async url => {
      const request = new URL(url, self.registration.scope).href;
      for (const key of await priorAppCaches()) {
        const response = await (await caches.open(key)).match(request);
        if (response) { await cache.put(request, response); return; }
      }
      await cache.add(request);
    });
    if (!await savedPage(cache)) warm.push(cache.add(appPage()));
    await Promise.allSettled(warm);
    await self.skipWaiting();
  })());
});
const appPage = () => new URL("index.html", self.registration.scope).href;
const versionPage = () => new URL("version.json", self.registration.scope).href;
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
async function pageBuild(response) {
  const html = await response.clone().text();
  return Number(html.match(/name="app-build" content="(\d+)"/)?.[1]) || 0;
}

async function refreshPage(signal,build) {
  const c = await caches.open(CACHE);
  const url = build ? appPage()+"?b="+build : appPage();
  const res = await fetch(url, { cache: "no-store", credentials: "same-origin", signal });
  if (res.ok && build && await pageBuild(res) !== build) throw Error("App version does not match version.json");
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
  const requested = Number(new URL(req.url).searchParams.get("b"));
  const minimum = Number.isSafeInteger(requested) && requested > 0 ? requested : 0;
  const controller = new AbortController();
  const timeout = saved ? setTimeout(() => controller.abort(), 90000) : null;
  try {
    let build = minimum;
    if (saved) {
      const version = await fetch(versionPage(), {cache:"no-store",signal:controller.signal});
      if (!version.ok && !minimum) return saved;
      if (version.ok) {
        const latest = (await version.json()).build;
        if (Number.isSafeInteger(latest)) build = Math.max(build,latest);
      }
      if (build <= await pageBuild(saved)) return saved;
    }
    const response = await refreshPage(controller.signal,build);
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
  // Older tabs may still poll the HTML until they reload into this release.
  if (url.origin === location.origin && (url.pathname === new URL(versionPage()).pathname ||
      (url.pathname === new URL(appPage()).pathname && url.searchParams.has("b")))) {
    e.respondWith(fetch(req,{cache:"no-store"}));
    return;
  }
  if (url.origin === location.origin || STATIC_HOSTS.includes(url.hostname)) { e.respondWith(cacheFirst(req)); return; }
});
