// Geometry in the upright, deskewed OCR bitmap. End coordinates are exclusive.
// Remove rules and halftone dots only from the recognition copy, never the PDF.
'use strict';

function upright({ g, w, h }, angle) {
  if (!angle) return { g, w, h };
  const out = Buffer.alloc(g.length, 255), c = Math.cos(angle), s = Math.sin(angle);
  for (let y = 0; y < h; y++) {
    let u = w / 2 * (1 - c) + (y - h / 2) * s, v = h / 2 + w / 2 * s + (y - h / 2) * c;
    for (let x = 0; x < w; x++, u += c, v -= s) {
      const X = Math.round(u), Y = Math.round(v);
      if (X >= 0 && X < w && Y >= 0 && Y < h) out[y * w + x] = g[Y * w + X];
    }
  }
  return { g: out, w, h };
}

// Find thin continuous strokes, tolerating short breaks in JPEG/photocopies.
// Keep their spans so a short divider cannot cut unrelated rows/columns.
function rules({ g, w, h }, vertical, min) {
  const n = vertical ? w : h, m = vertical ? h : w, stride = vertical ? w : 1;
  const runs = [];
  for (let a = 0; a < n; a++) {
    let start = -1, end = -1, hits = 0, p = vertical ? a : a * w;
    for (let b = 0; b <= m; b++, p += stride) {
      if (b < m && g[p] < 202) {
        if (start < 0) start = b;
        end = b + 1; hits++;
      } else if (start >= 0 && (b === m || b - end >= 2)) {
        if (hits >= min && hits >= (end - start) * 0.86) runs.push({ a, start, end });
        start = -1; hits = 0;
      }
    }
    if (runs.length > 12000) return [];
  }
  const groups = [];
  for (const r of runs) {
    let match = null;
    for (let i = groups.length - 1; i >= 0; i--) {
      const q = groups[i];
      if (q.lo + 36 < r.a) break;
      if (r.a <= q.hi + 1 && r.start < q.end && r.end > q.start) { match = q; break; }
    }
    if (match) {
      match.hi = r.a + 1;
      match.start = Math.min(match.start, r.start);
      match.end = Math.max(match.end, r.end);
    } else groups.push({ lo: r.a, hi: r.a + 1, start: r.start, end: r.end });
  }
  return groups.filter((r) => r.hi - r.lo <= 30 && r.end - r.start > 7 * (r.hi - r.lo));
}

function spans(n, occupied, gap) {
  const out = [];
  let last = -gap - 2;
  for (let i = 0; i < n; i++) if (occupied(i)) {
    if (i - last > gap + 1) out.push([i, i + 1]);
    else out[out.length - 1][1] = i + 1;
    last = i;
  }
  return out;
}

function segment(img, angle = 0, force = false, scale = 1) {
  const { w, h } = img;
  if (w < 24 || h < 12) return null;
  const src = upright(img, angle), px = (n) => Math.max(1, Math.round(n * scale));
  const rows = rules(src, false, Math.max(px(100), Math.round(w * 0.075)));
  const cols = rules(src, true, px(76));
  const long = rows.filter((r) => r.end - r.start > 0.29 * w);
  if (!force && !(long.length >= 2 && (cols.length >= 2 || long.length >= 4))) return null;
  if (rows.length + cols.length > 450) return null;
  const g = Buffer.from(src.g);
  for (const r of rows) for (let y = Math.max(0, r.lo - 2); y < Math.min(h, r.hi + 2); y++)
    g.fill(255, y * w + Math.max(0, r.start - 2), y * w + Math.min(w, r.end + 2));
  for (const r of cols) for (let y = Math.max(0, r.start - 2); y < Math.min(h, r.end + 2); y++)
    g.fill(255, y * w + Math.max(0, r.lo - 2), y * w + Math.min(w, r.hi + 2));

  // Sparse printer dots can be darker than text. Test local support, not darkness alone.
  const ink = Buffer.alloc(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1, p = y * w + 1; x < w - 1; x++, p++) {
    if (g[p] >= 183) continue;
    let count = 0;
    for (let q = p - w; q <= p + w; q += w) count += (g[q - 1] < 183) + (g[q] < 183) + (g[q + 1] < 183);
    if (count >= 5) ink[p] = 1;
    else if (count <= 4) g[p] = 255;
  }
  const boxes = [];
  function cell(x0, y0, x1, y1) {
    if (x1 - x0 < 6 || y1 - y0 < 6) return;
    const count = new Uint32Array(y1 - y0);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) count[y - y0] += ink[y * w + x];
    const threshold = Math.max(2, Math.floor((x1 - x0) * 0.003));
    for (const [a, b] of spans(count.length, (k) => count[k] >= threshold, px(3))) {
      if (b - a < px(9)) continue;
      const cx = new Uint32Array(x1 - x0);
      for (let y = y0 + a; y < y0 + b; y++) for (let x = x0; x < x1; x++) cx[x - x0] += ink[y * w + x];
      for (const [l, r] of spans(cx.length, (k) => cx[k] >= 2, Math.max(px(18), Math.floor((b - a) * (x0 && x1 < w ? 2.4 : 1.3))))) {
        if (r - l < px(6)) continue;
        const cy = new Uint32Array(b - a);
        for (let y = y0 + a; y < y0 + b; y++) for (let x = x0 + l; x < x0 + r; x++) cy[y - y0 - a] += ink[y * w + x];
        for (const [t, u] of spans(cy.length, (k) => cy[k] >= 2, px(3))) {
          if (u - t < px(11) || u - t > px(150) || r - l < (u - t) * 0.25) continue;
          boxes.push({ x0: x0 + l, x1: x0 + r, y0: y0 + a + t, y1: y0 + a + u });
        }
      }
    }
  }
  const ys = [0, ...long.filter((r) => r.end - r.start >= w * 0.55).map((r) => (r.lo + r.hi) >> 1), h];
  for (let j = 1; j < ys.length; j++) {
    const y0 = ys[j - 1], y1 = ys[j];
    const cuts = cols.filter((c) => Math.min(y1, c.end) - Math.max(y0, c.start) >= 0.5 * (y1 - y0));
    const xs = [0, ...cuts.map((c) => (c.lo + c.hi) >> 1), w];
    for (let i = 1; i < xs.length; i++) cell(xs[i - 1], y0, xs[i], y1);
    if (boxes.length > 350) return null;
  }
  boxes.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  for (let i = 0; i < boxes.length;) {
    let j = i + 1;
    while (j < boxes.length && boxes[j].y0 - boxes[i].y0 < (boxes[i].y1 - boxes[i].y0) * 0.45) j++;
    boxes.splice(i, j - i, ...boxes.slice(i, j).sort((a, b) => a.x0 - b.x0));
    i = j;
  }
  return { g, w, h, boxes, rows, cols };
}

module.exports = { segment, upright };
