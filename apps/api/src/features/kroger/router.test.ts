// Specs: docs/kroger-integration-spec.md §3a (error instructions), §8 (tRPC
// interface) and the K3 brief's scope item 4. Env and fetch are injected so no
// test touches the network or real credentials.
import { describe, expect, it } from 'vitest';

import { createDb, type Db, migrateDb } from '../../db/client';
import { createCallerFactory } from '../../trpcInit';
import { pushMealPlan } from '../plans/service';
import { fakeKrogerFetch } from './__fixtures__/fakeFetch';
import { SMITHS_LOCATION_ID } from './__fixtures__/locationsResponse';
import { createKrogerRouter } from './router';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

function testDb(): Db {
  const db = createDb(':memory:');
  migrateDb(db, new URL('../../db/migrations', import.meta.url).pathname);
  return db;
}

function callerWith(db: Db, env: Record<string, string | undefined>) {
  const router = createKrogerRouter({
    env,
    fetch: fakeKrogerFetch({ products: {} }).fetch,
    now: () => NOW,
  });
  return createCallerFactory(router)({
    db,
    req: new Request('http://localhost/'),
  });
}

function env(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    KROGER_CLIENT_ID: 'synthetic-id',
    KROGER_CLIENT_SECRET: 'synthetic-secret',
    KROGER_LOCATION_ID: SMITHS_LOCATION_ID,
    ...overrides,
  };
}

describe('kroger tRPC router', () => {
  it('status reports the configured store and no linked account', async () => {
    const caller = await callerWith(testDb(), env());
    expect(await caller.status()).toEqual({
      linked: false,
      store: {
        locationId: SMITHS_LOCATION_ID,
        chain: '',
        storeName: '',
        modality: 'PICKUP',
      },
      modality: 'PICKUP',
      expiresAt: null,
    });
  });

  it('status reports a null store when nothing is configured', async () => {
    const caller = await callerWith(testDb(), env({ KROGER_LOCATION_ID: undefined }));
    expect((await caller.status()).store).toBeNull();
  });

  it('rejects the pricePlan call with a readable instruction when credentials are missing', async () => {
    const db = testDb();
    // push a plan first so the credential check is what fails
    pushMealPlan(db, {
      meals: [
        {
          mealType: 'dinner',
          recipe: {
            title: 'Supper',
            description: '',
            servings: 4,
            prepMinutes: 10,
            cookMinutes: 20,
            tags: [],
            mealTypes: [],
            stepsMarkdown: '1. Cook.',
            ingredients: [{ name: 'cilantro', quantity: null, unit: null, section: 'produce' }],
          },
        },
      ],
    });
    const caller = await callerWith(db, env({ KROGER_CLIENT_ID: undefined }));
    let message = '';
    try {
      await caller.pricePlan({ planId: 1 });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('KROGER_CLIENT_ID');
    expect(message).not.toMatch(/\n\s+at /);
  });
});
