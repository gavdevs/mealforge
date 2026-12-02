import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createDb, migrateDb } from './client';

const MIGRATIONS = new URL('./migrations', import.meta.url).pathname;

/**
 * Regression test for the v2.0.0 upgrade wiping meals and grocery items.
 *
 * The migrator runs each migration inside a transaction, where the
 * `PRAGMA foreign_keys=OFF` emitted into the migration SQL is a no-op — so
 * 0001's meal_plans rebuild (DROP TABLE) cascade-deleted every meal and
 * grocery item on databases where enforcement was on. This walks real
 * old-model data through the REAL migrator (not hand-split SQL) exactly like
 * the app boot does, and asserts the household's data survives.
 */
describe('0004 kroger tables', () => {
  it('creates the four §4 tables on a database that predates them', () => {
    const db = createDb(':memory:');
    migrateDb(db, MIGRATIONS);

    const columns = (table: string): string[] =>
      (
        db.$client.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{
          name: string;
        }>
      ).map((row) => row.name);

    expect(columns('kroger_account').sort()).toEqual([
      'access_token',
      'expires_at',
      'id',
      'key_version',
      'linked_at',
      'refresh_token',
      'scope',
      'updated_at',
    ]);
    expect(columns('kroger_settings').sort()).toEqual([
      'chain',
      'id',
      'location_id',
      'modality',
      'store_name',
      'updated_at',
    ]);
    expect(columns('kroger_line_matches')).toContain('plan_id');
    expect(columns('kroger_cart_pushes').sort()).toEqual([
      'id',
      'modality',
      'plan_id',
      'price_at_push',
      'product_name',
      'pushed_at',
      'quantity',
      'upc',
    ]);

    // single-row tables: a second insert at id = 1 is refused
    db.$client.exec(`
      INSERT INTO kroger_settings (id, location_id, chain, store_name, updated_at)
        VALUES (1, '70600279', 'SMITHS', 'North Ogden', 0);
    `);
    expect(() =>
      db.$client.exec(`
        INSERT INTO kroger_settings (id, location_id, chain, store_name, updated_at)
          VALUES (1, '70600131', 'SMITHS', 'Harrison', 0);
      `),
    ).toThrow();

    // plan-scoped rows cascade away with the plan
    db.$client.exec(`
      INSERT INTO meal_plans (id, status, created_at, updated_at)
        VALUES (7, 'upcoming', 0, 0);
      INSERT INTO kroger_cart_pushes (plan_id, upc, quantity, product_name, modality, pushed_at)
        VALUES (7, '0001111040138', 1, 'Milk', 'PICKUP', 0);
    `);
    db.$client.exec('DELETE FROM meal_plans WHERE id = 7');
    expect(
      (db.$client.prepare('SELECT COUNT(*) AS c FROM kroger_cart_pushes').get() as { c: number }).c,
    ).toBe(0);
  });
});

describe('migrations on existing data', () => {
  let tmp: string;

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('0001 preserves meals and grocery items while converting weeks to plans', () => {
    // Stage 1: a migrations folder containing only 0000, so the migrator
    // records it and later applies 0001 as a pending upgrade.
    tmp = mkdtempSync(join(tmpdir(), 'mealforge-mig-'));
    mkdirSync(join(tmp, 'meta'), { recursive: true });
    cpSync(join(MIGRATIONS, '0000_young_glorian.sql'), join(tmp, '0000_young_glorian.sql'));
    cpSync(join(MIGRATIONS, 'meta/0000_snapshot.json'), join(tmp, 'meta/0000_snapshot.json'));
    const journal = JSON.parse(readFileSync(join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as {
      entries: unknown[];
    };
    writeFileSync(
      join(tmp, 'meta/_journal.json'),
      JSON.stringify({ ...journal, entries: [journal.entries[0]] }),
    );

    const db = createDb(':memory:');
    migrateDb(db, tmp);

    db.$client.exec(`
      INSERT INTO recipes (id, title, steps_markdown, created_at, updated_at)
        VALUES (1, 'Roast Chicken', '1. Roast.', 1751000000000, 1751000000000);
      INSERT INTO recipe_ingredients (recipe_id, name, quantity, unit, section)
        VALUES (1, 'whole chicken', 4, 'lb', 'meat-seafood');
      INSERT INTO meal_plans (id, week_start, status, created_at, updated_at)
        VALUES (1, '2026-07-06', 'active', 1751600000000, 1751600000000);
      INSERT INTO meals (plan_id, recipe_id, day_of_week, meal_type) VALUES (1, 1, 0, 'dinner');
      INSERT INTO grocery_items (plan_id, name, normalized_key, checked)
        VALUES (1, 'whole chicken', 'whole chicken|g', 1);
    `);

    // Stage 2: the boot path — full migrations folder, 0001 pending.
    migrateDb(db, MIGRATIONS);

    const count = (table: string): number =>
      (db.$client.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
    expect(count('meal_plans')).toBe(1);
    expect(count('meals')).toBe(1);
    expect(count('grocery_items')).toBe(1);

    const plan = db.$client.prepare('SELECT name, status FROM meal_plans').get() as {
      name: string;
      status: string;
    };
    expect(plan.name).toBe('Week of 2026-07-06');

    const item = db.$client.prepare('SELECT checked FROM grocery_items').get() as {
      checked: number;
    };
    expect(item.checked).toBe(1);

    // foreign keys are re-enabled after migrating
    expect(db.$client.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('0003 adds nullable quantity/unit without backfilling from quantity_text', () => {
    // A database that stopped at 0002 — an existing household upgrading.
    tmp = mkdtempSync(join(tmpdir(), 'mealforge-mig-'));
    mkdirSync(join(tmp, 'meta'), { recursive: true });
    const journal = JSON.parse(readFileSync(join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as {
      entries: Array<{ tag: string }>;
    };
    const applied = journal.entries.slice(0, 3);
    for (const entry of applied) {
      cpSync(join(MIGRATIONS, `${entry.tag}.sql`), join(tmp, `${entry.tag}.sql`));
      const [prefix] = entry.tag.split('_');
      cpSync(
        join(MIGRATIONS, `meta/${prefix}_snapshot.json`),
        join(tmp, `meta/${prefix}_snapshot.json`),
      );
    }
    writeFileSync(
      join(tmp, 'meta/_journal.json'),
      JSON.stringify({ ...journal, entries: applied }),
    );

    const db = createDb(':memory:');
    migrateDb(db, tmp);
    db.$client.exec(`
      INSERT INTO recipes (id, title, steps_markdown, created_at, updated_at)
        VALUES (1, 'Chili', '1. Simmer.', 1751000000000, 1751000000000);
      INSERT INTO meal_plans (id, status, created_at, updated_at)
        VALUES (1, 'active', 1751600000000, 1751600000000);
      INSERT INTO grocery_items (plan_id, name, normalized_key, quantity_text, checked)
        VALUES (1, 'flour', 'flour|ml', '2 ¼ cups', 1);
    `);

    // The boot path: 0003 is pending.
    migrateDb(db, MIGRATIONS);

    const row = db.$client
      .prepare('SELECT name, quantity, unit, quantity_text, checked FROM grocery_items')
      .get() as {
      name: string;
      quantity: number | null;
      unit: string | null;
      quantity_text: string;
      checked: number;
    };
    expect(row.name).toBe('flour');
    expect(row.quantity_text).toBe('2 ¼ cups');
    expect(row.checked).toBe(1);
    // never reverse-parsed out of the display string
    expect(row.quantity).toBeNull();
    expect(row.unit).toBeNull();
  });
});
