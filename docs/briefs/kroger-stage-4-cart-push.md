# K4 brief — Kroger stage 2: OAuth linking + cart push (confirm-then-push)

Prepared 2026-12-02 after the owner's `dispatch K4`. Run with OMP on `feat/kroger-stage-1`
(K3 landed at `37da4c8`: 168 passed / 2 todo, lint + tsc clean, no new dependencies).
Spec: `docs/kroger-integration-spec.md` — §4 (data model), §8 (interfaces), §9 (retention),
§10 (acceptance). Read §4 and §8 first; this brief only adds stage-specific detail.

## Probe facts this stage must respect (all verified live 2026-12-02)

1. **No API undo.** `PUT /v1/cart/add` with `quantity: -1` → HTTP 400 `CART-2012 "Quantity must be
   at least 1"`. The cart is write-only and unreadable. The push ledger is the only double-push
   guard; manual removal in the Smith's app is the only recovery path. This is why confirm-then-push
   is mandatory, not etiquette.
2. **Plain authorization code + `state` works** (consented and pushed to the real cart end-to-end).
   PKCE on the public authorize endpoint is unverified — do **not** implement PKCE; plain code +
   single-use `state` is the verified path. Note PKCE as a possible later hardening.
3. App access tokens (`expires_in=1800`) come from `token.ts` today (client-credentials). **User**
   tokens are a different grant: `authorization_code` exchange, then refresh with **single-use
   rotation** — the response's `refresh_token` replaces the stored one on every refresh. Two writers
   refreshing the same account can kill the chain; the token module must serialize refreshes
   (single-flight) and persist the rotated token before the next call.
4. Cart binds to the account's selected store — North Ogden `70600279`, the same store the cost
   model quotes. The push tool reports which store it targets.

## What exists

- `features/kroger/{client,service,router,token,config,match,cost,cache,types}.ts` + tests, all green.
- `mcp/server.ts` registers `price_meal_plan`, `frequent_items`; `buildApp(db, krogerEnv?, krogerFetch?)`
  injects env/fetch for tests.
- `plans/service.ts` persists canonical `quantity`/`unit` (migration 0003). `runs migrateDb` on boot.
- Match confidence: `matched` | `needs-pick` (null lineCost) | `unmatched`. `isManual` marks extras.

## Scope — stage 2 only. No UI, no web changes.

1. **Migration 0004** (drizzle-kit): `kroger_account` (single row id=1), `kroger_settings`
   (single row id=1), `kroger_cart_pushes` — exactly the §4 columns (tokens AES-256-GCM ciphertext
   with per-row nonce + `key_version`; ledger rows plan-scoped with `pushed_at`). Failing migration
   test first.
2. **Token store + crypto** (`features/kroger/` — new module, e.g. `account.ts` or extend `token.ts`):
   AES-256-GCM encrypt/decrypt with `node:crypto` (built-in — **no new dependency**), key from
   `KROGER_TOKEN_KEY` (32-byte base64; missing/short key → config-style instruction error, never a
   stack trace). Account token manager: exchange code, refresh with rotation + single-flight,
   decrypt only inside the module. Failing specs first (fake fetch).
3. **OAuth flow**: `link_kroger_account` → `{authorizeUrl, expiresInSeconds}` (scopes
   `cart.basic:write product.compact offline` — check: `offline` may be implied for
   authorization_code; request what the docs list for refresh, and if unsure request
   `cart.basic:write product.compact` as the probe did). Single-use `state`, 10-minute TTL.
   **`GET /kroger/callback`** on the existing Hono app: verify state, exchange code, write the
   token row, render one-line HTML ("account linked — return to MealForge"). No secrets in the
   response. Injected fetch for tests.
4. **Push service**: `pushPlan(planId, {confirm, modality})` — without `confirm: true` returns the
   preview and performs **zero HTTP writes** (test pins this). With confirm: one `cart/add` call
   (≤5,000/day) for all `matched` lines **plus `isManual` extras** (extras ride along, but are
   excluded from planSubtotal per D4); `needs-pick` and `unmatched` lines are skipped and reported,
   never guessed. Writes one `kroger_cart_pushes` row per pushed UPC. Refuses
   `PRECONDITION_FAILED` when: account unlinked (error says run link_kroger_account), no store set
   (error names `search_stores` + `set_store`), plan has zero matched lines, **or a ledger push for
   the plan already exists** (error says the cart cannot be read or decremented — items must be
   removed manually in the Smith's app). Completing a plan deletes its `kroger_line_matches` and
   `kroger_cart_pushes`; add the 7-day orphan sweep per §9.
5. **Settings**: `kroger_settings.locationId` persisted via tRPC `set_store`; the cost/push path
   reads the settings row first, `KROGER_LOCATION_ID` env as fallback; with neither, `price_meal_plan`
   fails with the instruction message (§10 #11 — add the failing test if not already pinned).
   `unlink` tRPC/tool action deletes the account row (test: unlink then push → refusal).
6. **tRPC + MCP**: tRPC `set_store`, `link_kroger_account`, `push_grocery_cart`, `unlink_kroger_account`.
   MCP tool `push_grocery_cart({planId?, confirm?, modality?})` → `{pushed[], skipped[], failed[]}`
   plus `store` in the result. Tool description: confirm required, prices/pushes target the
   household's Smith's store, a wrong push can only be fixed by removing items manually in the
   Smith's app (no API undo).

## Constraints (unchanged)

- Tests first for everything new; fake fetch/injected deps; **no network in tests**; no new
  dependencies (`node:crypto` is allowed); Node 22 (PATH already correct); Biome clean;
  `tsc --noEmit` exit 0; no UI or web changes; no OAuth/consent runs from the agent; no real
  credentials in code, tests, fixtures, or logs.
- Do **not** weaken or edit existing test expectations; extend them only per spec.
- Commit on `feat/kroger-stage-1`, do not push or merge. Write `docs/briefs/kroger-stage-4-handoff.md`
  (under 60 lines): what landed, real test/lint/tsc output, what needs a live check (consent →
  callback → linked status), and anything left for stage 3/4.
