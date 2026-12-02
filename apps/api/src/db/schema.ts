import { sql } from 'drizzle-orm';
import { integer, real, sqliteTable, text, unique, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const recipes = sqliteTable('recipes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  servings: integer('servings').notNull().default(4),
  prepMinutes: integer('prep_minutes'),
  cookMinutes: integer('cook_minutes'),
  tags: text('tags', { mode: 'json' }).$type<string[]>().notNull().default([]),
  // which meal slots the recipe suits ('breakfast' | 'lunch' | 'dinner' |
  // 'snack'); grown automatically from the meal types it gets planned as
  mealTypes: text('meal_types', { mode: 'json' }).$type<string[]>().notNull().default([]),
  stepsMarkdown: text('steps_markdown').notNull(),
  isFavorite: integer('is_favorite', { mode: 'boolean' }).notNull().default(false),
  // 'agent' = pushed over MCP, 'manual' = created in the app UI
  source: text('source').notNull().default('agent'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const recipeIngredients = sqliteTable('recipe_ingredients', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  recipeId: integer('recipe_id')
    .notNull()
    .references(() => recipes.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  // null quantity = "to taste"; null unit = bare count ("2 eggs")
  quantity: real('quantity'),
  unit: text('unit'),
  section: text('section').notNull().default('other'),
  sortOrder: integer('sort_order').notNull().default(0),
});

export const mealPlans = sqliteTable(
  'meal_plans',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    // null = unnamed; the app shows "Meal Plan {id}". A name is required to
    // favorite a plan.
    name: text('name'),
    // 'upcoming' | 'active' | 'completed'
    status: text('status').notNull().default('upcoming'),
    isFavorite: integer('is_favorite', { mode: 'boolean' }).notNull().default(false),
    completedAt: integer('completed_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    // the household cooks from exactly one plan at a time
    uniqueIndex('meal_plans_one_active').on(t.status).where(sql`${t.status} = 'active'`),
  ],
);

export const meals = sqliteTable('meals', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  planId: integer('plan_id')
    .notNull()
    .references(() => mealPlans.id, { onDelete: 'cascade' }),
  recipeId: integer('recipe_id')
    .notNull()
    .references(() => recipes.id),
  // 'breakfast' | 'lunch' | 'dinner' | 'snack'
  mealType: text('meal_type').notNull().default('dinner'),
  // display order within the plan (the UI groups by meal_type first)
  sortOrder: integer('sort_order').notNull().default(0),
  // null = not cooked yet; set when the household checks the meal off
  cookedAt: integer('cooked_at', { mode: 'timestamp_ms' }),
});

export const groceryItems = sqliteTable(
  'grocery_items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    planId: integer('plan_id')
      .notNull()
      .references(() => mealPlans.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    // aggregation identity: normalized name + unit family; re-pushes merge on
    // this key so checked-off state survives plan revisions
    normalizedKey: text('normalized_key').notNull(),
    // pre-formatted display quantity ("2 ¼ cups"); empty = "to taste"
    quantityText: text('quantity_text').notNull().default(''),
    // canonical total the cost model prices against: ml for volume, g for
    // weight, a raw count otherwise; null for a bare count or a to-taste line.
    // Never backfilled from quantity_text — that would be reverse-parsing.
    quantity: real('quantity'),
    unit: text('unit'),
    section: text('section').notNull().default('other'),
    checked: integer('checked', { mode: 'boolean' }).notNull().default(false),
    isManual: integer('is_manual', { mode: 'boolean' }).notNull().default(false),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [unique().on(t.planId, t.normalizedKey)],
);

// --- Kroger linking, settings and the push ledger (spec §4, §9) -------------
// One household per instance (P-1), so the account and settings tables hold
// exactly one row at id = 1. Tokens are AES-256-GCM ciphertext; the nonce is
// carried inside the ciphertext string, and key_version records which
// KROGER_TOKEN_KEY sealed the row.

export const krogerAccount = sqliteTable('kroger_account', {
  id: integer('id').primaryKey(),
  accessToken: text('access_token').notNull(),
  refreshToken: text('refresh_token').notNull(),
  keyVersion: integer('key_version').notNull().default(1),
  // from the token response's expires_in — never hardcoded
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  scope: text('scope').notNull(),
  linkedAt: integer('linked_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

export const krogerSettings = sqliteTable('kroger_settings', {
  id: integer('id').primaryKey(),
  locationId: text('location_id').notNull(),
  chain: text('chain').notNull(),
  storeName: text('store_name').notNull(),
  modality: text('modality').notNull().default('PICKUP'),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

// Temporary, plan-scoped (§9): deleted when the plan completes and swept after
// seven days. Never a product catalog.
export const krogerLineMatches = sqliteTable('kroger_line_matches', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  planId: integer('plan_id')
    .notNull()
    .references(() => mealPlans.id, { onDelete: 'cascade' }),
  groceryItemId: integer('grocery_item_id').references(() => groceryItems.id, {
    onDelete: 'cascade',
  }),
  upc: text('upc'),
  productName: text('product_name'),
  sizeText: text('size_text'),
  priceRegular: real('price_regular'),
  pricePromo: real('price_promo'),
  packs: integer('packs'),
  lineCost: real('line_cost'),
  // 'matched' | 'needs-pick' | 'unmatched'
  confidence: text('confidence').notNull(),
  choicesJson: text('choices_json', { mode: 'json' }),
  ingredientSummary: text('ingredient_summary'),
  cleanScore: integer('clean_score'),
  matchedAt: integer('matched_at', { mode: 'timestamp_ms' }).notNull(),
});

// The double-push guard: cart adds are additive and the cart cannot be read,
// so a row here is the only evidence that a UPC was already sent.
export const krogerCartPushes = sqliteTable('kroger_cart_pushes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  planId: integer('plan_id')
    .notNull()
    .references(() => mealPlans.id, { onDelete: 'cascade' }),
  upc: text('upc').notNull(),
  quantity: integer('quantity').notNull(),
  productName: text('product_name').notNull(),
  priceAtPush: real('price_at_push'),
  modality: text('modality').notNull(),
  pushedAt: integer('pushed_at', { mode: 'timestamp_ms' }).notNull(),
});
