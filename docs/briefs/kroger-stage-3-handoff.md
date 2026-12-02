# K3 handoff — Kroger stage 1: wiring (read-only costing, end to end)

Branch `feat/kroger-stage-1`, not pushed or merged. Spec: `docs/kroger-integration-spec.md`; brief:
`docs/briefs/kroger-stage-3-wiring.md`.

## Layers

- **Migration 0003** (`db/migrations/0003_optimal_baron_strucker.sql`): `grocery_items` gains nullable
  `quantity real` + `unit text`. Existing rows stay null — never backfilled from `quantity_text`.
  `plans/service.ts` writes the aggregate's canonical values on every push (insert and update);
  re-push of an unchanged plan keeps checked state and the new columns. `runs migrateDb` on boot in production.
- **Fixtures**: `__fixtures__/productsResponse.ts` etc. now load the recorded stage-0 payloads in
  `recorded/` through the client's boundary schemas. Synthetic shapes are gone.
- **HTTP client** (`features/kroger/client.ts`): Products + Locations, app credentials (client-credentials
  token, single-flight, cached until expiry, `expires_in` 1800), base URL from `KROGER_API_BASE`
  (default `https://api.kroger.com/v1`). Injected fetch; no test touches the network.
- **Service** (`features/kroger/service.ts`): `createKrogerService({env, fetch, now})` with
  `pricePlan(db, planId?)`, `status()`, `frequentItems(db, limit?)`. Each line flows through
  `buildSearchTerm` → product cache (`createProductCache`, in-memory LRU, TTL 5 min, one search per
  unique term) → `matchLine` → `cost.pricePlan`. Persists nothing; §3a errors are single-line
  instructions (config checked before plan lookup). `frequent_items` = names across **completed** plans only.
- **tRPC** (`features/kroger/router.ts`, mounted as `kroger` in `trpc.ts`): `status`,
  `pricePlan({planId?})` (defaults to the active plan). `createKrogerRouter(deps?)` factory for tests.
- **MCP** (`mcp/server.ts`): two new read-only tools, `price_meal_plan` and `frequent_items`.
  `buildApp(db, krogerEnv?, krogerFetch?)` injects env/fetch for tests; production defaults to
  `process.env`/`fetch`.

## Match-layer corrections from the recording

- `matchLine` narrows survivors to products covering every term token ("whole milk" now matches the
  Whole Milk gallon, `0001111040138`, instead of hitting the 15% band against 2% milk).
- `VOLUME_ML` gained `gal`, `qt`, `pt` aliases so a `1 gal` ingredient canonicalises to 3785.41 ml.

## Tests (real output)

    pnpm --filter @mealforge/api test
    Test Files  12 passed | 2 skipped (14)
         Tests  168 passed | 2 todo (170)

    pnpm lint  → biome check, 127 files, no issues
    tsc --noEmit (apps/api) → exit 0

New spec files: `kroger/client.test.ts`, `kroger/service.test.ts`, `kroger/router.test.ts`; additions to
`kroger/match.test.ts`, `plans/service.test.ts`, `db/migrations.test.ts`, `mcp/mcp.test.ts`.

## `price_meal_plan` output shape (what Chef sees)

```json
{
  "planId": 1,
  "displayName": "Meal Plan 1",
  "store": { "locationId": "70600279", "chain": "", "storeName": "", "modality": "PICKUP" },
  "estimate": true,
  "planSubtotal": 24.67,
  "extrasSubtotal": 0,
  "total": 24.67,
  "lines": [
    {
      "name": "ground beef", "isManual": false, "quantityText": "1½ lb",
      "confidence": "matched",
      "upc": "0001111063987", "productName": "Kroger® 80/20 Ground Beef Patties",
      "sizeText": "8 ct / 30.4 ounce", "priceRegular": 12, "pricePromo": null,
      "packs": 1, "lineCost": 12, "leftover": 6.4, "leftoverUnit": "ounce",
      "ingredientSummary": "Beef.", "cleanScore": 100, "choices": []
    }
  ],
  "unresolved": []
}
```

`confidence` is `matched` | `needs-pick` (≤3 `choices`, null `lineCost`) | `unmatched` (also null
prices). `unresolved` lists unpurchasable non-manual lines. All prices are **estimates at shelf
prices — not totals, not checkout prices; no cart write exists yet** (stated in the tool description).

## Left for stage 2

OAuth account linking, `push_grocery_cart`, needs-pick picker in the UI, `kroger_settings` persistence
(store currently comes from `KROGER_LOCATION_ID` env only).
