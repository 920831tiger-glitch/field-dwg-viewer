// 本機儲存：標註存 localStorage；最近開啟的圖檔存 IndexedDB（可離線重開）
const DB = 'dwg-viewer', ST = 'recent', MAX = 8;
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(ST, { keyPath: 'key' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
function tx(mode, fn) {
  return idb().then((db) => new Promise((res, rej) => {
    const t = db.transaction(ST, mode); const s = t.objectStore(ST); const out = fn(s);
    t.oncomplete = () => res(out && 'result' in out ? out.result : out); t.onerror = () => rej(t.error);
  }));
}
export async function saveRecent(rec) {
  await tx('readwrite', (s) => s.put(rec));
  const all = await listRecent();
  for (const r of all.slice(MAX)) await tx('readwrite', (s) => s.delete(r.key));
}
export async function listRecent() {
  const all = await tx('readonly', (s) => s.getAll());
  return (all || []).map(({ key, name, size, date }) => ({ key, name, size, date })).sort((a, b) => b.date - a.date);
}
export function getRecent(key) { return tx('readonly', (s) => s.get(key)); }
export function saveDims(key, data) { try { localStorage.setItem('dims:' + key, JSON.stringify(data)); } catch (e) { /* 空間不足 */ } }
export function loadDims(key) { try { return JSON.parse(localStorage.getItem('dims:' + key) || 'null'); } catch (e) { return null; } }
