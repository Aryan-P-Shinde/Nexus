// IndexedDB key/value store. Holds the device's non-extractable CryptoKeys (structured-cloneable)
// and safety-number pins. If IndexedDB is unavailable (some private modes) E2EE is disabled.
const DB = "nexus";
const STORE = "kv";

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function tx(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const r = fn(t.objectStore(STORE));
    t.oncomplete = () => (db.close(), resolve(r?.result));
    t.onerror = () => (db.close(), reject(t.error));
  });
}
export const kvGet = (k) => tx("readonly", (s) => s.get(k));
export const kvSet = (k, v) => tx("readwrite", (s) => s.put(v, k));
export const kvDel = (k) => tx("readwrite", (s) => s.delete(k));
