/* eslint-env serviceworker */
'use strict';

/**
 * Summer Shadow lightweight Service Worker
 *
 * - Zero build dependency & ES2017-safe syntax for broad browser compatibility.
 * - Strictly scoped to the directory hosting sw.js (e.g. /dream/ or /),
 *   so sibling pages on the same origin (such as a root blog) are never affected.
 * - Table-driven caching strategies, route rules, and message handlers for easy extension.
 */

var SW_CONFIG = {
  version: '1.0.0',
  cachePrefix: 'summer-shadow-',
  timestampHeader: 'x-ss-sw-cached-at',
  defaultRevalidateMs: 24 * 60 * 60 * 1000, // 24h cooldown before background revalidation
  networkTimeoutMs: 4000,
  caches: {
    immutable: { name: 'summer-shadow-immutable-v1', maxEntries: 180 },
    assets: { name: 'summer-shadow-assets-v1', maxEntries: 120 },
    runtime: { name: 'summer-shadow-runtime-v1', maxEntries: 32 }
  }
};

var STATIC_ASSET_EXTENSIONS = [
  '.png', '.jpg', '.jpeg', '.webp', '.avif', '.svg',
  '.gif', '.ico', '.woff', '.woff2', '.ttf', '.otf'
];

function getActiveCacheNames() {
  return Object.keys(SW_CONFIG.caches).map(function (key) {
    return SW_CONFIG.caches[key].name;
  });
}

function getOwnedCacheNames(cacheNames) {
  return cacheNames.filter(function (name) {
    return name.indexOf(SW_CONFIG.cachePrefix) === 0;
  });
}

function getScopePath() {
  try {
    var pathname = new URL(self.registration.scope).pathname || '/';
    return pathname.charAt(pathname.length - 1) === '/' ? pathname : pathname + '/';
  } catch (e) {
    return '/';
  }
}

function hasExtension(pathname, extensions) {
  var lower = pathname.toLowerCase();
  for (var i = 0; i < extensions.length; i++) {
    var ext = extensions[i];
    if (lower.length >= ext.length && lower.slice(lower.length - ext.length) === ext) {
      return true;
    }
  }
  return false;
}

function isCacheableResponse(response, allowCrossOrigin) {
  if (!response || !response.ok || response.status === 206 || response.redirected) {
    return false;
  }
  var validType =
    response.type === 'basic' || (allowCrossOrigin === true && response.type === 'cors');
  if (!validType) return false;
  var cacheControl = response.headers.get('cache-control');
  return !(cacheControl && cacheControl.toLowerCase().indexOf('no-store') !== -1);
}

function getCachedTimestamp(response) {
  if (!response || !response.headers) return 0;
  var custom = response.headers.get(SW_CONFIG.timestampHeader);
  if (custom) {
    var parsed = parseInt(custom, 10);
    if (!isNaN(parsed)) return parsed;
  }
  var dateHeader = response.headers.get('date');
  if (dateHeader) {
    var dateMs = Date.parse(dateHeader);
    if (!isNaN(dateMs)) return dateMs;
  }
  return 0;
}

function isResponseStale(response, maxAgeMs) {
  if (!maxAgeMs || maxAgeMs <= 0) return false;
  var cachedAt = getCachedTimestamp(response);
  return !cachedAt || Date.now() - cachedAt >= maxAgeMs;
}

function matchCached(cacheName, request) {
  return caches.open(cacheName).then(function (cache) {
    return cache.match(request);
  });
}

function trimCache(cache, maxEntries) {
  if (!maxEntries || maxEntries <= 0) return Promise.resolve();
  return cache.keys().then(function (keys) {
    if (keys.length <= maxEntries) return;
    var excess = keys.length - maxEntries;
    var deletions = [];
    for (var i = 0; i < excess; i++) {
      deletions.push(cache.delete(keys[i]));
    }
    return Promise.all(deletions);
  }).catch(function () {});
}

function stampResponse(response) {
  var headers = new Headers(response.headers);
  headers.set(SW_CONFIG.timestampHeader, String(Date.now()));
  return response.blob().then(function (blob) {
    return new Response(blob, {
      status: response.status,
      statusText: response.statusText,
      headers: headers
    });
  });
}

function storeInCache(cacheConfig, request, response, stampTimestamp, allowCrossOrigin) {
  if (!isCacheableResponse(response, allowCrossOrigin)) {
    return Promise.resolve();
  }
  // Clone synchronously before the caller's response stream is consumed.
  var cloneForCache;
  try {
    cloneForCache = response.clone();
  } catch (e) {
    return Promise.resolve();
  }

  var preparePromise = stampTimestamp
    ? stampResponse(cloneForCache).catch(function () { return null; })
    : Promise.resolve(cloneForCache);

  return preparePromise
    .then(function (responseToStore) {
      if (!responseToStore) return;
      return caches.open(cacheConfig.name).then(function (cache) {
        return cache.put(request, responseToStore).then(function () {
          return trimCache(cache, cacheConfig.maxEntries);
        });
      });
    })
    .catch(function () {
      // Storage/quota errors must never break network responses.
    });
}

function fetchAndCache(request, rule, stampTimestamp, event) {
  return fetch(request).then(function (networkResponse) {
    if (isCacheableResponse(networkResponse, rule.allowCrossOrigin)) {
      var writePromise = storeInCache(
        rule.cache, request, networkResponse, stampTimestamp, rule.allowCrossOrigin
      );
      if (event && typeof event.waitUntil === 'function') {
        event.waitUntil(writePromise);
      }
    }
    return networkResponse;
  });
}

/**
 * Reusable caching strategies.
 * Add new strategy implementations here and reference them from ROUTES.
 */
var STRATEGIES = {
  cacheFirst: function (request, rule, event) {
    return matchCached(rule.cache.name, request).then(function (cached) {
      return cached || fetchAndCache(request, rule, false, event);
    });
  },

  cacheFirstRevalidate: function (request, rule, event) {
    var revalidateAfterMs = rule.revalidateAfterMs || SW_CONFIG.defaultRevalidateMs;
    return matchCached(rule.cache.name, request).then(function (cached) {
      if (!cached) return fetchAndCache(request, rule, true, event);
      if (isResponseStale(cached, revalidateAfterMs)) {
        event.waitUntil(fetchAndCache(request, rule, true, event).catch(function () {}));
      }
      return cached;
    });
  },

  staleWhileRevalidate: function (request, rule, event) {
    return matchCached(rule.cache.name, request).then(function (cached) {
      var networkPromise = fetchAndCache(request, rule, true, event);
      if (!cached) return networkPromise;
      event.waitUntil(networkPromise.catch(function () {}));
      return cached;
    });
  },

  networkFirst: function (request, rule, event) {
    var timeoutMs = rule.timeoutMs || SW_CONFIG.networkTimeoutMs;
    return matchCached(rule.cache.name, request).then(function (cached) {
      var networkPromise = fetchAndCache(request, rule, false, event);
      if (!cached) return networkPromise;

      // Keep updating cache even if the timeout fires first.
      event.waitUntil(networkPromise.catch(function () {}));

      return new Promise(function (resolve) {
        var settled = false;
        var finish = function (res) {
          if (settled) return;
          settled = true;
          clearTimeout(timerId);
          resolve(res);
        };
        var timerId = setTimeout(function () { finish(cached); }, timeoutMs);
        networkPromise.then(finish, function () { finish(cached); });
      });
    });
  }
};

/**
 * Ordered route table (first match wins).
 * Append new rule objects here to extend caching (e.g. audio files, offline APIs,
 * or whitelisted external image hosts with allowCrossOrigin: true).
 */
var ROUTES = [
  {
    name: 'hashed-static-bundles',
    cache: SW_CONFIG.caches.immutable,
    strategy: 'cacheFirst',
    allowCrossOrigin: false,
    match: function (url) {
      return (
        url.pathname.indexOf('/_next/static/') === 0 ||
        url.pathname.indexOf('/fonts/misans/') === 0
      );
    }
  },
  {
    name: 'local-icons-and-media',
    cache: SW_CONFIG.caches.assets,
    strategy: 'cacheFirstRevalidate',
    revalidateAfterMs: SW_CONFIG.defaultRevalidateMs,
    allowCrossOrigin: false,
    match: function (url, request, scopePath) {
      return (
        url.pathname.indexOf(scopePath + 'img/') === 0 ||
        hasExtension(url.pathname, STATIC_ASSET_EXTENSIONS)
      );
    }
  },
  {
    name: 'app-config-json',
    cache: SW_CONFIG.caches.runtime,
    strategy: 'networkFirst',
    timeoutMs: 3000,
    allowCrossOrigin: false,
    match: function (url, request, scopePath) {
      return (
        url.pathname.indexOf(scopePath + 'data/') === 0 &&
        hasExtension(url.pathname, ['.json'])
      );
    }
  },
  {
    name: 'app-documents',
    cache: SW_CONFIG.caches.runtime,
    strategy: 'networkFirst',
    timeoutMs: SW_CONFIG.networkTimeoutMs,
    allowCrossOrigin: false,
    match: function (url, request, scopePath) {
      var isDocument =
        request.mode === 'navigate' || request.destination === 'document';
      return isDocument && url.pathname.indexOf(scopePath) === 0;
    }
  }
];

function matchRoute(request) {
  if (!request || request.method !== 'GET') return null;
  if (request.headers && request.headers.has('range')) return null;

  var url;
  try {
    url = new URL(request.url);
  } catch (e) {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

  var scopePath = getScopePath();
  var isSameOrigin = url.origin === self.location.origin;

  // Never intercept sw.js itself so browser update checks work naturally.
  if (isSameOrigin && url.pathname === scopePath + 'sw.js') return null;

  for (var i = 0; i < ROUTES.length; i++) {
    var rule = ROUTES[i];
    if (!isSameOrigin && rule.allowCrossOrigin !== true) continue;
    if (rule.match(url, request, scopePath)) return rule;
  }
  return null;
}

self.addEventListener('install', function (event) {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', function (event) {
  var activeNames = getActiveCacheNames();
  event.waitUntil(
    caches.keys()
      .then(function (cacheNames) {
        var owned = getOwnedCacheNames(cacheNames);
        var obsolete = owned.filter(function (name) {
          return activeNames.indexOf(name) === -1;
        });
        return Promise.all(obsolete.map(function (name) { return caches.delete(name); }));
      })
      .catch(function () {})
      .then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var rule = matchRoute(event.request);
  if (!rule) return;
  var handler = STRATEGIES[rule.strategy];
  if (!handler) return;

  event.respondWith(
    handler(event.request, rule, event).catch(function () {
      return fetch(event.request);
    })
  );
});

/**
 * Extensible message dispatcher for UI <-> SW communication.
 * Add new command keys here for future settings UI actions.
 */
var MESSAGE_HANDLERS = {
  GET_STATUS: function () {
    var counts = {};
    return Promise.all(
      getActiveCacheNames().map(function (name) {
        return caches.open(name)
          .then(function (cache) { return cache.keys(); })
          .then(function (keys) { counts[name] = keys.length; })
          .catch(function () { counts[name] = 0; });
      })
    ).then(function () {
      return {
        version: SW_CONFIG.version,
        scope: self.registration ? self.registration.scope : '',
        caches: counts
      };
    });
  },

  CLEAR_CACHE: function (payload) {
    var targetKey = payload && payload.cacheKey;
    var targetName =
      targetKey && SW_CONFIG.caches[targetKey] ? SW_CONFIG.caches[targetKey].name : null;

    return caches.keys().then(function (cacheNames) {
      var toDelete = getOwnedCacheNames(cacheNames).filter(function (name) {
        return !targetName || name === targetName;
      });
      return Promise.all(toDelete.map(function (name) { return caches.delete(name); }))
        .then(function () { return { cleared: toDelete }; });
    });
  },

  PRECACHE_URLS: function (payload) {
    var urls = payload && Array.isArray(payload.urls) ? payload.urls : [];
    var bucketKey = (payload && payload.cacheKey) || 'assets';
    var cacheConfig = SW_CONFIG.caches[bucketKey] || SW_CONFIG.caches.assets;
    var cached = [];
    var failed = [];

    return Promise.all(
      urls.map(function (rawUrl) {
        var resolved;
        try {
          resolved = new URL(rawUrl, self.registration.scope);
        } catch (e) {
          failed.push(rawUrl);
          return Promise.resolve();
        }
        if (resolved.origin !== self.location.origin) {
          failed.push(rawUrl);
          return Promise.resolve();
        }
        var req = new Request(resolved.href, { method: 'GET' });
        return fetch(req)
          .then(function (res) {
            if (!isCacheableResponse(res, false)) {
              failed.push(rawUrl);
              return;
            }
            return storeInCache(cacheConfig, req, res, true, false).then(function () {
              cached.push(resolved.href);
            });
          })
          .catch(function () { failed.push(rawUrl); });
      })
    ).then(function () {
      return { cached: cached, failed: failed };
    });
  },

  SKIP_WAITING: function () {
    return self.skipWaiting().then(function () { return { skipped: true }; });
  }
};

function replyToMessage(event, message) {
  if (event.ports && event.ports[0]) {
    event.ports[0].postMessage(message);
  }
}

self.addEventListener('message', function (event) {
  var data = event.data;
  if (!data || typeof data.type !== 'string') return;
  var handler = MESSAGE_HANDLERS[data.type];
  if (!handler) {
    replyToMessage(event, { ok: false, error: 'Unknown message type: ' + data.type });
    return;
  }

  var work = Promise.resolve()
    .then(function () { return handler(data.payload || {}); })
    .then(
      function (result) { replyToMessage(event, { ok: true, data: result }); },
      function (err) {
        replyToMessage(event, {
          ok: false,
          error: err && err.message ? err.message : 'Service worker error'
        });
      }
    );

  if (typeof event.waitUntil === 'function') {
    event.waitUntil(work);
  }
});
