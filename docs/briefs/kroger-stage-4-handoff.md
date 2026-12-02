# K4 handoff — Kroger stage 2: OAuth linking + confirm-then-push

Branch `feat/kroger-stage-1`, not pushed or merged. Brief: `docs/briefs/kroger-stage-4-cart-push.md`;
spec: `docs/kroger-integration-spec.md` §4/§5/§8/§9/§10. Probe facts honoured: no API undo (`CART-2012`),
plain code + `state` (no PKCE), single-use refresh rotation.

## Landed

- **Migration 0004** (`0004_gray_reaper.sql`): `kroger_account`, `kroger_settings`,
  `kroger_line_matches`, `kroger_cart_pushes` — §4 columns exactly; tokens are ciphertext strings with
  `key_version`; plan-scoped rows cascade with the plan.
- **`crypto.ts`**: AES-256-GCM via `node:crypto`, fresh nonce per write (`nonce|tag|ct`, base64). Bad/missing
  `KROGER_TOKEN_KEY` → one-line instruction; tamper/wrong-key fails closed without echoing the payload.
- **`account.ts`**: encrypted store, 5-minute refresh window, single-flight refresh, rotated refresh token
  persisted before hand-out, one forced refresh after a cart 401. Only a 400/401/403 grant refusal deletes the
  row; **429/5xx keep the account**. Refusals are values (`TokenGrantResult`) — no try/catch in business logic.
- **`oauth.ts` + `callback.ts`**: single-use `state`, 10-minute TTL, scope
  `cart.basic:write product.compact offline`, no PKCE. `GET /kroger/callback` exchanges the code, stores the
  row, renders one line; replay/expired → 400 naming `link_kroger_account`; no secrets in the HTML.
- **`settings.ts`**: one-row store config, settings first then `KROGER_LOCATION_ID`; `set_store` resolves
  name/chain via `GET /locations/{id}`.
- **`push.ts` + service**: preview without `confirm` writes nothing; refusals (unlinked, no store, zero
  matched, plan already pushed) precede any HTTP write; one `PUT /cart/add`; payload and ledger merged by UPC;
  extras ride along but stay out of `planSubtotal`.
- **Retention**: pricing persists `kroger_line_matches`; `complete_meal_plan` deletes both plan-scoped tables;
  `sweepMatchRetention` drops 7-day-old and orphan rows on boot.
- **tRPC**: `status`, `searchStores`, `setStore`, `linkStart`, `unlinkKrogerAccount`, `matches`,
  `refreshMatches`, `pricePlan`, `pushCart`. **MCP**: `kroger_status`, `search_stores`, `set_store`,
  `link_kroger_account`, `unlink_kroger_account`, `push_grocery_cart` (18 tools total).

## Tests (real output)

    pnpm --filter @mealforge/api test
    Test Files  19 passed | 2 skipped (21)
         Tests  242 passed | 2 todo (244)

    pnpm lint → 142 files, no issues;  tsc --noEmit (apps/api) → exit 0

New specs: `crypto`, `account`, `account.rotation`, `oauth`, `push`, `retention`, `logs` (§12.10). Extended:
`service`, `router`, `db/migrations`, `mcp/mcp`. No existing expectation weakened.

## Needs a live check (agent must not run consent)

1. `link_kroger_account` → approve → callback → `kroger_status` shows `linked`.
2. `set_store` `70600279`, then `push_grocery_cart({confirm:true})` lands in the Smith's cart.
3. Second push of the same plan refuses; confirm manual removal in the Smith's app.
4. Real `cart/add` refusal body (fixtures synthesise `{errors:[{code,message}]}` — re-record if it differs).

## Left for stage 3/4

- PKCE as hardening once the public authorize endpoint is verified to accept it.
- **Ledger policy override:** spec §12.6 says a re-push should warn, skip UPCs already in the ledger and
  push the rest. The newer K4 brief item 4 requires `PRECONDITION_FAILED` for the *whole* plan, and that is
  what shipped: with no API undo (CART-2012) a partially pushed plan is unrecoverable, so a second push is
  refused outright. §12.6 is therefore deliberately not met; revisit only if Kroger ships cart reads.
- `push_grocery_cart` re-prices rather than reading `kroger_line_matches`, so preview and write agree and an
  edited plan cannot push stale quantities; `matches`/`refreshMatches` expose the persisted rows.
- `push_grocery_cart` always reports `failed: []`: one all-or-nothing call, so partial failure is unobservable.
- UI (stage 4): cost chip, needs-pick picker, review sheet, pushed marker — `matches`/`refreshMatches` are
  the reads it needs. Set `KROGER_TOKEN_KEY` in the operator environment before linking.
