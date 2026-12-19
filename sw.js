/* 家味小厨 · 静态图/字体本地缓存（v1）
 * 目的：GitHub Pages 强制 cache-control=max-age:600，10 分钟后所有图片回源重拉，
 * 国内链路单张 0.7~6.5s 且偶发 503。这里用 cache-first + 后台更新把它们留在本地。
 * 边界：只接管 img/ 下的图片与 .woff2 字体；html/js 一律不接管（避免改版不生效）。
 * 换图必读：替换同名图片后，把下面的 CACHE 版本号 +1，否则老设备继续用旧图。
 */
var CACHE = 'fwx-img-v1';
var MAX_KEEP = 120; // 最多保留条目数，防无限膨胀

self.addEventListener('install', function (e) {
  self.skipWaiting();
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (ks) {
      return Promise.all(ks.filter(function (k) {
        return k.indexOf('fwx-img-') === 0 && k !== CACHE;
      }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isAsset(url) {
  if (!/^https?:$/.test(url.protocol)) return false;
  if (/\/img\//.test(url.pathname)) return true;
  if (/\.woff2$/.test(url.pathname)) return true;
  return false;
}

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (!isAsset(url)) return;

  e.respondWith(
    caches.open(CACHE).then(function (c) {
      // ignoreSearch：图片 URL 偶尔带 ?r=时间戳，参数不影响内容
      return c.match(req, { ignoreSearch: true }).then(function (hit) {
        if (hit) {
          // 有缓存先给，同时后台回源覆盖（下次拿到新图）
          fetch(req).then(function (r) {
            if (r && r.status === 200) c.put(req, r.clone());
          }).catch(function () {});
          return hit;
        }
        return fetch(req).then(function (r) {
          if (r && r.status === 200) {
            c.put(req, r.clone());
            c.keys().then(function (keys) {
              if (keys.length > MAX_KEEP) {
                c.delete(keys[0]);
              }
            });
          }
          return r;
        }).catch(function () {
          // 断网且无缓存：交给浏览器默认失败表现
          return hit || Response.error();
        });
      });
    })
  );
});
