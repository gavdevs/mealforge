// Push ledger and confirm-then-push: spec §8, §9 and §12.4–§12.6, plus the
// stage-0 probe facts (2026-12-02):
//
//   - PUT /cart/add is additive and the cart cannot be read, and a negative
//     quantity is rejected (CART-2012). There is NO API undo, so confirmation
//     and this ledger are the only safeguards.
//   - One cart call per push (the daily quota is 5,000).
//   - Extras (`is_manual = 1`) ride along but never enter the plan subtotal.
//   - needs-pick and unmatched lines are skipped and reported, never guessed.

import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';

import type { Db } from '../../db/client';
import { krogerCartPushes } from '../../db/schema';
import type { CartItem, KrogerClient } from './client';
import type { Modality, PricedLine, PricedPlan } from './types';

export interface PushLine {
  name: string;
  upc: string | null;
  quantity: number;
  productName: string | null;
  lineCost: number | null;
  reason?: string;
}

export interface PushResult {
  planId: number;
  store: PricedPlan['store'];
  modality: Modality;
  confirmRequired: boolean;
  pushed: PushLine[];
  skipped: PushLine[];
  failed: PushLine[];
  planSubtotal: number;
  extrasSubtotal: number;
  total: number;
}

export interface PushPlanOptions {
  planId: number;
  confirm: boolean;
  modality: Modality;
}

/** The lines that may be sent: matched, with a UPC and at least one pack. */
export function intendToPush(lines: PricedLine[]): { send: PricedLine[]; skip: PricedLine[] } {
  const send: PricedLine[] = [];
  const skip: PricedLine[] = [];
  for (const line of lines) {
    const pushable =
      line.confidence === 'matched' && line.upc !== null && line.packs !== null && line.packs > 0;
    (pushable ? send : skip).push(line);
  }
  return { send, skip };
}

export function skipReason(line: PricedLine): string {
  if (line.confidence === 'needs-pick') return 'needs a pick: price it again and choose a product';
  if (line.confidence === 'unmatched') return 'no product matched: it needs a different name';
  return 'no price for this line';
}

export function planAlreadyPushed(db: Db, planId: number): TRPCError | null {
  const existing = db
    .select({ id: krogerCartPushes.id })
    .from(krogerCartPushes)
    .where(eq(krogerCartPushes.planId, planId))
    .get();
  if (existing === undefined) return null;
  return new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      `plan ${planId} was already pushed to the cart: the cart cannot be read or decremented through the API, ` +
      "so items must be removed manually in the Smith's app. Revise the plan and push it under a new plan if you need a second cart.",
  });
}

const cents = (value: number | null): number | null =>
  value === null ? null : Math.round(value * 100) / 100;

/** One ledger row per pushed UPC; sums the cost when two lines share a product. */
export function recordPushes(
  db: Db,
  planId: number,
  lines: PricedLine[],
  modality: Modality,
  now: () => number,
): void {
  if (lines.length === 0) return;
  const pushedAt = new Date(now());
  const merged = new Map<string, PricedLine & { price: number | null }>();
  for (const line of lines) {
    const upc = line.upc as string;
    const existing = merged.get(upc);
    if (existing === undefined) {
      merged.set(upc, { ...line, price: line.lineCost });
      continue;
    }
    existing.packs = (existing.packs as number) + (line.packs as number);
    existing.price =
      existing.price === null || line.lineCost === null
        ? null
        : cents(existing.price + line.lineCost);
  }

  db.insert(krogerCartPushes)
    .values(
      [...merged.values()].map((line) => ({
        planId,
        upc: line.upc as string,
        quantity: line.packs as number,
        productName: line.productName ?? line.name,
        priceAtPush: line.price,
        modality,
        pushedAt,
      })),
    )
    .run();
}

/**
 * The cart payload, merged by UPC: a manual extra can name the same product as
 * a plan line, and the same UPC twice in one cart/add is at best a coin flip.
 * One entry — and later one ledger row — per UPC.
 */
export function cartPayload(lines: PricedLine[]): CartItem[] {
  const byUpc = new Map<string, CartItem>();
  for (const line of lines) {
    const upc = line.upc as string;
    const quantity = line.packs as number;
    const existing = byUpc.get(upc);
    if (existing === undefined) byUpc.set(upc, { upc, quantity });
    else existing.quantity += quantity;
  }
  return [...byUpc.values()];
}

export async function writeCart(options: {
  client: KrogerClient;
  tokens: { accessToken(): Promise<string>; accessTokenAfter401(stale: string): Promise<string> };
  store: PricedPlan['store'];
  items: CartItem[];
}): Promise<void> {
  const token = await options.tokens.accessToken();
  const first = await options.client.addToCart(token, options.items, options.store.locationId);
  // Spec §5: exactly one forced refresh after a 401, then a single retry.
  const fresh =
    first.status === 'unauthorized' ? await options.tokens.accessTokenAfter401(token) : token;
  const second =
    first.status === 'unauthorized'
      ? await options.client.addToCart(fresh, options.items, options.store.locationId)
      : first;
  if (second.status === 'ok') return;
  throw new TRPCError({
    code: second.status === 'unauthorized' ? 'UNAUTHORIZED' : 'BAD_GATEWAY',
    message: second.message,
  });
}
