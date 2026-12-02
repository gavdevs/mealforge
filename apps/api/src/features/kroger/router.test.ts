// Specs: docs/kroger-integration-spec.md §3a (error instructions), §8 (tRPC
// interface) and the K3 brief's scope item 4. Env and fetch are injected so no
// test touches the network or real credentials.
import { describe, expect, it } from 'vitest';

import { createDb, type Db, migrateDb } from '../../db/client';
import { createCallerFactory } from '../../trpcInit';
import { pushMealPlan } from '../plans/service';
import { krogerEnv, seedLinkedAccount } from './__fixtures__/account';
import { fakeKrogerFetch } from './__fixtures__/fakeFetch';
import { SMITHS_LOCATION_ID } from './__fixtures__/locationsResponse';
import { createKrogerRouter } from './router';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

function testDb(): Db {
  const db = createDb(':memory:');
  migrateDb(db, new URL('../../db/migrations', import.meta.url).pathname);
  return db;
}

function callerWith(
  db: Db,
  env: Record<string, string | undefined>,
  fake = fakeKrogerFetch({ products: {} }),
) {
  const router = createKrogerRouter({
    env,
    fetch: fake.fetch,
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
  return krogerEnv({ ...overrides });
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

describe('kroger tRPC match surface', () => {
  function cilantroPlan(db: Db): number {
    return pushMealPlan(db, {
      meals: [
        {
          mealType: 'dinner',
          recipe: {
            title: 'Salsa',
            description: '',
            servings: 4,
            prepMinutes: 5,
            cookMinutes: 5,
            tags: [],
            mealTypes: [],
            stepsMarkdown: '1. Chop.',
            ingredients: [{ name: 'cilantro', quantity: null, unit: null, section: 'produce' }],
          },
        },
      ],
    }).planId;
  }

  it('matches returns the persisted rows for a priced plan', async () => {
    const db = testDb();
    const planId = cilantroPlan(db);
    const fake = fakeKrogerFetch({ products: { cilantro: 'products-cilantro.json' } });
    const caller = callerWith(db, env(), fake);
    await caller.pricePlan({ planId });

    const rows = await caller.matches({ planId });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ upc: '0000000004889', confidence: 'matched' });
    expect(rows[0]?.productName).toContain('Cilantro');
  });

  it('matches returns nothing before the plan is priced', async () => {
    const db = testDb();
    const planId = cilantroPlan(db);
    const caller = callerWith(db, env(), fakeKrogerFetch());
    expect(await caller.matches({ planId })).toEqual([]);
  });

  it('refreshMatches re-prices and replaces the stored rows', async () => {
    const db = testDb();
    const planId = cilantroPlan(db);
    const fake = fakeKrogerFetch({ products: { cilantro: 'products-cilantro.json' } });
    const caller = callerWith(db, env(), fake);

    const refreshed = await caller.refreshMatches({ planId });

    expect(refreshed.lines[0]?.confidence).toBe('matched');
    expect(await caller.matches({ planId })).toHaveLength(1);
    expect(fake.productRequests().filter((r) => r.url.pathname.endsWith('/products'))).toHaveLength(
      1,
    );
  });
});

describe('kroger tRPC push surface', () => {
  it('setStore persists the store and status reports it', async () => {
    const db = testDb();
    const caller = callerWith(db, env({ KROGER_LOCATION_ID: undefined }));

    const saved = await caller.setStore({ locationId: '70600131' });
    expect(saved).toMatchObject({ locationId: '70600131', chain: 'SMITHS' });

    const status = await caller.status();
    expect(status.store?.locationId).toBe('70600131');
    expect(status.store?.storeName).toMatch(/Harrison/i);
  });

  it('pushCart without confirm previews and writes nothing', async () => {
    const db = testDb();
    pushMealPlan(db, {
      meals: [
        {
          mealType: 'dinner',
          recipe: {
            title: 'Salsa',
            description: '',
            servings: 4,
            prepMinutes: 5,
            cookMinutes: 5,
            tags: [],
            mealTypes: [],
            stepsMarkdown: '1. Chop.',
            ingredients: [{ name: 'cilantro', quantity: null, unit: null, section: 'produce' }],
          },
        },
      ],
    });
    const fake = fakeKrogerFetch({ products: { cilantro: 'products-cilantro.json' } });
    seedLinkedAccount(db, env(), NOW);
    const caller = callerWith(db, env(), fake);

    const preview = await caller.pushCart({ confirm: false });
    expect(preview.confirmRequired).toBe(true);
    expect(preview.pushed).toEqual([]);
    expect(fake.cartRequests()).toHaveLength(0);
  });

  it('pushCart refuses an unlinked account with link_kroger_account', async () => {
    const db = testDb();
    pushMealPlan(db, {
      meals: [
        {
          mealType: 'dinner',
          recipe: {
            title: 'Salsa',
            description: '',
            servings: 4,
            prepMinutes: 5,
            cookMinutes: 5,
            tags: [],
            mealTypes: [],
            stepsMarkdown: '1. Chop.',
            ingredients: [{ name: 'cilantro', quantity: null, unit: null, section: 'produce' }],
          },
        },
      ],
    });
    const fake = fakeKrogerFetch({ products: { cilantro: 'products-cilantro.json' } });
    const caller = callerWith(db, env(), fake);

    let message = '';
    try {
      await caller.pushCart({ confirm: true });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('link_kroger_account');
    expect(fake.cartRequests()).toHaveLength(0);
  });

  it('unlinkKrogerAccount clears the account so status reports unlinked', async () => {
    const db = testDb();
    seedLinkedAccount(db, env(), NOW);
    const caller = callerWith(db, env());

    expect((await caller.status()).linked).toBe(true);
    await caller.unlinkKrogerAccount();
    expect((await caller.status()).linked).toBe(false);
  });
});
