import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister';
import type { AsyncStorage, PersistedClient, Persister } from '@tanstack/query-persist-client-core';
import {
  persistQueryClientRestore,
  persistQueryClientSave,
  persistQueryClientSubscribe,
} from '@tanstack/query-persist-client-core';
import { QueryClient } from '@tanstack/react-query';

export const QUERY_CACHE_KEY = 'mealforge-query-cache';
export const QUERY_CACHE_MAX_BYTES = 500_000;
export const QUERY_CACHE_MAX_QUERIES = 50;
export const QUERY_CACHE_BUSTER = 'mealforge-query-cache-v1';

const QUERY_CACHE_MAX_AGE = 24 * 60 * 60 * 1_000;
const DB_NAME = 'mealforge-query-cache';
const DB_VERSION = 1;
const DB_STORE = 'kv';

let database: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable.'));
  }
  if (database !== null) return database;
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const request = indexedDB.open(DB_NAME, DB_VERSION);
  request.onupgradeneeded = () => {
    if (!request.result.objectStoreNames.contains(DB_STORE)) {
      request.result.createObjectStore(DB_STORE);
    }
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed.'));
  database = promise;
  return promise;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  return promise;
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  transaction.oncomplete = () => resolve();
  transaction.onerror = () =>
    reject(transaction.error ?? new Error('IndexedDB transaction failed.'));
  transaction.onabort = () =>
    reject(transaction.error ?? new Error('IndexedDB transaction aborted.'));
  return promise;
}

const indexedDbStorage: AsyncStorage<string> = {
  getItem: async (key: string): Promise<string | undefined> => {
    const db = await openDatabase();
    const transaction = db.transaction(DB_STORE, 'readonly');
    const done = transactionComplete(transaction);
    const value = await requestResult(transaction.objectStore(DB_STORE).get(key));
    await done;
    return typeof value === 'string' ? value : undefined;
  },
  setItem: async (key: string, value: string): Promise<void> => {
    const db = await openDatabase();
    const transaction = db.transaction(DB_STORE, 'readwrite');
    const done = transactionComplete(transaction);
    transaction.objectStore(DB_STORE).put(value, key);
    await done;
  },
  removeItem: async (key: string): Promise<void> => {
    const db = await openDatabase();
    const transaction = db.transaction(DB_STORE, 'readwrite');
    const done = transactionComplete(transaction);
    transaction.objectStore(DB_STORE).delete(key);
    await done;
  },
};

export function getQueryCacheStorage(): AsyncStorage<string> {
  return indexedDbStorage;
}

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 0,
        gcTime: QUERY_CACHE_MAX_AGE,
        refetchOnWindowFocus: false,
      },
    },
  });
}

function boundedSerialize(client: PersistedClient): string {
  const queries = client.clientState.queries;
  let kept =
    queries.length > QUERY_CACHE_MAX_QUERIES ? queries.slice(-QUERY_CACHE_MAX_QUERIES) : queries;
  for (;;) {
    const encoded = JSON.stringify({
      ...client,
      clientState: { ...client.clientState, mutations: [], queries: kept },
    });
    if (encoded.length <= QUERY_CACHE_MAX_BYTES || kept.length === 0) {
      return encoded;
    }
    kept = kept.slice(1);
  }
}

function createPersister(throttleTime: number): Persister {
  return createAsyncStoragePersister({
    storage: indexedDbStorage,
    key: QUERY_CACHE_KEY,
    throttleTime,
    serialize: boundedSerialize,
  });
}

function parsePersistedClient(raw: string): PersistedClient | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as {
    timestamp?: unknown;
    buster?: unknown;
    clientState?: { queries?: unknown; mutations?: unknown } | null;
  };
  if (typeof candidate.timestamp !== 'number' || typeof candidate.buster !== 'string') return null;
  const state = candidate.clientState;
  if (typeof state !== 'object' || state === null) return null;
  if (!Array.isArray(state.queries) || !Array.isArray(state.mutations)) return null;
  const valid = state.queries.every((entry) => {
    if (typeof entry !== 'object' || entry === null) return false;
    const query = entry as { queryHash?: unknown; queryKey?: unknown; state?: unknown };
    return (
      typeof query.queryHash === 'string' &&
      Array.isArray(query.queryKey) &&
      typeof query.state === 'object' &&
      query.state !== null
    );
  });
  return valid ? (candidate as PersistedClient) : null;
}

async function discard(): Promise<void> {
  try {
    await indexedDbStorage.removeItem(QUERY_CACHE_KEY);
  } catch {
    // A failed discard leaves an unreadable entry; the next save replaces it.
  }
}

export async function clearQueryCache(): Promise<void> {
  await discard();
}

export async function restoreQueryCache(client: QueryClient): Promise<boolean> {
  let raw: string | null | undefined;
  try {
    raw = await indexedDbStorage.getItem(QUERY_CACHE_KEY);
  } catch {
    return false;
  }
  if (raw === null || raw === undefined) return false;
  if (raw.length > QUERY_CACHE_MAX_BYTES) {
    await discard();
    return false;
  }
  const parsed = parsePersistedClient(raw);
  if (parsed === null) {
    await discard();
    return false;
  }
  try {
    await persistQueryClientRestore({
      queryClient: client,
      persister: {
        persistClient: async () => undefined,
        restoreClient: async () => parsed,
        removeClient: discard,
      },
      buster: QUERY_CACHE_BUSTER,
      maxAge: QUERY_CACHE_MAX_AGE,
    });
  } catch {
    await discard();
    return false;
  }
  return client.getQueryCache().getAll().length > 0;
}

export async function saveQueryCache(client: QueryClient): Promise<void> {
  await persistQueryClientSave({
    queryClient: client,
    persister: createPersister(0),
    buster: QUERY_CACHE_BUSTER,
  });
}

export interface QueryCachePersistenceOptions {
  throttleTime?: number;
}

export function startQueryCachePersistence(
  client: QueryClient,
  options: QueryCachePersistenceOptions = {},
): () => void {
  return persistQueryClientSubscribe({
    queryClient: client,
    persister: createPersister(options.throttleTime ?? 1_000),
    buster: QUERY_CACHE_BUSTER,
  });
}
