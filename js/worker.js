// 背景執行緒：用 LibreDWG (WebAssembly) 解析 DWG/DXF，並轉成可直接繪製的幾何資料
import { Dwg_File_Type, LibreDwg } from '../lib/dist/libredwg-web.js';
import { compile } from './compile.js';

let libPromise = null;
function getLib() {
  if (!libPromise) libPromise = LibreDwg.create(new URL('../lib/wasm', import.meta.url).href);
  return libPromise;
}

self.onmessage = async (ev) => {
  const { id, cmd, bytes, name } = ev.data;
  try {
    if (cmd === 'warmup') { await getLib(); self.postMessage({ id, ok: true }); return; }
    if (cmd !== 'open') return;
    self.postMessage({ id, progress: '載入解析引擎…' });
    const lib = await getLib();
    self.postMessage({ id, progress: '解析圖檔…' });
    const isDxf = /\.dxf$/i.test(name || '');
    const dwg = lib.dwg_read_data(new Uint8Array(bytes), isDxf ? Dwg_File_Type.DXF : Dwg_File_Type.DWG);
    if (!dwg) throw new Error('無法讀取這個檔案（可能是不支援的版本或檔案已損壞）');
    let version = '';
    try { version = lib.dwg_get_version_type(dwg)?.name || ''; } catch (e) { /* ignore */ }
    const db = lib.convert(dwg);
    try { lib.dwg_free(dwg); } catch (e) { /* ignore */ }
    self.postMessage({ id, progress: '產生圖形…' });
    const out = compile(db);
    out.version = version;
    const transfer = [out.snaps.buffer, out.segs.buffer];
    for (const b of out.batches) transfer.push(b.coords.buffer, b.counts.buffer);
    for (const f of out.fills) transfer.push(f.coords.buffer, f.counts.buffer);
    self.postMessage({ id, ok: true, result: out }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
