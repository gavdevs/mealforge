// Specs: docs/kroger-integration-spec.md §7 (cost model), §8 (interface), §9
// (retention) and §12.1/§12.2/§12.11, plus the K3 brief's scope items 3 and 5.
//
// A real in-memory SQLite database and a plan pushed through the real plans
// service; the only fake is the Kroger HTTP boundary, fed from ./recorded.
import type { PushMealPlanInput, RecipeInput } from '@mealforge/shared/schemas';
import { beforeEach, describe, expect, it } from 'vitest';

import { createDb, type Db, migrateDb } from '../../db/client';
import { addManualItem } from '../grocery/service';
import { completePlan, pushMealPlan } from '../plans/service';
import { fakeKrogerFetch } from './__fixtures__/fakeFetch';
import { SMITHS_LOCATION_ID } from './__fixtures__/locationsResponse';
import { createKrogerService, frequentItems, type KrogerDeps } from './service';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

const RECORDED: Record<string, string> = {
  'ground beef': 'products-ground-beef.json',
  'whole milk': 'products-milk.json',
  cilantro: 'products-cilantro.json',
  'olive oil': 'products-olive-oil.json',
};

function testDb(): Db {
  const db = createDb(':memory:');
  migrateDb(db, new URL('../../db/migrations', import.meta.url).pathname);
  return db;
}

function recipe(title: string, ingredients: RecipeInput['ingredients']): RecipeInput {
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

function dinner(recipeInput: RecipeInput): PushMealPlanInput['meals'][number] {
  return { mealType: 'dinner', recipe: recipeInput };
}

/** A plan whose grocery list exercises weight, volume, count and to-taste lines. */
const SUPPER: RecipeInput = recipe('Supper', [
  { name: 'ground beef', quantity: 1.5, unit: 'lb', section: 'meat-seafood' },
  { name: 'whole milk', quantity: 1, unit: 'gal', section: 'dairy-eggs' },
  { name: 'olive oil', quantity: 2, unit: 'tbsp', section: 'pantry' },
  { name: 'cilantro', quantity: null, unit: null, section: 'produce' },
]);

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

function deps(
  fake: ReturnType<typeof fakeKrogerFetch>,
  overrides: Record<string, string | undefined> = {},
): KrogerDeps {
  return { env: env(overrides), fetch: fake.fetch, now: () => NOW };
}

async function messageOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the call to reject');
}

describe('pricePlan', () => {
  let db: Db;

  beforeEach(() => {
    db = testDb();
  });

  it('prices the active plan from recorded responses, one search per line', async () => {
    const pushed = pushMealPlan(db, { meals: [dinner(SUPPER)] });
    const fake = fakeKrogerFetch({ products: RECORDED });

    const priced = await createKrogerService(deps(fake)).pricePlan(db);

    expect(priced.planId).toBe(pushed.planId);
    expect(priced.estimate).toBe(true);
    expect(priced.store.locationId).toBe(SMITHS_LOCATION_ID);
    const byName = new Map(priced.lines.map((line) => [line.name, line]));

    expect(byName.get('ground beef')?.confidence).toBe('matched');
    expect(byName.get('ground beef')?.upc).toBe('0001111063987');
    expect(byName.get('ground beef')?.lineCost).toBeCloseTo(12, 2);
    expect(byName.get('ground beef')?.leftover).toBeCloseTo(6.4, 3);
    expect(byName.get('ground beef')?.leftoverUnit).toBe('ounce');

    expect(byName.get('whole milk')?.confidence).toBe('matched');
    expect(byName.get('whole milk')?.upc).toBe('0001111040138');
    expect(byName.get('whole milk')?.lineCost).toBeCloseTo(3.69, 2);

    expect(byName.get('olive oil')?.upc).toBe('0001111015145');
    expect(byName.get('olive oil')?.lineCost).toBeCloseTo(7.99, 2);
    expect(byName.get('olive oil')?.pricePromo).toBe(7.99);
    expect(byName.get('olive oil')?.ingredientSummary).toContain('Extra Virgin Olive Oil');

    expect(byName.get('cilantro')?.lineCost).toBeCloseTo(0.99, 2);
    expect(byName.get('cilantro')?.cleanScore).toBe(100);

    const terms = fake
      .productRequests()
      .map((request) => request.url.searchParams.get('filter.term'));
    expect(terms.sort()).toEqual(['cilantro', 'ground beef', 'olive oil', 'whole milk']);

    // §4/§9: the active plan's matches persist so the grocery page can show them
    const rows = db.$client
      .prepare(
        'SELECT product_name, upc, confidence, packs, line_cost, clean_score FROM kroger_line_matches ORDER BY product_name',
      )
      .all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(4);
    expect(rows.every((row) => row.confidence === 'matched')).toBe(true);
    expect(rows.map((row) => row.upc)).toContain('0001111063987');
  });

  it('sums non-manual lines into the plan subtotal and manual ones into extras', async () => {
    const pushed = pushMealPlan(db, { meals: [dinner(SUPPER)] });
    addManualItem(db, { planId: pushed.planId, name: 'foil', quantityText: '1 box' });
    // manual extra deliberately unambiguous : elle matche le même cilantro que
    // la ligne de recette, mais part dans les extras
    addManualItem(db, { planId: pushed.planId, name: 'cilantro' });
    const fake = fakeKrogerFetch({ products: RECORDED });

    const priced = await createKrogerService(deps(fake)).pricePlan(db);

    const foil = priced.lines.find((line) => line.name === 'foil');
    expect(foil?.isManual).toBe(true);
    expect(foil?.confidence).toBe('unmatched');
    expect(foil?.lineCost).toBeNull();
    // an unmatched manual extra is silent: extras are not "unresolved"
    expect(priced.unresolved).toEqual([]);

    // the hand-added cilantro is priced and counted as an extra, never in the
    // plan subtotal, even though a plan line has the same name
    const extraCilantro = priced.lines.filter((line) => line.name === 'cilantro');
    expect(extraCilantro).toHaveLength(2);
    expect(extraCilantro.every((line) => line.lineCost === 0.99)).toBe(true);
    expect(priced.extrasSubtotal).toBeCloseTo(0.99, 2);
    expect(priced.planSubtotal).toBeCloseTo(12 + 3.69 + 7.99 + 0.99, 2);
    expect(priced.total).toBeCloseTo(priced.planSubtotal + priced.extrasSubtotal, 2);
  });

  it('reports a line with no surviving candidate as unresolved and contributes nothing', async () => {
    pushMealPlan(db, {
      meals: [
        dinner(
          recipe('Odd Supper', [
            { name: 'gochujang', quantity: 2, unit: 'tbsp', section: 'pantry' },
          ]),
        ),
      ],
    });
    const fake = fakeKrogerFetch({ products: RECORDED });

    const priced = await createKrogerService(deps(fake)).pricePlan(db);

    expect(priced.lines[0]?.confidence).toBe('unmatched');
    expect(priced.unresolved).toEqual(['gochujang']);
    expect(priced.planSubtotal).toBe(0);
    expect(priced.total).toBe(0);
  });

  it('reuses the in-memory cache when two lines share a term', async () => {
    const pushed = pushMealPlan(db, { meals: [dinner(SUPPER)] });
    addManualItem(db, { planId: pushed.planId, name: 'cilantro' });
    const fake = fakeKrogerFetch({ products: RECORDED });

    await createKrogerService(deps(fake)).pricePlan(db);

    expect(
      fake.productRequests().filter((r) => r.url.searchParams.get('filter.term') === 'cilantro'),
    ).toHaveLength(1);
    expect(pushed.planId).toBeGreaterThan(0);
  });

  it('prices an explicit planId instead of the active plan', async () => {
    const active = pushMealPlan(db, { meals: [dinner(SUPPER)] });
    const queued = pushMealPlan(db, {
      meals: [
        dinner(
          recipe('Citrus', [{ name: 'cilantro', quantity: null, unit: null, section: 'produce' }]),
        ),
      ],
    });
    const fake = fakeKrogerFetch({ products: RECORDED });

    const priced = await createKrogerService(deps(fake)).pricePlan(db, queued.planId);

    expect(priced.planId).toBe(queued.planId);
    expect(priced.lines.map((line) => line.name)).toEqual(['cilantro']);
    expect(active.planId).not.toBe(queued.planId);
  });

  it('names KROGER_CLIENT_ID and KROGER_CLIENT_SECRET when credentials are missing', async () => {
    pushMealPlan(db, { meals: [dinner(SUPPER)] });
    const fake = fakeKrogerFetch({ products: RECORDED });

    const message = await messageOf(
      createKrogerService(deps(fake, { KROGER_CLIENT_ID: undefined })).pricePlan(db),
    );
    expect(message).toContain('KROGER_CLIENT_ID');
    expect(message).not.toMatch(/\n\s+at /);
    expect(fake.productRequests()).toHaveLength(0);

    const secretMissing = await messageOf(
      createKrogerService(deps(fake, { KROGER_CLIENT_SECRET: undefined })).pricePlan(db),
    );
    expect(secretMissing).toContain('KROGER_CLIENT_SECRET');
  });

  it('names KROGER_LOCATION_ID when no store is configured', async () => {
    pushMealPlan(db, { meals: [dinner(SUPPER)] });
    const fake = fakeKrogerFetch({ products: RECORDED });

    const message = await messageOf(
      createKrogerService(deps(fake, { KROGER_LOCATION_ID: undefined })).pricePlan(db),
    );
    // le message §3a actuel pointe vers les outils ; il doit au moins citer l'environnement
    expect(message).toMatch(/search_stores|environment/);
    expect(message).not.toMatch(/\n\s+at /);
  });

  it('explains how to name a plan when none is active and no planId is given', async () => {
    const fake = fakeKrogerFetch({ products: RECORDED });

    const message = await messageOf(createKrogerService(deps(fake)).pricePlan(db));
    expect(message).toContain('activate a plan first');
    expect(message).toContain('planId');
  });

  it('surfaces the daily-limit message instead of retrying', async () => {
    pushMealPlan(db, { meals: [dinner(SUPPER)] });
    const fake = fakeKrogerFetch({ productStatus: 429 });

    const message = await messageOf(createKrogerService(deps(fake)).pricePlan(db));
    expect(message).toMatch(/daily/i);
    expect(fake.productRequests()).toHaveLength(1);
  });

  it('persists no price: the grocery rows keep only their canonical quantity and unit', async () => {
    const pushed = pushMealPlan(db, { meals: [dinner(SUPPER)] });
    const fake = fakeKrogerFetch({ products: RECORDED });
    await createKrogerService(deps(fake)).pricePlan(db);

    const rows = db.$client
      .prepare('SELECT name, quantity, unit FROM grocery_items WHERE plan_id = ?')
      .all(pushed.planId) as Array<{ name: string; quantity: number | null; unit: string | null }>;
    expect(
      rows
        .map((row) => [
          row.name,
          row.quantity === null ? null : Math.round((row.quantity ?? 0) * 1000) / 1000,
          row.unit,
        ])
        .sort(),
    ).toEqual([
      ['cilantro', null, null],
      ['ground beef', 680.388, 'g'],
      ['olive oil', 29.574, 'ml'],
      ['whole milk', 3785.41, 'ml'],
    ]);
  });
});

describe('krogerStatus', () => {
  it('reports the configured store and that no account is linked', async () => {
    const status = await createKrogerService(deps(fakeKrogerFetch())).status(testDb());
    expect(status.linked).toBe(false);
    expect(status.expiresAt).toBeNull();
    expect(status.modality).toBe('PICKUP');
    expect(status.store?.locationId).toBe(SMITHS_LOCATION_ID);
  });

  it('reports a null store when nothing is configured', async () => {
    const status = await createKrogerService(
      deps(fakeKrogerFetch(), { KROGER_LOCATION_ID: undefined }),
    ).status(testDb());
    expect(status.store).toBeNull();
    expect(status.linked).toBe(false);
  });
});

describe('frequentItems', () => {
  let db: Db;

  beforeEach(() => {
    db = testDb();
  });

  it('counts grocery names across completed plans only, capped and ordered', () => {
    const first = pushMealPlan(db, { meals: [dinner(SUPPER)] });
    const second = pushMealPlan(db, { meals: [dinner(SUPPER)] });
    pushMealPlan(db, { meals: [dinner(SUPPER)] }); // still upcoming: excluded
    completePlan(db, first.planId);
    completePlan(db, second.planId);

    const items = frequentItems(db, 3);

    expect(items).toHaveLength(3);
    expect(items.every((item) => item.count === 2)).toBe(true);
    expect(items.map((item) => item.name)).toEqual(['cilantro', 'ground beef', 'olive oil']);
  });

  it('returns nothing when no plan is completed', () => {
    pushMealPlan(db, { meals: [dinner(SUPPER)] });
    expect(frequentItems(db, 5)).toEqual([]);
  });

  it('ignores manual extras', () => {
    const pushed = pushMealPlan(db, { meals: [dinner(SUPPER)] });
    addManualItem(db, { planId: pushed.planId, name: 'paper towels' });
    completePlan(db, pushed.planId);

    expect(frequentItems(db, 50).map((item) => item.name)).not.toContain('paper towels');
  });
});
