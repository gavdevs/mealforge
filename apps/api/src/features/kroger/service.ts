// Pricing service: spec §6-§9 and §12.1/§12.2/§12.11, wired over the read-only
// modules. Nothing here writes Kroger data anywhere: the product cache is the
// per-service in-memory LRU (§9), so one instance per process is the whole
// retention story.
//
// The service is a factory because its three external boundaries (env, fetch,
// clock) are injected: tests never touch the network and never sleep.

import { TRPCError } from '@trpc/server';
import { and, eq, inArray } from 'drizzle-orm';

import type { Db } from '../../db/client';
import { groceryItems, mealPlans } from '../../db/schema';
import { itemsForPlan } from '../grocery/service';
import { getActivePlan, getPlan } from '../plans/service';
import { createProductCache, type ProductCache } from './cache';
import { createKrogerClient, type KrogerClient } from './client';
import { readKrogerConfig, requireStoreSettings } from './config';
import { pricePlan as sumPlanCost } from './cost';
import { buildSearchTerm, matchLine } from './match';
import type {
  FrequentItem,
  GroceryLine,
  KrogerSettings,
  KrogerStatus,
  LineMatch,
  PricedLine,
  PricedPlan,
} from './types';

export interface KrogerDeps {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now: () => number;
}

export interface KrogerService {
  status(): KrogerStatus;
  pricePlan(db: Db, planId?: number): Promise<PricedPlan>;
  frequentItems(db: Db, limit?: number): FrequentItem[];
}

const DEFAULT_FREQUENT_LIMIT = 10;
const MAX_FREQUENT_LIMIT = 50;

function storeFromEnv(env: Record<string, string | undefined>): KrogerSettings | null {
  const locationId = env.KROGER_LOCATION_ID?.trim();
  if (locationId === undefined || locationId.length === 0) return null;
  return {
    locationId,
    chain: env.KROGER_CHAIN ?? '',
    storeName: env.KROGER_STORE_NAME ?? '',
    modality: 'PICKUP',
  };
}

function requirePlan(db: Db, planId: number | undefined): { planId: number; displayName: string } {
  const plan = planId === undefined ? getActivePlan(db) : getPlan(db, planId);
  if (plan === null) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'no plan to price: push or activate a plan first, or pass planId (list_meal_plans shows valid ids)',
    });
  }
  return { planId: plan.planId, displayName: plan.displayName };
}

/** Manual extras are never searched: they carry the line's own text and no price. */
function pricedLine(
  name: string,
  quantityText: string,
  isManual: boolean,
  match: LineMatch,
): PricedLine {
  return {
    name,
    isManual,
    quantityText,
    confidence: match.confidence,
    upc: match.upc,
    productName: match.productName,
    sizeText: match.sizeText,
    priceRegular: match.priceRegular,
    pricePromo: match.pricePromo,
    packs: match.packs,
    lineCost: match.lineCost,
    leftover: match.leftover,
    leftoverUnit: match.leftoverUnit,
    ingredientSummary: match.ingredientSummary,
    cleanScore: match.cleanScore,
    choices: match.choices,
  };
}

export function createKrogerService(options: KrogerDeps): KrogerService {
  let pricing: { client: KrogerClient; cache: ProductCache } | null = null;

  function pricingDeps(): { client: KrogerClient; cache: ProductCache } {
    if (pricing !== null) return pricing;
    const config = readKrogerConfig(options.env);
    const client = createKrogerClient({ config, fetch: options.fetch, now: options.now });
    pricing = {
      client,
      cache: createProductCache({ now: options.now, fetchProducts: client.searchProducts }),
    };
    return pricing;
  }

  return {
    status(): KrogerStatus {
      const store = storeFromEnv(options.env);
      return { linked: false, store, modality: 'PICKUP', expiresAt: null };
    },

    async pricePlan(db: Db, planId?: number): Promise<PricedPlan> {
      // Config first (§3a): a misconfigured deployment must name the missing
      // variable, not the plan it could not price. The store check comes
      // second so each error names exactly one gap.
      const { cache } = pricingDeps();
      const store = requireStoreSettings(storeFromEnv(options.env));
      const plan = requirePlan(db, planId);

      const rows = itemsForPlan(db, plan.planId);
      const priced: PricedLine[] = [];
      for (const row of rows) {
        // quantity/unit are the costs' input; quantityText is only for display.
        // The grocery row's canonical values are the same ones K3 persists.
        const line: GroceryLine = {
          name: row.name,
          quantity: row.quantity,
          unit: row.unit,
        };
        const match = matchLine({
          line,
          candidates: await cache.searchProducts(store.locationId, buildSearchTerm(line)),
        });
        priced.push(pricedLine(row.name, row.quantityText, row.isManual, match));
      }

      const cost = sumPlanCost(
        priced.map((line) => ({
          name: line.name,
          isManual: line.isManual,
          match: { confidence: line.confidence, lineCost: line.lineCost, leftover: line.leftover },
        })),
      );

      return {
        planId: plan.planId,
        displayName: plan.displayName,
        store,
        estimate: true,
        planSubtotal: cost.planSubtotal,
        extrasSubtotal: cost.extrasSubtotal,
        total: cost.total,
        lines: priced,
        unresolved: cost.unresolved,
      };
    },

    frequentItems(db: Db, limit = DEFAULT_FREQUENT_LIMIT): FrequentItem[] {
      const capped = Math.min(Math.max(Math.trunc(limit), 1), MAX_FREQUENT_LIMIT);
      const planIds = db
        .select({ id: mealPlans.id })
        .from(mealPlans)
        .where(eq(mealPlans.status, 'completed'))
        .all()
        .map((row) => row.id);
      if (planIds.length === 0) return [];

      const rows = db
        .select({ name: groceryItems.name })
        .from(groceryItems)
        .where(and(inArray(groceryItems.planId, planIds), eq(groceryItems.isManual, false)))
        .all();

      const counts = new Map<string, number>();
      for (const row of rows) counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
      return [...counts.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
        .slice(0, capped);
    },
  };
}

/** Convenience for the MCP tools, which are stateless per request. */
export function frequentItems(db: Db, limit?: number): FrequentItem[] {
  return createKrogerService({ env: {}, fetch: fetch, now: Date.now }).frequentItems(db, limit);
}
