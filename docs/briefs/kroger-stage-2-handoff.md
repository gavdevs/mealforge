# K2 handoff — Kroger stage 1 pure modules

Branch `feat/kroger-stage-1`, never pushed or merged. Spec: `docs/kroger-integration-spec.md`;
seams: K1 specs + `kroger-stage-2-implementation.md`.

## Implemented

- `grocery/aggregate.ts` — `AggregatedItem` gains `quantity: number | null` and `unit: string | null`
  (ml, g, the count unit, null for a bare count or to-taste line). `quantityText` is byte-identical;
  `VOLUME_ML`/`WEIGHT_G` exported so pack math reuses the one unit table.
- `kroger/match.ts` — `buildSearchTerm`, `parsePackSize`, `filterCandidates`, `matchLine`. Strips
  prep/quality words, parentheticals, leading count+unit; keeps form words incl. `boneless`. Drops
  out-of-stock, non-curbside under PICKUP, and canned/fresh, diced/whole, salted/unsalted,
  flavored/plain contradictions. `packs = ceil(need/pack)` in canonical units; promo only when
  `promo > 0 && promo < regular`; lowest `regularPerUnitEstimate` across sizes. `matched` needs full
  token coverage, a parsed size, no 15%-band form conflict; else `needs-pick` (≤3 choices); no
  survivors is `unmatched` with every price null. `clean_score = 100 − 8 × marker hits`, clamped,
  null without a statement.
- `kroger/cost.ts` — `pricePlan`: plan subtotal over non-manual lines, extras over manual, total =
  sum, leftover per line never subtracted, unpriced lines contribute 0 (non-manual ones in
  `unresolved`), cents-rounded.
- `kroger/cache.ts` — `createProductCache`: in-memory LRU (200), TTL 5 min off the injected clock,
  key `(locationId, lowercased term)`, no disk, in-flight map so concurrent identical searches share
  one upstream call.
- `kroger/config.ts` — `readKrogerConfig`, `requireStoreSettings`: env passed in, never read here.
  Missing values throw `TRPCError('PRECONDITION_FAILED')`, single line, naming the variable and
  "environment"/"restart"; no store names `search_stores` + `set_store`. Redirect defaults to
  `${APP_URL}/kroger/callback`.
- `kroger/token.ts` — `createTokenManager` factory keeping the spec's single-flight promise chain:
  stored token outside the 5-min window, refresh inside it, access/refresh/expiry/scope persisted
  before returning, concurrent callers share one POST, no tokens or logs in errors.
- `kroger/types.ts` — shared shapes. No barrel.

## Ambiguities resolved

1. `leftover` is in the pack's own unit (`leftoverUnit`); null when the size did not parse or the line
   had no numeric quantity.
2. Bare counts: `quantity` = raw count, `unit: null` (avoids inventing singular vs plural).
3. §6.1 `boneless` is kept — verified `boneless skinless chicken thighs` is unchanged.
4. Simpler band reading: `lineCost ≤ cheapest × 1.15` compared, identical forms are not a conflict;
   each marker substring costs 8.
5. Token factory kept; single-flight is the guarantee.

## Tests

No test file edited, added, skipped or deleted; `git diff --stat main...HEAD -- '*.test.ts'` shows the
six K1 spec files and nothing from K2. No permitted-correction test was needed — both corrected rules
already matched the specs.

    pnpm --filter @mealforge/api test
    Test Files  9 passed | 2 skipped (11)
         Tests  123 passed | 2 todo (125)

    pnpm lint → Checked 114 files in 25ms. No fixes applied. (clean)
    tsc --noEmit over src incl. specs → exit 0.

## Left ambiguous (for K3)

- Bare `oz` is priced as weight, `fl oz` as volume; a liquid at `oz` would price as weight. No
  fixture disagrees; no heuristic added.
- Family-mismatch (lb need vs `ct` pack) goes to `needs-pick`, not converted.
- `parsePackSize` covers the aggregate tables plus `ct/count/each/pk/bag/can/bunch/dozen/clove/slice`;
  multi-part sizes (`"2 x 12 oz"`) are unparsed → `needs-pick`.
- Encryption, DB rows, HTTP client, MCP/tRPC wiring, migration untouched (K3+).
