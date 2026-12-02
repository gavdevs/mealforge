// Specs: docs/kroger-integration-spec.md §9 (retention) and §12.8/§12.9 — the
// two plan-scoped tables hold the only Kroger data on disk, are deleted when a
// plan completes, and are swept after seven days.
import { beforeEach, describe, expect, it } from 'vitest';

import { createDb, type Db, migrateDb } from '../../db/client';
import { completePlan, pushMealPlan } from '../plans/service';
import { krogerEnv, seedLinkedAccount } from './__fixtures__/account';
import { type FakeKroger, fakeKrogerFetch } from './__fixtures__/fakeFetch';
import { createKrogerService, type KrogerDeps, sweepMatchRetention } from './service';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

const RECORDED: Record<string, string> = {
  cilantro: 'products-cilantro.json',
  'whole milk': 'products-milk.json',
};

function testDb(): Db {
  const db = createDb(':memory:');
  migrateDb(db, new URL('../../db/migrations', import.meta.url).pathname);
  return db;
}

function deps(fake: FakeKroger): KrogerDeps {
  return { env: krogerEnv(), fetch: fake.fetch, now: () => NOW };
}

function planWithCilantro(db: Db): number {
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
          ingredients: [
            { name: 'cilantro', quantity: null, unit: null, section: 'produce' },
            { name: 'whole milk', quantity: 1, unit: 'gal', section: 'dairy-eggs' },
          ],
        },
      },
    ],
  }).planId;
}

describe('retention', () => {
  let db: Db;

  beforeEach(() => {
    db = testDb();
  });

  it('stores matches only on the plan-scoped table', async () => {
    const planId = planWithCilantro(db);
    const fake = fakeKrogerFetch({ products: RECORDED });
    await createKrogerService(deps(fake)).pricePlan(db, planId);

    const count = (table: string): number =>
      (db.$client.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
    expect(count('kroger_line_matches')).toBe(2);
    expect(count('kroger_cart_pushes')).toBe(0);
    // §12.9: no module writes product data to disk but the plan-scoped tables
    const tables = db.$client
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'kroger_%'")
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name).sort()).toEqual([
      'kroger_account',
      'kroger_cart_pushes',
      'kroger_line_matches',
      'kroger_settings',
    ]);
  });

  it('deletes the plan matches and push ledger when the plan completes', async () => {
    const planId = planWithCilantro(db);
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });
    const service = createKrogerService(deps(fake));

    await service.pricePlan(db, planId);
    await service.pushPlan(db, { planId, confirm: true, modality: 'PICKUP' });
    const count = (table: string): number =>
      (db.$client.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
    expect(count('kroger_line_matches')).toBe(2);
    expect(count('kroger_cart_pushes')).toBeGreaterThan(0);

    completePlan(db, planId);

    expect(count('kroger_line_matches')).toBe(0);
    expect(count('kroger_cart_pushes')).toBe(0);
  });

  it('sweeps match and ledger rows older than seven days on startup', async () => {
    const oldPlan = planWithCilantro(db);
    const freshPlan = pushMealPlan(db, {
      meals: [
        {
          mealType: 'lunch',
          recipe: {
            title: 'Dip',
            description: '',
            servings: 2,
            prepMinutes: 2,
            cookMinutes: 0,
            tags: [],
            mealTypes: [],
            stepsMarkdown: '1. Mix.',
            ingredients: [{ name: 'cilantro', quantity: null, unit: null, section: 'produce' }],
          },
        },
      ],
    }).planId;
    seedLinkedAccount(db, krogerEnv(), NOW);
    const fake = fakeKrogerFetch({ products: RECORDED });
    const service = createKrogerService(deps(fake));
    await service.pricePlan(db, oldPlan);
    await service.pricePlan(db, freshPlan);
    await service.pushPlan(db, { planId: freshPlan, confirm: true, modality: 'PICKUP' });

    // age the old plan's rows past the window, leave the fresh ones
    db.$client
      .prepare('UPDATE kroger_line_matches SET matched_at = ? WHERE plan_id = ?')
      .run(NOW - 8 * DAY, oldPlan);
    db.$client
      .prepare('UPDATE kroger_cart_pushes SET pushed_at = ? WHERE plan_id = ?')
      .run(NOW - 8 * DAY, freshPlan);

    sweepMatchRetention(db, NOW);

    const remainingMatches = db.$client
      .prepare('SELECT plan_id FROM kroger_line_matches')
      .all() as Array<{ plan_id: number }>;
    expect(remainingMatches.every((row) => row.plan_id === freshPlan)).toBe(true);
    expect(
      (db.$client.prepare('SELECT COUNT(*) AS c FROM kroger_cart_pushes').get() as { c: number }).c,
    ).toBe(0);
  });

  it('deletes orphan rows whose plan no longer exists', () => {
    // A restored/copied SQLite file can carry rows whose plan is gone; with FK
    // enforcement on, that state is unreachable, so disable it for the insert.
    db.$client.pragma('foreign_keys = OFF');
    db.$client.exec(`
      INSERT INTO kroger_line_matches (plan_id, confidence, matched_at)
        VALUES (999, 'unmatched', ${NOW});
    `);
    db.$client.pragma('foreign_keys = ON');
    sweepMatchRetention(db, NOW);
    expect(
      (db.$client.prepare('SELECT COUNT(*) AS c FROM kroger_line_matches').get() as { c: number })
        .c,
    ).toBe(0);
  });
});
