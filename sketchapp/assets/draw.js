// Drawing of a vector sketch, shared by the wall and the control page.
const SK = (() => {
  'use strict';
  const VIEW = { x: 0.5, y: 0.5, s: 0, rot: 0, flip: false, mode: 'ink', lw: 2, light: true, marks: false, cal: false, wall: 0 };
  // s = size of one sketch unit in wall widths; x, y = centre of the drawing on the wall (0..1)
  // lw = thinnest line in projector pixels; wall = width of the whole picture on paper, cm (0 = not measured)

  function prepare(art) {
    if (!art || art.ready) return art;
    art.ready = true;
    for (const k of ['ink', 'mass', 'lines']) art['p_' + k] = new Path2D(art[k]);
    const d = art.dots, gaps = [];
    for (let i = 0; i < d.length; i += 3) {
      let m = 1e9; const from = Math.max(0, i - 1200), to = Math.min(d.length, i + 1200);
      for (let j = from; j < to; j += 3) if (j !== i) m = Math.min(m, Math.hypot(d[i] - d[j], d[i + 1] - d[j + 1]));
      gaps.push(m);
    }
    art.gaps = gaps;
    return art;
  }

  function size(art, v) { // of the drawing on the wall, in wall widths
    const side = v.rot % 180 !== 0, w = art.box[2] * v.s, h = art.box[3] * v.s;
    return side ? [h, w] : [w, h];
  }

  function draw(g, W, H, art, v) {
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
    if (!art || !v || !v.s) return;
    prepare(art);
    const k = v.s * W, lw = Math.max(0.7, v.lw * W / 1920), b = art.box, a = v.rot * Math.PI / 180;
    const fg = v.light ? '#fff' : '#000';
    g.save();
    g.translate(v.x * W, v.y * H); g.rotate(a); g.scale(v.flip ? -k : k, k); g.translate(-b[0] - b[2] / 2, -b[1] - b[3] / 2);
    if (!v.light) { const m = Math.max(b[2], b[3]) * 0.03; g.fillStyle = '#fff'; g.fillRect(b[0] - m, b[1] - m, b[2] + 2 * m, b[3] + 2 * m); }
    g.fillStyle = g.strokeStyle = fg; g.lineJoin = g.lineCap = 'round'; g.lineWidth = lw / k;
    if (v.mode === 'ink') g.fill(art.p_ink, 'evenodd'); else g.stroke(art.p_mass);
    g.stroke(art.p_lines); // keeps hairlines at least lw thick at any size
    g.beginPath();
    for (let i = 0, d = art.dots; i < d.length; i += 3) {
      const r = Math.max(d[i + 2], Math.min(lw * 0.6 / k, art.gaps[i / 3] * 0.4)); // dots grow, but don't merge
      g.moveTo(d[i] + r, d[i + 1]); g.arc(d[i], d[i + 1], r, 0, 6.2832);
    }
    g.fill();
    g.restore();
    if (v.marks) { // crosses to put the paper back in its place
      const [w, h] = size(art, v), L = W * 0.012, m = W * 0.012; g.strokeStyle = '#fff'; g.lineWidth = Math.max(1, W / 960); g.beginPath();
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
        const x = Math.round(v.x * W + sx * (w * W / 2 + m)) + 0.5, y = Math.round(v.y * H + sy * (h * W / 2 + m)) + 0.5;
        g.moveTo(x - L, y); g.lineTo(x + L, y); g.moveTo(x, y - L); g.lineTo(x, y + L);
      }
      g.stroke();
    }
    if (v.cal) { // a line half as long as the picture is wide
      const y = H * 0.5, x0 = W * 0.25, x1 = W * 0.75, t = H * 0.04;
      g.fillStyle = '#000'; g.fillRect(x0 - t, y - t * 2, x1 - x0 + 2 * t, t * 4);
      g.strokeStyle = '#ffd60a'; g.lineWidth = Math.max(1, W / 640); g.beginPath();
      g.moveTo(x0, y); g.lineTo(x1, y); for (const x of [x0, x1]) { g.moveTo(x, y - t); g.lineTo(x, y + t); } g.stroke();
    }
  }

  function connect(hello, onMessage, onStatus) {
    let ws;
    const open = () => {
      ws = new WebSocket('ws://' + location.host + '/ws');
      ws.onopen = () => { onStatus(true); ws.send(JSON.stringify(hello())); };
      ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } onMessage(m); };
      ws.onclose = () => { onStatus(false); setTimeout(open, 1500); };
      ws.onerror = () => { try { ws.close(); } catch (x) {} };
    };
    open();
    return { send(o) { if (ws.readyState !== 1) return false; ws.send(JSON.stringify(o)); return true; } };
  }
  return { VIEW, prepare, size, draw, connect };
})();
