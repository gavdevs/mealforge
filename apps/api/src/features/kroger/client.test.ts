// Specs: docs/kroger-integration-spec.md §3a/§5/§8 (client) and the recorded
// response shape in __fixtures__/recorded/README.md. The HTTP boundary is
// faked — no test touches the network.
import { describe, expect, it } from 'vitest';

import { fakeKrogerFetch } from './__fixtures__/fakeFetch';
import { locationsPayload, SMITHS_LOCATION_ID } from './__fixtures__/locationsResponse';
import { cilantroProducts, productsPayload } from './__fixtures__/productsResponse';
import { createKrogerClient, parseLocation, parseProduct } from './client';
import type { KrogerConfig } from './types';

const BASE_URL = 'https://api.kroger.test/v1';
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

function config(overrides: Partial<KrogerConfig> = {}): KrogerConfig {
  return {
    clientId: 'synthetic-id',
    clientSecret: 'synthetic-secret',
    redirectUri: 'https://meals.example.test/kroger/callback',
    baseUrl: BASE_URL,
    ...overrides,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return messageOf(error);
  }
  throw new Error('expected the call to reject');
}

describe('parseProduct (recorded payloads)', () => {
  it('reads the recorded milk product: itemId identity, camelCase fulfillment, panel array', () => {
    const raw = (productsPayload('products-milk.json') as { data: unknown[] }).data[0];
    const product = parseProduct(raw);
    if (product === null) throw new Error('recorded milk product should parse');

    expect(product.description).toBe("Smith's™ 2% Reduced Fat Milk Gallon");
    expect(product.items).toHaveLength(1);
    expect(product.items[0]?.itemId).toBe('0001111041769');
    expect(product.items[0]?.size).toBe('1 gal');
    expect(product.items[0]?.price).toEqual({ regular: 3.69 });
    expect(product.items[0]?.fulfillment.curbside).toBe(true);
    expect(product.items[0]?.inventory.stockLevel).toBe('HIGH');
    expect(product.nutritionInformation?.[0]?.ingredientStatement).toContain('Milk');
  });

  it('keeps promo only where the recording has one (olive oil is on sale)', () => {
    const raw = (productsPayload('products-olive-oil.json') as { data: unknown[] }).data[0];
    const onSale = parseProduct(raw);
    if (onSale === null) throw new Error('recorded olive oil product should parse');
    expect(onSale.items[0]?.price).toEqual({ regular: 6.79, promo: 6 });
  });

  it('tolerates a null nutritionInformation and an empty panel array', () => {
    const withoutPanel = cilantroProducts.find((p) => p.productId === '0087520800184');
    if (withoutPanel === undefined) throw new Error('cilantro fixture missing product');
    expect(withoutPanel?.nutritionInformation).toBeNull();
    const reparsed = parseProduct({ ...rawProductOf(withoutPanel), nutritionInformation: [] });
    if (reparsed === null) throw new Error('cilantro product should parse');
    expect(reparsed.nutritionInformation).toEqual([]);
  });
});

function rawProductOf(product: { productId: string } | undefined): Record<string, unknown> {
  const raw = (productsPayload('products-cilantro.json') as { data: Record<string, unknown>[] })
    .data;
  const match = raw.find((entry) => entry.productId === product?.productId);
  if (!match) throw new Error('fixture product missing from the recording');
  return match;
}

describe('parseLocation (recorded payloads)', () => {
  it('reads the recorded store', () => {
    const raw = (locationsPayload() as { data: unknown[] }).data[0];
    const location = parseLocation(raw);
    expect(location.locationId).toBe(SMITHS_LOCATION_ID);
    expect(location.chain).toBe('SMITHS');
    expect(location.name).toBe("Smith's Marketplace - North Ogden Marketplace");
    expect(location.address.zipCode).toBe('84414');
  });
});

describe('createKrogerClient', () => {
  it('searches recorded products with the store, term and limit the spec fixes', async () => {
    const fake = fakeKrogerFetch({ products: { milk: 'products-milk.json' } });
    const client = createKrogerClient({ config: config(), fetch: fake.fetch, now: () => NOW });

    const products = await client.searchProducts(SMITHS_LOCATION_ID, 'milk');

    expect(products).toHaveLength(5);
    expect(products[0]?.items[0]?.itemId).toBe('0001111041769');
    const request = fake.productRequests()[0];
    expect(request?.url.pathname).toBe('/v1/products');
    expect(request?.url.searchParams.get('filter.term')).toBe('milk');
    expect(request?.url.searchParams.get('filter.locationId')).toBe(SMITHS_LOCATION_ID);
    expect(request?.url.searchParams.get('filter.limit')).toBe('10');
    const headers = new Headers(request?.init?.headers);
    expect(headers.get('authorization')).toBe('Bearer synthetic-app-token');
  });

  it('fetches one app-credential token for two searches', async () => {
    const fake = fakeKrogerFetch({ products: { milk: 'products-milk.json' } });
    const client = createKrogerClient({ config: config(), fetch: fake.fetch, now: () => NOW });

    await client.searchProducts(SMITHS_LOCATION_ID, 'milk');
    await client.searchProducts(SMITHS_LOCATION_ID, 'milk');

    expect(fake.tokenRequests()).toHaveLength(1);
    const token = fake.tokenRequests()[0];
    expect(token?.url.toString()).toBe(`${BASE_URL}/connect/oauth2/token`);
    const headers = new Headers(token?.init?.headers);
    expect(headers.get('authorization')).toBe(
      `Basic ${Buffer.from('synthetic-id:synthetic-secret').toString('base64')}`,
    );
    expect(String(token?.init?.body)).toContain('grant_type=client_credentials');
    // without a scope the issued token carries no permissions: the products
    // search rejects it with AUTH-1007 (verified live 2026-12-02)
    expect(String(token?.init?.body)).toContain('scope=product.compact');
  });

  it('shares one token request between concurrent first calls', async () => {
    const fake = fakeKrogerFetch({ products: { milk: 'products-milk.json' } });
    const client = createKrogerClient({ config: config(), fetch: fake.fetch, now: () => NOW });

    await Promise.all([
      client.searchProducts(SMITHS_LOCATION_ID, 'milk'),
      client.searchProducts(SMITHS_LOCATION_ID, 'cilantro'),
    ]);

    expect(fake.tokenRequests()).toHaveLength(1);
  });

  it('fetches a new token once the recorded 1800s lifetime has passed', async () => {
    let nowMs = NOW;
    const fake = fakeKrogerFetch({ products: { milk: 'products-milk.json' } });
    const client = createKrogerClient({
      config: config(),
      fetch: fake.fetch,
      now: () => nowMs,
    });

    await client.searchProducts(SMITHS_LOCATION_ID, 'milk');
    nowMs += 1799 * 1000;
    await client.searchProducts(SMITHS_LOCATION_ID, 'milk');
    expect(fake.tokenRequests()).toHaveLength(1);

    nowMs += 2 * 1000;
    await client.searchProducts(SMITHS_LOCATION_ID, 'milk');
    expect(fake.tokenRequests()).toHaveLength(2);
  });

  it('surfaces the daily-limit message on 429 without a stack trace', async () => {
    const fake = fakeKrogerFetch({ productStatus: 429 });
    const client = createKrogerClient({ config: config(), fetch: fake.fetch, now: () => NOW });

    const message = await failure(client.searchProducts(SMITHS_LOCATION_ID, 'milk'));
    expect(message).toMatch(/daily/i);
    expect(message).toMatch(/limit/i);
    expect(message).not.toMatch(/\n\s+at /);
  });

  it('names the credentials to fix on 401 instead of echoing the response', async () => {
    const fake = fakeKrogerFetch({ unauthorized: true });
    const client = createKrogerClient({ config: config(), fetch: fake.fetch, now: () => NOW });

    const message = await failure(client.searchProducts(SMITHS_LOCATION_ID, 'milk'));
    expect(message).toContain('KROGER_CLIENT_ID');
    expect(message).toContain('KROGER_CLIENT_SECRET');
    expect(message).not.toMatch(/\n\s+at /);
  });

  it('reports a malformed response as a Kroger product error, not a parse dump', async () => {
    const fake = fakeKrogerFetch({ productsRaw: { data: [{ nope: true }] } });
    const client = createKrogerClient({ config: config(), fetch: fake.fetch, now: () => NOW });

    const message = await failure(client.searchProducts(SMITHS_LOCATION_ID, 'milk'));
    expect(message).toMatch(/Kroger/i);
    expect(message).toMatch(/product/i);
    expect(message).not.toMatch(/\n\s+at /);
  });

  it('searches recorded stores by zip code', async () => {
    const fake = fakeKrogerFetch();
    const client = createKrogerClient({ config: config(), fetch: fake.fetch, now: () => NOW });

    const stores = await client.searchLocations('84414');

    expect(stores.map((store) => store.locationId)).toContain(SMITHS_LOCATION_ID);
    const request = fake.productRequests()[0];
    expect(request?.url.pathname).toBe('/v1/locations');
    expect(request?.url.searchParams.get('filter.zipCode.near')).toBe('84414');
  });

  it('unwraps the single-location response (live shape: { data: {location} })', async () => {
    const config: KrogerConfig = {
      baseUrl: 'https://api.kroger.test/v1',
      clientId: 'test-id',
      clientSecret: 'test-secret',
      redirectUri: 'https://meals.example.test/kroger/callback',
    };
    const fake = fakeKrogerFetch();
    const client = createKrogerClient({ config, fetch: fake.fetch, now: () => NOW });

    const store = await client.searchLocation(SMITHS_LOCATION_ID);

    expect(store).not.toBeNull();
    expect(store?.locationId).toBe(SMITHS_LOCATION_ID);
    expect(store?.name.length ?? 0).toBeGreaterThan(0);
  });

  it('drops products whose items carry no price (live: Large Ripe Avocado)', async () => {
    const config: KrogerConfig = {
      baseUrl: 'https://api.kroger.test/v1',
      clientId: 'test-id',
      clientSecret: 'test-secret',
      redirectUri: 'https://meals.example.test/kroger/callback',
    };
    const fake = fakeKrogerFetch({
      productsRawByTerm: {
        avocado: {
          data: [
            {
              productId: '0000000000001',
              description: 'Large Ripe Avocado',
              items: [{ itemId: '0000000000001', size: 'large' }],
            },
            {
              productId: '0000000000002',
              description: 'Small Ripe Avocado',
              items: [
                {
                  itemId: '0000000000002',
                  size: 'each',
                  price: { regular: 1.29 },
                  inventory: { stockLevel: 'HIGH' },
                  fulfillment: { inStore: true },
                },
              ],
            },
          ],
        },
      },
    });
    const client = createKrogerClient({ config, fetch: fake.fetch, now: () => NOW });

    const products = await client.searchProducts('70600279', 'avocado');

    expect(products.map((p) => p.description)).toEqual(['Small Ripe Avocado']);
  });
});
