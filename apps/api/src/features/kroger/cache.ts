// In-memory product cache: spec §9 and §12.3.
//
// Kroger's acceptable use forbids building a product database, so this cache
// never leaves the process: LRU keyed by (locationId, term), 5 minute TTL, no
// disk writes and no prefetch. Clock and fetcher are injected so the TTL is
// testable without sleeping.

import type { KrogerProduct } from './types';

const TTL_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 200;

interface CacheEntry {
  products: KrogerProduct[];
  storedAt: number;
}

export interface ProductCache {
  searchProducts(locationId: string, term: string): Promise<KrogerProduct[]>;
}

export function createProductCache(options: {
  now: () => number;
  fetchProducts: (locationId: string, term: string) => Promise<KrogerProduct[]>;
}): ProductCache {
  const entries = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<KrogerProduct[]>>();

  const keyOf = (locationId: string, term: string): string =>
    `${locationId}|${term.trim().toLowerCase()}`;

  function touch(key: string, entry: CacheEntry): void {
    // Re-inserting keeps Map's insertion order as recency for eviction.
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > MAX_ENTRIES) {
      const oldest = entries.keys().next();
      if (oldest.done === true) break;
      entries.delete(oldest.value);
    }
  }

  async function load(key: string, locationId: string, term: string): Promise<KrogerProduct[]> {
    const products = await options.fetchProducts(locationId, term);
    touch(key, { products, storedAt: options.now() });
    return products;
  }

  return {
    async searchProducts(locationId: string, term: string): Promise<KrogerProduct[]> {
      const key = keyOf(locationId, term);
      const cached = entries.get(key);
      if (cached !== undefined && options.now() - cached.storedAt < TTL_MS) {
        touch(key, cached);
        return cached.products;
      }

      // Concurrent identical searches share one upstream request.
      const pending = inflight.get(key);
      if (pending !== undefined) return pending;

      const request = load(key, locationId, term).finally(() => {
        inflight.delete(key);
      });
      inflight.set(key, request);
      return request;
    },
  };
}
