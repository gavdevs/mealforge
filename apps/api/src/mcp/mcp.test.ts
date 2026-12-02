import type { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app';
import { createDb, type Db, migrateDb } from '../db/client';
import { krogerEnv, seedLinkedAccount } from '../features/kroger/__fixtures__/account';
import { fakeKrogerFetch } from '../features/kroger/__fixtures__/fakeFetch';

const MCP_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': '2025-06-18',
};

let requestId = 0;

async function rpc(app: Hono, method: string, params?: unknown): Promise<unknown> {
  requestId += 1;
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: MCP_HEADERS,
    body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  // streamable-http responses may arrive as SSE or plain JSON
  const dataLine = text
    .split('\n')
    .find((line) => line.startsWith('data:'))
    ?.slice(5)
    .trim();
  const jsonLine = dataLine ?? text;
  const parsed = JSON.parse(jsonLine) as { result?: unknown; error?: { message: string } };
  if (parsed.error) throw new Error(parsed.error.message);
  return parsed.result;
}

function samplePlan(name?: string): unknown {
  return {
    ...(name !== undefined ? { name } : {}),
    meals: [
      {
        mealType: 'dinner',
        recipe: {
          title: 'Cast Iron Roast Chicken',
          description: 'Whole chicken over root vegetables.',
          servings: 4,
          prepMinutes: 15,
          cookMinutes: 75,
          tags: ['sunday', 'whole-foods'],
          stepsMarkdown: '1. Preheat to 425°F.\n2. Roast 75 minutes.\n3. Rest and carve.',
          ingredients: [
            { name: 'whole chicken', quantity: 4, unit: 'lb', section: 'meat-seafood' },
            { name: 'carrots', quantity: 4, unit: null, section: 'produce' },
            { name: 'salt', quantity: null, unit: null, section: 'spices' },
          ],
        },
      },
      {
        mealType: 'breakfast',
        recipe: {
          title: 'Zucchini Frittata',
          description: 'Eggs for a slow morning.',
          servings: 4,
          prepMinutes: 10,
          cookMinutes: 20,
          tags: ['eggs', 'quick'],
          stepsMarkdown: '1. Whisk eggs.\n2. Bake in the skillet.',
          ingredients: [
            { name: 'eggs', quantity: 8, unit: null, section: 'dairy-eggs' },
            { name: 'zucchini', quantity: 2, unit: null, section: 'produce' },
            { name: 'salt', quantity: null, unit: null, section: 'spices' },
          ],
        },
      },
    ],
  };
}

interface ToolCallResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

async function callTool(app: Hono, name: string, args: unknown): Promise<ToolCallResult> {
  return (await rpc(app, 'tools/call', { name, arguments: args })) as ToolCallResult;
}

function payloadOf<T>(result: ToolCallResult): T {
  return JSON.parse(result.content[0]?.text ?? 'null') as T;
}

interface PlanPayload {
  planId: number;
  name: string | null;
  displayName: string;
  status: string;
  created: boolean;
  meals: Array<{ mealType: string; title: string; recipeId: number }>;
  groceryItemCount: number;
  appUrl: string;
}

describe('MCP endpoint', () => {
  let db: Db;
  let app: Hono;

  beforeEach(async () => {
    db = createDb(':memory:');
    migrateDb(db, new URL('../db/migrations', import.meta.url).pathname);
    app = buildApp(db);
    await rpc(app, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'vitest', version: '0.0.0' },
    });
  });

  it('lists the eighteen mealforge tools including the kroger read + push tools', async () => {
    const result = (await rpc(app, 'tools/list')) as {
      tools: Array<{ name: string; description: string }>;
    };
    expect(result.tools.map((t) => t.name).sort()).toEqual([
      'activate_meal_plan',
      'complete_meal_plan',
      'create_recipe',
      'frequent_items',
      'get_active_meal_plan',
      'get_meal_plan',
      'get_recipe',
      'kroger_status',
      'link_kroger_account',
      'list_favorites',
      'list_meal_plans',
      'price_meal_plan',
      'push_grocery_cart',
      'push_meal_plan',
      'search_recipes',
      'search_stores',
      'set_store',
      'unlink_kroger_account',
    ]);
    const push = result.tools.find((t) => t.name === 'push_grocery_cart');
    expect(push?.description).toMatch(/confirm/i);
    expect(push?.description).toMatch(/manually/i);
  });

  it('push_meal_plan stores the plan and returns a summary with the app url', async () => {
    const result = await callTool(app, 'push_meal_plan', samplePlan('Test Week'));
    expect(result.isError).toBeFalsy();
    const payload = payloadOf<PlanPayload>(result);
    expect(payload.created).toBe(true);
    // an empty kitchen's first plan goes straight to active
    expect(payload.status).toBe('active');
    expect(payload.displayName).toBe('Test Week');
    expect(payload.meals.map((m) => `${m.mealType}:${m.title}`)).toEqual([
      'dinner:Cast Iron Roast Chicken',
      'breakfast:Zucchini Frittata',
    ]);
    // chicken, carrots, salt (deduped), eggs, zucchini = 5
    expect(payload.groceryItemCount).toBe(5);
    expect(payload.appUrl).toContain('http');
  });

  it('second push lands as upcoming; lifecycle tools promote and complete', async () => {
    const first = payloadOf<PlanPayload>(await callTool(app, 'push_meal_plan', samplePlan()));
    const second = payloadOf<PlanPayload>(
      await callTool(app, 'push_meal_plan', {
        meals: [{ mealType: 'dinner', recipeId: first.meals[0]?.recipeId }],
      }),
    );
    expect(second.status).toBe('upcoming');

    // activating over an active plan fails with a pointer to the blocker
    const blocked = await callTool(app, 'activate_meal_plan', { planId: second.planId });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]?.text).toContain('already active');

    // complete the active plan (no planId = active one), then promote
    const completed = payloadOf<PlanPayload>(await callTool(app, 'complete_meal_plan', {}));
    expect(completed.planId).toBe(first.planId);
    expect(completed.status).toBe('completed');

    const promoted = payloadOf<PlanPayload>(
      await callTool(app, 'activate_meal_plan', { planId: String(second.planId) }),
    );
    expect(promoted.status).toBe('active');

    const active = payloadOf<PlanPayload>(await callTool(app, 'get_active_meal_plan', {}));
    expect(active.planId).toBe(second.planId);
  });

  it('push with planId revises a plan in place', async () => {
    const first = payloadOf<PlanPayload>(
      await callTool(app, 'push_meal_plan', samplePlan('Original')),
    );
    const revised = payloadOf<PlanPayload>(
      await callTool(app, 'push_meal_plan', {
        planId: String(first.planId),
        meals: [{ mealType: 'dinner', recipeId: first.meals[0]?.recipeId }],
      }),
    );
    expect(revised.created).toBe(false);
    expect(revised.planId).toBe(first.planId);
    expect(revised.name).toBe('Original');
    expect(revised.meals).toHaveLength(1);
  });

  it('recall tools see pushed data', async () => {
    await callTool(app, 'push_meal_plan', samplePlan('Recall Week'));

    const listed = await callTool(app, 'list_meal_plans', { limit: 4 });
    const plans = payloadOf<Array<{ planId: number; displayName: string; status: string }>>(listed);
    expect(plans[0]?.displayName).toBe('Recall Week');
    expect(plans[0]?.status).toBe('active');

    const byId = await callTool(app, 'get_meal_plan', { planId: plans[0]?.planId });
    expect(payloadOf<PlanPayload>(byId).displayName).toBe('Recall Week');

    const search = await callTool(app, 'search_recipes', { query: 'frittata' });
    const found = payloadOf<Array<{ id: number }>>(search);
    expect(found).toHaveLength(1);

    const detail = await callTool(app, 'get_recipe', { recipeId: found[0]?.id as number });
    const full = payloadOf<{
      stepsMarkdown: string;
      mealTypes: string[];
      usedInPlans: Array<{ displayName: string }>;
    }>(detail);
    expect(full.stepsMarkdown).toContain('Whisk eggs');
    expect(full.mealTypes).toEqual(['breakfast']);
    expect(full.usedInPlans.map((u) => u.displayName)).toEqual(['Recall Week']);
  });

  it('list_meal_plans filters by status', async () => {
    const first = payloadOf<PlanPayload>(await callTool(app, 'push_meal_plan', samplePlan()));
    await callTool(app, 'push_meal_plan', {
      meals: [{ mealType: 'dinner', recipeId: first.meals[0]?.recipeId }],
    });

    const upcoming = payloadOf<Array<{ status: string }>>(
      await callTool(app, 'list_meal_plans', { status: 'upcoming' }),
    );
    expect(upcoming).toHaveLength(1);
    expect(upcoming[0]?.status).toBe('upcoming');
  });

  it('accepts numbers sent as strings and fraction quantities (small-model wire format)', async () => {
    // regression: MiniMax-M3 sends every number inside the nested recipe as a
    // string, which a strict published schema rejects client-side in LibreChat
    const result = await callTool(app, 'push_meal_plan', {
      meals: [
        {
          mealType: 'Dinner',
          recipe: {
            title: 'Shrimp Scampi',
            description: 'Garlic butter shrimp.',
            servings: '4',
            prepMinutes: '10',
            cookMinutes: '15',
            tags: ['seafood'],
            stepsMarkdown: '1. Cook it.',
            ingredients: [
              { name: 'shrimp', quantity: '1.5', unit: 'lb', section: 'meat-seafood' },
              { name: 'butter', quantity: '1/2', unit: 'cup', section: 'dairy-eggs' },
              { name: 'kosher salt', quantity: null, unit: null, section: 'spices' },
            ],
          },
        },
      ],
    });
    expect(result.isError).toBeFalsy();
    const payload = payloadOf<PlanPayload>(result);
    expect(payload.meals[0]?.title).toBe('Shrimp Scampi');
    // wrong-case meal types are canonicalized
    expect(payload.meals[0]?.mealType).toBe('dinner');
    expect(payload.groceryItemCount).toBe(3);
  });

  it('tolerates double-wrapped arrays (small-model wire format)', async () => {
    // regression: MiniMax-M3 also sends tags/ingredients as nested arrays
    const result = await callTool(app, 'push_meal_plan', {
      meals: [
        {
          recipe: {
            title: 'Nested Arrays',
            servings: 4,
            stepsMarkdown: '1. Cook.',
            tags: [['seafood', 'pasta']],
            ingredients: [
              [
                { name: 'shrimp', quantity: 1, unit: 'lb', section: 'meat-seafood' },
                { name: 'linguine', quantity: 1, unit: 'lb', section: 'pantry' },
              ],
            ],
          },
        },
      ],
    });
    expect(result.isError).toBeFalsy();
    expect(payloadOf<PlanPayload>(result).groceryItemCount).toBe(2);
  });

  it('create_recipe returns a recipeId usable by push_meal_plan', async () => {
    const created = await callTool(app, 'create_recipe', {
      title: 'Standalone Carnitas',
      description: 'Made via create_recipe.',
      servings: '6',
      prepMinutes: '15',
      cookMinutes: '480',
      tags: ['slow-cooker'],
      mealTypes: ['Dinner', 'lunch'],
      stepsMarkdown: '1. Slow cook.\n2. Broil.',
      ingredients: [{ name: 'pork shoulder', quantity: '3', unit: 'lb', section: 'meat-seafood' }],
    });
    expect(created.isError).toBeFalsy();
    const { recipeId } = payloadOf<{ recipeId: number }>(created);
    expect(recipeId).toBeGreaterThan(0);

    const pushed = await callTool(app, 'push_meal_plan', {
      name: 'Carnitas Night',
      meals: [{ mealType: 'dinner', recipeId }],
    });
    expect(pushed.isError).toBeFalsy();
    expect(payloadOf<PlanPayload>(pushed).meals[0]?.title).toBe('Standalone Carnitas');
  });

  it('canonicalizes section names and ignores unknown extra keys', async () => {
    const result = await callTool(app, 'push_meal_plan', {
      meals: [
        {
          notes: 'extra key models like to add',
          recipe: {
            title: 'Section Variants',
            servings: 4,
            stepsMarkdown: '1. Cook.',
            difficulty: 'easy',
            ingredients: [
              { name: 'steak', quantity: 1, unit: 'lb', section: 'Meat & Seafood' },
              { name: 'cheddar', quantity: 8, unit: 'oz', section: 'DAIRY EGGS' },
            ],
          },
        },
      ],
    });
    expect(result.isError).toBeFalsy();
    expect(payloadOf<PlanPayload>(result).groceryItemCount).toBe(2);
  });

  it('missing required recipe fields produce a path error with a valid example', async () => {
    const result = await callTool(app, 'push_meal_plan', {
      meals: [
        {
          recipe: {
            title: 'No Steps',
            ingredients: [{ name: 'x', quantity: 1, unit: 'lb', section: 'pantry' }],
          },
        },
      ],
    });
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? '';
    expect(text).toContain('stepsMarkdown');
    expect(text).toContain('Valid example:');
  });

  it('reports the exact field path when a value cannot be coerced', async () => {
    const result = await callTool(app, 'push_meal_plan', {
      meals: [
        {
          recipe: {
            title: 'Bad Quantity',
            stepsMarkdown: '1. x',
            ingredients: [
              { name: 'flour', quantity: 'a pinch or two', unit: 'cup', section: 'pantry' },
            ],
          },
        },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('meals.0.recipe.ingredients.0.quantity');
  });

  it('rejects an unknown meal type with the valid options', async () => {
    const result = await callTool(app, 'push_meal_plan', {
      meals: [
        {
          mealType: 'brunch',
          recipe: {
            title: 'Brunch Thing',
            stepsMarkdown: '1. x',
            ingredients: [{ name: 'eggs', quantity: 6, unit: null, section: 'dairy-eggs' }],
          },
        },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('meals.0.mealType');
  });

  it('push_meal_plan returns a friendly error for an invalid meal', async () => {
    const result = await callTool(app, 'push_meal_plan', {
      meals: [{ mealType: 'dinner' }],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/exactly one/);
  });

  it('complete_meal_plan with nothing active reports it', async () => {
    const result = await callTool(app, 'complete_meal_plan', {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('No active meal plan');
  });
});

describe('Kroger MCP tools', () => {
  let db: Db;
  let app: Hono;

  beforeEach(async () => {
    db = createDb(':memory:');
    migrateDb(db, new URL('../db/migrations', import.meta.url).pathname);
    app = buildApp(
      db,
      {
        KROGER_CLIENT_ID: 'synthetic-id',
        KROGER_CLIENT_SECRET: 'synthetic-secret',
        KROGER_LOCATION_ID: '70600279',
        KROGER_API_BASE: 'https://api.kroger.test/v1',
      },
      fakeKrogerFetch({
        products: {
          cilantro: 'products-cilantro.json',
          'ground beef': 'products-ground-beef.json',
          'whole milk': 'products-milk.json',
          'olive oil': 'products-olive-oil.json',
        },
      }).fetch,
    );
    await rpc(app, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'vitest', version: '0.0.0' },
    });
  });

  it('exposes the kroger read, store and linking tools', async () => {
    const result = (await rpc(app, 'tools/list')) as {
      tools: Array<{ name: string; description: string }>;
    };
    expect(result.tools.map((t) => t.name).sort()).toEqual([
      'activate_meal_plan',
      'complete_meal_plan',
      'create_recipe',
      'frequent_items',
      'get_active_meal_plan',
      'get_meal_plan',
      'get_recipe',
      'kroger_status',
      'link_kroger_account',
      'list_favorites',
      'list_meal_plans',
      'price_meal_plan',
      'push_grocery_cart',
      'push_meal_plan',
      'search_recipes',
      'search_stores',
      'set_store',
      'unlink_kroger_account',
    ]);
    const priceDesc = result.tools.find((t) => t.name === 'price_meal_plan')?.description ?? '';
    expect(priceDesc).toMatch(/estimate/i);
    expect(priceDesc).toMatch(/not.*total|total.*not/i);
    expect(priceDesc).toMatch(/push_grocery_cart/);
    const frequentDesc = result.tools.find((t) => t.name === 'frequent_items')?.description ?? '';
    expect(frequentDesc).toMatch(/read-only|completed plans/i);
  });

  it('search_stores returns the recorded Smith locations', async () => {
    const stores = payloadOf<Array<{ locationId: string; name: string }>>(
      await callTool(app, 'search_stores', { zipCode: '84414' }),
    );
    expect(stores.map((store) => store.locationId)).toContain('70600279');
    expect(stores[0]?.name).toContain("Smith's");
  });

  it('set_store saves the store and kroger_status reports it unlinked', async () => {
    const saved = payloadOf<{ locationId: string; storeName: string }>(
      await callTool(app, 'set_store', { locationId: '70600131' }),
    );
    expect(saved.locationId).toBe('70600131');

    const status = payloadOf<{ linked: boolean; store: { locationId: string } | null }>(
      await callTool(app, 'kroger_status', {}),
    );
    expect(status.linked).toBe(false);
    expect(status.store?.locationId).toBe('70600131');
  });

  it('push_grocery_cart without confirm returns the preview and writes nothing', async () => {
    const fake = fakeKrogerFetch({ products: { cilantro: 'products-cilantro.json' } });
    const previewApp = buildApp(db, krogerEnv(), fake.fetch);
    seedLinkedAccount(db, krogerEnv(), Date.now());
    await callTool(app, 'push_meal_plan', {
      meals: [
        {
          mealType: 'dinner',
          recipe: {
            title: 'Salsa',
            stepsMarkdown: '1. Chop.',
            ingredients: [{ name: 'cilantro', quantity: null, unit: null, section: 'produce' }],
          },
        },
      ],
    });

    const preview = payloadOf<{ confirmRequired: boolean; pushed: unknown[]; store: unknown }>(
      await callTool(previewApp, 'push_grocery_cart', {}),
    );
    expect(preview.confirmRequired).toBe(true);
    expect(preview.pushed).toEqual([]);
    expect(fake.cartRequests()).toHaveLength(0);
  });

  it('push_grocery_cart with confirm writes one cart call and reports the store', async () => {
    const fake = fakeKrogerFetch({ products: { cilantro: 'products-cilantro.json' } });
    const pushApp = buildApp(db, krogerEnv(), fake.fetch);
    seedLinkedAccount(db, krogerEnv(), Date.now());
    await callTool(app, 'push_meal_plan', {
      meals: [
        {
          mealType: 'dinner',
          recipe: {
            title: 'Salsa',
            stepsMarkdown: '1. Chop.',
            ingredients: [{ name: 'cilantro', quantity: null, unit: null, section: 'produce' }],
          },
        },
      ],
    });

    const pushed = payloadOf<{
      pushed: Array<{ upc: string }>;
      skipped: unknown[];
      failed: unknown[];
      store: { locationId: string };
    }>(await callTool(pushApp, 'push_grocery_cart', { confirm: true, modality: 'PICKUP' }));

    expect(fake.cartRequests()).toHaveLength(1);
    expect(pushed.pushed.map((line) => line.upc)).toEqual(['0000000004889']);
    expect(pushed.store.locationId).toBe('70600279');
  });

  it('unlink_kroger_account reports the account is gone', async () => {
    const result = payloadOf<{ linked: boolean }>(await callTool(app, 'unlink_kroger_account', {}));
    expect(result.linked).toBe(false);
  });

  it('link_kroger_account explains that KROGER_TOKEN_KEY is required', async () => {
    const result = await callTool(app, 'link_kroger_account', {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('KROGER_TOKEN_KEY');
  });

  it('price_meal_plan prices the active plan from the recorded responses', async () => {
    const pushed = payloadOf<PlanPayload>(
      await callTool(app, 'push_meal_plan', {
        meals: [
          {
            mealType: 'dinner',
            recipe: {
              title: 'Supper',
              stepsMarkdown: '1. Cook.',
              ingredients: [
                { name: 'ground beef', quantity: 1.5, unit: 'lb', section: 'meat-seafood' },
                { name: 'whole milk', quantity: 1, unit: 'gal', section: 'dairy-eggs' },
                { name: 'olive oil', quantity: 2, unit: 'tbsp', section: 'pantry' },
                { name: 'cilantro', quantity: null, unit: null, section: 'produce' },
              ],
            },
          },
        ],
      }),
    );

    const result = await callTool(app, 'price_meal_plan', {});
    expect(result.isError).toBeFalsy();
    const payload = payloadOf<{
      planId: number;
      displayName: string;
      store: { locationId: string };
      estimate: boolean;
      planSubtotal: number;
      extrasSubtotal: number;
      total: number;
      lines: Array<{
        name: string;
        confidence: string;
        lineCost: number | null;
        upc: string | null;
      }>;
      unresolved: string[];
    }>(result);

    expect(payload.planId).toBe(pushed.planId);
    expect(payload.displayName).toBe('Meal Plan 1');
    expect(payload.estimate).toBe(true);
    expect(payload.store.locationId).toBe('70600279');
    const byName = new Map(payload.lines.map((l) => [l.name, l]));
    expect(byName.get('ground beef')?.confidence).toBe('matched');
    expect(byName.get('ground beef')?.lineCost).toBeCloseTo(12, 2);
    expect(byName.get('whole milk')?.confidence).toBe('matched');
    expect(byName.get('whole milk')?.lineCost).toBeCloseTo(3.69, 2);
    expect(byName.get('olive oil')?.lineCost).toBeCloseTo(7.99, 2);
    expect(byName.get('cilantro')?.lineCost).toBeCloseTo(0.99, 2);
    expect(payload.unresolved).toEqual([]);
    expect(payload.planSubtotal).toBeCloseTo(12 + 3.69 + 7.99 + 0.99, 2);
    expect(payload.total).toBe(payload.planSubtotal + payload.extrasSubtotal);
  });

  it('price_meal_plan explains what is missing when credentials are absent', async () => {
    // a plan must exist so the credential check is what fails
    await callTool(app, 'push_meal_plan', {
      meals: [
        {
          mealType: 'dinner',
          recipe: {
            title: 'Supper',
            stepsMarkdown: '1. Cook.',
            ingredients: [{ name: 'cilantro', quantity: null, unit: null, section: 'produce' }],
          },
        },
      ],
    });
    app = buildApp(
      db,
      { KROGER_CLIENT_ID: undefined, KROGER_LOCATION_ID: undefined },
      fakeKrogerFetch().fetch,
    );
    await rpc(app, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'vitest', version: '0.0.0' },
    });
    const result = await callTool(app, 'price_meal_plan', {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('KROGER_CLIENT_ID');
    expect(result.content[0]?.text).toContain('environment');
  });

  it('frequent_items counts grocery names across completed plans only', async () => {
    const push = async (): Promise<number> =>
      payloadOf<PlanPayload>(
        await callTool(app, 'push_meal_plan', {
          meals: [
            {
              mealType: 'dinner',
              recipe: {
                title: 'Repeat',
                stepsMarkdown: '1. Cook.',
                ingredients: [
                  { name: 'ground beef', quantity: 1, unit: 'lb', section: 'meat-seafood' },
                  { name: 'cilantro', quantity: null, unit: null, section: 'produce' },
                ],
              },
            },
          ],
        }),
      ).planId;

    const first = await push();
    await push(); // stays upcoming
    await callTool(app, 'complete_meal_plan', {});

    const afterFirst = payloadOf<Array<{ name: string; count: number }>>(
      await callTool(app, 'frequent_items', {}),
    );
    expect(afterFirst.map((item) => item.name)).toEqual(['cilantro', 'ground beef']);
    expect(afterFirst.every((item) => item.count === 1)).toBe(true);

    // second push landed as upcoming; activating and completing it bumps counts
    await callTool(app, 'activate_meal_plan', { planId: first + 1 });
    await callTool(app, 'complete_meal_plan', {});

    const afterSecond = payloadOf<Array<{ name: string; count: number }>>(
      await callTool(app, 'frequent_items', {}),
    );
    expect(afterSecond.map((item) => [item.name, item.count]).sort()).toEqual([
      ['cilantro', 2],
      ['ground beef', 2],
    ]);

    const capped = payloadOf<Array<{ name: string }>>(
      await callTool(app, 'frequent_items', { limit: 1 }),
    );
    expect(capped).toHaveLength(1);
  });
});
