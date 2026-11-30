import { STORAGE_CONFIG } from './config.js';
import { normalizeHandle } from './utils.js';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB is unavailable'));
      return;
    }

    const request = indexedDB.open(STORAGE_CONFIG.DB_NAME, STORAGE_CONFIG.DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORAGE_CONFIG.STORE_GRAPHS)) {
        const store = db.createObjectStore(STORAGE_CONFIG.STORE_GRAPHS, { keyPath: 'id' });
        store.createIndex('bySavedAt', 'savedAt', { unique: false });
        store.createIndex('byHandle', 'rootHandle', { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  return dbPromise;
}

function runTx(mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORAGE_CONFIG.STORE_GRAPHS, mode);
        const store = tx.objectStore(STORAGE_CONFIG.STORE_GRAPHS);
        let result;
        try {
          result = fn(store, tx);
        } catch (err) {
          reject(err);
          return;
        }
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
      }),
  );
}

/**
 * Persists a complete constellation snapshot (nodes, positions, edges, activity, last posts)
 * so users can reload and inspect previous visualisations completely offline.
 */
export async function saveGraphSnapshot(snapshot) {
  if (!snapshot?.id || !snapshot?.rootHandle) return;
  const record = {
    ...snapshot,
    rootHandle: normalizeHandle(snapshot.rootHandle),
    savedAt: Date.now(),
  };

  try {
    await runTx('readwrite', (store) => {
      store.put(record);
    });
    await pruneOldSnapshots();
  } catch (err) {
    console.warn('Could not save constellation snapshot:', err);
  }
}

async function pruneOldSnapshots() {
  const all = await listSavedGraphs();
  if (all.length <= STORAGE_CONFIG.MAX_SAVED_GRAPHS) return;
  const toDelete = all.slice(STORAGE_CONFIG.MAX_SAVED_GRAPHS);
  await runTx('readwrite', (store) => {
    for (const item of toDelete) {
      store.delete(item.id);
    }
  });
}

export async function loadGraphSnapshot(handleOrDid) {
  const normalized = normalizeHandle(handleOrDid);
  if (!normalized) return null;

  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORAGE_CONFIG.STORE_GRAPHS, 'readonly');
      const store = tx.objectStore(STORAGE_CONFIG.STORE_GRAPHS);

      if (normalized.startsWith('did:')) {
        const req = store.get(normalized);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
        return;
      }

      const idx = store.index('byHandle');
      const req = idx.get(normalized);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn('Could not load constellation snapshot:', err);
    return null;
  }
}

export async function listSavedGraphs() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORAGE_CONFIG.STORE_GRAPHS, 'readonly');
      const store = tx.objectStore(STORAGE_CONFIG.STORE_GRAPHS);
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = (req.result || [])
          .map((item) => ({
            id: item.id,
            rootHandle: item.rootHandle,
            rootDisplayName: item.rootDisplayName || item.rootHandle,
            rootAvatar: item.rootAvatar || '',
            nodeCount: typeof item.totalFollowerCount === 'number'
              ? item.totalFollowerCount + 1
              : (item.nodes?.length || 0),
            mutualCount: typeof item.mutualCount === 'number'
              ? item.mutualCount
              : (item.nodes || []).filter((n) => n.followedByRoot).length,
            savedAt: item.savedAt || 0,
          }))
          .sort((a, b) => b.savedAt - a.savedAt);
        resolve(rows);
      };
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    console.warn('Could not list saved graphs:', err);
    return [];
  }
}

export async function deleteSavedGraph(id) {
  if (!id) return;
  try {
    await runTx('readwrite', (store) => {
      store.delete(id);
    });
  } catch (err) {
    console.warn('Could not delete saved graph:', err);
  }
}
