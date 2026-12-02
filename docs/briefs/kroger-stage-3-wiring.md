# K3 brief — Kroger stage 1: wiring (migration + tRPC + MCP read tools)

Prepared ahead of the owner's `go K3`. Run with OMP on `feat/kroger-stage-1`.
Pure modules from K2 are done and green (123 passed / 0 failed). This brief connects them.

## Recorded fixtures replace synthetic ones (probe 2026-12-02)

The stage-0 probe ran against Production. Real payloads are committed at
`apps/api/src/features/kroger/__fixtures__/recorded/` — **read `recorded/README.md` first**; the documented
response shape was wrong in five places:

1. `nutritionInformation` is an **array** of panels (take `[0]`, tolerate empty); `ingredientStatement` is
   populated on the public tier for ~70% of products.
2. Item identity is `items[].itemId` (= UPC), not `items[].upc`.
3. `price.promo` appears **only** on sale items; absence means no promo. Values are dollar numbers.
4. **No `regularPerUnitEstimate`** — unit price is computed from the parsed size (K2 already does this).
5. `fulfillment` is camelCase (`inStore`).

Consequences for this stage:

- Replace the synthetic `__fixtures__/productsResponse.ts` content with loaders over `recorded/*.json`
  (keep the synthetic module's export names so the K1/K2 tests keep passing, or adapt the imports and say so).
- Extend `parsePackSize` to cover every recorded format: `8 ct / 30.4 ounce`, `3 ct / 1 lb`, `1/2 gal`,
  `16.9 fl oz`, `1 ct`, `ounce` spelled out. Add failing specs for each recorded format **first**.
- Unit-price ranking uses the computed price-per-canonical-unit, never an API field.


## What exists

- `features/kroger/{match,cost,cache,config,token}.ts` — implemented, tested, injected clock/fetch.
- `grocery/aggregate.ts` — returns canonical `quantity` + `unit` alongside `quantityText`.
- Spec: `docs/kroger-integration-spec.md` §3a (config), §4 (data model), §8 (interfaces), §9 (retention).
- `apps/api/src/mcp/server.ts` (existing tools + wiring pattern), `apps/api/src/trpc.ts`,
  `apps/api/src/db/schema.ts`, `apps/api/src/db/migrations/` (drizzle-kit generate).
- Deployment note: the production container runs `migrateDb` on boot (see `apps/api/src/index.ts`).

## Scope — read-only costing, end to end. Nothing else.

1. **Migration** (drizzle-kit): `grocery_items` gains `quantity real` (nullable) and `unit text` (nullable).
   `plans/service.ts` persists the aggregate's canonical values on every push; existing rows stay null
   (never backfilled from `quantityText` — that is reverse-parsing, and it is wrong). A test pins that a
   re-push of an unchanged plan does not disturb checked state (existing behaviour, now with the new columns).
2. **Kroger HTTP client** (`features/kroger/client.ts`): Products + Locations only, app credentials only,
   base URL from env (`KROGER_API_BASE`, default `https://api.kroger.com/v1`), auth header from
   `createTokenManager`-equivalent client-credentials path (no refresh token exists for this grant — a token
   is fetched when absent or expired, single-flight, no rotation). Quota discipline: one search per line,
   cache through `createProductCache`, `filter.limit=10`. Fetch is injected; unit tests fake it (external
   boundary — mocking allowed by `AGENTS.md`).
3. **Service** (`features/kroger/service.ts`): `pricePlan(planId)` — loads the plan's grocery lines,
   resolves + prices each line through match/cost/cache, returns the §7 shape (planSubtotal, extrasSubtotal,
   total, per-line matches with confidence + leftover + cleanScore, unresolved list). Persists nothing
   except the in-memory cache (§9: no product rows on disk).
4. **tRPC** `features/kroger/router.ts`: `status`, `pricePlan({planId?})` (defaults to the active plan).
   Errors are the §3a instructions, never stack traces.
5. **MCP tools** on the existing server (`mcp/server.ts`): `price_meal_plan(planId?, store?)` and
   `frequent_items(limit?)` (top grocery names across completed plans, read-only). Tool descriptions state
   prices are estimates at shelf prices, are not totals, and that no cart write exists yet.
6. **Tests first** per house rules: failing specs for the client (fake fetch), service (fixture lines →
   priced plan), router, and the migration/service persistence of `quantity`/`unit`.

## Non-goals

- No OAuth, no cart push, no UI, no Light Phone work, no Chef prompt changes.
- No network in any test. No new dependency.
- No catalog persistence: nothing writes Kroger data to disk, ever (Kroger acceptable use).

## Acceptance

1. `pnpm --filter @mealforge/api test` → 0 failed, all prior tests still pass; migration test included.
2. `pnpm lint` clean; `tsc --noEmit` exit 0.
3. `git diff --stat` shows no edits to `apps/web`, no OAuth/cart code, no credentials anywhere.
4. `mcp.test.ts` covers the two new tools' descriptions and error behaviour.
5. Commit on `feat/kroger-stage-1`; **no push, no merge**. Handoff to
   `docs/briefs/kroger-stage-3-handoff.md` (≤60 lines): what each layer does, the real test summary,
   and the exact `price_meal_plan` output shape an agent (Chef) will see.

## Known unknowns this stage must respect

- `nutritionInformation.ingredientStatement` presence is **unverified** — the client must tolerate its
  absence and `cleanScore` stays null (K1 fixtures already pin this).
- Real store `locationId` unknown until the stage-0 probe; everything must work from fixtures.
- No retry-on-429 logic beyond surfacing the daily-limit message.
