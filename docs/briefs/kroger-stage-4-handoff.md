# K4 handoff — Kroger stage 2: OAuth linking + confirm-then-push

Branch `feat/kroger-stage-1`, not pushed or merged. Brief: `docs/briefs/kroger-stage-4-cart-push.md`;
spec: `docs/kroger-integration-spec.md` §4, §5, §8, §9, §10. Probe facts honoured: no API undo
(`CART-2012`), plain code + `state` (no PKCE), single-use refresh rotation.

## Landed

- **Migration 0004** (`0004_gray_reaper.sql`): `kroger_account`, `kroger_settings`,
  `kroger_line_matches`, `kroger_cart_pushes` — §4 columns exactly; tokens are ciphertext strings with
  `key_version`; plan-scoped rows cascade with the plan.
- **`crypto.ts`**: AES-256-GCM via `node:crypto`, fresh 12-byte nonce per write (`nonce|tag|ct`, base64).
  Missing/short/non-base64 `KROGER_TOKEN_KEY` → one-line instruction naming the variable and a generation
  command. Tamper/wrong-key decrypt fails closed without echoing the payload.
- **`account.ts`**: encrypted store (`load`/`describe`/`save`/`clear`), token manager with the 5-minute
  window, single-flight refresh, rotated refresh token persisted before hand-out, one forced refresh after a
  cart 401. Only a 400/401/403 grant refusal deletes the row; **429/5xx keep the account** (spec §5).
  Grant refusals are returned as values (`TokenGrantResult`), so no try/catch in business logic.
- **`oauth.ts` + `callback.ts`**: single-use `state`, 10-minute TTL, scope
  `cart.basic:write product.compact offline`, no PKCE params. `GET /kroger/callback` verifies state,
  exchanges the code, stores the row and renders "Kroger account linked — return to MealForge".
  Replay/expired state → 400 with a `link_kroger_account` instruction; no secrets in the HTML.
- **`settings.ts`**: one-row store config, settings first then `KROGER_LOCATION_ID`; `set_store` resolves
  name/chain via `GET /locations/{id}` and rejects unknown ids.
- **`push.ts` + service**: preview without `confirm` writes nothing; refusals (unlinked, no store, zero
  matched, plan already pushed) all precede any HTTP write; one `PUT /cart/add` per push; payload and ledger
  merged by UPC; one ledger row per pushed UPC; extras ride along but stay out of `planSubtotal`.
- **Retention**: pricing persists `kroger_line_matches`; `complete_meal_plan` deletes both plan-scoped
  tables; `sweepMatchRetention` drops rows older than 7 days and orphans on boot.
- **tRPC**: `status`, `searchStores`, `setStore`, `linkStart`, `unlinkKrogerAccount`, `matches`,
  `refreshMatches`, `pricePlan`, `pushCart`. **MCP**: `kroger_status`, `search_stores`, `set_store`,
  `link_kroger_account`, `unlink_kroger_account`, `push_grocery_cart` (18 tools total).

## Tests (real output)

    pnpm --filter @mealforge/api test
    Test Files  19 passed | 2 skipped (21)
         Tests  241 passed | 2 todo (243)

    pnpm lint → biome check, 142 files, no issues
    tsc --noEmit (apps/api) → exit 0

New spec files: `crypto`, `account`, `account.rotation`, `oauth`, `push`, `retention`, `logs` (log-capture,
§12.10). Extended: `service`, `router`, `db/migrations`, `mcp/mcp`. No existing expectation weakened.

## Needs a live check (agent must not run consent)

1. `link_kroger_account` → open `authorizeUrl` → approve → callback page → `kroger_status` shows `linked`.
2. `set_store` North Ogden `70600279`, then `push_grocery_cart({confirm:true})` lands in the Smith's cart.
3. Second push of the same plan refuses (ledger). Confirm manual removal in the Smith's app.
4. Real `cart/add` refusal body shape (fixtures synthesise `{errors:[{code,message}]}` — re-record if it differs).

## Left for stage 3/4

- PKCE as hardening once the public authorize endpoint is verified to accept it.
- `push_grocery_cart` always reports `failed: []`: a cart refusal is one all-or-nothing call, so partial
  failure cannot be observed — populate it if Kroger ever returns per-item results.
- UI (stage 4): cost chip, needs-pick picker, review sheet, pushed marker. `matches`/`refreshMatches` are
  the reads it needs; set `KROGER_TOKEN_KEY` in the operator environment before linking.
