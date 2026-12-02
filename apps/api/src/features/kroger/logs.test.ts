// Specs: docs/kroger-integration-spec.md §5 (tokens and secrets never appear in
// MCP results, tRPC errors or logs) and §12.10, plus the K4 brief's constraint.
//
// Console output is captured for the whole test; the HTTP boundary is faked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../../app';
import { createDb, type Db, migrateDb } from '../../db/client';
import { createCallerFactory } from '../../trpcInit';
import { pushMealPlan } from '../plans/service';
import { krogerEnv, seedLinkedAccount } from './__fixtures__/account';
import { fakeKrogerFetch } from './__fixtures__/fakeFetch';
import { createKrogerRouter } from './router';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

const SECRETS = [
  'synthetic-secret',
  'synthetic-stored-access',
  'synthetic-stored-refresh',
  'synthetic-user-access-1',
  'synthetic-user-refresh-1',
  'synthetic-code',
];

function testDb(): Db {
  const db = createDb(':memory:');
  migrateDb(db, new URL('../../db/migrations', import.meta.url).pathname);
  return db;
}

function salsaPlan(db: Db): number {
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

function captured(): string[] {
  const spies = (['log', 'warn', 'error'] as const).map((method) => vi.mocked(console[method]));
  return spies.flatMap((spy) =>
    spy.mock.calls.map((call) => call.map((part) => String(part)).join(' ')),
  );
}

describe('log capture', () => {
  let db: Db;
  let logs: string[];

  beforeEach(() => {
    db = testDb();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    logs = captured();
  });

  afterEach(() => {
    expect(logs.join('\n')).toBe('');
    vi.restoreAllMocks();
  });

  it('writes no token, code or secret while linking, pushing and failing', async () => {
    const fake = fakeKrogerFetch({
      products: { cilantro: 'products-cilantro.json' },
      cartStatus: 400,
      cartErrorCode: 'CART-2012',
    });
    const planId = salsaPlan(db);
    const service = createKrogerRouter({ env: krogerEnv(), fetch: fake.fetch, now: () => NOW });
    const caller = createCallerFactory(service)({ db, req: new Request('http://localhost/') });

    const { authorizeUrl } = await caller.linkStart();
    const state = new URL(authorizeUrl).searchParams.get('state') as string;

    // the real callback path, so the exchange and the stored row are exercised
    const app = buildApp(db, krogerEnv(), fake.fetch);
    const callback = await app.request(`/kroger/callback?code=synthetic-code&state=${state}`);
    const html = await callback.text();
    expect(html).not.toContain('synthetic-code');

    let error = '';
    try {
      await caller.pushCart({ planId, confirm: true, modality: 'PICKUP' });
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    expect(error).toContain('CART-2012');
    for (const secret of SECRETS) {
      expect(error).not.toContain(secret);
      expect(html).not.toContain(secret);
    }

    logs = captured();
  });

  it('keeps tokens out of the status result and push preview', async () => {
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: { cilantro: 'products-cilantro.json' } });
    const planId = salsaPlan(db);
    const router = createKrogerRouter({ env: krogerEnv(), fetch: fake.fetch, now: () => NOW });
    const caller = createCallerFactory(router)({ db, req: new Request('http://localhost/') });

    const status = JSON.stringify(await caller.status());
    const preview = JSON.stringify(await caller.pushCart({ planId, confirm: false }));
    for (const secret of SECRETS) {
      expect(status).not.toContain(secret);
      expect(preview).not.toContain(secret);
    }

    logs = captured();
  });
});
