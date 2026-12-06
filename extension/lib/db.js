// Thin promise wrapper around IndexedDB, shared by the background worker
// and the journey page.
//
// Stores:
//   journeys: { id, name, status: 'active'|'paused'|'done', createdAt, endedAt,
//               synthesis: { text, updatedAt } | null }
//   Workspace archives add archivedAt (null when resumed), closingNote and
//   closingNoteAt. These fields travel in existing exports and backups.
//   nodes:    { id, journeyId, url, host, title, excerpt, text,
//               visits: [{ at, from }], timeSpent, summary: [..], tags: [..],
//               embedding: [..] | null, notes, highlights: [{ text, at }],
//               createdAt }
//   edges:    { id, journeyId, from, to, type: 'navigated'|'branched'|'similar'|'manual',
//               label, count, createdAt }
//   jobs:     { id, journeyId, nodeId, type: 'summarize'|'embed'|'similar-label'|'synthesize',
//               payload, status: 'pending'|'error', attempts, lastError, createdAt }

const DB_NAME = 'research-trail';
const DB_VERSION = 3;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    let blocked = false;
    req.onupgradeneeded = (evt) => {
      const db = req.result;
      if (evt.oldVersion < 1) {
        db.createObjectStore('journeys', { keyPath: 'id' });

        const nodes = db.createObjectStore('nodes', { keyPath: 'id' });
        nodes.createIndex('byJourney', 'journeyId');
        nodes.createIndex('byJourneyUrl', ['journeyId', 'url'], { unique: true });

        const edges = db.createObjectStore('edges', { keyPath: 'id' });
        edges.createIndex('byJourney', 'journeyId');
        edges.createIndex('byJourneyPair', ['journeyId', 'from', 'to', 'type'], { unique: true });

        const jobs = db.createObjectStore('jobs', { keyPath: 'id' });
        jobs.createIndex('byStatus', 'status');
        jobs.createIndex('byJourney', 'journeyId');
      }
      if (evt.oldVersion < 2) {
        // Auto-organized themes within Scratch: { id, journeyId, name,
        // createdAt, updatedAt }. Nodes reference them via node.topicId.
        const topics = db.createObjectStore('topics', { keyPath: 'id' });
        topics.createIndex('byJourney', 'journeyId');
      }
      if (evt.oldVersion < 3) {
        // Authored arguments and immutable source snapshots are independent
        // of live page records. Deleting a page never deletes cited evidence.
        for (const name of ['evidenceBoards', 'evidenceCaptures']) {
          const store = db.createObjectStore(name, { keyPath: 'id' });
          store.createIndex('byJourney', 'journeyId');
        }
      }
    };
    req.onsuccess = () => {
      if (blocked) { req.result.close(); return; }
      req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
      resolve(req.result);
    };
    req.onblocked = () => {
      blocked = true;
      dbPromise = null;
      reject(new Error('Close older Research Trail tabs and side panels, then reload to finish the database upgrade. Your existing data is retained.'));
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // tx.error is still null while the failing request's error bubbles up
    // (it's only set once the transaction aborts), so read the request's own
    // error — otherwise callers just see "null".
    tx.onerror = (e) => reject(e.target?.error || tx.error || new Error('IndexedDB request failed'));
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

function reqResult(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function put(store, value) {
  const db = await openDb();
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).put(value);
  await txDone(tx);
  return value;
}

export async function get(store, key) {
  const db = await openDb();
  return reqResult(db.transaction(store).objectStore(store).get(key));
}

export async function remove(store, key) {
  const db = await openDb();
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).delete(key);
  await txDone(tx);
}

export async function getAll(store) {
  const db = await openDb();
  return reqResult(db.transaction(store).objectStore(store).getAll());
}

export async function getByIndex(store, indexName, key) {
  const db = await openDb();
  const index = db.transaction(store).objectStore(store).index(indexName);
  return reqResult(index.getAll(key));
}

export async function getOneByIndex(store, indexName, key) {
  const db = await openDb();
  const index = db.transaction(store).objectStore(store).index(indexName);
  return reqResult(index.get(key));
}

// Atomically read-modify-write a single record.
export async function update(store, key, fn) {
  const db = await openDb();
  const tx = db.transaction(store, 'readwrite');
  const os = tx.objectStore(store);
  const existing = await reqResult(os.get(key));
  if (existing === undefined) {
    tx.abort?.();
    return undefined;
  }
  const next = fn(existing) || existing;
  os.put(next);
  await txDone(tx);
  return next;
}

// Delete many keys in a single transaction.
export async function removeKeys(store, keys) {
  if (!keys.length) return;
  const db = await openDb();
  const tx = db.transaction(store, 'readwrite');
  for (const k of keys) tx.objectStore(store).delete(k);
  await txDone(tx);
}

export async function deleteWhere(store, indexName, key) {
  const db = await openDb();
  const tx = db.transaction(store, 'readwrite');
  const os = tx.objectStore(store);
  const matches = await reqResult(os.index(indexName).getAllKeys(key));
  for (const k of matches) os.delete(k);
  await txDone(tx);
  return matches.length;
}

// Every record in every store, for a full backup: { version, stores: { name: [...] } }.
export async function dumpAll() {
  const db = await openDb();
  const names = [...db.objectStoreNames];
  const tx = db.transaction(names);
  const stores = {};
  await Promise.all(names.map(async (name) => {
    stores[name] = await reqResult(tx.objectStore(name).getAll());
  }));
  return { version: db.version, stores };
}

// Replace the contents of every store with a backup's, in one transaction, so
// a failed restore leaves the existing data untouched. Stores the backup
// doesn't mention are emptied too; stores this version doesn't know are
// returned so the caller can say what was skipped.
export async function restoreAll(stores) {
  const db = await openDb();
  const names = [...db.objectStoreNames];
  const tx = db.transaction(names, 'readwrite');
  for (const name of names) {
    const os = tx.objectStore(name);
    os.clear();
    for (const rec of stores[name] || []) os.put(rec);
  }
  await txDone(tx);
  return Object.keys(stores).filter((name) => !names.includes(name));
}
