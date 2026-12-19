/* 家味小厨 · 本地缓存（v3）
 * 实测背景：GitHub Pages 同一 URL 回源抖得厉害（curl 取样 0.65/0.47/0.45/8.9/32.8s+503），
 * 图片还有 cache-control=max-age:600 的短命问题。策略：
 *   1) 页面文档：缓存先给（秒开），同时后台拉最新；内容变了就通知页面弹「有新版本」条，
 *      点一下清缓存重载 —— 兼顾秒开和改版可见。
 *      （注：SW 里的 setTimeout 会被浏览器节流，不能用「3 秒超时」兜底，故改为纯缓存优先。）
 *   2) 图片/字体：缓存优先 + 后台更新。
 * 换图必读：替换同名图片后把 ASSET_CACHE 版本号 +1，否则老设备继续用旧图。
 */
var ASSET_CACHE = 'fwx-img-v3';
var DOC_CACHE = 'fwx-doc-v3';
var MAX_KEEP = 120;

self.addEventListener('install', function (e) { self.skipWaiting(); });

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (ks) {
      return Promise.all(ks.filter(function (k) {
        return (k.indexOf('fwx-img-') === 0 || k.indexOf('fwx-doc-') === 0) &&
               k !== ASSET_CACHE && k !== DOC_CACHE;
      }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isDocPage(url) { return /\/(family|family-admin)\.html$/.test(url.pathname); }
function isAsset(url) {
  if (!/^https?:$/.test(url.protocol)) return false;
  if (/\/img\//.test(url.pathname)) return true;
  if (/\.woff2$/.test(url.pathname)) return true;
  /* 本地小脚本（qrcode.min.js 等）：一并缓存，慢网下不必再等 */
  if (/\.js$/.test(url.pathname) && !/\/sw\.js$/.test(url.pathname)) return true;
  return false;
}

/* 文档：缓存先给 + 后台比对，内容变了就通知页面 */
function docStrategy(e) {
  var req = e.request;
  return caches.open(DOC_CACHE).then(function (cache) {
    return cache.match(req).then(function (hit) {
      if (!hit) {
        return fetch(req).then(function (r) {
          if (r && r.status === 200) cache.put(req, r.clone());
          return r;
        });
      }
      var netP = fetch(req).then(function (r) {
        if (!r || r.status !== 200) return;
        return r.clone().text().then(function (fresh) {
          return hit.clone().text().then(function (old) {
            if (fresh === old) return;
            return cache.put(req, r.clone()).then(function () {
              return self.clients.matchAll({ type: 'window' }).then(function (cs) {
                cs.forEach(function (cl) {
                  try { cl.postMessage({ type: 'doc-updated' }); } catch (err) {}
                });
              });
            });
          });
        });
      }).catch(function () {});
      e.waitUntil(netP);
      return hit;
    });
  });
}

/* 图片/字体：缓存优先 + 后台更新 */
function assetStrategy(e) {
  var req = e.request;
  return caches.open(ASSET_CACHE).then(function (c) {
    return c.match(req, { ignoreSearch: true }).then(function (hit) {
      if (hit) {
        fetch(req).then(function (r) {
          if (r && r.status === 200) c.put(req, r.clone());
        }).catch(function () {});
        return hit;
      }
      return fetch(req).then(function (r) {
        if (r && r.status === 200) {
          c.put(req, r.clone());
          c.keys().then(function (keys) {
            if (keys.length > MAX_KEEP) c.delete(keys[0]);
          });
        }
        return r;
      });
    });
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (req.mode === 'navigate' && isDocPage(url)) { e.respondWith(docStrategy(e)); return; }
  if (isAsset(url)) e.respondWith(assetStrategy(e));
});
