/*
 * Card cut-outs for the Collector's Shelf (featured cards at the top of /cards).
 *
 * Finds the card (or slab) in a listing photo and crops the photo to exactly the card,
 * straightened, so the shelf shows the real card standing on its stand instead of a
 * rectangular photo. Nothing is redrawn or generated: the pixels are the listing photo's own,
 * only cropped and turned. If the card can't be found with confidence (busy background, two
 * cards, cut off at the edge, odd shape) it returns null and the shelf shows the photo as is.
 *
 * Same method as the Partner Ledger's auto-centre (src/lib/autocrop.ts): pixels that differ from
 * the background (estimated from the photo's edge) are the card; the biggest blob gives a
 * rotated rectangle. Results are cached in localStorage by photo URL so each photo is only
 * processed once per browser.
 *
 * window.CardCutout.get(url) -> Promise<string|null>  (a data: URL of the cut-out, or null)
 */
(function () {
  var VERSION = 'v1';
  var CACHE_KEY = 'shelfCutouts';
  var CACHE_MAX = 24;          // photos kept
  var MEASURE_PX = 260;        // long side of the copy the card is looked for in
  var OUT_PX = 560;            // long side of the cut-out
  var INSET = 0.006;           // trim a hair off each edge so no background shows

  function loadCache() {
    try { var c = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); return c && c.v === VERSION ? c : { v: VERSION, items: {} }; }
    catch (e) { return { v: VERSION, items: {} }; }
  }
  function saveCache(c) {
    var keys = Object.keys(c.items).sort(function (a, b) { return c.items[b].t - c.items[a].t; });
    keys.slice(CACHE_MAX).forEach(function (k) { delete c.items[k]; });
    for (var tries = 0; tries < 4; tries++) {
      try { localStorage.setItem(CACHE_KEY, JSON.stringify(c)); return; }
      catch (e) {
        // Storage full: drop the oldest half and try again.
        keys = Object.keys(c.items).sort(function (a, b) { return c.items[b].t - c.items[a].t; });
        keys.slice(Math.floor(keys.length / 2)).forEach(function (k) { delete c.items[k]; });
        if (!keys.length) return;
      }
    }
  }

  function median(a) { var s = a.slice().sort(function (x, y) { return x - y; }); return s[s.length >> 1]; }

  function morph(mask, W, H, r, grow) {
    function pass(src, horiz) {
      var out = new Uint8Array(W * H), n = horiz ? W : H, lines = horiz ? H : W;
      for (var l = 0; l < lines; l++) {
        var count = 0, i;
        var at = horiz ? function (i) { return l * W + i; } : function (i) { return i * W + l; };
        for (i = 0; i < Math.min(r, n); i++) count += src[at(i)];
        for (i = 0; i < n; i++) {
          if (i + r < n) count += src[at(i + r)];
          if (i - r - 1 >= 0) count -= src[at(i - r - 1)];
          var span = Math.min(n - 1, i + r) - Math.max(0, i - r) + 1;
          out[at(i)] = grow ? (count > 0 ? 1 : 0) : (count === span ? 1 : 0);
        }
      }
      return out;
    }
    return pass(pass(mask, true), false);
  }
  function dilate(m, W, H, r) { return morph(m, W, H, r, true); }
  function erode(m, W, H, r) { return morph(m, W, H, r, false); }

  function convexHull(points) {
    var p = points.slice().sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
    function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }
    var lower = [], upper = [], i;
    for (i = 0; i < p.length; i++) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p[i]) <= 0) lower.pop(); lower.push(p[i]); }
    for (i = p.length - 1; i >= 0; i--) { while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p[i]) <= 0) upper.pop(); upper.push(p[i]); }
    return lower.slice(0, -1).concat(upper.slice(0, -1));
  }

  function minAreaRect(hull) {
    if (hull.length < 3) return null;
    var best = null, bestArea = Infinity;
    for (var i = 0; i < hull.length; i++) {
      var x1 = hull[i][0], y1 = hull[i][1], x2 = hull[(i + 1) % hull.length][0], y2 = hull[(i + 1) % hull.length][1];
      var len = Math.hypot(x2 - x1, y2 - y1); if (!len) continue;
      var ux = (x2 - x1) / len, uy = (y2 - y1) / len;
      var minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
      for (var k = 0; k < hull.length; k++) {
        var u = hull[k][0] * ux + hull[k][1] * uy, v = -hull[k][0] * uy + hull[k][1] * ux;
        if (u < minU) minU = u; if (u > maxU) maxU = u; if (v < minV) minV = v; if (v > maxV) maxV = v;
      }
      var area = (maxU - minU) * (maxV - minV);
      if (area < bestArea) {
        bestArea = area;
        var cu = (minU + maxU) / 2, cv = (minV + maxV) / 2, angle = Math.atan2(uy, ux), w = maxU - minU, h = maxV - minV, t;
        while (angle > Math.PI / 4) { angle -= Math.PI / 2; t = w; w = h; h = t; }
        while (angle <= -Math.PI / 4) { angle += Math.PI / 2; t = w; w = h; h = t; }
        best = { cx: cu * ux - cv * uy, cy: cu * uy + cv * ux, w: w, h: h, angle: angle };
      }
    }
    return best;
  }

  /** Where the card is in the measured pixels, or null when it can't be told with confidence. */
  function findCard(data, W, H) {
    if (W < 40 || H < 40) return null;
    var ring = Math.max(2, Math.round(Math.min(W, H) * 0.03));
    var rs = [], gs = [], bs = [], x, y, i, p;
    for (y = 0; y < H; y++) for (x = 0; x < W; x++) {
      if (x >= ring && x < W - ring && y >= ring && y < H - ring) continue;
      i = (y * W + x) * 4; rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]);
    }
    var bg = [median(rs), median(gs), median(bs)];
    var ringDist = rs.map(function (_, k) { return Math.hypot(rs[k] - bg[0], gs[k] - bg[1], bs[k] - bg[2]); }).sort(function (a, b) { return a - b; });
    var thr = Math.max(38, ringDist[Math.floor(ringDist.length * 0.9)] * 1.6);
    if (thr > 120) return null;

    var mask = new Uint8Array(W * H);
    for (p = 0, i = 0; p < W * H; p++, i += 4) mask[p] = Math.hypot(data[i] - bg[0], data[i + 1] - bg[1], data[i + 2] - bg[2]) > thr ? 1 : 0;
    var r = Math.max(1, Math.round(Math.min(W, H) / 120));
    mask = erode(dilate(mask, W, H, r * 2), W, H, r * 2);
    mask = dilate(erode(mask, W, H, r), W, H, r);

    var label = new Int32Array(W * H), best = 0, bestSize = 0, secondSize = 0, next = 0, stack = [];
    for (var s = 0; s < W * H; s++) {
      if (!mask[s] || label[s]) continue;
      next++; var size = 0; label[s] = next; stack.push(s);
      while (stack.length) {
        p = stack.pop(); size++;
        x = p % W; y = (p - x) / W;
        if (x > 0 && mask[p - 1] && !label[p - 1]) { label[p - 1] = next; stack.push(p - 1); }
        if (x < W - 1 && mask[p + 1] && !label[p + 1]) { label[p + 1] = next; stack.push(p + 1); }
        if (y > 0 && mask[p - W] && !label[p - W]) { label[p - W] = next; stack.push(p - W); }
        if (y < H - 1 && mask[p + W] && !label[p + W]) { label[p + W] = next; stack.push(p + W); }
      }
      if (size > bestSize) { secondSize = bestSize; bestSize = size; best = next; } else if (size > secondSize) secondSize = size;
    }
    if (!best || bestSize < W * H * 0.05) return null;
    if (secondSize > bestSize * 0.3) return null;

    var outside = new Uint8Array(W * H), outsideSize = 0;
    for (x = 0; x < W; x++) stack.push(x, (H - 1) * W + x);
    for (y = 0; y < H; y++) stack.push(y * W, y * W + W - 1);
    while (stack.length) {
      p = stack.pop();
      if (outside[p] || label[p] === best) continue;
      outside[p] = 1; outsideSize++;
      x = p % W;
      if (x > 0) stack.push(p - 1); if (x < W - 1) stack.push(p + 1);
      if (p >= W) stack.push(p - W); if (p < W * (H - 1)) stack.push(p + W);
    }
    var filledSize = W * H - outsideSize, pts = [];
    for (y = 0; y < H; y++) {
      var lo = -1, hi = -1;
      for (x = 0; x < W; x++) if (label[y * W + x] === best) { if (lo < 0) lo = x; hi = x; }
      if (lo < 0) continue;
      if (lo <= 0 || hi >= W - 1 || y <= 0 || y >= H - 1) return null;
      pts.push([lo, y], [hi + 1, y], [lo, y + 1], [hi + 1, y + 1]);
    }
    var rect = minAreaRect(convexHull(pts));
    if (!rect) return null;
    var area = rect.w * rect.h;
    if (area > W * H * 0.92) return null;
    if (filledSize / area < 0.85) return null;
    var ratio = Math.min(rect.w, rect.h) / Math.max(rect.w, rect.h);
    if (ratio < 0.5 || ratio > 0.86) return null;
    if (rect.w > rect.h) return null;   // a sideways card stays a photo
    return rect;
  }

  function cut(img) {
    var iw = img.naturalWidth, ih = img.naturalHeight;
    if (!iw || !ih) return null;
    var k = MEASURE_PX / Math.max(iw, ih), W = Math.round(iw * k), H = Math.round(ih * k);
    var m = document.createElement('canvas'); m.width = W; m.height = H;
    var mc = m.getContext('2d', { willReadFrequently: true });
    mc.drawImage(img, 0, 0, W, H);
    var box = findCard(mc.getImageData(0, 0, W, H).data, W, H);   // throws on a tainted (non-CORS) image
    if (!box) return null;
    var scale = 1 / k, w = box.w * scale * (1 - 2 * INSET), h = box.h * scale * (1 - 2 * INSET);
    var o = Math.min(1, OUT_PX / Math.max(w, h)), outW = Math.round(w * o), outH = Math.round(h * o);
    var c = document.createElement('canvas'); c.width = outW; c.height = outH;
    var ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(outW / 2, outH / 2);
    ctx.scale(o, o);
    ctx.rotate(-box.angle);
    ctx.translate(-box.cx * scale, -box.cy * scale);
    ctx.drawImage(img, 0, 0);
    return c.toDataURL('image/jpeg', 0.9);
  }

  var pending = {};
  function get(url) {
    if (!url) return Promise.resolve(null);
    var cache = loadCache(), hit = cache.items[url];
    if (hit) { hit.t = Date.now(); saveCache(cache); return Promise.resolve(hit.d || null); }
    if (pending[url]) return pending[url];
    pending[url] = new Promise(function (resolve) {
      var img = new Image();
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.onload = function () {
        var out = null, ok = true;
        try { out = cut(img); } catch (e) { ok = false; }
        if (ok) { var c = loadCache(); c.items[url] = { t: Date.now(), d: out }; saveCache(c); }
        delete pending[url];
        resolve(out);
      };
      img.onerror = function () { delete pending[url]; resolve(null); };
      img.src = url;
    });
    return pending[url];
  }

  window.CardCutout = { get: get, findCard: findCard };
})();
