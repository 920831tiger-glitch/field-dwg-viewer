// 現場量圖 DWG — 主程式
import * as store from './store.js';
import { exportCsv, exportDxf } from './export.js';

const $ = (id) => document.getElementById(id);
const cv = $('cv'), ctx = cv.getContext('2d');
const loupe = $('loupe'), lctx = loupe.getContext('2d');

// ---------- 狀態 ----------
const S = {
  doc: null,          // 編譯後圖資
  file: null,         // {name,size,key}
  view: { s: 1, ox: 0, oy: 0 },
  mode: 'view',       // view | measure
  mMode: 'aligned',
  snapOn: true,
  pending: null,      // 第一點
  hover: null,        // 目前瞄準點 {x,y,type}
  dims: [],
  settings: { unit: 1, tol: 5, dec: 0, bg: 'dark', text: true, thick: false, osnap: {} },
  editing: null,
};
const DPR = () => Math.min(window.devicePixelRatio || 1, 3);

// ---------- 背景執行緒 ----------
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let reqId = 0; const pending = new Map();
worker.onmessage = (ev) => {
  const { id, progress } = ev.data; const p = pending.get(id); if (!p) return;
  if (progress) { busy(progress); return; }
  pending.delete(id);
  ev.data.ok ? p.resolve(ev.data.result) : p.reject(new Error(ev.data.error));
};
function call(msg, transfer) {
  return new Promise((resolve, reject) => { const id = ++reqId; pending.set(id, { resolve, reject }); worker.postMessage({ ...msg, id }, transfer || []); });
}
call({ cmd: 'warmup' }).catch(() => {});

// ---------- UI 小工具 ----------
function busy(t) { $('busy').classList.toggle('show', !!t); if (t) $('busyTxt').textContent = t; }
let toastT; function toast(t, ms = 2200) { const el = $('toast'); el.textContent = t; el.style.display = 'block'; clearTimeout(toastT); toastT = setTimeout(() => (el.style.display = 'none'), ms); }
function hint(t) { const el = $('hint'); el.textContent = t || ''; el.style.display = t ? 'block' : 'none'; }
function fmt(v) { return v == null || isNaN(v) ? '' : Number(v).toFixed(S.settings.dec); }
function openSheet(id) { closeSheets(); $(id).classList.add('show'); $('shade').classList.add('show'); }
function closeSheets() { document.querySelectorAll('.sheet').forEach((s) => s.classList.remove('show')); $('shade').classList.remove('show'); }
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeSheets));
$('shade').addEventListener('click', () => { closeSheets(); closeDlg(); });

// ---------- 開檔 ----------
$('bOpen').onclick = $('bOpen2').onclick = () => $('file').click();
$('file').onchange = async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) openBytes(f.name, await f.arrayBuffer()); };
$('bSample').onclick = async () => {
  busy('下載範例圖…');
  try {
    const b64 = (await import('../samples/example_2018.js')).default;
    const bin = atob(b64), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    openBytes('範例圖 example_2018.dwg', u.buffer);
  }
  catch (err) { busy(); toast('範例圖下載失敗'); }
};

async function openBytes(name, buf, fromRecent = false) {
  const size = buf.byteLength;
  const key = name + '|' + size;
  if (!fromRecent) store.saveRecent({ key, name, size, date: Date.now(), bytes: buf.slice(0) }).then(renderRecent).catch(() => {});
  busy('開啟 ' + name + '…');
  try {
    const t0 = performance.now();
    const doc = await call({ cmd: 'open', bytes: buf, name }, [buf]);
    prepare(doc);
    S.doc = doc; S.file = { name, size, key };
    const saved = store.loadDims(key);
    S.dims = saved?.dims || [];
    S.settings.unit = saved?.unit ?? unitFromHeader(doc.insunits);
    $('title').textContent = name;
    $('start').style.display = 'none';
    fit();
    buildLayerList();
    busy();
    const nEnt = doc.layers.reduce((a, l) => a + l.count, 0);
    toast(`已開啟，${nEnt} 個物件，${doc.layers.length} 個圖層（${Math.round(performance.now() - t0)} ms）`);
    $('sInfo').textContent = `檔案：${name}　版本：${doc.version || '未知'}　圖面單位代碼 INSUNITS=${doc.insunits ?? '無'}`;
  } catch (err) {
    busy();
    alertBox('開檔失敗：' + err.message);
  }
}
function alertBox(t) { toast(t, 5000); }
function unitFromHeader(u) { return ({ 1: 25.4, 2: 304.8, 4: 1, 5: 10, 6: 1000, 14: 100 })[u] ?? 1; }

async function renderRecent() {
  const list = await store.listRecent().catch(() => []);
  const el = $('recent'); el.innerHTML = '';
  if (!list.length) return;
  const h = document.createElement('div'); h.className = 'mut'; h.style.marginTop = '12px'; h.textContent = '最近開啟（可離線開）'; el.appendChild(h);
  for (const r of list) {
    const b = document.createElement('button'); b.className = 'rec';
    const a = document.createElement('span'); a.textContent = r.name;
    const d = document.createElement('span'); d.className = 'mut'; d.textContent = new Date(r.date).toLocaleDateString();
    b.append(a, d);
    b.onclick = async () => { const rec = await store.getRecent(r.key); if (rec) openBytes(rec.name, rec.bytes, true); };
    el.appendChild(b);
  }
}

// ---------- 準備繪圖資料 ----------
function prepare(doc) {
  const e = doc.robust || doc.extents;
  doc.ox = (e.minX + e.maxX) / 2; doc.oy = (e.minY + e.maxY) / 2; // 以原點偏移避免大座標精度問題
  for (const b of doc.batches) {
    const p = new Path2D(); const c = b.coords; let k = 0;
    for (const n of b.counts) {
      p.moveTo(c[k] - doc.ox, c[k + 1] - doc.oy);
      for (let i = 1; i < n; i++) p.lineTo(c[k + 2 * i] - doc.ox, c[k + 2 * i + 1] - doc.oy);
      if (n === 2 && c[k] === c[k + 2] && c[k + 1] === c[k + 3]) p.rect(c[k] - doc.ox, c[k + 1] - doc.oy, 0, 0);
      k += 2 * n;
    }
    b.path = p;
  }
  for (const f of doc.fills) {
    const p = new Path2D(); const c = f.coords; let k = 0;
    for (const n of f.counts) {
      p.moveTo(c[k] - doc.ox, c[k + 1] - doc.oy);
      for (let i = 1; i < n; i++) p.lineTo(c[k + 2 * i] - doc.ox, c[k + 2 * i + 1] - doc.oy);
      p.closePath(); k += 2 * n;
    }
    f.path = p;
  }
  for (const t of doc.texts) t.lines = t.s.split('\n');
  buildSnapIndex(doc);
}

// 鎖點的空間索引（格網）
function buildSnapIndex(doc) {
  const e = doc.robust || doc.extents;
  const W = Math.max(e.maxX - e.minX, e.maxY - e.minY) || 1;
  const cell = W / 256;
  const grid = new Map(), sgrid = new Map(), longSegs = [];
  const key = (ix, iy) => ix * 100003 + iy;
  const sn = doc.snaps;
  for (let i = 0; i < sn.length; i += 3) {
    const k = key(Math.floor(sn[i] / cell), Math.floor(sn[i + 1] / cell));
    let a = grid.get(k); if (!a) grid.set(k, (a = [])); a.push(i);
  }
  const sg = doc.segs;
  for (let i = 0; i < sg.length; i += 4) {
    const x0 = Math.floor(Math.min(sg[i], sg[i + 2]) / cell), x1 = Math.floor(Math.max(sg[i], sg[i + 2]) / cell);
    const y0 = Math.floor(Math.min(sg[i + 1], sg[i + 3]) / cell), y1 = Math.floor(Math.max(sg[i + 1], sg[i + 3]) / cell);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 64) { longSegs.push(i); continue; }
    for (let ix = x0; ix <= x1; ix++) for (let iy = y0; iy <= y1; iy++) {
      const k = key(ix, iy); let a = sgrid.get(k); if (!a) sgrid.set(k, (a = [])); a.push(i);
    }
  }
  doc.sidx = { cell, grid, sgrid, longSegs, key };
}

// 鎖點種類（同 CAD 的 OSNAP）
const SNAP_TYPES = [
  { t: 1, name: '端點' }, { t: 2, name: '中點' }, { t: 3, name: '圓心' }, { t: 4, name: '四分點' },
  { t: 7, name: '交點' }, { t: 8, name: '垂直（垂足）' }, { t: 6, name: '插入點' }, { t: 5, name: '最近點（線上任一點）' },
];
function snapEnabled(t) { return S.settings.osnap[t] !== false; }

function findSnap(wx, wy, rWorld) {
  const d = S.doc; if (!d || !S.snapOn) return null;
  const { cell, grid, sgrid, longSegs, key } = d.sidx;
  const n = Math.ceil(rWorld / cell);
  if (n > 12) return null; // 縮得太小時不鎖點（太密）
  const cx = Math.floor(wx / cell), cy = Math.floor(wy / cell);
  let best = null, bd = rWorld * rWorld;
  const consider = (x, y, type) => { const dd = (x - wx) ** 2 + (y - wy) ** 2; if (dd < bd) { bd = dd; best = { x, y, type }; } };
  const sn = d.snaps;
  for (let ix = cx - n; ix <= cx + n; ix++) for (let iy = cy - n; iy <= cy + n; iy++) {
    const a = grid.get(key(ix, iy)); if (!a) continue;
    for (const i of a) if (snapEnabled(sn[i + 2])) consider(sn[i], sn[i + 1], sn[i + 2]);
  }
  // 附近的線段
  const sg = d.segs, near = [], seen = new Set();
  const add = (i) => {
    if (seen.has(i)) return; seen.add(i);
    const x0 = sg[i], y0 = sg[i + 1], x1 = sg[i + 2], y1 = sg[i + 3];
    const vx = x1 - x0, vy = y1 - y0, L = vx * vx + vy * vy;
    let t = L ? ((wx - x0) * vx + (wy - y0) * vy) / L : 0; t = Math.max(0, Math.min(1, t));
    if ((x0 + vx * t - wx) ** 2 + (y0 + vy * t - wy) ** 2 <= rWorld * rWorld) near.push(i);
  };
  for (let ix = cx - n; ix <= cx + n; ix++) for (let iy = cy - n; iy <= cy + n; iy++) {
    const a = sgrid.get(key(ix, iy)); if (a) for (const i of a) add(i);
  }
  for (const i of longSegs) add(i);
  // 交點
  if (snapEnabled(7) && near.length > 1) {
    const lim = Math.min(near.length, 150);
    for (let a = 0; a < lim; a++) for (let b = a + 1; b < lim; b++) {
      const i = near[a], j = near[b];
      const x1 = sg[i], y1 = sg[i + 1], x2 = sg[i + 2], y2 = sg[i + 3], x3 = sg[j], y3 = sg[j + 1], x4 = sg[j + 2], y4 = sg[j + 3];
      const den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4); if (Math.abs(den) < 1e-12) continue;
      const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / den, u = -((x1 - x2) * (y1 - y3) - (y1 - y2) * (x1 - x3)) / den;
      const e = 1e-9;
      if (t < -e || t > 1 + e || u < -e || u > 1 + e) continue;
      // 同一條折線相鄰線段的接點就是端點，不算交點
      const px = x1 + t * (x2 - x1), py = y1 + t * (y2 - y1);
      const isJoint = (t < 1e-6 || t > 1 - 1e-6) && (u < 1e-6 || u > 1 - 1e-6);
      consider(px, py, isJoint ? 1 : 7);
    }
  }
  // 垂足（需要已定第 1 點）
  if (snapEnabled(8) && S.pending) {
    const P = S.pending;
    for (const i of near) {
      const x0 = sg[i], y0 = sg[i + 1], vx = sg[i + 2] - x0, vy = sg[i + 3] - y0, L = vx * vx + vy * vy; if (!L) continue;
      const t = ((P.x - x0) * vx + (P.y - y0) * vy) / L; if (t < 0 || t > 1) continue;
      consider(x0 + vx * t, y0 + vy * t, 8);
    }
  }
  if (best) return best;
  // 最近點（線上任一點）
  if (snapEnabled(5)) {
    bd = (rWorld * 0.6) ** 2;
    for (const i of near) {
      const x0 = sg[i], y0 = sg[i + 1], vx = sg[i + 2] - x0, vy = sg[i + 3] - y0, L = vx * vx + vy * vy;
      let t = L ? ((wx - x0) * vx + (wy - y0) * vy) / L : 0; t = Math.max(0, Math.min(1, t));
      consider(x0 + vx * t, y0 + vy * t, 5);
    }
  }
  return best;
}
function layerOnForPoint() { return true; }

// ---------- 視圖 ----------
function resize() {
  const r = cv.getBoundingClientRect(), dpr = DPR();
  cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
  S.cw = r.width; S.ch = r.height;
  requestFull();
}
window.addEventListener('resize', resize);

function fit() {
  const d = S.doc; if (!d) return;
  const e = d.robust || d.extents;
  const w = (e.maxX - e.minX) || 1, h = (e.maxY - e.minY) || 1;
  const s = Math.min(S.cw / w, S.ch / h) * 0.92;
  S.view.s = s;
  S.view.ox = S.cw / 2 - ((e.minX + e.maxX) / 2) * s;
  S.view.oy = S.ch / 2 + ((e.minY + e.maxY) / 2) * s;
  requestFull();
}
const toScreen = (x, y) => [x * S.view.s + S.view.ox, -y * S.view.s + S.view.oy];
const toWorld = (sx, sy) => [(sx - S.view.ox) / S.view.s, -(sy - S.view.oy) / S.view.s];

function colorCss(c) {
  if (c === -7) return S.settings.bg === 'light' ? '#000000' : '#ffffff';
  let hex = '#' + (c >>> 0 & 0xffffff).toString(16).padStart(6, '0');
  if (S.settings.bg === 'light') {
    // 白底時過淺的顏色改深一點
    const r = (c >> 16) & 255, g = (c >> 8) & 255, b = c & 255;
    if (0.299 * r + 0.587 * g + 0.114 * b > 200) hex = '#' + [r, g, b].map((v) => Math.round(v * 0.55).toString(16).padStart(2, '0')).join('');
  }
  return hex;
}

// ---------- 繪圖 ----------
let snapCanvas = null, snapView = null, lastFullMs = 0, fullTimer = 0, rafPending = false, needFull = true;
function requestFull() { needFull = true; schedule(); }
function requestQuick() { schedule(); clearTimeout(fullTimer); fullTimer = setTimeout(requestFull, 140); }
function schedule() { if (!rafPending) { rafPending = true; requestAnimationFrame(frame); } }
function frame() {
  rafPending = false;
  if (needFull || !snapCanvas || lastFullMs < 14) { needFull = false; drawFull(); }
  else drawQuick();
  drawOverlay();
}

function drawFull() {
  const t0 = performance.now(), dpr = DPR(), d = S.doc;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = S.settings.bg === 'light' ? '#ffffff' : '#111418';
  ctx.fillRect(0, 0, cv.width, cv.height);
  if (d) {
    const { s, ox, oy } = S.view;
    ctx.setTransform(dpr * s, 0, 0, -dpr * s, dpr * (ox + d.ox * s), dpr * (oy - d.oy * s));
    for (const f of d.fills) {
      if (!d.layers[f.layer].on) continue;
      ctx.globalAlpha = f.alpha; ctx.fillStyle = colorCss(f.color); ctx.fill(f.path, 'evenodd');
    }
    ctx.globalAlpha = 1;
    ctx.lineWidth = (S.settings.thick ? 2 : 1) / s; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    for (const b of d.batches) {
      if (!d.layers[b.layer].on) continue;
      ctx.strokeStyle = colorCss(b.color); ctx.stroke(b.path);
    }
    if (S.settings.text) drawTexts(d, dpr);
  }
  lastFullMs = performance.now() - t0;
  // 存一張快照給手勢時快速顯示
  if (!snapCanvas) snapCanvas = document.createElement('canvas');
  if (snapCanvas.width !== cv.width || snapCanvas.height !== cv.height) { snapCanvas.width = cv.width; snapCanvas.height = cv.height; }
  const sc = snapCanvas.getContext('2d'); sc.setTransform(1, 0, 0, 1, 0, 0); sc.drawImage(cv, 0, 0);
  snapView = { ...S.view };
}

function drawTexts(d, dpr) {
  const { s } = S.view; const W = S.cw, H = S.ch; let drawn = 0;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  for (const t of d.texts) {
    if (!d.layers[t.layer].on) continue;
    const hs = t.h * s; if (hs < 2.5 || hs > 3000) continue;
    const [sx, sy] = toScreen(t.x, t.y);
    const maxLen = Math.max(...t.lines.map((l) => l.length)) * hs * 1.4 + hs * t.lines.length * 1.7;
    if (sx < -maxLen || sx > W + maxLen || sy < -maxLen || sy > H + maxLen) continue;
    if (++drawn > 4000) break;
    const fs = hs / 0.72;
    ctx.save(); ctx.translate(sx, sy); ctx.rotate(-t.r); if (t.xs !== 1) ctx.scale(t.xs, 1);
    ctx.fillStyle = colorCss(t.color);
    ctx.font = `${fs}px "Noto Sans TC", "Microsoft JhengHei", sans-serif`;
    ctx.textAlign = ['left', 'center', 'right'][t.ha] || 'left';
    const lh = hs * 1.667, n = t.lines.length;
    let y0;
    if (n === 1) { ctx.textBaseline = ['alphabetic', 'bottom', 'middle', 'top'][t.va] || 'alphabetic'; y0 = 0; }
    else {
      ctx.textBaseline = 'top';
      const total = lh * (n - 1) + hs;
      y0 = t.va === 3 ? 0 : t.va === 2 ? -total / 2 : -total;
    }
    for (let i = 0; i < n; i++) ctx.fillText(t.lines[i], 0, y0 + i * lh);
    ctx.restore();
  }
}

function drawQuick() {
  const dpr = DPR(), k = S.view.s / snapView.s;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = S.settings.bg === 'light' ? '#ffffff' : '#111418';
  ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.setTransform(k, 0, 0, k, dpr * (S.view.ox - snapView.ox * k), dpr * (S.view.oy - snapView.oy * k));
  ctx.drawImage(snapCanvas, 0, 0);
}

// 量測標註（螢幕座標畫）
function dimGeom(dm) {
  const a = dm.a, b = dm.b;
  let p1 = a, p2 = b;
  if (dm.kind === 'horizontal') { const y = (a.y + b.y) / 2; p1 = { x: a.x, y }; p2 = { x: b.x, y }; }
  else if (dm.kind === 'vertical') { const x = (a.x + b.x) / 2; p1 = { x, y: a.y }; p2 = { x, y: b.y }; }
  return { p1, p2 };
}
function dimLen(dm) {
  const { p1, p2 } = dimGeom(dm);
  return Math.hypot(p2.x - p1.x, p2.y - p1.y) * S.settings.unit;
}
function dimStatus(dm) {
  if (dm.actual == null || dm.actual === '') return null;
  const diff = Number(dm.actual) - dimLen(dm);
  return { diff, ok: Math.abs(diff) <= S.settings.tol };
}

function drawOverlay() {
  const dpr = DPR();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.lineCap = 'butt';
  S.dims.forEach((dm, idx) => drawDim(dm, idx + 1, false));
  if (S.pending) {
    const [x, y] = toScreen(S.pending.x, S.pending.y);
    mark(x, y, '#ff9800');
    if (S.hover) {
      drawDim({ a: S.pending, b: S.hover, kind: S.mMode }, null, true);
    }
  }
  if (S.hover && S.mode === 'measure' && S.aiming) {
    const [x, y] = toScreen(S.hover.x, S.hover.y);
    ctx.strokeStyle = '#ff9800'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x - 30, y); ctx.lineTo(x + 30, y); ctx.moveTo(x, y - 30); ctx.lineTo(x, y + 30); ctx.stroke();
    if (S.hover.type) snapMark(x, y, S.hover.type);
  }
}
function mark(x, y, c) { ctx.fillStyle = c; ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2); ctx.fill(); }
function snapMark(x, y, type) {
  ctx.strokeStyle = '#00e5ff'; ctx.lineWidth = 2; ctx.beginPath();
  if (type === 1) ctx.rect(x - 7, y - 7, 14, 14);
  else if (type === 2) { ctx.moveTo(x, y - 8); ctx.lineTo(x + 8, y + 6); ctx.lineTo(x - 8, y + 6); ctx.closePath(); }
  else if (type === 3) ctx.arc(x, y, 8, 0, Math.PI * 2);
  else if (type === 4) { ctx.moveTo(x, y - 8); ctx.lineTo(x + 8, y); ctx.lineTo(x, y + 8); ctx.lineTo(x - 8, y); ctx.closePath(); }
  else if (type === 6) { ctx.rect(x - 8, y - 8, 9, 9); ctx.rect(x - 1, y - 1, 9, 9); }
  else if (type === 7) { ctx.moveTo(x - 8, y - 8); ctx.lineTo(x + 8, y + 8); ctx.moveTo(x + 8, y - 8); ctx.lineTo(x - 8, y + 8); }
  else if (type === 8) { ctx.moveTo(x - 8, y + 7); ctx.lineTo(x + 8, y + 7); ctx.moveTo(x - 8, y + 7); ctx.lineTo(x - 8, y - 9); ctx.moveTo(x - 8, y); ctx.lineTo(x - 1, y); ctx.lineTo(x - 1, y + 7); }
  else { ctx.moveTo(x - 7, y - 7); ctx.lineTo(x + 7, y - 7); ctx.lineTo(x - 7, y + 7); ctx.lineTo(x + 7, y + 7); ctx.closePath(); }
  ctx.stroke();
  const nm = SNAP_TYPES.find((k) => k.t === type)?.name.replace(/（.*/, '');
  if (nm) { ctx.font = '12px system-ui, sans-serif'; ctx.fillStyle = '#00e5ff'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(nm, x + 12, y - 12); }
}
function drawDim(dm, num, live) {
  const { p1, p2 } = dimGeom(dm);
  const [ax, ay] = toScreen(dm.a.x, dm.a.y), [bx, by] = toScreen(dm.b.x, dm.b.y);
  const [x1, y1] = toScreen(p1.x, p1.y), [x2, y2] = toScreen(p2.x, p2.y);
  const st = live ? null : dimStatus(dm);
  const col = st ? (st.ok ? '#34c759' : '#ff453a') : '#ff9800';
  ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 2;
  ctx.setLineDash([4, 3]); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(x1, y1); ctx.moveTo(bx, by); ctx.lineTo(x2, y2); ctx.stroke();
  ctx.setLineDash([]); ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  // 斜線端點
  const L = Math.hypot(x2 - x1, y2 - y1) || 1, ux = (x2 - x1) / L, uy = (y2 - y1) / L;
  for (const [x, y] of [[x1, y1], [x2, y2]]) {
    ctx.beginPath(); ctx.moveTo(x - 6 * (ux - uy), y - 6 * (uy + ux)); ctx.lineTo(x + 6 * (ux - uy), y + 6 * (uy + ux)); ctx.stroke();
  }
  // 文字
  const len = dimLen(dm);
  let label = (num ? '#' + num + ' ' : '') + fmt(len);
  if (st) label += `｜實 ${fmt(dm.actual)}（${st.diff > 0 ? '+' : ''}${fmt(st.diff)}）`;
  let ang = Math.atan2(y2 - y1, x2 - x1); if (ang > Math.PI / 2) ang -= Math.PI; if (ang < -Math.PI / 2) ang += Math.PI;
  ctx.save(); ctx.translate((x1 + x2) / 2, (y1 + y2) / 2); ctx.rotate(ang);
  ctx.font = 'bold 14px system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
  const w = ctx.measureText(label).width;
  ctx.fillStyle = S.settings.bg === 'light' ? 'rgba(255,255,255,.85)' : 'rgba(17,20,24,.8)';
  ctx.fillRect(-w / 2 - 3, -21, w + 6, 18);
  ctx.fillStyle = col; ctx.fillText(label, 0, -5);
  ctx.restore();
}

// ---------- 放大鏡 ----------
function drawLoupe(sx, sy) {
  const dpr = DPR(), Z = 3, R = 65;
  const rect = cv.getBoundingClientRect();
  let lx = rect.left + sx - R, ly = rect.top + sy - R * 2 - 50;
  if (ly < rect.top) ly = rect.top + sy + 50;
  lx = Math.max(4, Math.min(window.innerWidth - 2 * R - 4, lx));
  loupe.style.left = lx + 'px'; loupe.style.top = ly + 'px'; loupe.style.display = 'block';
  const W = loupe.width;
  lctx.setTransform(1, 0, 0, 1, 0, 0);
  lctx.fillStyle = S.settings.bg === 'light' ? '#fff' : '#111418'; lctx.fillRect(0, 0, W, W);
  const src = (R * 2 / Z) * dpr;
  lctx.imageSmoothingEnabled = false;
  lctx.drawImage(snapCanvas || cv, sx * dpr - src / 2, sy * dpr - src / 2, src, src, 0, 0, W, W);
  const c = W / 2;
  let hx = c, hy = c;
  if (S.hover) { const [hx0, hy0] = toScreen(S.hover.x, S.hover.y); hx = c + (hx0 - sx) * Z * (W / (2 * R)); hy = c + (hy0 - sy) * Z * (W / (2 * R)); }
  lctx.strokeStyle = '#ff9800'; lctx.lineWidth = 2;
  lctx.beginPath(); lctx.moveTo(hx - 24, hy); lctx.lineTo(hx + 24, hy); lctx.moveTo(hx, hy - 24); lctx.lineTo(hx, hy + 24); lctx.stroke();
  if (S.hover?.type) { lctx.strokeStyle = '#00e5ff'; lctx.lineWidth = 3; lctx.strokeRect(hx - 12, hy - 12, 24, 24); }
}
function hideLoupe() { loupe.style.display = 'none'; }

// ---------- 手勢 ----------
const ptrs = new Map();
let gesture = null; // {type:'pan'|'pinch'|'aim', ...}
let tapInfo = null;

cv.addEventListener('pointerdown', (e) => {
  cv.setPointerCapture(e.pointerId);
  ptrs.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
  if (ptrs.size === 1) {
    tapInfo = { x: e.offsetX, y: e.offsetY, t: performance.now() };
    if (S.mode === 'measure' && S.doc) { gesture = { type: 'aim' }; S.aiming = true; aimAt(e.offsetX, e.offsetY); }
    else gesture = { type: 'pan', lx: e.offsetX, ly: e.offsetY };
  } else if (ptrs.size === 2) {
    S.aiming = false; hideLoupe(); tapInfo = null;
    const [p, q] = [...ptrs.values()];
    gesture = { type: 'pinch', d: Math.hypot(p.x - q.x, p.y - q.y), cx: (p.x + q.x) / 2, cy: (p.y + q.y) / 2 };
    requestQuick();
  }
});
cv.addEventListener('pointermove', (e) => {
  if (!ptrs.has(e.pointerId)) return;
  ptrs.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
  if (!gesture) return;
  if (tapInfo && Math.hypot(e.offsetX - tapInfo.x, e.offsetY - tapInfo.y) > 8) tapInfo.moved = true;
  if (gesture.type === 'pan') {
    S.view.ox += e.offsetX - gesture.lx; S.view.oy += e.offsetY - gesture.ly;
    gesture.lx = e.offsetX; gesture.ly = e.offsetY; requestQuick();
  } else if (gesture.type === 'pinch' && ptrs.size >= 2) {
    const [p, q] = [...ptrs.values()];
    const d = Math.hypot(p.x - q.x, p.y - q.y), cx = (p.x + q.x) / 2, cy = (p.y + q.y) / 2;
    const k = d / (gesture.d || d);
    zoomAt(gesture.cx, gesture.cy, k);
    S.view.ox += cx - gesture.cx; S.view.oy += cy - gesture.cy;
    gesture.d = d; gesture.cx = cx; gesture.cy = cy; requestQuick();
  } else if (gesture.type === 'aim') {
    aimAt(e.offsetX, e.offsetY);
  }
});
function endPtr(e) {
  if (!ptrs.has(e.pointerId)) return;
  ptrs.delete(e.pointerId);
  if (gesture?.type === 'aim' && ptrs.size === 0 && e.type === 'pointerup') {
    placePoint();
  } else if (gesture?.type === 'pan' && tapInfo && !tapInfo.moved && e.type === 'pointerup') {
    if (performance.now() - tapInfo.t < 400) tapDim(e.offsetX, e.offsetY);
  }
  if (ptrs.size === 0) { gesture = null; S.aiming = false; hideLoupe(); tapInfo = null; requestFull(); }
  else if (ptrs.size === 1) { const [p] = [...ptrs.values()]; gesture = { type: 'pan', lx: p.x, ly: p.y }; }
}
cv.addEventListener('pointerup', endPtr);
cv.addEventListener('pointercancel', endPtr);
cv.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(e.offsetX, e.offsetY, Math.exp(-e.deltaY * 0.0015)); requestQuick(); }, { passive: false });
cv.addEventListener('dblclick', (e) => { if (S.mode === 'view') { zoomAt(e.offsetX, e.offsetY, 2); requestFull(); } });

function zoomAt(sx, sy, k) {
  const ns = Math.max(1e-9, Math.min(1e9, S.view.s * k)); k = ns / S.view.s;
  S.view.ox = sx - (sx - S.view.ox) * k; S.view.oy = sy - (sy - S.view.oy) * k; S.view.s = ns;
}

function aimAt(sx, sy) {
  const [wx, wy] = toWorld(sx, sy);
  const sn = findSnap(wx, wy, 22 / S.view.s);
  S.hover = sn || { x: wx, y: wy, type: 0 };
  schedule();
  drawLoupe(sx, sy);
}

function placePoint() {
  if (!S.hover) return;
  const p = { x: S.hover.x, y: S.hover.y };
  if (!S.pending) { S.pending = p; S.hover = null; hint('第 1 點已定，再點第 2 點'); }
  else {
    const dm = { id: Date.now(), a: S.pending, b: p, kind: S.mMode, actual: null, note: '' };
    S.pending = null; S.hover = null; hint('點第 1 點開始量');
    S.dims.push(dm); saveDims();
    openDlg(dm, true);
  }
  requestFull();
}

function tapDim(sx, sy) {
  let best = null, bd = 16;
  S.dims.forEach((dm) => {
    const { p1, p2 } = dimGeom(dm);
    const [x1, y1] = toScreen(p1.x, p1.y), [x2, y2] = toScreen(p2.x, p2.y);
    const vx = x2 - x1, vy = y2 - y1, L = vx * vx + vy * vy;
    let t = L ? ((sx - x1) * vx + (sy - y1) * vy) / L : 0; t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(x1 + vx * t - sx, y1 + vy * t - sy);
    if (d < bd) { bd = d; best = dm; }
  });
  if (best) openDlg(best, false);
}

// ---------- 模式 ----------
function setMode(m) {
  S.mode = m; S.pending = null; S.hover = null;
  $('tView').classList.toggle('on', m === 'view');
  $('tMeasure').classList.toggle('on', m === 'measure');
  $('mbar').classList.toggle('show', m === 'measure');
  hint(m === 'measure' ? '點第 1 點開始量（兩指可縮放移動）' : '');
  requestFull();
}
$('tView').onclick = () => setMode('view');
$('tMeasure').onclick = () => { if (!S.doc) return toast('請先開啟圖檔'); setMode('measure'); };
$('tFit').onclick = fit;
$('tLayers').onclick = () => { if (!S.doc) return toast('請先開啟圖檔'); openSheet('sLayers'); };
$('tList').onclick = () => { renderList(); openSheet('sList'); };
document.querySelectorAll('#mbar [data-mm]').forEach((b) => b.onclick = () => {
  S.mMode = b.dataset.mm; document.querySelectorAll('#mbar [data-mm]').forEach((x) => x.classList.toggle('on', x === b)); requestFull();
});
$('bSnap').onclick = () => { renderSnapList(); openSheet('sSnap'); };
function renderSnapList() {
  const el = $('snapList'); el.innerHTML = '';
  const mk = (label, checked, onchange, bold) => {
    const row = document.createElement('label'); row.className = 'row';
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = checked; cb.onchange = () => onchange(cb.checked);
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = label; if (bold) nm.style.fontWeight = '700';
    row.append(cb, nm); el.appendChild(row); return cb;
  };
  mk('鎖點總開關', S.snapOn, (v) => { S.snapOn = v; $('bSnap').classList.toggle('on', v); }, true);
  for (const k of SNAP_TYPES) mk(k.name, snapEnabled(k.t), (v) => { S.settings.osnap[k.t] = v; saveSettings(); });
}
$('snapAll').onclick = () => { SNAP_TYPES.forEach((k) => (S.settings.osnap[k.t] = true)); saveSettings(); renderSnapList(); };
$('snapNone').onclick = () => { SNAP_TYPES.forEach((k) => (S.settings.osnap[k.t] = false)); saveSettings(); renderSnapList(); };
$('bUndoPt').onclick = () => { if (S.pending) { S.pending = null; hint('點第 1 點開始量'); requestFull(); } else setMode('view'); };

// ---------- 圖層 ----------
function buildLayerList() {
  const el = $('layerList'); el.innerHTML = '';
  const d = S.doc;
  d.layers.map((l, i) => ({ l, i })).sort((a, b) => a.l.name.localeCompare(b.l.name, 'zh-Hant')).forEach(({ l }) => {
    const row = document.createElement('label'); row.className = 'row';
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = l.on;
    cb.onchange = () => { l.on = cb.checked; requestFull(); };
    const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = colorCss(l.color);
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = l.name;
    const ct = document.createElement('span'); ct.className = 'ct'; ct.textContent = l.count;
    row.append(cb, sw, nm, ct); el.appendChild(row);
  });
}
$('lAllOn').onclick = () => { S.doc.layers.forEach((l) => (l.on = true)); buildLayerList(); requestFull(); };
$('lAllOff').onclick = () => { S.doc.layers.forEach((l) => (l.on = false)); buildLayerList(); requestFull(); };

// ---------- 標註對話框 ----------
function openDlg(dm, isNew) {
  S.editing = { dm, isNew };
  const idx = S.dims.indexOf(dm) + 1;
  $('dTitle').textContent = `標註 #${idx}`;
  $('dKind').textContent = { aligned: '對齊（兩點直線距離）', horizontal: '水平距離', vertical: '垂直距離' }[dm.kind] + '｜圖面量得';
  $('dVal').textContent = fmt(dimLen(dm)) + ' mm';
  $('dAct').value = dm.actual ?? '';
  $('dNote').value = dm.note || '';
  $('dDel').textContent = isNew ? '不要這條' : '刪除';
  updDiff();
  $('dlg').classList.add('show'); $('shade').classList.add('show');
  setTimeout(() => $('dAct').focus(), 50);
}
function updDiff() {
  const dm = S.editing?.dm; if (!dm) return;
  const v = $('dAct').value; const el = $('dDiff');
  if (v === '') { el.textContent = ''; return; }
  const diff = Number(v) - dimLen(dm), ok = Math.abs(diff) <= S.settings.tol;
  el.className = 'diff ' + (ok ? 'ok' : 'bad');
  el.textContent = `現場 − 圖面 = ${diff > 0 ? '+' : ''}${fmt(diff)} mm　${ok ? '✓ 在容許誤差內' : '✗ 超過容許誤差 ±' + S.settings.tol}`;
}
$('dAct').addEventListener('input', updDiff);
function closeDlg() { $('dlg').classList.remove('show'); if (!document.querySelector('.sheet.show')) $('shade').classList.remove('show'); S.editing = null; }
$('dOk').onclick = () => {
  const { dm } = S.editing; const v = $('dAct').value.trim();
  dm.actual = v === '' ? null : Number(v); dm.note = $('dNote').value.trim();
  saveDims(); closeDlg(); requestFull(); if ($('sList').classList.contains('show')) renderList();
};
$('dCancel').onclick = () => { closeDlg(); };
$('dDel').onclick = () => {
  const { dm } = S.editing; S.dims = S.dims.filter((x) => x !== dm); saveDims(); closeDlg(); requestFull();
  if ($('sList').classList.contains('show')) renderList();
};
$('dAct').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('dNote').focus(); });
$('dNote').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('dOk').click(); });

function saveDims() { if (S.file) store.saveDims(S.file.key, { dims: S.dims, unit: S.settings.unit }); }

// ---------- 清單 ----------
function renderList() {
  const el = $('msTable');
  if (!S.dims.length) { el.innerHTML = '<p class="mut">還沒有標註。按下方「量尺寸」，在圖上點兩點即可。</p>'; return; }
  const tb = document.createElement('table'); tb.className = 'ms';
  tb.innerHTML = '<tr><th>#</th><th>圖面</th><th>現場</th><th>差值</th><th>備註</th></tr>';
  S.dims.forEach((dm, i) => {
    const st = dimStatus(dm); const tr = document.createElement('tr');
    const cells = ['#' + (i + 1), fmt(dimLen(dm)), dm.actual == null ? '—' : fmt(dm.actual), st ? (st.diff > 0 ? '+' : '') + fmt(st.diff) : '', dm.note || ''];
    cells.forEach((c, j) => { const td = document.createElement('td'); td.textContent = c; if (j === 3 && st) td.className = st.ok ? 'ok' : 'bad'; if (j === 4) td.className = 'note'; tr.appendChild(td); });
    tr.onclick = () => { closeSheets(); zoomTo(dm); openDlg(dm, false); };
    tb.appendChild(tr);
  });
  el.innerHTML = ''; el.appendChild(tb);
}
function zoomTo(dm) {
  const cx = (dm.a.x + dm.b.x) / 2, cy = (dm.a.y + dm.b.y) / 2;
  const L = Math.hypot(dm.a.x - dm.b.x, dm.a.y - dm.b.y) || 1;
  S.view.s = Math.min(S.cw, S.ch) * 0.6 / L;
  S.view.ox = S.cw / 2 - cx * S.view.s; S.view.oy = S.ch / 2 + cy * S.view.s; requestFull();
}
const baseName = () => (S.file?.name || 'drawing').replace(/\.(dwg|dxf)$/i, '');
$('eCsv').onclick = () => {
  if (!S.dims.length) return toast('沒有標註可匯出');
  const rows = S.dims.map((dm, i) => { const st = dimStatus(dm); return { no: i + 1, kind: dm.kind, drawing: fmt(dimLen(dm)), actual: dm.actual ?? '', diff: st ? fmt(st.diff) : '', ok: st ? (st.ok ? 'OK' : '超差') : '', note: dm.note || '' }; });
  shareFile(exportCsv(rows), baseName() + '_現場量測.csv', 'text/csv');
};
$('eDxf').onclick = () => {
  if (!S.dims.length) return toast('沒有標註可匯出');
  const items = S.dims.map((dm, i) => { const { p1, p2 } = dimGeom(dm); const st = dimStatus(dm);
    let label = `#${i + 1} ${fmt(dimLen(dm))}`; if (st) label += ` 實${fmt(dm.actual)} (${st.diff > 0 ? '+' : ''}${fmt(st.diff)})`;
    return { a: dm.a, b: dm.b, p1, p2, label, ok: st ? st.ok : null }; });
  const e = S.doc.robust || S.doc.extents;
  const h = Math.max(e.maxX - e.minX, e.maxY - e.minY) / 150;
  shareFile(exportDxf(items, h), baseName() + '_現場標註.dxf', 'application/dxf');
};
$('ePng').onclick = () => {
  closeSheets(); requestFull();
  setTimeout(() => cv.toBlob((b) => shareFile(b, baseName() + '_畫面.png', 'image/png')), 100);
};
$('eClear').onclick = () => { if (confirm('確定刪除這張圖的所有標註？')) { S.dims = []; saveDims(); renderList(); requestFull(); } };

async function shareFile(data, name, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  if (window.AndroidBridge) { // Android App 版：交給系統的分享/儲存
    const b64 = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.readAsDataURL(blob); });
    window.AndroidBridge.shareFile(name, type, b64); return;
  }
  const file = new File([blob], name, { type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---------- 設定 ----------
function loadSettings() { try { Object.assign(S.settings, JSON.parse(localStorage.getItem('dwg-settings') || '{}')); } catch (e) { /* */ } S.settings.osnap = S.settings.osnap || {}; }
function saveSettings() { const { unit, ...rest } = S.settings; localStorage.setItem('dwg-settings', JSON.stringify(rest)); }
$('bSet').onclick = () => {
  $('sUnit').value = S.settings.unit; $('sTol').value = S.settings.tol; $('sDec').value = S.settings.dec;
  $('sBg').value = S.settings.bg; $('sText').checked = S.settings.text; $('sThick').checked = S.settings.thick;
  openSheet('sSet');
};
$('sUnit').onchange = () => { const v = Number($('sUnit').value); if (v > 0) { S.settings.unit = v; saveDims(); requestFull(); } };
$('sTol').onchange = () => { S.settings.tol = Math.abs(Number($('sTol').value) || 0); saveSettings(); requestFull(); };
$('sDec').onchange = () => { S.settings.dec = Number($('sDec').value); saveSettings(); requestFull(); };
$('sBg').onchange = () => { S.settings.bg = $('sBg').value; saveSettings(); if (S.doc) buildLayerList(); requestFull(); };
$('sText').onchange = () => { S.settings.text = $('sText').checked; saveSettings(); requestFull(); };
$('sThick').onchange = () => { S.settings.thick = $('sThick').checked; saveSettings(); requestFull(); };

// ---------- 分享進來的檔案 / 啟動 ----------
async function checkShared() {
  const params = new URLSearchParams(location.search);
  if (!params.has('shared')) return;
  history.replaceState(null, '', location.pathname);
  try {
    const cache = await caches.open('shared-files');
    const res = await cache.match('shared-file');
    if (res) {
      const name = decodeURIComponent(res.headers.get('x-name') || 'shared.dwg');
      const buf = await res.arrayBuffer(); await cache.delete('shared-file');
      openBytes(name, buf);
    }
  } catch (e) { toast('讀取分享的檔案失敗'); }
}

// 從檔案管理員「開啟方式」選本程式時
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (p) => { const h = p.files?.[0]; if (!h) return; const f = await h.getFile(); openBytes(f.name, await f.arrayBuffer()); });
}

// Android App 版：從「開啟方式」或「分享」收到的檔案
window.__onNativeFile = () => {
  const B = window.AndroidBridge; if (!B) return;
  const name = B.takeFileName(), b64 = B.takeFileData(); if (!b64) return;
  const bin = atob(b64), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  closeSheets(); closeDlg(); openBytes(name || 'drawing.dwg', u.buffer);
};
// Android 返回鍵：先關對話框/面板，再取消量測，最後才離開
window.__onBack = () => {
  if ($('dlg').classList.contains('show')) { closeDlg(); return true; }
  if (document.querySelector('.sheet.show')) { closeSheets(); return true; }
  if (S.mode === 'measure') { setMode('view'); return true; }
  return false;
};

loadSettings();
resize();
renderRecent();
checkShared();
if (window.AndroidBridge) window.__onNativeFile();
else if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
window.__S = S; // 除錯用
