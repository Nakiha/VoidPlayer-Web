// The build prepends the revision and exact public URL/integrity pairs.
const cachePrefix = 'voidplayer-offline-';
const cacheName = cachePrefix + buildId + '-' + revision;

function assetRequest(url) {
  return new Request(url, { integrity: assets[url], credentials: 'omit', redirect: 'error', cache: 'no-cache' });
}

function isolatedShell(headers) {
  const policy = name => headers.get(name)?.split(';')[0].trim().toLowerCase();
  return policy('cross-origin-opener-policy') === 'same-origin'
    && ['require-corp', 'credentialless'].includes(policy('cross-origin-embedder-policy'));
}

async function reuseCore(cache, previous, request, shell) {
  // The digest in the URL narrows the lookup. Verify the actual decoded bytes
  // against this build as Cache Storage is also writable by same-origin pages.
  for (const name of previous) {
    let hit;
    try {
      hit = await caches.match(request, { cacheName: name, ignoreVary: true });
      if (!hit || hit.status !== 200 || hit.type !== 'basic' || hit.redirected || hit.url !== request.url) continue;
      if (hit.headers.get('cross-origin-embedder-policy') !== shell.headers.get('cross-origin-embedder-policy')) continue;
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await hit.clone().arrayBuffer()));
      if ('sha256-' + btoa(String.fromCharCode(...hash)) !== request.integrity) continue;
    } catch { continue; }
    await cache.put(request, hit);
    return true;
  }
  return false;
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    try {
      const previous = (await caches.keys()).filter(name => name.startsWith(cachePrefix) && name !== cacheName);
      const shellRequest = assetRequest(shellPath), shell = await fetch(shellRequest);
      if (shell.status !== 200 || shell.type !== 'basic') throw new Error('Invalid offline shell');
      // Sites navigations inherit the exact headers of the cached offline shell.
      // Keep single-thread fallbacks even on hosts that can run both variants.
      const singleOnly = shellPath === '/offline-shell.txt' && !isolatedShell(shell.headers);
      const missing = [];
      for (const url of Object.keys(assets)) {
        if (url === shellPath || (singleOnly && url.startsWith('/vendor/') && /-mt\.(?:js|wasm)\?v=/.test(url))) continue;
        const request = assetRequest(url);
        if (/^\/vendor\/[^?]+\?v=[a-f0-9]{64}$/.test(url) && await reuseCore(cache, previous, request, shell)) continue;
        missing.push(request);
      }
      await cache.addAll(missing);
      // The shell is the readiness marker used by both existing and new clients.
      // A failed update leaves the active cache untouched.
      await cache.put(shellRequest, shell);
    } catch (error) {
      await caches.delete(cacheName);
      throw error;
    }
  })());
});

self.addEventListener('activate', event => {
  // Let old controlled review windows finish before this version takes over.
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith(cachePrefix) && name !== cacheName).map(name => caches.delete(name)));
  })());
});

function cached(key) {
  // Only build-verified static bytes are eligible. Compressed and plain representations have identical decoded contents.
  return caches.match(key, { cacheName, ignoreVary: true });
}
async function retained(key, prefix) {
  for (const name of await caches.keys()) {
    if (!name.startsWith(prefix)) continue;
    if (key !== shellPath && !await caches.match(shellPath, { cacheName: name, ignoreVary: true })) continue;
    const hit = await caches.match(key, { cacheName: name, ignoreVary: true });
    if (hit) return hit;
  }
}
function networkFirst(request, fallback) {
  return fetch(request).catch(async error => {
    const hit = await cached(fallback);
    if (!hit) throw error;
    return hit;
  });
}
async function playerShell(target) {
  const retainedShell = target ? await retained(shellPath, cachePrefix + target + '-') : undefined;
  const response = retainedShell ?? await cached(shellPath);
  if (!response || shellPath === '/index.html') return response;
  const headers = new Headers(response.headers);
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.delete('content-encoding');
  headers.delete('content-length');
  return new Response(response.body, { headers });
}
async function playerNavigation(request) {
  // An explicit update applies only to this navigation. Sibling review windows retain their worker and cache.
  const target = new URL(request.url).searchParams.get('vp-update');
  const explicitUpdate = target && /^[a-f0-9-]{36}$/.test(target);
  let response;
  try { response = await fetch(request); }
  catch (error) {
    const html = await playerShell(explicitUpdate ? target : undefined);
    if (!html) throw error;
    return html;
  }
  if (explicitUpdate) return response;
  // Redirects, errors and per-document bridge credentials always come from the live service.
  if (response.status !== 200 || response.redirected || response.type !== 'basic'
    || response.headers.get('cache-control')?.includes('no-store') || !response.headers.get('content-type')?.includes('text/html')) return response;
  const html = await response.clone().text();
  if (!html.includes('name="voidplayer-offline-shell"') || html.includes('name="voidplayer-page-bridge"')) return response;
  // Keep this window on the same module/Worker graph as its controlling cache until the new worker activates.
  return await playerShell() ?? response;
}
self.addEventListener('fetch', event => {
  const request = event.request, url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== 'GET' || request.headers.has('range') || request.headers.has('authorization')) return;
  const key = url.pathname + url.search;
  if (url.pathname.startsWith('/licenses/') && Object.hasOwn(assets, key)) {
    event.respondWith(cached(key).then(hit => hit ?? fetch(request)));
    return;
  }
  if (request.mode === 'navigate') {
    if (url.pathname !== '/' && url.pathname !== '/index.html') return;
    event.respondWith(playerNavigation(request));
    return;
  }
  if (!Object.hasOwn(assets, key)) {
    // A single window can opt into a waiting build while its siblings still use this worker.
    if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/vendor/') && /^[a-f0-9]{64}$/.test(url.searchParams.get('v')))
      event.respondWith(retained(key, cachePrefix).then(hit => hit ?? fetch(request)));
    return;
  }
  if (url.pathname === shellPath) return;
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/vendor/') || url.pathname === '/startup-guard.js' || url.pathname === '/theme-init.js') {
    event.respondWith(cached(key).then(hit => hit ?? fetch(request)));
  } else {
    // The install manifest stays current so the browser can discover identity and icon updates.
    event.respondWith(networkFirst(request, key));
  }
});
