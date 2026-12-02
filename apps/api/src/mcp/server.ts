import { PLAN_STATUSES, planStatusSchema } from '@mealforge/shared/schemas';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { Db } from '../db/client';
import type { KrogerDeps } from '../features/kroger/service';
import { createKrogerService, frequentItems } from '../features/kroger/service';
import {
  activatePlan,
  completePlan,
  getActivePlan,
  getPlan,
  listPlans,
  pushMealPlan,
} from '../features/plans/service';
import { createRecipe, getRecipe, listFavorites, listRecipes } from '../features/recipes/service';
import {
  normalizePush,
  normalizeRecipe,
  PUSH_EXAMPLE,
  pushWireShape,
  RECIPE_EXAMPLE,
  recipeWireShape,
  toInt,
} from './wire';

function appUrl(): string {
  return process.env.APP_URL ?? 'http://localhost:3000';
}

function textResult(payload: unknown): { content: [{ type: 'text'; text: string }] } {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function errorResult(error: unknown): {
  content: [{ type: 'text'; text: string }];
  isError: true;
} {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: 'text', text: message }], isError: true };
}

// Rejected payloads go to the container log so failures are debuggable from
// `docker logs mealforge` instead of spelunking the client's message store.
function logRejection(tool: string, input: unknown, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(
    `[mcp] ${tool} rejected: ${message}\n[mcp] payload: ${JSON.stringify(input)?.slice(0, 2000)}`,
  );
}

// A fresh server is created per request (stateless streamable-http), so
// registration cost must stay trivial — these are thin wrappers over the
// same service layer the web app's tRPC routers use.
export function createMcpServer(db: Db, krogerDeps?: KrogerDeps): McpServer {
  const server = new McpServer({ name: 'mealforge', version: '2.0.0' });
  const kroger = createKrogerService(
    krogerDeps ?? { env: process.env, fetch: (...args) => fetch(...args), now: Date.now },
  );

  server.registerTool(
    'price_meal_plan',
    {
      title: 'Price the grocery list',
      description:
        'Estimate what the grocery list costs at Kroger shelf prices (store = the configured Smith\u2019s). ' +
        'Prices are ESTIMATES per line and per plan — NOT a guaranteed total, and not a checkout price; ' +
        'sale prices and stock change daily. This tool is READ-ONLY: it writes nothing to the cart (push_grocery_cart is the write, and needs confirm). ' +
        'Prices the active plan by default, or the plan whose planId you pass (list_meal_plans shows ids). ' +
        'Returns planSubtotal, extrasSubtotal, total (sum of the estimates), per-line matches with confidence, ' +
        'leftover amounts, and an "unresolved" list of lines it could not price — offer those to the user for a pick. ' +
        'Fails with a readable instruction when Kroger credentials or the store location are not configured.',
      inputSchema: {
        planId: z.union([z.number(), z.string()]).optional(),
      },
    },
    async ({ planId }) => {
      try {
        return textResult(
          await kroger.pricePlan(db, planId === undefined ? undefined : toInt(planId)),
        );
      } catch (error) {
        logRejection('price_meal_plan', { planId }, error);
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'frequent_items',
    {
      title: 'List frequently bought groceries',
      description:
        'READ-ONLY: the most common grocery names across COMPLETED plans, with counts — useful for restock suggestions. ' +
        'Manual extras and plans still upcoming or active are excluded. Returns [{name, count}], newest-weighted by count only.',
      inputSchema: { limit: z.union([z.number(), z.string()]).optional() },
    },
    ({ limit }) => {
      try {
        return textResult(frequentItems(db, limit === undefined ? undefined : toInt(limit)));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'kroger_status',
    {
      title: 'Report the Kroger link and store',
      description:
        'READ-ONLY: whether the household\u2019s Kroger account is linked, which Smith\u2019s store pricing and pushes target, ' +
        'the modality, and when the current access token expires. Never returns tokens or secrets.',
      inputSchema: {},
    },
    () => {
      try {
        return textResult(kroger.status(db));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'search_stores',
    {
      title: 'Find nearby Smith\u2019s stores',
      description:
        'READ-ONLY: list Smith\u2019s locations near a US zip code as {locationId, name, address}. ' +
        'Pass the locationId you want to set_store; a wrong store makes the prices and the cart target wrong.',
      inputSchema: { zipCode: z.string().min(5) },
    },
    async ({ zipCode }) => {
      try {
        return textResult(await kroger.searchStores(zipCode));
      } catch (error) {
        logRejection('search_stores', { zipCode }, error);
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'set_store',
    {
      title: 'Set the household store',
      description:
        'Save the Smith\u2019s store whose shelf prices price_meal_plan quotes and whose cart push_grocery_cart writes to. ' +
        'Call search_stores first and pass its locationId. Replaces the previously saved store.',
      inputSchema: { locationId: z.string().min(1) },
    },
    async ({ locationId }) => {
      try {
        return textResult(await kroger.setStore(db, { locationId }));
      } catch (error) {
        logRejection('set_store', { locationId }, error);
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'link_kroger_account',
    {
      title: 'Link the Kroger account',
      description:
        'Start linking the household\u2019s Kroger/Smith\u2019s account so the cart can be written. Returns {authorizeUrl, expiresInSeconds}: ' +
        'give the url to the user to open and approve in a browser (the agent must not approve it). The link expires after ten minutes ' +
        'and the url is single-use. Requires KROGER_TOKEN_KEY on the server; linking never exposes tokens to the client.',
      inputSchema: {},
    },
    () => {
      try {
        return textResult(kroger.linkStart());
      } catch (error) {
        logRejection('link_kroger_account', {}, error);
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'unlink_kroger_account',
    {
      title: 'Unlink the Kroger account',
      description:
        'Delete the stored Kroger tokens. Pushes then refuse until link_kroger_account is run again. ' +
        'The cart already written is untouched \u2014 this only removes MealForge\u2019s access.',
      inputSchema: {},
    },
    () => {
      try {
        kroger.unlink(db);
        return textResult(kroger.status(db));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'push_grocery_cart',
    {
      title: 'Push the grocery list to the Smith\u2019s cart',
      description:
        'WRITE TOOL. Adds the grocery list to the household\u2019s Smith\u2019s cart. confirm is REQUIRED: without confirm:true it only returns the preview ' +
        'and writes nothing. Prices and pushes target the household\u2019s saved Smith\u2019s store (kroger_status shows which). ' +
        'One cart call per plan: matched plan lines plus manual extras ride along, while needs-pick and unmatched lines are skipped and reported. ' +
        'A wrong push CANNOT be undone through the API (there is no remove/decrement call): the only fix is removing items manually in the Smith\u2019s app. ' +
        'The same plan refuses a second push. Returns {pushed[], skipped[], failed[], store} and the estimate subtotals.',
      inputSchema: {
        planId: z.union([z.number(), z.string()]).optional(),
        confirm: z.union([z.boolean(), z.string()]).optional(),
        modality: z.union([z.enum(['PICKUP', 'DELIVERY']), z.string()]).optional(),
      },
    },
    async ({ planId, confirm, modality }) => {
      try {
        const parsedModality =
          typeof modality === 'string' && modality.trim().toUpperCase() === 'DELIVERY'
            ? 'DELIVERY'
            : 'PICKUP';
        return textResult(
          await kroger.pushPlan(db, {
            planId: planId === undefined || planId === '' ? undefined : toInt(planId),
            confirm: confirm === true || confirm === 'true',
            modality: parsedModality,
          }),
        );
      } catch (error) {
        logRejection('push_grocery_cart', { planId, confirm, modality }, error);
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'push_meal_plan',
    {
      title: 'Push a meal plan',
      description:
        'Push a FINALIZED meal plan to the mealforge app. Only call this after the user has explicitly confirmed the plan is final — never push drafts. ' +
        'A plan holds 1 or more meals, each typed breakfast, lunch, dinner, or snack — a full week of dinners, a weekend of brunches, or a single meal are all valid plans. ' +
        'RECOMMENDED FLOW: first save each new recipe with create_recipe, then call this tool with small meals entries that reference recipeId only. ' +
        'Inline "recipe" objects are also accepted for each meal, but keep those payloads small. ' +
        "The new plan becomes the household's ACTIVE plan if none is active, otherwise it lands in UPCOMING (promote it with activate_meal_plan when asked). " +
        "To REVISE an existing plan, pass its planId — that replaces the plan's meals and regenerates the grocery list; unchanged grocery items keep their checked-off state and unchanged meals (same recipeId and mealType) keep their cooked check-offs. " +
        "The grocery list is derived automatically from the recipes' structured ingredients, so ingredient quantities, units, and store sections must be accurate. " +
        'Returns the plan summary (including planId and status) and the app URL to share with the user. ' +
        `Example arguments: ${PUSH_EXAMPLE}`,
      inputSchema: pushWireShape,
    },
    (input) => {
      try {
        const result = pushMealPlan(db, normalizePush(input));
        return textResult({ ...result, appUrl: appUrl() });
      } catch (error) {
        logRejection('push_meal_plan', input, error);
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'create_recipe',
    {
      title: 'Create a recipe',
      description:
        'Save one new recipe and get back its recipeId. Preferred way to build a meal plan: create each recipe individually (small, flat payloads), then call push_meal_plan once with recipeId references. The recipe is stored immediately and reusable in any plan. Returns the recipeId. ' +
        `Example arguments: ${RECIPE_EXAMPLE}`,
      inputSchema: recipeWireShape,
    },
    (input) => {
      try {
        const recipe = createRecipe(db, normalizeRecipe(input));
        return textResult({
          recipeId: recipe.id,
          title: recipe.title,
          next: 'Reference this recipeId in push_meal_plan when the user confirms the plan.',
        });
      } catch (error) {
        logRejection('create_recipe', input, error);
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'list_meal_plans',
    {
      title: 'List meal plans',
      description:
        `List meal plans with their status (${PLAN_STATUSES.join(', ')}), names, and meal titles. ` +
        'Call this before drafting a new plan so you avoid repeating recent meals (unless the user asks for a repeat). ' +
        'Filter by status to see the upcoming queue or completed history, or set favoritesOnly for the plans the household loved.',
      inputSchema: {
        status: z.union([planStatusSchema, z.string()]).optional(),
        favoritesOnly: z.union([z.boolean(), z.string()]).optional(),
        limit: z.union([z.number(), z.string()]).default(6),
      },
    },
    ({ status, favoritesOnly, limit }) => {
      try {
        const parsedStatus =
          typeof status === 'string' && status.trim() !== ''
            ? planStatusSchema.parse(status.trim().toLowerCase())
            : undefined;
        return textResult(
          listPlans(db, {
            status: parsedStatus,
            favoritesOnly: favoritesOnly === true || favoritesOnly === 'true',
            limit: Math.min(Math.max(toInt(limit, 6), 1), 50),
          }),
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'get_meal_plan',
    {
      title: 'Get a meal plan',
      description:
        'Fetch one meal plan by planId — name, status, and every meal with its type and recipeId. Returns null if the plan does not exist.',
      inputSchema: { planId: z.union([z.number(), z.string()]) },
    },
    ({ planId }) => {
      try {
        return textResult(getPlan(db, toInt(planId)));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'get_active_meal_plan',
    {
      title: 'Get the active meal plan',
      description:
        'Fetch the plan the household is cooking from right now. Returns null when nothing is active — offer to activate an upcoming plan or push a new one.',
      inputSchema: {},
    },
    () => textResult(getActivePlan(db)),
  );

  server.registerTool(
    'activate_meal_plan',
    {
      title: 'Activate a meal plan',
      description:
        "Make an upcoming (or completed) plan the household's active plan. Fails while another plan is active — complete that one first (complete_meal_plan). Only call when the user asks to switch plans.",
      inputSchema: { planId: z.union([z.number(), z.string()]) },
    },
    ({ planId }) => {
      try {
        return textResult(activatePlan(db, toInt(planId)));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'complete_meal_plan',
    {
      title: 'Complete a meal plan',
      description:
        'Mark a plan as completed (cooked through / done with it). Omit planId to complete the currently active plan. Only call when the user says they are done with it.',
      inputSchema: { planId: z.union([z.number(), z.string()]).optional() },
    },
    ({ planId }) => {
      try {
        if (planId != null && planId !== '') {
          return textResult(completePlan(db, toInt(planId)));
        }
        const active = getActivePlan(db);
        if (!active) return errorResult(new Error('No active meal plan to complete.'));
        return textResult(completePlan(db, active.planId));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'list_favorites',
    {
      title: 'List favorite recipes',
      description:
        'List the household\'s favorited recipes (id, title, tags, mealTypes). Use when the user asks for "one of my favorites". Favoriting happens in the app UI, not over MCP.',
      inputSchema: {},
    },
    () => textResult(listFavorites(db)),
  );

  server.registerTool(
    'search_recipes',
    {
      title: 'Search past recipes',
      description:
        "Search all past recipes by title, tag, or ingredient (case-insensitive substring match). Returns the newest matches with ids that can be reused via push_meal_plan's recipeId.",
      inputSchema: { query: z.string().min(2) },
    },
    ({ query }) => textResult(listRecipes(db, { query, limit: 20 })),
  );

  server.registerTool(
    'get_recipe',
    {
      title: 'Get a full recipe',
      description:
        'Fetch a full recipe by id — ingredients, step-by-step markdown, tags, meal types, and which plans it was cooked in. Use before reusing a recipe so you can confirm it with the user.',
      inputSchema: { recipeId: z.union([z.number(), z.string()]) },
    },
    ({ recipeId }) => {
      try {
        const id = toInt(recipeId);
        const recipe = getRecipe(db, id);
        if (!recipe) return errorResult(new Error(`Recipe ${id} does not exist.`));
        return textResult(recipe);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}
