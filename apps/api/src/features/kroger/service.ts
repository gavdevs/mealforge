// Kroger service: read-only costing (spec §6–§9) plus linking, store settings
// and confirm-then-push (spec §4, §5, §8, §12). Nothing here logs a token, a
// code or a secret. The three external boundaries (env, fetch, clock) are
// injected, so tests never touch the network and never sleep.

import { TRPCError } from '@trpc/server';
import { and, eq, inArray, lt, notInArray, or } from 'drizzle-orm';

import type { Db } from '../../db/client';
import { groceryItems, krogerCartPushes, krogerLineMatches, mealPlans } from '../../db/schema';
import { itemsForPlan } from '../grocery/service';
import { getActivePlan, getPlan } from '../plans/service';
import { createAccount, createAccountStore, exchangeCode, type UserTokens } from './account';
import { createProductCache, type ProductCache } from './cache';
import { createKrogerClient, type KrogerClient } from './client';
import { readKrogerConfig } from './config';
import { pricePlan as sumPlanCost } from './cost';
import { decodeTokenKey } from './crypto';
import { buildSearchTerm, matchLine } from './match';
import { authorizeUrl, oauthStates, STATE_TTL_MS } from './oauth';
import {
  cartPayload,
  intendToPush,
  type PushLine,
  type PushResult,
  planAlreadyPushed,
  recordPushes,
  skipReason,
  writeCart,
} from './push';
import { requireStore, resolveStore, writeStoreSettings } from './settings';
import type {
  FrequentItem,
  KrogerSettings,
  KrogerStatus,
  LineMatch,
  Modality,
  PricedLine,
  PricedPlan,
} from './types';

export interface KrogerDeps {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  now: () => number;
}

export interface PushInput {
  planId?: number | undefined;
  confirm: boolean;
  modality?: Modality | undefined;
}

/** One human choice for a needs-pick (or matched) line: the chosen candidate. */
export interface ChoicePick {
  name: string;
  upc: string;
  quantity: number;
}

export interface PushChoicesInput {
  planId?: number | undefined;
  confirm: boolean;
  modality?: Modality | undefined;
  picks: ChoicePick[];
}

export interface PushChoicesResult {
  planId: number;
  store: PricedPlan['store'];
  modality: Modality;
  confirmRequired: boolean;
  planned: PushLine[];
  pushed: PushLine[];
  failed: PushLine[];
}

export interface LinkStart {
  authorizeUrl: string;
  expiresInSeconds: number;
}

export interface StoreChoice {
  locationId: string;
  name: string;
  address: { addressLine1: string; city: string; state: string; zipCode: string };
}

export interface StoredMatch {
  groceryItemId: number | null;
  name: string;
  upc: string | null;
  productName: string | null;
  sizeText: string | null;
  priceRegular: number | null;
  pricePromo: number | null;
  packs: number | null;
  lineCost: number | null;
  confidence: string;
  ingredientSummary: string | null;
  cleanScore: number | null;
  choices: PricedLine['choices'];
}

export interface KrogerService {
  status(db: Db): KrogerStatus;
  matches(db: Db, planId: number): StoredMatch[];
  pricePlan(db: Db, planId?: number): Promise<PricedPlan>;
  frequentItems(db: Db, limit?: number): FrequentItem[];
  searchStores(zipCode: string): Promise<StoreChoice[]>;
  setStore(db: Db, input: { locationId: string }): Promise<KrogerSettings>;
  linkStart(): LinkStart;
  completeLink(db: Db, code: string): Promise<void>;
  pushPlan(db: Db, input: PushInput): Promise<PushResult>;
  pushChoices(db: Db, input: PushChoicesInput): Promise<PushChoicesResult>;
  unlink(db: Db): void;
}

const DEFAULT_FREQUENT_LIMIT = 10;
const MAX_FREQUENT_LIMIT = 50;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function requirePlan(db: Db, planId: number | undefined): { planId: number; displayName: string } {
  const plan = planId === undefined ? getActivePlan(db) : getPlan(db, planId);
  if (plan === null) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'no plan to price: activate a plan first, or pass planId (list_meal_plans shows valid ids)',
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

/**
 * §9 retention: matches and ledger rows belong to the plan that produced them.
 * Deletes rows older than seven days plus rows whose plan is gone.
 */
export function sweepMatchRetention(db: Db, nowMs: number): void {
  const cutoff = new Date(nowMs - RETENTION_MS);
  const planIds = db
    .select({ id: mealPlans.id })
    .from(mealPlans)
    .all()
    .map((row) => row.id);

  if (planIds.length === 0) {
    // No plans left: every match and ledger row is an orphan.
    db.delete(krogerLineMatches).run();
    db.delete(krogerCartPushes).run();
    return;
  }
  // Spec §9: drop rows older than seven days, and rows whose plan is gone.
  db.delete(krogerLineMatches)
    .where(
      or(lt(krogerLineMatches.matchedAt, cutoff), notInArray(krogerLineMatches.planId, planIds)),
    )
    .run();
  db.delete(krogerCartPushes)
    .where(or(lt(krogerCartPushes.pushedAt, cutoff), notInArray(krogerCartPushes.planId, planIds)))
    .run();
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

  function tokens(db: Db): UserTokens {
    return createAccount({
      db,
      env: options.env,
      fetch: options.fetch,
      now: options.now,
      config: readKrogerConfig(options.env),
    });
  }

  async function pricePlanFor(db: Db, planId: number | undefined): Promise<PricedPlan> {
    // Config first (§3a): a misconfigured deployment must name the missing
    // variable, not the plan it could not price. The store check comes second.
    const { cache } = pricingDeps();
    const store = requireStore(db, options.env);
    const plan = requirePlan(db, planId);
    const matchAt = new Date(options.now());

    const rows = itemsForPlan(db, plan.planId);
    const priced: PricedLine[] = [];
    const matched: MatchRowValues[] = [];
    for (const row of rows) {
      // quantity/unit are the cost model's input; quantityText is display only.
      const line = { name: row.name, quantity: row.quantity, unit: row.unit };
      const match = matchLine({
        line,
        candidates: await cache.searchProducts(store.locationId, buildSearchTerm(line)),
      });
      const pricedMatch = pricedLine(row.name, row.quantityText, row.isManual, match);
      priced.push(pricedMatch);
      matched.push(toMatchRow(plan.planId, row.id, pricedMatch, matchAt));
    }

    const cost = sumPlanCost(
      priced.map((line) => ({
        name: line.name,
        isManual: line.isManual,
        match: { confidence: line.confidence, lineCost: line.lineCost, leftover: line.leftover },
      })),
    );

    // §4/§9: matches exist only for the active plan, on the plan-scoped table.
    persistMatches(db, plan.planId, matched);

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
  }

  return {
    status(db: Db): KrogerStatus {
      const described = createAccountStore({ db, env: options.env, now: options.now }).describe();
      const store = resolveStore(db, options.env);
      return {
        linked: described !== null,
        store,
        modality: store?.modality ?? 'PICKUP',
        expiresAt: described?.expiresAt ?? null,
      };
    },

    pricePlan: pricePlanFor,

    matches(db: Db, planId: number): StoredMatch[] {
      return db
        .select({
          groceryItemId: krogerLineMatches.groceryItemId,
          name: groceryItems.name,
          upc: krogerLineMatches.upc,
          productName: krogerLineMatches.productName,
          sizeText: krogerLineMatches.sizeText,
          priceRegular: krogerLineMatches.priceRegular,
          pricePromo: krogerLineMatches.pricePromo,
          packs: krogerLineMatches.packs,
          lineCost: krogerLineMatches.lineCost,
          confidence: krogerLineMatches.confidence,
          ingredientSummary: krogerLineMatches.ingredientSummary,
          cleanScore: krogerLineMatches.cleanScore,
          choices: krogerLineMatches.choicesJson,
        })
        .from(krogerLineMatches)
        .leftJoin(groceryItems, eq(groceryItems.id, krogerLineMatches.groceryItemId))
        .where(eq(krogerLineMatches.planId, planId))
        .all()
        .map((row) => ({
          ...row,
          name: row.name ?? row.productName ?? '',
          choices: (row.choices ?? []) as StoredMatch['choices'],
        }));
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

    async searchStores(zipCode: string): Promise<StoreChoice[]> {
      const { client } = pricingDeps();
      const locations = await client.searchLocations(zipCode);
      return locations
        .filter(
          (location) => location.chain === 'SMITHS' || location.chain === 'SMITHS_MARKETPLACE',
        )
        .map((location) => ({
          locationId: location.locationId,
          name: location.name,
          address: location.address,
        }));
    },

    async setStore(db: Db, input: { locationId: string }): Promise<KrogerSettings> {
      const { client } = pricingDeps();
      const location = await client.searchLocation(input.locationId);
      if (location === null) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Kroger has no store ${input.locationId}: run search_stores with your zip code and use the locationId it returns`,
        });
      }
      return writeStoreSettings(
        db,
        {
          locationId: location.locationId,
          chain: location.chain,
          storeName: location.name,
          modality: 'PICKUP',
        },
        options.now,
      );
    },

    linkStart(): LinkStart {
      const config = readKrogerConfig(options.env);
      // Fail before the user consents: the callback needs the key to store tokens.
      decodeTokenKey(options.env);
      return {
        authorizeUrl: authorizeUrl(config, oauthStates.issue()),
        expiresInSeconds: Math.round(STATE_TTL_MS / 1000),
      };
    },

    async completeLink(db: Db, code: string): Promise<void> {
      await exchangeCode({
        db,
        env: options.env,
        fetch: options.fetch,
        now: options.now,
        config: readKrogerConfig(options.env),
        code,
      });
    },

    async pushPlan(db: Db, input: PushInput): Promise<PushResult> {
      const store = requireStore(db, options.env);
      const plan = requirePlan(db, input.planId);
      const priced = await pricePlanFor(db, plan.planId);
      const modality: Modality = input.modality ?? 'PICKUP';

      const { send, skip } = intendToPush(priced.lines);
      const skipped = skip.map((line) => ({
        name: line.name,
        upc: line.upc,
        quantity: 0,
        productName: line.productName,
        lineCost: line.lineCost,
        reason: skipReason(line),
      }));

      const base = {
        planId: plan.planId,
        store: priced.store,
        modality,
        planSubtotal: priced.planSubtotal,
        extrasSubtotal: priced.extrasSubtotal,
        total: priced.total,
      };

      // Refusals come before the preview: each one names the fix, and none of
      // them touches the network.
      if (createAccountStore({ db, env: options.env, now: options.now }).describe() === null) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message:
            'no Kroger account is linked: run link_kroger_account, open the url it returns, approve access, then push again',
        });
      }
      if (send.length === 0) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `plan ${plan.planId} has no matched lines to push: price_meal_plan shows needs-pick and unmatched lines — resolve those first`,
        });
      }
      const duplicate = planAlreadyPushed(db, plan.planId);
      if (duplicate !== null) throw duplicate;

      if (!input.confirm) {
        return {
          ...base,
          confirmRequired: true,
          pushed: [],
          skipped,
          failed: [],
        };
      }

      const { client } = pricingDeps();
      const items = cartPayload(send);
      await writeCart({ client, tokens: tokens(db), store, items });
      recordPushes(db, plan.planId, send, modality, options.now);

      return {
        ...base,
        confirmRequired: false,
        pushed: send.map((line) => ({
          name: line.name,
          upc: line.upc,
          quantity: line.packs as number,
          productName: line.productName,
          lineCost: line.lineCost,
        })),
        skipped,
        failed: [],
      };
    },

    /** Spec §12 additions path: push explicit picks for needs-pick lines (or
     * extra candidates the human wants) into an already-priced, possibly
     * already-pushed plan. Every pick is validated against the line's stored
     * choices, and the ledger guards each UPC individually — the plan-level
     * guard would refuse additions to a pushed plan outright. */
    async pushChoices(db: Db, input: PushChoicesInput): Promise<PushChoicesResult> {
      const plan = requirePlan(db, input.planId);
      const modality: Modality = input.modality ?? 'PICKUP';
      // Stored state only: re-pricing here would overwrite the stored choices
      // the picks validate against (and the search cache may not cover them).
      const store = resolveStore(db, options.env);
      if (store === null) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'no store is set: run set_store (or search_stores) first',
        });
      }

      const base = {
        planId: plan.planId,
        store,
        modality,
      };

      if (createAccountStore({ db, env: options.env, now: options.now }).describe() === null) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message:
            'no Kroger account is linked: run link_kroger_account, open the url it returns, approve access, then push again',
        });
      }
      if (input.picks.length === 0) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'no picks to push: pass at least one {name, upc, quantity}',
        });
      }

      const stored = this.matches(db, plan.planId);
      const pushedUpcs = new Set(
        db
          .select({ upc: krogerCartPushes.upc })
          .from(krogerCartPushes)
          .where(eq(krogerCartPushes.planId, plan.planId))
          .all()
          .map((row) => row.upc),
      );

      const planned: PushLine[] = [];
      const failed: PushLine[] = [];
      for (const pick of input.picks) {
        const fail = (reason: string): void => {
          failed.push({
            name: pick.name,
            upc: pick.upc,
            quantity: 0,
            productName: null,
            lineCost: null,
            reason,
          });
        };
        const line = stored.find((match) => match.name === pick.name);
        if (line === undefined) {
          fail('no priced line with this name: price the plan first');
          continue;
        }
        const choice = line.choices.find((candidate) => candidate.upc === pick.upc);
        const isChosenUpc = line.upc === pick.upc;
        if (!isChosenUpc && choice === undefined) {
          fail('upc is not one of the stored choices for this line');
          continue;
        }
        if (!Number.isInteger(pick.quantity) || pick.quantity < 1) {
          fail('quantity must be a whole number of at least 1');
          continue;
        }
        if (pushedUpcs.has(pick.upc)) {
          fail(
            "this upc was already pushed for the plan: remove it manually in the Smith's app first",
          );
          continue;
        }
        planned.push({
          name: pick.name,
          upc: pick.upc,
          quantity: pick.quantity,
          productName: choice?.productName ?? line.productName,
          lineCost: choice?.lineCost ?? null,
        });
      }

      if (!input.confirm) {
        return { ...base, confirmRequired: true, planned, pushed: [], failed };
      }
      if (planned.length === 0) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `no valid picks: ${failed.map((f) => `${f.name} — ${f.reason}`).join('; ')}`,
        });
      }

      const { client } = pricingDeps();
      await writeCart({
        client,
        tokens: tokens(db),
        store,
        items: planned.map((line) => ({ upc: line.upc as string, quantity: line.quantity })),
      });
      recordPushes(
        db,
        plan.planId,
        planned.map(
          (line): PricedLine => ({
            name: line.name,
            isManual: false,
            quantityText: '',
            confidence: 'matched',
            upc: line.upc,
            productName: line.productName,
            sizeText: null,
            priceRegular: null,
            pricePromo: null,
            packs: line.quantity,
            lineCost: line.lineCost,
            leftover: null,
            leftoverUnit: null,
            ingredientSummary: null,
            cleanScore: null,
            choices: [],
          }),
        ),
        modality,
        options.now,
      );

      return { ...base, confirmRequired: false, planned, pushed: planned, failed };
    },

    unlink(db: Db): void {
      createAccountStore({ db, env: options.env, now: options.now }).clear();
    },
  };
}

type MatchRowValues = typeof krogerLineMatches.$inferInsert;

function toMatchRow(
  planId: number,
  groceryItemId: number,
  line: PricedLine,
  matchedAt: Date,
): MatchRowValues {
  return {
    planId,
    groceryItemId,
    upc: line.upc,
    productName: line.productName,
    sizeText: line.sizeText,
    priceRegular: line.priceRegular,
    pricePromo: line.pricePromo,
    packs: line.packs,
    lineCost: line.lineCost,
    confidence: line.confidence,
    choicesJson: line.choices,
    ingredientSummary: line.ingredientSummary,
    cleanScore: line.cleanScore,
    matchedAt,
  };
}

/** Replace the plan's match rows with this pricing run's, one per grocery line. */
function persistMatches(db: Db, planId: number, rows: MatchRowValues[]): void {
  db.transaction((tx) => {
    tx.delete(krogerLineMatches).where(eq(krogerLineMatches.planId, planId)).run();
    if (rows.length > 0) tx.insert(krogerLineMatches).values(rows).run();
  });
}

/** Convenience for the MCP tools, which are stateless per request. */
export function frequentItems(db: Db, limit?: number): FrequentItem[] {
  return createKrogerService({ env: {}, fetch: fetch, now: Date.now }).frequentItems(db, limit);
}
