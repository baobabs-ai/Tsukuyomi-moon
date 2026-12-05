import type { IDBPDatabase, StoreNames } from 'idb';
import { getDB, type TsukuyomiDB } from 'src/utils/indexed-db';

export interface StorageBucketStats {
  bytes: number;
  count: number;
}

export interface LocalStorageUsageReport {
  browserUsageBytes: number | null;
  browserQuotaBytes: number | null;
  measuredTotalBytes: number;
  booksAndChapters: StorageBucketStats;
  memoriesAndIndexes: StorageBucketStats;
  aiHistoryAndLogs: StorageBucketStats;
  cachedModels: StorageBucketStats;
}

const textEncoder = new TextEncoder();

function estimateValueBytes(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') return textEncoder.encode(value).byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  try {
    return textEncoder.encode(JSON.stringify(value)).byteLength;
  } catch {
    return 0;
  }
}

async function measureStore(
  db: IDBPDatabase<TsukuyomiDB>,
  storeName: StoreNames<TsukuyomiDB>,
): Promise<StorageBucketStats> {
  if (!db.objectStoreNames.contains(storeName)) return { bytes: 0, count: 0 };
  const tx = db.transaction(storeName, 'readonly');
  let cursor = await tx.store.openCursor();
  let bytes = 0;
  let count = 0;
  while (cursor) {
    bytes += estimateValueBytes(cursor.value);
    count += 1;
    cursor = await cursor.continue();
  }
  await tx.done;
  return { bytes, count };
}

async function measureStores(
  db: IDBPDatabase<TsukuyomiDB>,
  storeNames: readonly StoreNames<TsukuyomiDB>[],
): Promise<StorageBucketStats> {
  const results = await Promise.all(storeNames.map((name) => measureStore(db, name)));
  return results.reduce(
    (acc, item) => ({ bytes: acc.bytes + item.bytes, count: acc.count + item.count }),
    { bytes: 0, count: 0 },
  );
}

async function measureCacheStorage(): Promise<StorageBucketStats> {
  if (typeof caches === 'undefined') return { bytes: 0, count: 0 };
  try {
    const names = await caches.keys();
    let bytes = 0;
    let count = 0;
    for (const name of names) {
      const cache = await caches.open(name);
      const requests = await cache.keys();
      for (const req of requests) {
        count += 1;
        const response = await cache.match(req);
        if (!response) continue;
        const headerLen = Number(response.headers.get('content-length'));
        if (Number.isFinite(headerLen) && headerLen > 0) {
          bytes += headerLen;
        } else {
          const buf = await response.clone().arrayBuffer();
          bytes += buf.byteLength;
        }
      }
    }
    return { bytes, count };
  } catch {
    return { bytes: 0, count: 0 };
  }
}

async function readBrowserStorageEstimate(): Promise<{
  usage: number | null;
  quota: number | null;
}> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) {
    return { usage: null, quota: null };
  }
  try {
    const estimate = await navigator.storage.estimate();
    return {
      usage:
        typeof estimate.usage === 'number' && Number.isFinite(estimate.usage)
          ? estimate.usage
          : null,
      quota:
        typeof estimate.quota === 'number' && Number.isFinite(estimate.quota)
          ? estimate.quota
          : null,
    };
  } catch {
    return { usage: null, quota: null };
  }
}

/**
 * Fast, non-blocking local storage estimate using `navigator.storage.estimate()`.
 * Suitable for always-mounted UI chrome (e.g. SidebarStoragePill); use `getLocalStorageUsage()`
 * only in Settings when an itemized IndexedDB bucket breakdown is requested.
 */
export async function estimateLocalStorageBytes(): Promise<number | null> {
  const { usage } = await readBrowserStorageEstimate();
  return usage;
}

/**
 * Inspects local browser storage (IndexedDB buckets + Cache Storage + StorageManager estimate)
 * so users can see how much memory their books, memories, AI logs, and cached models consume.
 */
export async function getLocalStorageUsage(): Promise<LocalStorageUsageReport> {
  const [db, estimate, cachedModels] = await Promise.all([
    getDB(),
    readBrowserStorageEstimate(),
    measureCacheStorage(),
  ]);

  const [booksAndChapters, memoriesAndIndexes, aiHistoryAndLogs] = await Promise.all([
    measureStores(db, ['books', 'chapter-contents']),
    measureStores(db, ['memories', 'full-text-indexes', 'chapter-embeddings']),
    measureStores(db, ['thinking-processes', 'toast-history']),
  ]);

  const measuredTotalBytes =
    booksAndChapters.bytes + memoriesAndIndexes.bytes + aiHistoryAndLogs.bytes + cachedModels.bytes;

  return {
    browserUsageBytes: estimate.usage,
    browserQuotaBytes: estimate.quota,
    measuredTotalBytes,
    booksAndChapters,
    memoriesAndIndexes,
    aiHistoryAndLogs,
    cachedModels,
  };
}

async function clearStoreByName(storeName: StoreNames<TsukuyomiDB>): Promise<number> {
  const db = await getDB();
  if (!db.objectStoreNames.contains(storeName)) return 0;
  const tx = db.transaction(storeName, 'readwrite');
  const count = await tx.store.count();
  await tx.store.clear();
  await tx.done;
  return count;
}

/** Clears saved AI thinking/processing history without touching books, chapters, or settings. */
export async function clearAIHistory(): Promise<number> {
  return clearStoreByName('thinking-processes');
}

/** Clears saved notification/toast history without touching books, chapters, or settings. */
export async function clearToastHistory(): Promise<number> {
  return clearStoreByName('toast-history');
}
