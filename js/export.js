// 匯出：CSV 表格、DXF（只含現場標註）
export function exportCsv(rows) {
  const kind = { aligned: '對齊', horizontal: '水平', vertical: '垂直' };
  const head = ['編號', '方式', '圖面值(mm)', '現場值(mm)', '差值(mm)', '判定', '備註'];
  const esc = (v) => { v = String(v ?? ''); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const lines = [head.join(',')].concat(rows.map((r) => [r.no, kind[r.kind] || r.kind, r.drawing, r.actual, r.diff, r.ok, r.note].map(esc).join(',')));
  return '\ufeff' + lines.join('\r\n'); // BOM 讓 Excel 正確顯示中文
}

// DXF R12：非 ASCII 字元用 \U+XXXX
function dxfText(s) { return [...s].map((c) => { const n = c.codePointAt(0); return n < 128 ? c : '\\U+' + n.toString(16).toUpperCase().padStart(4, '0'); }).join(''); }
export function exportDxf(items, h) {
  const out = [];
  const p = (code, v) => out.push(String(code), String(v));
  const L = 'FIELD_DIM';
  p(0, 'SECTION'); p(2, 'HEADER'); p(9, '$ACADVER'); p(1, 'AC1009'); p(0, 'ENDSEC');
  p(0, 'SECTION'); p(2, 'TABLES'); p(0, 'TABLE'); p(2, 'LAYER'); p(70, 1);
  p(0, 'LAYER'); p(2, L); p(70, 0); p(62, 30); p(6, 'CONTINUOUS'); p(0, 'ENDTAB'); p(0, 'ENDSEC');
  p(0, 'SECTION'); p(2, 'ENTITIES');
  const line = (a, b, col) => { p(0, 'LINE'); p(8, L); if (col) p(62, col); p(10, a.x); p(20, a.y); p(30, 0); p(11, b.x); p(21, b.y); p(31, 0); };
  for (const it of items) {
    const col = it.ok == null ? 30 : it.ok ? 3 : 1;
    line(it.a, it.p1, col); line(it.b, it.p2, col); line(it.p1, it.p2, col);
    let ang = Math.atan2(it.p2.y - it.p1.y, it.p2.x - it.p1.x) * 180 / Math.PI;
    if (ang > 90) ang -= 180; if (ang < -90) ang += 180;
    const r = ang * Math.PI / 180, mx = (it.p1.x + it.p2.x) / 2 - Math.sin(r) * h * 0.4, my = (it.p1.y + it.p2.y) / 2 + Math.cos(r) * h * 0.4;
    p(0, 'TEXT'); p(8, L); p(62, col); p(10, mx); p(20, my); p(30, 0); p(40, h); p(1, dxfText(it.label)); p(50, ang); p(72, 1); p(11, mx); p(21, my); p(31, 0);
  }
  p(0, 'ENDSEC'); p(0, 'EOF');
  return out.join('\r\n') + '\r\n';
}
