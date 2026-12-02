// Specs: docs/kroger-integration-spec.md §4 (kroger_settings, cart ledger), §8
// (push contract) and §12.4–§12.6 — plus the K4 brief's probe facts: one
// cart/add per push (≤5,000/day), extras ride along but stay out of the plan
// subtotal, needs-pick/unmatched are skipped, and there is NO API undo
// (CART-2012), so the ledger is the only double-push guard.
//
// Real SQLite and the real plans service; the only fake is the Kroger HTTP
// boundary.
import { beforeEach, describe, expect, it } from 'vitest';

import { createDb, type Db, migrateDb } from '../../db/client';
import { addManualItem } from '../grocery/service';
import { pushMealPlan } from '../plans/service';
import { krogerEnv, seedLinkedAccount } from './__fixtures__/account';
import { type FakeKroger, fakeKrogerFetch } from './__fixtures__/fakeFetch';
import { productsPayload } from './__fixtures__/productsResponse';
import { createKrogerService, type KrogerDeps } from './service';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const SMITHS = '70600279';

const RECORDED: Record<string, string> = {
  'ground beef': 'products-ground-beef.json',
  'whole milk': 'products-milk.json',
  cilantro: 'products-cilantro.json',
  'olive oil': 'products-olive-oil.json',
};

interface Ingredients {
  name: string;
  quantity: number | null;
  unit: string | null;
  section: 'meat-seafood' | 'dairy-eggs' | 'pantry' | 'produce' | 'other' | 'spices';
}

function recipe(title: string, ingredients: Ingredients[]) {
  return {
    title,
    description: '',
    servings: 4,
    prepMinutes: 10,
    cookMinutes: 20,
    tags: [],
    mealTypes: [],
    stepsMarkdown: '1. Cook.',
    ingredients,
  };
}

function testDb(): Db {
  const db = createDb(':memory:');
  migrateDb(db, new URL('../../db/migrations', import.meta.url).pathname);
  return db;
}

function deps(fake: FakeKroger, overrides: Record<string, string | undefined> = {}): KrogerDeps {
  return { env: krogerEnv(overrides), fetch: fake.fetch, now: () => NOW };
}

async function messageOf(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => 'did not reject',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

/** Cookies in the fridge + a plan with two matched lines and one unmatched. */
function planWithExtras(db: Db): number {
  const pushed = pushMealPlan(db, {
    meals: [
      {
        mealType: 'dinner',
        recipe: recipe('Supper', [
          { name: 'ground beef', quantity: 1.5, unit: 'lb', section: 'meat-seafood' },
          { name: 'whole milk', quantity: 1, unit: 'gal', section: 'dairy-eggs' },
          { name: 'gochujang', quantity: 2, unit: 'tbsp', section: 'pantry' },
        ]),
      },
    ],
  });
  addManualItem(db, { planId: pushed.planId, name: 'foil', quantityText: '1 box' });
  return pushed.planId;
}

/** A synthetic product whose size string cannot be parsed (needs-pick). */
function unparsableSizeResponse(): unknown {
  return {
    data: [
      {
        productId: '0009999000001',
        upc: '0009999000001',
        description: 'Mystery Spice Blend',
        items: [
          {
            itemId: '0009999000001',
            size: '2 x 12 oz',
            price: { regular: 4.99 },
            inventory: { stockLevel: 'HIGH' },
            fulfillment: { inStore: true, curbside: true, delivery: false },
          },
        ],
      },
    ],
  };
}

function cartBody(
  fake: FakeKroger,
  index = 0,
): Array<{ upc: string; quantity: number; allowSubstitutes?: boolean }> {
  const request = fake.cartRequests()[index];
  const body = typeof request?.init?.body === 'string' ? JSON.parse(request.init.body) : null;
  return (
    (
      body as {
        items?: Array<{ upc: string; quantity: number; allowSubstitutes?: boolean }>;
      } | null
    )?.items ?? []
  );
}

describe('pushPlan', () => {
  let db: Db;

  beforeEach(() => {
    db = testDb();
  });

  it('returns the preview without confirm and performs zero HTTP writes', async () => {
    const planId = planWithExtras(db);
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });

    const preview = await createKrogerService(deps(fake)).pushPlan(db, {
      planId,
      confirm: false,
      modality: 'PICKUP',
    });

    expect(fake.cartRequests()).toHaveLength(0);
    expect(preview.pushed).toEqual([]);
    expect(preview.skipped.map((line) => line.name).sort()).toEqual(['foil', 'gochujang']);
    expect(preview.confirmRequired).toBe(true);
    expect(preview.store.locationId).toBe(SMITHS);
  });

  it('writes one cart/add for matched lines plus manual extras and one ledger row per UPC', async () => {
    const planId = planWithExtras(db);
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });
    const service = createKrogerService(deps(fake));

    const result = await service.pushPlan(db, { planId, confirm: true, modality: 'PICKUP' });

    expect(fake.cartRequests()).toHaveLength(1);
    const items = cartBody(fake);
    expect(items.map((item) => item.upc).sort()).toEqual(['0001111040138', '0001111063987'].sort());
    // pack math: 1.5 lb against an 8×3.8 oz pack is one pack
    expect(items.find((item) => item.upc === '0001111063987')?.quantity).toBe(1);

    expect(result.pushed.map((line) => line.name).sort()).toEqual(['ground beef', 'whole milk']);
    expect(result.skipped.map((line) => line.name).sort()).toEqual(['foil', 'gochujang']);
    expect(result.failed).toEqual([]);
    expect(result.store.locationId).toBe(SMITHS);

    const rows = db.$client
      .prepare('SELECT plan_id, upc, quantity, product_name, modality FROM kroger_cart_pushes')
      .all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.plan_id === planId && row.modality === 'PICKUP')).toBe(true);
  });

  it('sends extras to the cart but leaves them out of the plan subtotal', async () => {
    const planId = planWithExtras(db);
    addManualItem(db, { planId, name: 'olive oil', quantityText: '1 bottle' });
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });
    const service = createKrogerService(deps(fake));

    const result = await service.pushPlan(db, { planId, confirm: true, modality: 'PICKUP' });

    expect(result.pushed.map((line) => line.name)).toContain('olive oil');
    expect(result.planSubtotal).toBeCloseTo(12 + 3.69, 2);
    // a bare manual line has no need, so the cheapest package (16.9 fl oz, promo 6) is priced
    expect(result.extrasSubtotal).toBeCloseTo(6, 2);
    expect(result.total).toBeCloseTo(result.planSubtotal + result.extrasSubtotal, 2);
  });

  it('refuses an unlinked account and says to run link_kroger_account', async () => {
    const planId = planWithExtras(db);
    const fake = fakeKrogerFetch({ products: RECORDED });

    const message = await messageOf(
      createKrogerService(deps(fake)).pushPlan(db, { planId, confirm: true, modality: 'PICKUP' }),
    );

    expect(message).toContain('link_kroger_account');
    expect(message).not.toMatch(/\n\s+at /);
    expect(fake.cartRequests()).toHaveLength(0);
  });

  it('refuses when no store is set and names search_stores and set_store', async () => {
    const planId = planWithExtras(db);
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });

    const message = await messageOf(
      createKrogerService(deps(fake, { KROGER_LOCATION_ID: undefined })).pushPlan(db, {
        planId,
        confirm: true,
        modality: 'PICKUP',
      }),
    );

    expect(message).toContain('search_stores');
    expect(message).toContain('set_store');
    expect(fake.cartRequests()).toHaveLength(0);
  });

  it('refuses a plan with zero matched lines', async () => {
    const pushed = pushMealPlan(db, {
      meals: [
        {
          mealType: 'dinner',
          recipe: recipe('Odd', [
            { name: 'gochujang', quantity: 2, unit: 'tbsp', section: 'pantry' },
          ]),
        },
      ],
    });
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });

    const message = await messageOf(
      createKrogerService(deps(fake)).pushPlan(db, {
        planId: pushed.planId,
        confirm: true,
        modality: 'PICKUP',
      }),
    );

    expect(message).toMatch(/matched/i);
    expect(fake.cartRequests()).toHaveLength(0);
  });

  it('refuses a second push of the same plan and explains manual removal (no API undo)', async () => {
    const planId = planWithExtras(db);
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });
    const service = createKrogerService(deps(fake));

    await service.pushPlan(db, { planId, confirm: true, modality: 'PICKUP' });
    const message = await messageOf(
      service.pushPlan(db, { planId, confirm: true, modality: 'PICKUP' }),
    );

    expect(message).toMatch(/already/i);
    expect(message).toMatch(/remove|Smith's/i);
    expect(message).toMatch(/manually|cart cannot be read/i);
    expect(fake.cartRequests()).toHaveLength(1);
  });

  it('targets the settings store over the environment and reports it', async () => {
    const planId = planWithExtras(db);
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });
    const service = createKrogerService(deps(fake));
    await service.setStore(db, { locationId: '70600131' });

    const result = await service.pushPlan(db, { planId, confirm: true, modality: 'PICKUP' });

    expect(result.store.locationId).toBe('70600131');
    expect(result.store.storeName).toMatch(/Harrison/i);
    // pricing follows the same store the push targets
    const searches = fake.productRequests().filter((r) => r.url.pathname.endsWith('/products'));
    expect(searches.every((r) => r.url.searchParams.get('filter.locationId') === '70600131')).toBe(
      true,
    );
  });

  it('refreshes once on a 401 from the cart and retries the write', async () => {
    const planId = planWithExtras(db);
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED, cartUnauthorizedTimes: 1 });
    const service = createKrogerService(deps(fake));

    const result = await service.pushPlan(db, { planId, confirm: true, modality: 'PICKUP' });

    expect(result.pushed.length).toBe(2);
    expect(fake.cartRequests()).toHaveLength(2);
    expect(fake.userTokenRequests()).toHaveLength(1);
  });

  it('surfaces a cart rejection with the target store and no ledger row', async () => {
    const planId = planWithExtras(db);
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({
      products: RECORDED,
      cartStatus: 400,
      cartErrorCode: 'CART-2012',
      cartErrorMessage: 'Quantity must be at least 1',
    });
    const service = createKrogerService(deps(fake));

    const message = await messageOf(
      service.pushPlan(db, { planId, confirm: true, modality: 'PICKUP' }),
    );

    expect(message).toContain('CART-2012');
    expect(message).toContain(SMITHS);
    expect(db.$client.prepare('SELECT * FROM kroger_cart_pushes').get()).toBeUndefined();
  });
});

describe('push payload shape', () => {
  let db: Db;

  beforeEach(() => {
    db = testDb();
  });

  it('merges a manual extra that names the same product as a plan line into one UPC', async () => {
    const planId = planWithExtras(db);
    // the plan already has 'whole milk' -> 0001111040138; this extra resolves to it too
    addManualItem(db, { planId, name: 'whole milk', quantityText: '1 gallon' });
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });
    const service = createKrogerService(deps(fake));

    await service.pushPlan(db, { planId, confirm: true, modality: 'PICKUP' });

    const upcs = cartBody(fake).map((item) => item.upc);
    expect(new Set(upcs).size).toBe(upcs.length);
    const rows = db.$client.prepare('SELECT upc FROM kroger_cart_pushes').all() as Array<{
      upc: string;
    }>;
    expect(new Set(rows.map((row) => row.upc)).size).toBe(rows.length);
  });

  it('skips a needs-pick line and never puts it in the cart payload', async () => {
    const pushed = pushMealPlan(db, {
      meals: [
        {
          mealType: 'dinner',
          recipe: recipe('Supper', [
            { name: 'ground beef', quantity: 1.5, unit: 'lb', section: 'meat-seafood' },
            { name: 'mystery spice', quantity: 1, unit: 'oz', section: 'spices' },
          ]),
        },
      ],
    });
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({
      products: RECORDED,
      // a size the parser cannot read forces needs-pick, never a guessed price
      productsRawByTerm: { 'mystery spice': unparsableSizeResponse() },
    });
    const service = createKrogerService(deps(fake));

    const result = await service.pushPlan(db, {
      planId: pushed.planId,
      confirm: true,
      modality: 'PICKUP',
    });

    expect(cartBody(fake).map((item) => item.upc)).not.toContain('0009999000001');
    const skipped = result.skipped.find((line) => line.name === 'mystery spice');
    expect(skipped?.reason).toMatch(/pick/i);
    expect(result.pushed.map((line) => line.name)).toEqual(['ground beef']);
  });

  it('refuses an unlinked account even without confirm, before any preview is served', async () => {
    const planId = planWithExtras(db);
    const fake = fakeKrogerFetch({ products: RECORDED });

    const message = await messageOf(
      createKrogerService(deps(fake)).pushPlan(db, { planId, confirm: false, modality: 'PICKUP' }),
    );
    expect(message).toContain('link_kroger_account');
    expect(fake.cartRequests()).toHaveLength(0);
  });
});

describe('setStore and store resolution', () => {
  let db: Db;

  beforeEach(() => {
    db = testDb();
  });

  it('persists the store name, chain and modality from the locations response', async () => {
    const fake = fakeKrogerFetch();
    const service = createKrogerService(deps(fake));

    const settings = await service.setStore(db, { locationId: '70600131' });

    expect(settings).toMatchObject({
      locationId: '70600131',
      chain: 'SMITHS',
      modality: 'PICKUP',
    });
    expect(settings.storeName).toMatch(/Harrison/i);
    expect(fake.locationRequests().some((r) => r.url.pathname === '/v1/locations/70600131')).toBe(
      true,
    );

    const stored = db.$client.prepare('SELECT * FROM kroger_settings WHERE id = 1').get() as Record<
      string,
      unknown
    >;
    expect(stored.location_id).toBe('70600131');
  });

  it('overwrites the single settings row on a second set_store', async () => {
    const fake = fakeKrogerFetch();
    const service = createKrogerService(deps(fake));
    await service.setStore(db, { locationId: '70600131' });
    await service.setStore(db, { locationId: SMITHS });

    const rows = db.$client.prepare('SELECT * FROM kroger_settings').all() as Array<
      Record<string, unknown>
    >;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.location_id).toBe(SMITHS);
  });

  it('rejects an unknown locationId with a readable instruction', async () => {
    const fake = fakeKrogerFetch();
    const service = createKrogerService(deps(fake));

    const message = await messageOf(service.setStore(db, { locationId: '00000000' }));
    expect(message).toMatch(/search_stores/);
    expect(db.$client.prepare('SELECT * FROM kroger_settings').get()).toBeUndefined();
  });

  it('prices from the settings row and falls back to KROGER_LOCATION_ID', async () => {
    const planId = planWithExtras(db);
    const fake = fakeKrogerFetch({ products: RECORDED });
    const service = createKrogerService(deps(fake));
    await service.setStore(db, { locationId: '70600131' });

    const fromSettings = await service.pricePlan(db, planId);
    expect(fromSettings.store.locationId).toBe('70600131');

    const envOnly = createKrogerService(deps(fake, { KROGER_LOCATION_ID: SMITHS }));
    db.$client.exec('DELETE FROM kroger_settings');
    expect((await envOnly.pricePlan(db, planId)).store.locationId).toBe(SMITHS);
  });

  it('fails pricePlan naming search_stores and set_store when neither store exists', async () => {
    const planId = planWithExtras(db);
    const fake = fakeKrogerFetch({ products: RECORDED });

    const message = await messageOf(
      createKrogerService(deps(fake, { KROGER_LOCATION_ID: undefined })).pricePlan(db, planId),
    );

    expect(message).toContain('search_stores');
    expect(message).toContain('set_store');
    expect(message).not.toMatch(/\n\s+at /);
  });
});

describe('status and unlink', () => {
  let db: Db;

  beforeEach(() => {
    db = testDb();
  });

  it('reports the linked account and settings store, never the tokens', async () => {
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch();
    const service = createKrogerService(deps(fake));
    await service.setStore(db, { locationId: SMITHS });

    const status = service.status(db);
    const serialized = JSON.stringify(status);

    expect(status.linked).toBe(true);
    expect(status.expiresAt).toBe(NOW + 30 * 60 * 1000);
    expect(status.store?.locationId).toBe(SMITHS);
    expect(serialized).not.toContain('synthetic-stored-access');
    expect(serialized).not.toContain('synthetic-stored-refresh');
  });

  it('unlink deletes the account so the next push refuses', async () => {
    const planId = planWithExtras(db);
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });
    const service = createKrogerService(deps(fake));

    service.unlink(db);
    expect(service.status(db).linked).toBe(false);
    expect(db.$client.prepare('SELECT * FROM kroger_account').get()).toBeUndefined();

    const message = await messageOf(
      service.pushPlan(db, { planId, confirm: true, modality: 'PICKUP' }),
    );
    expect(message).toContain('link_kroger_account');
    expect(fake.cartRequests()).toHaveLength(0);
  });

  it('always asks the store to allow substitutions on every cart item', async () => {
    const planId = planWithExtras(db);
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });

    await createKrogerService(deps(fake)).pushPlan(db, {
      planId,
      confirm: true,
      modality: 'PICKUP',
    });

    const items = cartBody(fake);
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => item.allowSubstitutes === true)).toBe(true);
  });
});

describe('pushChoices (additions for needs-pick lines, spec §12 additions path)', () => {
  // needs-pick lines carry priced choices; the pick API records a human choice
  // so the additions can ride one cart/add with the same safeguards as pushPlan:
  // preview-first, one write, per-UPC ledger guard (the plan-level guard would
  // refuse additions to an already-pushed plan).
  let db: Db;

  beforeEach(() => {
    db = testDb();
  });

  function unparsableNeed(): unknown {
    return unparsableSizeResponse();
  }

  async function planWithNeedsPick(): Promise<{ planId: number; upc: string }> {
    const pushed = pushMealPlan(db, {
      meals: [
        {
          mealType: 'dinner',
          recipe: recipe('Supper', [
            { name: 'ground beef', quantity: 1.5, unit: 'lb', section: 'meat-seafood' },
            { name: 'nori', quantity: 2, unit: 'ct', section: 'other' },
          ]),
        },
      ],
    });
    await createKrogerService(
      deps(
        fakeKrogerFetch({
          productsRawByTerm: { nori: unparsableNeed(), 'ground beef': { data: [] } },
        }),
      ),
    ).pricePlan(db, pushed.planId);
    const matches = createKrogerService(deps(fakeKrogerFetch({ products: RECORDED }))).matches(
      db,
      pushed.planId,
    );
    const nori = matches.find((m) => m.name === 'nori');
    if (nori === undefined || nori.choices[0] === undefined)
      throw new Error('no needs-pick choices');
    return { planId: pushed.planId, upc: nori.choices[0].upc };
  }

  it('previews without confirm and performs zero HTTP writes', async () => {
    const { planId, upc } = await planWithNeedsPick();
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });

    const preview = await createKrogerService(deps(fake)).pushChoices(db, {
      planId,
      confirm: false,
      picks: [{ name: 'nori', upc, quantity: 2 }],
    });

    expect(fake.cartRequests()).toHaveLength(0);
    expect(preview.confirmRequired).toBe(true);
    expect(preview.planned.map((line) => line.upc)).toEqual([upc]);
    expect(preview.pushed).toEqual([]);
  });

  it('refuses a pick whose upc is not one of the line choices', async () => {
    const { planId } = await planWithNeedsPick();
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });

    const message = await messageOf(
      createKrogerService(deps(fake)).pushChoices(db, {
        planId,
        confirm: true,
        picks: [{ name: 'nori', upc: '0000000099999', quantity: 1 }],
      }),
    );

    expect(message).toContain('nori');
    expect(fake.cartRequests()).toHaveLength(0);
  });

  it('refuses a pick whose upc the plan already pushed (per-UPC ledger guard)', async () => {
    const { planId, upc } = await planWithNeedsPick();
    seedLinkedAccount(db, krogerEnv(), NOW);
    const service = createKrogerService(deps(fakeKrogerFetch({ products: RECORDED })));

    await service.pushChoices(db, {
      planId,
      confirm: true,
      picks: [{ name: 'nori', upc, quantity: 2 }],
    });
    const message = await messageOf(
      service.pushChoices(db, {
        planId,
        confirm: true,
        picks: [{ name: 'nori', upc, quantity: 2 }],
      }),
    );

    expect(message).toContain('already pushed');
  });

  it('adds to an already-pushed plan: one cart write with substitutions, ledger rows per UPC', async () => {
    const { planId, upc } = await planWithNeedsPick();
    seedLinkedAccount(db, krogerEnv(), NOW);
    // pushPlan re-prices; both pushes must see the same responses so the
    // stored choices survive the whole-plan push.
    const fake = fakeKrogerFetch({
      products: RECORDED,
      productsRawByTerm: {
        nori: unparsableNeed(),
        'ground beef': productsPayload('products-ground-beef.json'),
      },
    });
    const service = createKrogerService(deps(fake));

    // the whole-plan push lands first (matched lines only)
    await service.pushPlan(db, { planId, confirm: true, modality: 'PICKUP' });
    const writesAfterPlan = fake.cartRequests().length;

    const result = await service.pushChoices(db, {
      planId,
      confirm: true,
      picks: [{ name: 'nori', upc, quantity: 2 }],
    });

    expect(fake.cartRequests()).toHaveLength(writesAfterPlan + 1);
    const items = cartBody(fake, fake.cartRequests().length - 1);
    expect(items.find((item) => item.upc === upc)?.quantity).toBe(2);
    expect(items.find((item) => item.upc === upc)?.allowSubstitutes).toBe(true);
    expect(result.pushed.map((line) => line.upc)).toEqual([upc]);
    expect(result.failed).toEqual([]);

    const rows = db.$client
      .prepare('SELECT upc, quantity, plan_id FROM kroger_cart_pushes ORDER BY id')
      .all() as Array<Record<string, unknown>>;
    expect(rows.map((row) => row.upc)).toContain(upc);
    expect(rows.every((row) => row.plan_id === planId)).toBe(true);
  });
});
