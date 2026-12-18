// 把 libredwg-web 轉出的 DwgDatabase 轉成扁平的繪圖資料（世界座標的折線、填色、文字、鎖點）

// ---- AutoCAD 色號 (ACI) ----
const ACI = (() => {
  const t = new Array(256).fill(0xffffff);
  const base = [0x000000, 0xff0000, 0xffff00, 0x00ff00, 0x00ffff, 0x0000ff, 0xff00ff, 0xffffff, 0x808080, 0xc0c0c0];
  for (let i = 0; i < 10; i++) t[i] = base[i];
  const V = [1, 1, 0.65, 0.65, 0.5, 0.5, 0.3, 0.3, 0.15, 0.15];
  for (let i = 10; i < 250; i++) {
    const h = Math.floor((i - 10) / 10) * 15, k = (i - 10) % 10, v = V[k], s = k % 2 ? 0.5 : 1;
    const f = (n) => { const kk = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(kk, 4 - kk, 1)); };
    t[i] = (Math.round(f(5) * 255) << 16) | (Math.round(f(3) * 255) << 8) | Math.round(f(1) * 255);
  }
  [0x333333, 0x505050, 0x696969, 0x828282, 0xbebebe, 0xffffff].forEach((c, j) => (t[250 + j] = c));
  return t;
})();
const WHITE7 = -7; // 色號 7：深色背景為白、淺色背景為黑

function aciColor(i) { return i === 7 || i === 255 ? WHITE7 : ACI[Math.abs(i) % 256]; }

// ---- 仿射矩陣 [a,b,c,d,e,f]：x' = a x + c y + e, y' = b x + d y + f ----
const I = [1, 0, 0, 1, 0, 0];
function mul(m, n) {
  return [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
}
function insertMatrix(ins, base, dx = 0, dy = 0) {
  const r = ins.rotation || 0, c = Math.cos(r), s = Math.sin(r);
  const sx = ins.xScale || 1, sy = ins.yScale || 1;
  let ox = 1; if (ins.extrusionDirection && ins.extrusionDirection.z < 0) ox = -1;
  const ip = ins.insertionPoint || { x: 0, y: 0 };
  // T(ip) * R * S * T(-base + offset)
  let m = [c * sx, s * sx, -s * sy, c * sy, 0, 0];
  m[4] = m[0] * (dx - (base?.x || 0)) + m[2] * (dy - (base?.y || 0)) + ip.x;
  m[5] = m[1] * (dx - (base?.x || 0)) + m[3] * (dy - (base?.y || 0)) + ip.y;
  if (ox < 0) m = mul([-1, 0, 0, 1, 0, 0], m);
  return m;
}

const TAU = Math.PI * 2;

export function compile(db) {
  // ---- 圖層 ----
  const layers = [];
  const layerIdx = new Map();
  for (const L of db.tables?.LAYER?.entries || []) {
    const ci = L.colorIndex ?? 7;
    // libredwg-web：colorIndex 1~255 為色號；256 時 color 才是真彩色（預設 0xffffff）
    const aci = Math.abs(ci);
    const color = aci >= 1 && aci <= 255 ? aciColor(aci) : (L.color != null && L.color !== 0xffffff ? L.color : WHITE7);
    layerIdx.set(L.name, layers.length);
    layers.push({ name: L.name, color, on: !(L.off || ci < 0 || L.frozen), count: 0 });
  }
  function getLayer(name) {
    name = name || '0';
    let i = layerIdx.get(name);
    if (i === undefined) { i = layers.length; layerIdx.set(name, i); layers.push({ name, color: WHITE7, on: true, count: 0 }); }
    return i;
  }

  // ---- 圖塊 ----
  const blocksByName = new Map(), blocksByHandle = new Map();
  let modelHandle = null; const otherSpaces = new Set();
  for (const b of db.tables?.BLOCK_RECORD?.entries || []) {
    blocksByName.set((b.name || '').toUpperCase(), b);
    blocksByHandle.set(b.handle, b);
    const n = (b.name || '').toUpperCase();
    if (n === '*MODEL_SPACE') modelHandle = b.handle;
    else if (n.startsWith('*PAPER_SPACE')) otherSpaces.add(b.handle);
  }

  // ---- 輸出容器 ----
  const batchMap = new Map(); // key layer|color -> {coords:[], counts:[]}
  const fills = [];
  const texts = [];
  const snaps = []; // x,y,type
  const segs = [];  // x1,y1,x2,y2
  const MAX_SEGS = 1500000;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const infinite = []; // xline / ray，最後依範圍決定長度
  const sample = []; // 用來算穩健範圍

  function batch(li, color) {
    const k = li + '|' + color;
    let b = batchMap.get(k);
    if (!b) { b = { layer: li, color, coords: [], counts: [] }; batchMap.set(k, b); }
    return b;
  }
  function ext(x, y) {
    if (!isFinite(x) || !isFinite(y)) return;
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
    if ((sample.length & 0) === 0 && Math.random() < 0.05 || sample.length < 2000) sample.push(x, y);
  }
  function snap(m, x, y, type) {
    const X = m[0] * x + m[2] * y + m[4], Y = m[1] * x + m[3] * y + m[5];
    if (isFinite(X) && isFinite(Y)) snaps.push(X, Y, type);
  }
  // pts: 局部座標 [x0,y0,x1,y1,...]
  function poly(ctx, pts, closed, opts = {}) {
    const n = pts.length / 2; if (n < 2) return;
    const m = ctx.m, b = batch(ctx.li, ctx.color);
    const out = b.coords; let cnt = 0;
    let px = 0, py = 0, fx = 0, fy = 0;
    for (let i = 0; i < n; i++) {
      const x = pts[2 * i], y = pts[2 * i + 1];
      const X = m[0] * x + m[2] * y + m[4], Y = m[1] * x + m[3] * y + m[5];
      if (!isFinite(X) || !isFinite(Y)) continue;
      out.push(X, Y); ext(X, Y);
      if (cnt > 0 && segs.length < MAX_SEGS * 4) segs.push(px, py, X, Y); else if (cnt === 0) { fx = X; fy = Y; }
      px = X; py = Y; cnt++;
    }
    if (closed && cnt > 2) { out.push(fx, fy); if (segs.length < MAX_SEGS * 4) segs.push(px, py, fx, fy); cnt++; }
    if (cnt) b.counts.push(cnt);
    layers[ctx.li].count++;
  }
  function fill(ctx, rings, alpha = 1) {
    const m = ctx.m, coords = [], counts = [];
    for (const pts of rings) {
      let c = 0;
      for (let i = 0; i < pts.length; i += 2) {
        const X = m[0] * pts[i] + m[2] * pts[i + 1] + m[4], Y = m[1] * pts[i] + m[3] * pts[i + 1] + m[5];
        if (!isFinite(X) || !isFinite(Y)) continue;
        coords.push(X, Y); ext(X, Y); c++;
      }
      if (c > 2) counts.push(c);
    }
    if (counts.length) { fills.push({ layer: ctx.li, color: ctx.color, alpha, coords, counts }); layers[ctx.li].count++; }
  }
  function text(ctx, x, y, h, rot, s, ha, va, xs = 1) {
    if (!s || !h) return;
    const m = ctx.m;
    const X = m[0] * x + m[2] * y + m[4], Y = m[1] * x + m[3] * y + m[5];
    if (!isFinite(X) || !isFinite(Y)) return;
    const sc = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
    texts.push({ layer: ctx.li, color: ctx.color, x: X, y: Y, h: h * sc, r: (rot || 0) + Math.atan2(m[1], m[0]), s, ha, va, xs: xs || 1 });
    ext(X, Y);
    layers[ctx.li].count++;
  }

  // ---- 曲線取樣 ----
  function arcPts(cx, cy, r, a0, a1, ccw = true, out = []) {
    let sweep = ccw ? a1 - a0 : a0 - a1;
    while (sweep <= 0) sweep += TAU;
    if (sweep > TAU) sweep = TAU;
    const n = Math.max(4, Math.ceil(sweep / TAU * 96));
    for (let i = 0; i <= n; i++) {
      const a = ccw ? a0 + sweep * i / n : a0 - sweep * i / n;
      out.push(cx + r * Math.cos(a), cy + r * Math.sin(a));
    }
    return out;
  }
  function bulgePts(verts, closed, getX = (v) => v.x, getY = (v) => v.y) {
    const out = []; const n = verts.length; if (!n) return out;
    const lim = closed ? n : n - 1;
    out.push(getX(verts[0]), getY(verts[0]));
    for (let i = 0; i < lim; i++) {
      const v0 = verts[i], v1 = verts[(i + 1) % n];
      const x0 = getX(v0), y0 = getY(v0), x1 = getX(v1), y1 = getY(v1), b = v0.bulge || 0;
      if (Math.abs(b) > 1e-9) {
        const th = 4 * Math.atan(b), dx = x1 - x0, dy = y1 - y0, c = Math.hypot(dx, dy);
        if (c > 0) {
          const r = c / (2 * Math.sin(th / 2));
          const hgt = r * Math.cos(th / 2);
          const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
          const cx = mx - hgt * dy / c, cy = my + hgt * dx / c;
          const a0 = Math.atan2(y0 - cy, x0 - cx);
          const steps = Math.max(2, Math.ceil(Math.abs(th) / TAU * 96));
          for (let k = 1; k <= steps; k++) {
            const a = a0 + th * k / steps;
            out.push(cx + Math.abs(r) * Math.cos(a), cy + Math.abs(r) * Math.sin(a));
          }
          // 修正：用精確終點
          out[out.length - 2] = x1; out[out.length - 1] = y1;
          continue;
        }
      }
      out.push(x1, y1);
    }
    return out;
  }
  function ellipsePts(cx, cy, mx, my, ratio, t0, t1) {
    const nx = -my * ratio, ny = mx * ratio;
    let sweep = t1 - t0; while (sweep <= 0) sweep += TAU; if (sweep > TAU + 1e-9) sweep = TAU;
    const n = Math.max(8, Math.ceil(sweep / TAU * 96)), out = [];
    for (let i = 0; i <= n; i++) {
      const t = t0 + sweep * i / n, c = Math.cos(t), s = Math.sin(t);
      out.push(cx + mx * c + nx * s, cy + my * c + ny * s);
    }
    return out;
  }
  function nurbs(ctrl, knots, degree, weights) {
    const n = ctrl.length; if (n < 2) return [];
    const p = Math.min(degree || 3, n - 1);
    if (!knots || knots.length !== n + p + 1) {
      knots = []; for (let i = 0; i <= n + p; i++) knots.push(i <= p ? 0 : i >= n ? n - p : i - p);
    }
    const lo = knots[p], hi = knots[n]; const out = [];
    const steps = Math.min(2000, Math.max(16, n * 10));
    for (let s = 0; s <= steps; s++) {
      let u = lo + (hi - lo) * s / steps; if (s === steps) u = hi - 1e-10 * (hi - lo || 1);
      let k = p; while (k < n - 1 && u >= knots[k + 1]) k++;
      const d = [];
      for (let j = 0; j <= p; j++) {
        const P = ctrl[k - p + j], w = weights?.[k - p + j] ?? 1;
        d.push([P.x * w, P.y * w, w]);
      }
      for (let r = 1; r <= p; r++) for (let j = p; j >= r; j--) {
        const i = k - p + j, den = knots[i + p - r + 1] - knots[i], a = den ? (u - knots[i]) / den : 0;
        d[j] = [(1 - a) * d[j - 1][0] + a * d[j][0], (1 - a) * d[j - 1][1] + a * d[j][1], (1 - a) * d[j - 1][2] + a * d[j][2]];
      }
      out.push(d[p][0] / d[p][2], d[p][1] / d[p][2]);
    }
    return out;
  }
  function catmull(pts) {
    const n = pts.length; if (n < 3) return pts.flatMap((p) => [p.x, p.y]);
    const out = [];
    for (let i = 0; i < n - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(n - 1, i + 2)];
      for (let t = 0; t < 1; t += 0.1) {
        const t2 = t * t, t3 = t2 * t;
        const f = (a, b, c, d) => 0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
        out.push(f(p0.x, p1.x, p2.x, p3.x), f(p0.y, p1.y, p2.y, p3.y));
      }
    }
    out.push(pts[n - 1].x, pts[n - 1].y);
    return out;
  }

  // ---- 文字格式清理 ----
  function cleanMText(s) {
    if (!s) return '';
    return s
      .replace(/\\P/g, '\n')
      .replace(/\\S([^;^#/]*)[\^#/]([^;]*);/g, '$1/$2')
      .replace(/\\[fFcCHhWwQqTtAaLp][^;]*;/g, '')
      .replace(/\\[LlOoKkNn]/g, '')
      .replace(/\\~/g, ' ')
      .replace(/\\\\/g, '\\')
      .replace(/[{}]/g, '')
      .replace(/%%[cC]/g, 'Ø').replace(/%%[dD]/g, '°').replace(/%%[pP]/g, '±').replace(/%%[uUoO]/g, '').replace(/%%%/g, '%');
  }
  function cleanText(s) {
    return (s || '').replace(/%%[cC]/g, 'Ø').replace(/%%[dD]/g, '°').replace(/%%[pP]/g, '±').replace(/%%[uUoO]/g, '').replace(/%%%/g, '%');
  }

  // ---- 實體 ----
  function resolve(e, parent) {
    let lname = e.layer || '0';
    if (lname === '0' && parent.layerName) lname = parent.layerName;
    const li = getLayer(lname);
    let color;
    const ci = e.colorIndex;
    if (ci === undefined || ci === 256) color = layers[li].color;
    else if (ci === 0) color = parent.color ?? WHITE7;
    else if (e.color != null && e.color >= 0 && ci !== 7) color = e.color;
    else color = aciColor(ci);
    return { li, color, layerName: lname };
  }
  function ocs(e, m) {
    if (e.extrusionDirection && e.extrusionDirection.z < -0.5) return mul(m, [-1, 0, 0, 1, 0, 0]);
    return m;
  }

  function drawBlock(blk, m, parent, depth) {
    if (!blk || depth > 12) return;
    for (const e of blk.entities || []) draw(e, m, parent, depth + 1);
  }

  function draw(e, m, parent, depth) {
    if (!e || e.isVisible === false) return;
    const r = resolve(e, parent);
    const ctx = { m, li: r.li, color: r.color };
    try {
      switch (e.type) {
        case 'LINE': {
          const a = e.startPoint, b = e.endPoint;
          poly(ctx, [a.x, a.y, b.x, b.y], false);
          snap(m, a.x, a.y, 1); snap(m, b.x, b.y, 1); snap(m, (a.x + b.x) / 2, (a.y + b.y) / 2, 2);
          break;
        }
        case 'LWPOLYLINE': {
          ctx.m = ocs(e, m);
          const closed = (e.flag & 1) === 1;
          poly(ctx, bulgePts(e.vertices || [], closed), closed);
          const v = e.vertices || [];
          for (let i = 0; i < v.length; i++) {
            snap(ctx.m, v[i].x, v[i].y, 1);
            const j = i + 1 < v.length ? i + 1 : closed ? 0 : -1;
            if (j >= 0 && !v[i].bulge) snap(ctx.m, (v[i].x + v[j].x) / 2, (v[i].y + v[j].y) / 2, 2);
          }
          break;
        }
        case 'POLYLINE2D': case 'POLYLINE3D': {
          if (e.type === 'POLYLINE2D') ctx.m = ocs(e, m);
          const flag = e.flag || 0, verts = e.vertices || [];
          if (flag & 64) { // polyface mesh
            const pos = verts.filter((v) => (v.flag & 64) && (v.flag & 128));
            const faces = verts.filter((v) => (v.flag & 128) && !(v.flag & 64));
            for (const f of faces) {
              const idx = [f.polyfaceIndex0, f.polyfaceIndex1, f.polyfaceIndex2, f.polyfaceIndex3].filter((x) => x);
              for (let i = 0; i < idx.length; i++) {
                const a = idx[i], b = idx[(i + 1) % idx.length];
                if (a < 0) continue;
                const p = pos[Math.abs(a) - 1], q = pos[Math.abs(b) - 1];
                if (p && q) poly(ctx, [p.x, p.y, q.x, q.y], false);
              }
            }
            break;
          }
          let vs = verts;
          if (flag & 4) vs = verts.filter((v) => !(v.flag & 16));
          const closed = (flag & 1) === 1;
          poly(ctx, bulgePts(vs, closed), closed);
          for (const v of vs) snap(ctx.m, v.x, v.y, 1);
          break;
        }
        case 'CIRCLE': {
          ctx.m = ocs(e, m);
          const c = e.center;
          poly(ctx, arcPts(c.x, c.y, e.radius, 0, TAU), false);
          snap(ctx.m, c.x, c.y, 3);
          for (let k = 0; k < 4; k++) snap(ctx.m, c.x + e.radius * Math.cos(k * Math.PI / 2), c.y + e.radius * Math.sin(k * Math.PI / 2), 4);
          break;
        }
        case 'ARC': {
          ctx.m = ocs(e, m);
          const c = e.center, pts = arcPts(c.x, c.y, e.radius, e.startAngle, e.endAngle);
          poly(ctx, pts, false);
          snap(ctx.m, c.x, c.y, 3);
          snap(ctx.m, pts[0], pts[1], 1); snap(ctx.m, pts[pts.length - 2], pts[pts.length - 1], 1);
          const mi = (pts.length / 2 >> 1) * 2; snap(ctx.m, pts[mi], pts[mi + 1], 2);
          break;
        }
        case 'ELLIPSE': {
          const c = e.center, M = e.majorAxisEndPoint;
          let t0 = e.startAngle ?? 0, t1 = e.endAngle ?? TAU;
          if (Math.abs(t1 - t0) < 1e-9) { t0 = 0; t1 = TAU; }
          let mm = m;
          if (e.extrusionDirection && e.extrusionDirection.z < -0.5) { // 反向法線：鏡射
            const pts = ellipsePts(c.x, c.y, M.x, M.y, e.axisRatio, t0, t1);
            poly(ctx, pts, false); snap(mm, c.x, c.y, 3); break;
          }
          poly(ctx, ellipsePts(c.x, c.y, M.x, M.y, e.axisRatio, t0, t1), false);
          snap(mm, c.x, c.y, 3);
          break;
        }
        case 'SPLINE': {
          let pts;
          if (e.controlPoints && e.controlPoints.length >= 2) pts = nurbs(e.controlPoints, e.knots, e.degree, e.weights);
          else if (e.fitPoints && e.fitPoints.length >= 2) pts = catmull(e.fitPoints);
          if (pts) { poly(ctx, pts, false); snap(m, pts[0], pts[1], 1); snap(m, pts[pts.length - 2], pts[pts.length - 1], 1); }
          break;
        }
        case 'POINT': {
          const p = e.position; snap(m, p.x, p.y, 1);
          const X = m[0] * p.x + m[2] * p.y + m[4], Y = m[1] * p.x + m[3] * p.y + m[5];
          if (isFinite(X)) { const b = batch(ctx.li, ctx.color); b.coords.push(X, Y, X, Y); b.counts.push(2); ext(X, Y); }
          break;
        }
        case 'SOLID': case 'TRACE': {
          ctx.m = ocs(e, m);
          const p = [e.corner1, e.corner2, e.corner4 || e.corner3, e.corner3].filter(Boolean);
          fill(ctx, [p.flatMap((q) => [q.x, q.y])]);
          break;
        }
        case '3DFACE': {
          const p = [e.corner1, e.corner2, e.corner3, e.corner4].filter(Boolean);
          poly(ctx, p.flatMap((q) => [q.x, q.y]), true);
          break;
        }
        case 'TEXT': {
          ctx.m = ocs(e, m);
          const aligned = (e.halign || e.valign) && e.halign !== 3 && e.halign !== 5;
          const p = aligned && e.endPoint ? e.endPoint : e.startPoint;
          let ha = 0, va = 0;
          if (aligned) { ha = e.halign === 4 ? 1 : e.halign; va = e.halign === 4 ? 2 : e.valign; }
          text(ctx, p.x, p.y, e.textHeight, e.rotation, cleanText(e.text), ha, va, e.xScale);
          break;
        }
        case 'ATTRIB': {
          const t = e.text || {};
          if (e.flags & 1) break; // 隱藏屬性
          const aligned = (t.halign || t.valign) && t.halign !== 3 && t.halign !== 5;
          const p = aligned && t.endPoint ? t.endPoint : t.startPoint;
          let ha = 0, va = 0;
          if (aligned) { ha = t.halign === 4 ? 1 : t.halign; va = t.halign === 4 ? 2 : t.valign; }
          if (p) text(ctx, p.x, p.y, t.textHeight, t.rotation, cleanText(t.text), ha, va, t.xScale);
          break;
        }
        case 'MTEXT': {
          const p = e.insertionPoint, ap = e.attachmentPoint || 1;
          let rot = e.rotation || 0;
          if (e.direction && (e.direction.x || e.direction.y)) rot = Math.atan2(e.direction.y, e.direction.x);
          const ha = (ap - 1) % 3, va = [3, 2, 1][Math.floor((ap - 1) / 3)] ?? 3;
          text(ctx, p.x, p.y, e.textHeight, rot, cleanMText(e.text), ha, va === 1 ? 1 : va, 1);
          break;
        }
        case 'INSERT': {
          const blk = blocksByName.get((e.name || '').toUpperCase());
          const cols = Math.max(1, e.columnCount || 1), rows = Math.max(1, e.rowCount || 1);
          const np = { layerName: r.layerName, color: r.color };
          for (let i = 0; i < cols && i < 100; i++) for (let j = 0; j < rows && j < 100; j++) {
            const im = mul(m, insertMatrix(e, blk?.basePoint, i * (e.columnSpacing || 0), j * (e.rowSpacing || 0)));
            drawBlock(blk, im, np, depth);
          }
          snap(m, e.insertionPoint.x, e.insertionPoint.y, 4);
          for (const a of e.attribs || []) draw(a, m, parent, depth + 1);
          break;
        }
        case 'DIMENSION': {
          const blk = e.name ? blocksByName.get(e.name.toUpperCase()) : null;
          if (blk && blk.entities?.length) {
            drawBlock(blk, m, { layerName: r.layerName, color: r.color }, depth);
          } else if (e.subDefinitionPoint1 && e.subDefinitionPoint2) {
            const a = e.subDefinitionPoint1, b = e.subDefinitionPoint2;
            poly(ctx, [a.x, a.y, b.x, b.y], false);
            if (e.textPoint && e.measurement != null) text(ctx, e.textPoint.x, e.textPoint.y, 2.5, 0, (e.text && e.text !== '<>') ? cleanMText(e.text) : String(Math.round(e.measurement * 100) / 100), 1, 2);
          }
          for (const k of ['subDefinitionPoint1', 'subDefinitionPoint2']) if (e[k]) snap(m, e[k].x, e[k].y, 1);
          break;
        }
        case 'ACAD_TABLE': {
          const blk = blocksByHandle.get(e.blockRecordHandle);
          if (blk) drawBlock(blk, m, { layerName: r.layerName, color: r.color }, depth);
          break;
        }
        case 'HATCH': {
          ctx.m = ocs(e, m);
          const rings = [];
          for (const path of e.boundaryPaths || []) {
            let pts = [];
            if (path.vertices) pts = bulgePts(path.vertices, path.isClosed !== false);
            else for (const ed of path.edges || []) {
              if (ed.type === 1) pts.push(ed.start.x, ed.start.y, ed.end.x, ed.end.y);
              else if (ed.type === 2) {
                if (ed.isCCW === false) arcPts(ed.center.x, ed.center.y, ed.radius, -ed.startAngle, -ed.endAngle, false, pts);
                else arcPts(ed.center.x, ed.center.y, ed.radius, ed.startAngle, ed.endAngle, true, pts);
              } else if (ed.type === 3) {
                let p = ellipsePts(ed.center.x, ed.center.y, ed.end.x, ed.end.y, ed.lengthOfMinorAxis, ed.isCCW === false ? -ed.endAngle : ed.startAngle, ed.isCCW === false ? -ed.startAngle : ed.endAngle);
                if (ed.isCCW === false) { const q = []; for (let i = p.length - 2; i >= 0; i -= 2) q.push(p[i], p[i + 1]); p = q; }
                pts.push(...p);
              } else if (ed.type === 4) {
                if (ed.controlPoints?.length) pts.push(...nurbs(ed.controlPoints, ed.knots, ed.degree, ed.controlPoints.map((c) => c.weight ?? 1)));
                else if (ed.fitDatum?.length) pts.push(...catmull(ed.fitDatum));
              }
            }
            if (pts.length >= 6) rings.push(pts);
          }
          const solid = e.solidFill === 1;
          if (rings.length) fill(ctx, rings, solid ? 1 : 0.18);
          break;
        }
        case 'LEADER': {
          const v = e.vertices || [];
          if (v.length >= 2) poly(ctx, v.flatMap((p) => [p.x, p.y]), false);
          break;
        }
        case 'MULTILEADER': {
          const cd = e.contextData || e;
          for (const sec of cd.leaderSections || e.leaderSections || []) {
            const last = sec.lastLeaderLinePoint;
            for (const ln of sec.leaderLines || []) {
              const pts = (ln.vertices || []).flatMap((p) => [p.x, p.y]);
              if (last) pts.push(last.x, last.y);
              if (pts.length >= 4) poly(ctx, pts, false);
            }
            if (last && sec.doglegVector && sec.doglegLength) {
              poly(ctx, [last.x, last.y, last.x + sec.doglegVector.x * sec.doglegLength, last.y + sec.doglegVector.y * sec.doglegLength], false);
            }
          }
          const ta = cd.textAnchor || e.textAnchor, tc = cd.textContent ?? e.textContent;
          if (ta && tc) {
            const ap = cd.textAttachmentPoint || e.textAttachmentPoint || 1;
            text(ctx, ta.x, ta.y, cd.textHeight || e.textHeight || 2.5, 0, cleanMText(tc), (ap - 1) % 3, 3, 1);
          }
          break;
        }
        case 'MLINE': {
          const vs = e.vertices || []; if (vs.length < 2) break;
          const nl = vs[0].lines?.length || 1;
          for (let k = 0; k < nl; k++) {
            const pts = [];
            for (const v of vs) {
              const off = v.lines?.[k]?.segmentParams?.[0] || 0;
              pts.push(v.vertex.x + v.miterDirection.x * off, v.vertex.y + v.miterDirection.y * off);
            }
            poly(ctx, pts, (e.flags & 2) === 2);
          }
          for (const v of vs) snap(m, v.vertex.x, v.vertex.y, 1);
          break;
        }
        case 'XLINE': case 'RAY': {
          const p = e.firstPoint, d = e.unitDirection;
          infinite.push({ ctx, p, d, ray: e.type === 'RAY' });
          break;
        }
        case 'TOLERANCE': {
          const p = e.insertionPoint;
          if (p) text(ctx, p.x, p.y, 2.5, 0, cleanMText(e.text).replace(/\n/g, ' '), 0, 2, 1);
          break;
        }
        default: break; // 3DSOLID、REGION、IMAGE、VIEWPORT 等第一版不繪製
      }
    } catch (err) { /* 單一實體失敗不影響整張圖 */ }
  }

  const root = { layerName: null, color: undefined };
  for (const e of db.entities || []) {
    const owner = e.ownerBlockRecordSoftId;
    if (owner && owner !== modelHandle && (otherSpaces.has(owner) || blocksByHandle.has(owner))) continue;
    if (e.type === 'ATTRIB' || e.type === 'VERTEX' || e.type === 'SEQEND') continue;
    draw(e, I, root, 0);
  }

  if (!isFinite(minX)) { minX = minY = 0; maxX = maxY = 100; }
  // 穩健範圍：去掉極端離群點
  let robust = { minX, minY, maxX, maxY };
  if (sample.length > 40) {
    const xs = [], ys = [];
    for (let i = 0; i < sample.length; i += 2) { xs.push(sample[i]); ys.push(sample[i + 1]); }
    xs.sort((a, b) => a - b); ys.sort((a, b) => a - b);
    const q = (a, f) => a[Math.min(a.length - 1, Math.max(0, Math.floor(a.length * f)))];
    const rx0 = q(xs, 0.005), rx1 = q(xs, 0.995), ry0 = q(ys, 0.005), ry1 = q(ys, 0.995);
    const w = rx1 - rx0, h = ry1 - ry0;
    const r = { minX: rx0 - w * 0.05, maxX: rx1 + w * 0.05, minY: ry0 - h * 0.05, maxY: ry1 + h * 0.05 };
    // 只有當完整範圍遠大於主要圖面（有零星離群物件）時才採用裁切後的範圍
    if ((maxX - minX) > 8 * (r.maxX - r.minX) || (maxY - minY) > 8 * (r.maxY - r.minY)) robust = r;
  }
  const diag = Math.hypot(robust.maxX - robust.minX, robust.maxY - robust.minY) || 100;
  for (const { ctx, p, d, ray } of infinite) {
    const L = diag * 5;
    poly({ ...ctx, m: I }, [ray ? p.x : p.x - d.x * L, ray ? p.y : p.y - d.y * L, p.x + d.x * L, p.y + d.y * L], false);
  }

  const batches = [];
  for (const b of batchMap.values()) batches.push({ layer: b.layer, color: b.color, coords: Float64Array.from(b.coords), counts: Uint32Array.from(b.counts) });
  const fillsOut = fills.map((f) => ({ layer: f.layer, color: f.color, alpha: f.alpha, coords: Float64Array.from(f.coords), counts: Uint32Array.from(f.counts) }));

  const H = db.header || {};
  return {
    layers,
    batches,
    fills: fillsOut,
    texts,
    snaps: Float64Array.from(snaps),
    segs: Float64Array.from(segs),
    extents: { minX, minY, maxX, maxY },
    robust,
    insunits: H.INSUNITS ?? null,
    measurement: H.MEASUREMENT ?? null,
  };
}
