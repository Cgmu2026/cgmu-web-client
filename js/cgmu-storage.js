/**
 * cgmu-storage.js
 * Persistent IndexedDB virtual filesystem for CGMU Web Client assets & GitHub patch state.
 * Stores decrypted client files keyed by normalized relative path ("Data/..."),
 * allowing returning players to keep the full client cached and only delta-patch changed blobs.
 */

const DB_NAME = 'CGMU_WebClient_VFS_v1';
const DB_VERSION = 1;
const STORE_META = 'meta';
const STORE_FILES = 'files';

export class CgmuStorage {
  constructor() {
    this.db = null;
  }

  async open() {
    if (this.db) return this.db;
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_FILES)) {
          db.createObjectStore(STORE_FILES, { keyPath: 'path' });
        }
      };
      req.onsuccess = () => {
        this.db = req.result;
        resolve(this.db);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async getMeta(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).get(key);
      req.onsuccess = () => resolve(req.result ? req.result.value : null);
      req.onerror = () => reject(req.error);
    });
  }

  async setMeta(key, value) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readwrite');
      tx.objectStore(STORE_META).put({ key, value });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async putFile(path, bytes, sha256) {
    const norm = path.replace(/\\/g, '/');
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_FILES, 'readwrite');
      tx.objectStore(STORE_FILES).put({
        path: norm,
        sha256: sha256.toLowerCase(),
        size: bytes.byteLength,
        bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
        updatedAt: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async getFile(path) {
    const norm = path.replace(/\\/g, '/');
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_FILES, 'readonly');
      const req = tx.objectStore(STORE_FILES).get(norm);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async getCachedIndex() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const map = new Map();
      let totalBytes = 0;
      const tx = db.transaction(STORE_FILES, 'readonly');
      const req = tx.objectStore(STORE_FILES).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve({ index: map, totalBytes, count: map.size });
          return;
        }
        const rec = cursor.value;
        map.set(rec.path, rec.sha256);
        totalBytes += rec.size || 0;
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  }

  async forEachFile(onEntry) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      let count = 0;
      const tx = db.transaction(STORE_FILES, 'readonly');
      const req = tx.objectStore(STORE_FILES).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve(count);
          return;
        }
        const rec = cursor.value;
        onEntry(rec.path, rec.bytes);
        count++;
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  }

  async deleteFiles(paths) {
    if (!paths || paths.length === 0) return 0;
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_FILES, 'readwrite');
      const store = tx.objectStore(STORE_FILES);
      for (const p of paths) {
        store.delete(p);
      }
      tx.oncomplete = () => resolve(paths.length);
      tx.onerror = () => reject(tx.error);
    });
  }

  async clearAll() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_META, STORE_FILES], 'readwrite');
      tx.objectStore(STORE_META).clear();
      tx.objectStore(STORE_FILES).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}
