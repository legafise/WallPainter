// Turns a black-and-white sketch into vector art. Works as a Web Worker and in Node.
//   vectorize(gray, W, H, {detail, clean}) -> {w, h, ink, mass, lines, dots, box}
//   ink   = true shapes of everything dark (closed paths, even-odd fill)
//   mass  = outlines of the big black areas only (closed paths)
//   lines = centre lines of thin strokes: drawn with a minimum width, so hairlines never vanish
//   dots  = [x, y, r, ...] small separate marks: drawn with a minimum size
//   box   = [x, y, w, h] of the drawing without empty margins
'use strict';
(root => {
  // ---------- filters ----------
  function boxBlur(src, W, H, r, times) {
    let a = Float32Array.from(src), b = new Float32Array(W * H); const n = 2 * r + 1;
    for (let t = 0; t < (times || 1); t++) {
      for (let y = 0; y < H; y++) {
        const o = y * W; let s = 0;
        for (let i = -r; i <= r; i++) s += a[o + Math.min(W - 1, Math.max(0, i))];
        for (let x = 0; x < W; x++) { b[o + x] = s / n; s += a[o + Math.min(W - 1, x + r + 1)] - a[o + Math.max(0, x - r)]; }
      }
      const sum = new Float64Array(W);
      for (let i = -r; i <= r; i++) { const o = Math.min(H - 1, Math.max(0, i)) * W; for (let x = 0; x < W; x++) sum[x] += b[o + x]; }
      for (let y = 0; y < H; y++) {
        const o = y * W, p = Math.min(H - 1, y + r + 1) * W, m = Math.max(0, y - r) * W;
        for (let x = 0; x < W; x++) { a[o + x] = sum[x] / n; sum[x] += b[p + x] - b[m + x]; }
      }
    }
    return a;
  }
  // running max (sign 1) or min (sign -1) in a (2r+1) square, van Herk
  function morph(src, W, H, r, sign) {
    const k = 2 * r + 1, out = new Float32Array(W * H), tmp = new Float32Array(W * H);
    const pass = (from, to, n, m, step, lead) => {
      const L = n + 2 * r, v = new Float32Array(L), f = new Float32Array(L), g = new Float32Array(L);
      for (let j = 0; j < m; j++) {
        const o = j * lead;
        for (let i = 0; i < L; i++) v[i] = sign * from[o + Math.min(n - 1, Math.max(0, i - r)) * step];
        for (let i = 0; i < L; i++) f[i] = i % k ? Math.max(f[i - 1], v[i]) : v[i];
        for (let i = L - 1; i >= 0; i--) g[i] = i === L - 1 || (i + 1) % k === 0 ? v[i] : Math.max(g[i + 1], v[i]);
        for (let i = 0; i < n; i++) to[o + i * step] = sign * Math.max(g[i], f[i + k - 1]);
      }
    };
    pass(src, tmp, W, H, 1, W); pass(tmp, out, H, W, W, 1);
    return out;
  }
  // distance to the nearest pixel where mask === v (chamfer 3-4, in pixels)
  function distTo(mask, W, H, v) {
    const d = new Float32Array(W * H).fill(1e6), A = 1, B = 1.36;
    for (let i = 0; i < d.length; i++) if (mask[i] === v) d[i] = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x; let m = d[i]; if (!m) continue;
      if (x) m = Math.min(m, d[i - 1] + A);
      if (y) { m = Math.min(m, d[i - W] + A); if (x) m = Math.min(m, d[i - W - 1] + B); if (x < W - 1) m = Math.min(m, d[i - W + 1] + B); }
      d[i] = m;
    }
    for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x; let m = d[i]; if (!m) continue;
      if (x < W - 1) m = Math.min(m, d[i + 1] + A);
      if (y < H - 1) { m = Math.min(m, d[i + W] + A); if (x) m = Math.min(m, d[i + W - 1] + B); if (x < W - 1) m = Math.min(m, d[i + W + 1] + B); }
      d[i] = m;
    }
    return d;
  }
  // calls fn(list of pixels) for every 8-connected (or 4-connected) component of mask === v
  function components(mask, W, H, v, four, fn) {
    const seen = new Uint8Array(W * H), st = new Int32Array(W * H);
    for (let s = 0; s < mask.length; s++) {
      if (mask[s] !== v || seen[s]) continue;
      let n = 1, q = 0; st[0] = s; seen[s] = 1;
      while (q < n) {
        const i = st[q++], x = i % W, y = (i / W) | 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          if ((!dx && !dy) || (four && dx && dy)) continue;
          const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
          const j = Y * W + X; if (mask[j] === v && !seen[j]) { seen[j] = 1; st[n++] = j; }
        }
      }
      fn(st.subarray(0, n));
    }
  }

  // ---------- thinning (Zhang-Suen on a pixel list) ----------
  function skeleton(mask, W, H) {
    const m = Uint8Array.from(mask);
    for (let x = 0; x < W; x++) m[x] = m[(H - 1) * W + x] = 0;
    for (let y = 0; y < H; y++) m[y * W] = m[y * W + W - 1] = 0;
    let list = []; for (let i = 0; i < m.length; i++) if (m[i]) list.push(i);
    const del = new Int32Array(list.length);
    for (let changed = true; changed;) {
      changed = false;
      for (let phase = 0; phase < 2; phase++) {
        let n = 0;
        for (const i of list) {
          const a = m[i - W], b = m[i - W + 1], c = m[i + 1], d = m[i + W + 1], e = m[i + W], f = m[i + W - 1], g = m[i - 1], h = m[i - W - 1];
          const s = a + b + c + d + e + f + g + h; if (s < 2 || s > 6) continue;
          const t = (!a && b) + (!b && c) + (!c && d) + (!d && e) + (!e && f) + (!f && g) + (!g && h) + (!h && a);
          if (t !== 1) continue;
          if (phase ? a * c * g || a * e * g : a * c * e || c * e * g) continue;
          del[n++] = i;
        }
        if (n) { changed = true; for (let k = 0; k < n; k++) m[del[k]] = 0; list = list.filter(i => m[i]); }
      }
    }
    return m;
  }

  // ---------- curves ----------
  function smooth(p, times, closed) {
    const n = p.length; if (n < 4) return p;
    for (let t = 0; t < times; t++) {
      const q = new Array(n);
      for (let i = 0; i < n; i++) {
        if (!closed && (i === 0 || i === n - 1)) { q[i] = p[i]; continue; }
        const a = p[(i + n - 1) % n], b = p[i], c = p[(i + 1) % n];
        q[i] = [(a[0] + 2 * b[0] + c[0]) / 4, (a[1] + 2 * b[1] + c[1]) / 4];
      }
      p = q;
    }
    return p;
  }
  function simplify(p, eps) { // Douglas-Peucker
    if (p.length < 3) return p;
    const keep = new Uint8Array(p.length); keep[0] = keep[p.length - 1] = 1;
    const st = [[0, p.length - 1]];
    while (st.length) {
      const [a, b] = st.pop(); let best = eps, k = -1;
      const dx = p[b][0] - p[a][0], dy = p[b][1] - p[a][1], L = Math.hypot(dx, dy);
      for (let i = a + 1; i < b; i++) {
        const u = p[i][0] - p[a][0], v = p[i][1] - p[a][1], d = L > 1e-6 ? Math.abs(u * dy - v * dx) / L : Math.hypot(u, v);
        if (d > best) { best = d; k = i; }
      }
      if (k > 0) { keep[k] = 1; st.push([a, k], [k, b]); }
    }
    return p.filter((_, i) => keep[i]);
  }
  const num = v => String(Math.round(v * 10) / 10);
  // Catmull-Rom through the points; real corners stay sharp
  function toPath(p, closed) {
    const n = p.length; if (n < 2) return '';
    const at = i => closed ? p[(i + n) % n] : p[Math.max(0, Math.min(n - 1, i))];
    const tan = i => {
      const a = at(i - 1), b = at(i), c = at(i + 1);
      const u = [b[0] - a[0], b[1] - a[1]], v = [c[0] - b[0], c[1] - b[1]], lu = Math.hypot(...u), lv = Math.hypot(...v);
      if (!lu || !lv) return lu ? [u[0] / lu, u[1] / lu] : lv ? [v[0] / lv, v[1] / lv] : [0, 0];
      if ((u[0] * v[0] + u[1] * v[1]) / (lu * lv) < 0.35) return null;
      const t = [u[0] / lu + v[0] / lv, u[1] / lu + v[1] / lv], l = Math.hypot(...t) || 1; return [t[0] / l, t[1] / l];
    };
    let s = 'M' + num(p[0][0]) + ' ' + num(p[0][1]), t0 = tan(0);
    for (let i = 0; i < (closed ? n : n - 1); i++) {
      const a = at(i), b = at(i + 1), t1 = tan(i + 1), k = Math.hypot(b[0] - a[0], b[1] - a[1]) / 3;
      const c = t0 ? [a[0] + t0[0] * k, a[1] + t0[1] * k] : a, d = t1 ? [b[0] - t1[0] * k, b[1] - t1[1] * k] : b;
      s += 'C' + [c, d, b].map(q => num(q[0]) + ' ' + num(q[1])).join(' '); t0 = t1;
    }
    return closed ? s + 'Z' : s;
  }
  // iso-line of a field (marching squares with interpolation); outside the picture = 0
  function contours(f, W, H, iso) {
    const val = (x, y) => x < 0 || y < 0 || x >= W || y >= H ? 0 : f[y * W + x];
    const next = new Map(), S = W + 2; // edge key -> [edge key, ...]
    const hk = (x, y) => ((y + 1) * S + x + 1) * 2, vk = (x, y) => hk(x, y) + 1;
    const pt = k => {
      const e = k >> 1, x = e % S - 1, y = ((e / S) | 0) - 1, a = val(x, y), b = k & 1 ? val(x, y + 1) : val(x + 1, y);
      const t = Math.min(1, Math.max(0, (iso - a) / (b - a || 1))); return k & 1 ? [x, y + t] : [x + t, y];
    };
    for (let y = -1; y < H; y++) for (let x = -1; x < W; x++) {
      const a = val(x, y) >= iso, b = val(x + 1, y) >= iso, c = val(x + 1, y + 1) >= iso, d = val(x, y + 1) >= iso;
      const code = a * 8 + b * 4 + c * 2 + d; if (code === 0 || code === 15) continue;
      const T = hk(x, y), B = hk(x, y + 1), L = vk(x, y), R = vk(x + 1, y);
      const add = (p, q) => { const l = next.get(p); if (l) l.push(q); else next.set(p, [q]); };
      switch (code) { // inside is on the left of the direction
        case 1: add(L, B); break; case 2: add(B, R); break; case 3: add(L, R); break; case 4: add(R, T); break;
        case 5: add(L, T); add(R, B); break; case 6: add(B, T); break; case 7: add(L, T); break; case 8: add(T, L); break;
        case 9: add(T, B); break; case 10: add(T, R); add(B, L); break; case 11: add(T, R); break; case 12: add(R, L); break;
        case 13: add(R, B); break; case 14: add(B, L); break;
      }
    }
    const out = [];
    for (const start of next.keys()) {
      while (next.get(start) && next.get(start).length) {
        const p = []; let k = start;
        for (;;) { const l = next.get(k); if (!l || !l.length) break; p.push(pt(k)); k = l.pop(); if (k === start) break; }
        if (p.length > 3) out.push(p);
      }
    }
    return out;
  }
  function closedPath(p, times, eps) {
    p = smooth(p, times, true);
    let far = 0, bd = -1; // split a loop at its farthest point, so that both halves simplify well
    for (let i = 0; i < p.length; i++) { const d = Math.hypot(p[i][0] - p[0][0], p[i][1] - p[0][1]); if (d > bd) { bd = d; far = i; } }
    const a = simplify(p.slice(0, far + 1), eps), b = simplify(p.slice(far).concat([p[0]]), eps);
    const q = a.concat(b.slice(1, -1)); return q.length > 2 ? toPath(q, true) : '';
  }

  // ---------- skeleton pixels -> long strokes ----------
  function strokes(sk, W, H, spur) {
    const D = [-W, 1, W, -1, -W + 1, W + 1, W - 1, -W - 1];
    const nb = i => { // a diagonal step counts only when there is no way around by straight steps
      const r = []; for (let k = 0; k < 4; k++) if (sk[i + D[k]]) r.push(i + D[k]);
      for (let k = 4; k < 8; k++) { const j = i + D[k], a = i + D[k - 4], b = i + D[(k - 3) % 4]; if (sk[j] && !sk[a] && !sk[b]) r.push(j); }
      return r;
    };
    const px = []; for (let i = 0; i < sk.length; i++) if (sk[i]) px.push(i);
    const deg = new Map(); for (const i of px) deg.set(i, nb(i).length);
    const node = new Map(), pos = []; // junction pixels that touch each other are one node
    for (const i of px) {
      if (deg.get(i) < 3 || node.has(i)) continue;
      const id = pos.length, q = [i]; node.set(i, id); let sx = 0, sy = 0;
      for (let k = 0; k < q.length; k++) { sx += q[k] % W; sy += (q[k] / W) | 0; for (const j of nb(q[k])) if (deg.get(j) >= 3 && !node.has(j)) { node.set(j, id); q.push(j); } }
      pos.push([sx / q.length, sy / q.length]);
    }
    for (const i of px) if (deg.get(i) < 2 && !node.has(i)) { node.set(i, pos.length); pos.push([i % W, (i / W) | 0]); }
    const used = new Set(), P = i => [i % W, (i / W) | 0]; let edges = [];
    const walk = (from, i) => {
      const p = from === undefined ? [] : [pos[node.get(from)]]; let prev = from;
      for (;;) {
        if (node.has(i)) { p.push(pos[node.get(i)]); return { p, a: node.get(from), b: node.get(i) }; }
        if (used.has(i)) return { p: p.concat(p.length ? [p[0]] : []), a: -1, b: -1 };
        used.add(i); p.push(P(i));
        const n = nb(i).filter(j => j !== prev && !(used.has(j) && !node.has(j))); prev = i;
        if (!n.length) return { p: from === undefined ? p.concat([p[0]]) : p, a: from === undefined ? -1 : node.get(from), b: -1 };
        i = n.find(j => node.has(j) && node.get(j) !== (from === undefined ? -1 : node.get(from))) || n[0];
      }
    };
    for (const i of node.keys()) for (const j of nb(i)) {
      if (node.has(j)) { if (node.get(j) !== node.get(i) && i < j) edges.push({ p: [pos[node.get(i)], pos[node.get(j)]], a: node.get(i), b: node.get(j) }); continue; }
      if (!used.has(j)) edges.push(walk(i, j));
    }
    for (const i of px) if (!node.has(i) && !used.has(i)) edges.push(walk(undefined, i));
    const len = p => { let s = 0; for (let i = 1; i < p.length; i++) s += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]); return s; };
    const count = new Map(), inc = (n, d) => { if (n >= 0) count.set(n, (count.get(n) || 0) + d); };
    for (const e of edges) { e.l = len(e.p); inc(e.a, 1); inc(e.b, 1); }
    edges = edges.filter(e => { // whiskers that thinning leaves on rough strokes
      if (e.a < 0 || e.b < 0 || e.l >= spur) return true;
      const A = count.get(e.a), B = count.get(e.b);
      if ((A === 1 && B > 2) || (B === 1 && A > 2)) { inc(e.a, -1); inc(e.b, -1); return false; } return true;
    });
    // join strokes that run straight through a junction
    const ends = new Map(); edges.forEach((e, k) => { for (const s of [0, 1]) { const n = s ? e.b : e.a; if (n >= 0) { if (!ends.has(n)) ends.set(n, []); ends.get(n).push([k, s]); } } });
    const link = new Map(), dir = ([k, s]) => { const p = edges[k].p, n = p.length, m = Math.min(n - 1, 8), a = s ? p[n - 1] : p[0], b = s ? p[n - 1 - m] : p[m], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [(b[0] - a[0]) / l, (b[1] - a[1]) / l]; };
    for (const l of ends.values()) {
      const c = [];
      for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++) { const u = dir(l[i]), v = dir(l[j]), t = u[0] * v[0] + u[1] * v[1]; if (t < -0.6 || l.length === 2) c.push([t, i, j]); }
      c.sort((x, y) => x[0] - y[0]); const taken = new Set();
      for (const [, i, j] of c) { if (taken.has(i) || taken.has(j)) continue; taken.add(i); taken.add(j); link.set(l[i].join(), l[j]); link.set(l[j].join(), l[i]); }
    }
    const done = new Set(), out = [];
    const chain = (k, s) => { // walk away from end s of edge k
      let p = []; for (;;) {
        done.add(k); const q = s ? edges[k].p.slice().reverse() : edges[k].p; p = p.length ? p.concat(q.slice(1)) : q.slice();
        const nx = link.get([k, 1 - s].join()); if (!nx || done.has(nx[0])) return p; [k, s] = nx;
      }
    };
    edges.forEach((e, k) => { for (const s of [0, 1]) if (!done.has(k) && !link.has([k, s].join())) out.push(chain(k, s)); });
    edges.forEach((e, k) => { if (!done.has(k)) out.push(chain(k, 0)); });
    return out;
  }

  // ---------- main ----------
  function vectorize(gray, W, H, opt, progress) {
    const o = Object.assign({ detail: 50, clean: 12 }, opt), step = progress || (() => {});
    const K = Math.max(W, H) / 2800, px = v => Math.max(1, Math.round(v * K));
    const g = boxBlur(gray, W, H, 1, 1); step(0.1);
    // dark thin marks on any background: difference with the picture where they are closed
    const cl = morph(morph(g, W, H, px(13), 1), W, H, px(13), -1); step(0.25);
    const strong = 78 - o.detail * 0.6, weak = strong * 0.55, black = 30 + o.detail * 0.4, N = W * H;
    // the edge of a mark is half way between its own darkness and what is around it: true width, no swelling
    const lo = morph(g, W, H, px(3), -1), ink = new Uint8Array(N);
    for (let i = 0; i < N; i++) ink[i] = g[i] < black || (cl[i] - lo[i] > weak && g[i] < (cl[i] + lo[i]) / 2) ? 1 : 0;
    const isDot = new Uint8Array(N), dots = [], dotMax = px(20), minA = Math.max(3, o.clean * o.clean * 0.06 * K * K);
    components(ink, W, H, 1, false, c => {
      let hard = 0, x0 = W, x1 = 0, y0 = H, y1 = 0, sx = 0, sy = 0;
      for (const i of c) { const x = i % W, y = (i / W) | 0; if (g[i] < black || cl[i] - g[i] > strong) hard++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; sx += x; sy += y; }
      const w = x1 - x0 + 1, h = y1 - y0 + 1;
      if (c.length < minA || hard < Math.max(2, c.length * 0.03)) { for (const i of c) ink[i] = 0; return; }
      if (Math.max(w, h) <= dotMax && Math.max(w, h) < 1.9 * Math.min(w, h) && c.length > 0.5 * w * h) {
        dots.push(sx / c.length, sy / c.length, Math.sqrt(c.length / Math.PI)); for (const i of c) { ink[i] = 0; isDot[i] = 1; }
      }
    });
    components(ink, W, H, 0, true, c => { if (c.length < 14 * K * K) for (const i of c) ink[i] = 1; }); step(0.4);
    // big black areas: what survives an opening
    const R = 9 * K, inner = distTo(ink, W, H, 0), core = new Uint8Array(N);
    for (let i = 0; i < N; i++) core[i] = inner[i] > R ? 1 : 0;
    const toCore = distTo(core, W, H, 1), mass = new Uint8Array(N);
    for (let i = 0; i < N; i++) mass[i] = ink[i] && toCore[i] <= R + 1.5 ? 1 : 0;
    components(mass, W, H, 1, false, c => { if (c.length < 900 * K * K) for (const i of c) mass[i] = 0; }); step(0.5);
    const sk = skeleton(ink, W, H); step(0.7);
    for (let i = 0; i < N; i++) if (mass[i]) sk[i] = 0;
    const S = Math.max(1, Math.round(4 * K)), lines = [];
    for (const p of strokes(sk, W, H, 12 * K)) if (p.length > 1) lines.push(toPath(simplify(smooth(p, S), 0.45), false)); step(0.8);
    const outline = (m, eps) => { const f = boxBlur(m, W, H, 1, 1), out = []; for (const p of contours(f, W, H, 0.5)) out.push(closedPath(p, 2, eps)); return out.join(''); };
    const res = { w: W, h: H, lines: lines.join(''), dots: dots.map(v => Math.round(v * 10) / 10), ink: outline(ink, 0.35), mass: outline(mass, 0.6) }; step(0.9);
    let x0 = W, y0 = H, x1 = 0, y1 = 0; // what is drawn, without empty margins
    for (let i = 0; i < N; i++) if (ink[i] || isDot[i]) { const x = i % W, y = (i / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < x0) throw new Error('empty');
    res.box = [x0, y0, x1 - x0 + 1, y1 - y0 + 1]; step(1);
    return res;
  }

  root.vectorize = vectorize;
  if (typeof module !== 'undefined') module.exports = { vectorize };
  else if (typeof document === 'undefined') root.onmessage = e => {
    try { root.postMessage({ id: e.data.id, art: vectorize(e.data.gray, e.data.w, e.data.h, e.data.opt, p => root.postMessage({ id: e.data.id, p })) }); }
    catch (x) { root.postMessage({ id: e.data.id, err: String(x && x.message || x) }); }
  };
})(typeof self !== 'undefined' ? self : globalThis);
