// Specs: docs/kroger-integration-spec.md §9 (in-memory cache) and §12.3.
// The clock is injected: no test sleeps.
import { describe, expect, it } from 'vitest';

import { SMITHS_LOCATION_ID } from './__fixtures__/locationsResponse';
import { emptyProductsResponse } from './__fixtures__/productsResponse';
import type { KrogerProduct } from './__fixtures__/types';

const LOCATION_ID = SMITHS_LOCATION_ID;
const FIVE_MINUTES_MS = 5 * 60 * 1000;

interface ProductCache {
  searchProducts(locationId: string, term: string): Promise<KrogerProduct[]>;
}

interface CacheApi {
  createProductCache(options: {
    now: () => number;
    fetchProducts: (locationId: string, term: string) => Promise<KrogerProduct[]>;
  }): ProductCache;
}

async function cacheApi(): Promise<CacheApi> {
  return (await import('./cache')) as unknown as CacheApi;
}

function countingFetcher(): {
  fetchProducts: (locationId: string, term: string) => Promise<KrogerProduct[]>;
  calls: () => number;
} {
  let calls = 0;
  return {
    calls: () => calls,
    fetchProducts: async () => {
      calls += 1;
      return emptyProductsResponse.data;
    },
  };
}

describe('product cache', () => {
  it('serves two identical searches inside five minutes from one upstream request', async () => {
    const { createProductCache } = await cacheApi();
    const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    const upstream = countingFetcher();
    const cache = createProductCache({
      now: () => nowMs,
      fetchProducts: upstream.fetchProducts,
    });

    await cache.searchProducts(LOCATION_ID, 'ground beef');
    await cache.searchProducts(LOCATION_ID, 'ground beef');

    expect(upstream.calls()).toBe(1);
  });

  it('makes a second upstream request once the entry is older than the TTL', async () => {
    const { createProductCache } = await cacheApi();
    let nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    const upstream = countingFetcher();
    const cache = createProductCache({
      now: () => nowMs,
      fetchProducts: upstream.fetchProducts,
    });

    await cache.searchProducts(LOCATION_ID, 'ground beef');
    nowMs += FIVE_MINUTES_MS - 60_000;
    await cache.searchProducts(LOCATION_ID, 'ground beef');
    expect(upstream.calls()).toBe(1);

    nowMs += 2 * 60_000;
    await cache.searchProducts(LOCATION_ID, 'ground beef');
    expect(upstream.calls()).toBe(2);
  });

  it('keys entries by store location as well as term', async () => {
    const { createProductCache } = await cacheApi();
    const upstream = countingFetcher();
    const cache = createProductCache({
      now: () => Date.UTC(2026, 11, 1, 12, 0, 0),
      fetchProducts: upstream.fetchProducts,
    });

    await cache.searchProducts(LOCATION_ID, 'eggs');
    await cache.searchProducts('99999999', 'eggs');

    expect(upstream.calls()).toBe(2);
  });
});
