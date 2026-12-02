# Kroger / Smith's integration — research and plan

Status: research, not a spec. Researched 2026-12-01. No code written.
Next step: owner picks the decisions in §9, then this becomes `docs/kroger-integration-spec.md`.

---

## 1. Conclusion

**Feasible today, without a partner contract, using Kroger's Public API:**

- Search Smith's catalog with **store price, promo price, stock level, aisle, and pack size** — app credentials only, no user login.
- Find the Smith's `locationId` for the household's store.
- **Add items to the household's Smith's cart** by UPC — requires one-time user OAuth consent (PKCE authorization-code), then works unattended via refresh token.
- Rank products by price-per-unit and ingredient statement (conditional, see §6).

**Not possible (structurally, not "hard"):**

| Wanted | Public API | Notes |
| --- | --- | --- |
| Read / edit / clear the cart | ✗ | `PUT /v1/cart/add` only. Partner Cart API has CRUD; needs a Kroger contract. |
| Undo a bad push reliably | ✗ | Negative quantities are **rejected** with `CART-2012 "Quantity must be at least 1"` (probed live 2026-12-02), despite the FAQ. The only undo is the household removing items manually in the Smith's site/app. This is why confirm-then-push and the per-plan push ledger are mandatory. |
| See order history / what we bought | ✗ | Not exposed. This is why "typical items" must come from MealForge's own history. |
| Apply digital coupons / multi-buy (BOGO, B3G3) | ✗ | `promo` is the simple shelf/loyalty sale price. Bulk deals resolve at checkout. |
| Pick the store the cart goes to | ✗ | No store parameter on add-to-cart. Cart follows the account/site store — **unverified, day-1 test**. |
| Checkout, pickup slots, substitutions, item notes | ✗ | Partner / Seamless APIs only. |
| Sustainability / welfare / farmed-vs-wild data | — | Out of scope by owner decision; do not build it. |

**The cost feature is the valuable half, and it needs no user login at all.** Products + Locations with client-credentials covers "what would this plan cost at Smith's, and what's the cheapest acceptable version of it". Cart push is the second half and carries the OAuth + etiquette burden.

**Recommendation: build it inside MealForge** (`apps/api/src/features/kroger` + tools on the existing MCP server), not as a second MCP server. Reasoning in §7.

---

## 2. API surface — verified facts

Source: Kroger developer portal (developer.kroger.com) and its public reference, accessed 2026-12-01.

| API | Auth | Scope | Daily quota | What it returns |
| --- | --- | --- | --- | --- |
| Products | client_credentials | `product.compact` | 10,000 calls/day | `GET /v1/products?filter.term=&filter.locationId=&filter.limit=&filter.start=` — productId, upc, brand, description, categories, `items[]` (upc, size, `price.regular`, `price.promo`, `regularPerUnitEstimate`, `promoPerUnitEstimate`, `inventory.stockLevel` HIGH/LOW/TEMPORARILY_OUT_OF_STOCK, `fulfillment` {instore, curbside, delivery, shiptohome}), `aisleLocations[]`, images |
| Locations | client_credentials | `product.compact` | 1,600/day **per endpoint** | `GET /v1/locations?filter.zipCode.near=&filter.chain=&filter.radiusInMiles=` — locationId, chain, address, departments |
| Cart | authorization_code + PKCE | `cart.basic:write` | 5,000 calls/day | `PUT /v1/cart/add` body `{items:[{upc, quantity, modality: PICKUP\|DELIVERY\|SHIP}]}` |
| Identity | authorization_code | `profile.compact` | 5,000/day | Profile ID only as far as public docs describe; not needed for this feature |

Hard facts worth carrying into the spec:

- **Prices require `filter.locationId`.** Without it there is no price, no stock, no aisle. `filter.term` is a *fuzzy* search — result order can change between identical requests.
- **`productId` ≠ `upc`.** `aliasProductIds` exist; cart writes take UPC. The resolver must key on UPC.
- **Pack size is a string** (`"1 gal"`, `"12 ct"`, `"each"`), not structured. Unit-price estimates are per-unit dollars where Kroger provides them.
- **Certification environment cannot test cart or prices.** `api-ce.kroger.com` has no shopper accounts and returns `PRODUCT-4109-404 "No location was found"` when you pass a locationId. Cart, price and stock must be exercised against **Production** (datariot/kroger README; Kroger "API Basics").
- **App registration is self-serve**, one environment per app, credentials locked to it. Need a **Production** app with Product + Cart + Locations checked.
- **Tokens:** access token lifetime comes back as `expires_in`; refresh tokens are **single-use and rotate** ("the refresh token is invalidated once the client has used it"). Access token TTL is quoted as ~30 min by third-party clients but the official sample shows `expires_in: 172800` — treat `expires_in` as authoritative per response and never hardcode, refresh proactively at ~80% and reactively on 401.
- **Single-use refresh tokens are an architecture constraint.** Two independent processes refreshing the same account will log each other out. There must be exactly one owner of the token row.

Quota math for a household run: a 6-dinner plan ≈ 30–40 distinct grocery lines; 3 candidate searches each ≈ 120 product calls; three budget variants ≈ 350 calls. That is **~3.5% of the daily product quota per planning session**. The 20-idea exploration, if it prices every candidate, is the only thing that can get expensive (20 ideas × 8 lines × 3 searches = 480 calls) — still fine, but it must be a deliberate, capped step, not incidental.

---

## 3. Acceptable-use constraints that shape the design

Verbatim from Kroger's "Acceptable Use of Public APIs" (accessed 2026-12-01):

- Products: acceptable to display data as returned; **prohibited** to *"systematically scrape or gather response data to create a database"*, to *"track, share or store data derived from customer searches"*, and to compare prices against other retailers.
- Cart: acceptable to add items and *"temporarily store or cache data for displaying items added to a cart"*, with data terminated when the user is finished; **prohibited** to *"add items to a customer's cart without their knowledge… only add items that they are explicitly requesting within your experience"*.

Design consequences (non-negotiable):

1. **No product/price warehouse.** No nightly catalog sync, no price-history table, no cross-store price comparison UI. Short-lived cache only (in-memory or ≤5 min row TTL) to stop one conversation burning quota on repeat searches.
2. **A confirm step before the cart write.** The agent proposes the matched list, the household approves it, then we push. "Agent shops autonomously and quietly fills the cart" is against the terms — and also produces duplicate carts, since adds are additive and unreadable.
3. **Pushed-item records are per-plan and temporary.** Keep what we pushed (UPC, qty, price at push) for the life of the active plan so the UI can show it and so we do not double-push; purge on `complete_meal_plan` or after ~7 days.

---

## 4. Why the grocery bill jumped to $200

Not an API problem, and worth naming before designing anything:

- **Package rounding.** A recipe needing 1 lb of a 3 lb pack buys 3 lb. Across 6 dinners this is the single largest silent overspend.
- **No sharing across recipes.** Two recipes using cilantro → two bunches, unless the aggregator merges (MealForge's `aggregateIngredients` does merge *identical ingredient names*, which helps, but not "lime" vs "lime juice").
- **Staples and extras.** Cereal, household goods, restocks ride along in the same order and contaminate the comparison. The plan cost must be reported **separately** from an "extras" list.
- **Promos ignored.** Sale items are frequently the difference between the $150 and $200 week.
- **No unit-price comparison.** The $6.99 2 lb bag may beat the $3.49 12 oz bag; the API exposes per-unit estimates, so we can just compute it.

So the feature needs three numbers, not one: **plan cost**, **extras cost**, **total**. Today's order only has the third.

---

## 5. Design — the cost loop

Four stages, each independently shippable and each with a hard cap (cost is the binding constraint):

1. **Candidates (20).** Cheap model, no API calls. Generate 20 dinner ideas from household preferences, recent history (`list_meal_plans`, favorites), and an ingredient-overlap bias. Each candidate is a title + 6–10 canonical ingredient lines. No invented prices, ever.
2. **Structural screen (20 → 10).** Drop candidates outside the stated shape (meal types, effort, repeats). Free.
3. **Priced shortlist (10).** For each survivor, resolve ingredient lines to Smith's products at the household store and compute a package-based cost. ~30–60 product calls per candidate if done naively → batch with `search_products`-style multi-term calls where available; cap at 10 candidates.
4. **Assembly (10 → 3 plans).** Choose 5–7 meals that *maximize shared ingredients* under a cost ceiling. This is where the saving actually happens — the optimizer's objective is total cart cost, not per-recipe cost. Emit three variants (e.g. $120 / $150 / $180) with per-line breakdown and a one-line "why this is cheaper" note.

**Cost model** (per grocery line, after MealForge's aggregation):

```
need          = aggregated quantity in canonical unit (existing aggregate.ts already normalizes tsp/tbsp/cup/ml, g/oz/lb)
packs         = ceil(need_quantity_in_pack_units / pack_size)
line_cost     = packs × effective_price          // promo if promo > 0 and promo < regular, else regular
plan_cost     = Σ line_cost, minus value of pantry staples already on hand
leftover      = packs × pack_size − need         // report it; leftover is spent money that carries forward
```

Unknowns that will bite: pack sizes are display strings (`"each"`, `"12 ct"`, `"1 gal"`, `"2.5 lb"`); unit families must be parsed and failures must degrade to "1 pack, price shown, quantity unverified" rather than fabricating a number.

**Data MealForge already has vs. needs:**

| Need | Source |
| --- | --- |
| Ingredient lines + quantities | `recipeIngredients` ✓ |
| Merged shopping list | `groceryItems` ✓ (per plan) |
| "Typical items" / frequent purchases | `groceryItems` across **completed** plans + `isManual` items ✓ — new read-only tool |
| Smith's locationId, modality | new config (once per household) |
| Pantry / staples on hand | **missing** — smallest useful version is a free-text list of staples (oil, salt, rice, flour, spices) per household, excluded from costing and from the cart push |

Note: "typical items" cannot come from Kroger — there is no order history. MealForge's own plan history is the only honest source, and it gets better every week.

---

## 6. Ingredient → product matching, and "cleanest ingredients"

**Matching is the real engineering problem, not the API.** For each grocery line ("2 lb ground beef", "1 bunch cilantro") we must choose a UPC whose pack size satisfies the need at the best effective price. Approach:

- Search term = ingredient name + a unit/size hint derived from the aggregated quantity (`"ground beef 80/20"`, not `"ground beef"`).
- Rank candidates by: exact-ish name match → pack size covers need with least leftover → effective unit price → promo → stock level ≠ TEMPORARILY_OUT_OF_STOCK → ingredient score.
- Reject obviously wrong forms (diced vs. whole, canned vs. fresh, salted vs. unsalted butter) with a small synonym/stopword table; anything the resolver is unsure about is surfaced as **"needs a pick"** rather than guessed. A wrong UPC in a cart is worse than a blank line.

**Clean-ingredient scoring — conditional, three layers:**

1. **Kroger `nutritionInformation.ingredientStatement`** if the *public* products response actually populates it. The public reference sample shows the field, but Kroger's own public "Additional Response Data" list mentions only price, fulfillment, aisle and inventory — **`[UNVERIFIED — probe on day 1 with a real token]`**. If it is present, we already have ingredients text per UPC and no third party is needed.
2. **Open Food Facts by UPC** (`GET https://world.openfoodfacts.org/api/v2/product/{barcode}.json`, no key, ODbL data). Gives `ingredients_text`, `additives_tags`, `nova_group`, `nutriscore_grade`. Coverage is decent for national brands, weak for Kroger store brands and useless for loose produce. Its own docs warn the data is volunteer-contributed and not guaranteed accurate.
3. **Heuristics on brand + description** (Simple Truth / Organic / store brand, presence of "flavor", "color", "preservative", "syrup", "hydrogenated" in the ingredient text).

Score is a **tiebreaker, never a gate**: price first, ingredient quality second, and never a health claim in the UI. Explicitly excluded per owner: sustainability, animal welfare, farmed-vs-wild.

---

## 7. Where the code lives — options

| | A. First-party in MealForge | B. Community `kroger-mcp` as a second server | C. Hybrid |
| --- | --- | --- | --- |
| What it is | `features/kroger` in `apps/api`; tRPC for the app, MCP tools on the existing `/mcp`; SQLite token row | Run philosowaffle (Go/Docker/GPL-3.0) or CupOfOwls (Python/MIT) alongside MealForge; point Chef at both | Validate with B on day 1, then build A; keep B for ad-hoc/other clients |
| Chef wiring | zero new config — Chef already talks to `meals.loosewire.dev/mcp` | new MCP server + second OAuth link + second token store | as A after P0 |
| Costing that knows recipes/plans | ✓ direct DB access to ingredients, aggregation, history | ✗ generic product search; the agent must join two servers' outputs in-context | ✓ |
| Token ownership | one row, one refresher (required by single-use refresh tokens) | two independent refreshers → mutual logouts | one after P0 |
| App UI ("push this list") | ✓ tRPC + button | ✗ | ✓ |
| Effort | ~3–4 sessions (see §8) | ~half a session to wire, then permanently constrained | +half session |
| Rule 8/9 fit (community OSS first, no overlapping platform) | builds a feature the app must own anyway (grocery list + plan live here) | reuses OSS, but forks ownership of cart state | uses OSS to de-risk, then owns |

**Verdict: C, then A.** Do not stand up a permanent second MCP server: the cart-push feature belongs to the thing that owns the grocery list, and two token refreshers on one account is a real failure mode, not a style preference. Use an existing server once, in P0, purely to prove store binding and cart behaviour with the real Smith's account before writing any of it.

Existing servers, for reference:

| Repo | Lang / transport | License | Notes |
| --- | --- | --- | --- |
| philosowaffle/kroger-mcp | Go, Docker, streamable HTTP, optional OIDC | GPL-3.0 | 10 tools, preferred-store persistence, 5-min product cache, `add_to_cart` by UPC + modality. Closest to production-shaped. |
| CupOfOwls/kroger-mcp | Python FastMCP, stdio/HTTP | MIT, 81★ | 25+ tools incl. `bulk_search_products` (25 terms/call — useful for costing), local cart ledger. |
| datariot/kroger | Go, stdio | MIT | Smallest, cleanest; documents CE-vs-Production quirks and promo caveats honestly. |
| kroger-cart (PyPI) | Python CLI | MIT | MIT, single-shot "list → cart" JSON. Good reference for the batched add call. |

---

## 8. Phased plan

**P0 — credentials + reality check (½ session, no MealForge code).**
Register a Production app (Products + Cart + Locations), set redirect URI, run one community server against the real Smith's account. Answer four questions with evidence:

1. Does `GET /v1/products?filter.locationId=<smiths>` return `nutritionInformation.ingredientStatement`?
2. Does `PUT /v1/cart/add` land in the **Smith's** cart, or whichever store the account last used? (Add 1 cheap item, open the site.)
3. Is a negative `quantity` accepted, and does it decrement?
4. What is the real `expires_in`, and does refresh rotation behave as documented?

**P1 — read-only costing (1 session).** `features/kroger`: client-credentials token, products/locations client, 5-min cache, ingredient→UPC resolver, `POST /trpc/kroger.pricePlan`, MCP tool `price_meal_plan(planId)` returning per-line matched products, subtotal, leftover notes, and unmatched lines. No auth, no writes. **This is the whole budget feature and it ships without any risk.**

**P2 — cart push (1 session).** OAuth start/callback routes, single token row with one refresher, `POST /trpc/kroger.pushCart`, MCP tool `push_cart(planId)` with an explicit confirm argument. Per-plan push ledger; purge on plan completion.

**P3 — Chef loop (1 session + prompt work).** 20 candidates → screen → price → assemble 3 variants; new read-only tool `frequent_items` from completed plans; skill/tool descriptions that enforce "never invent prices" and "confirm before push".

**P4 — app UI (1 session).** Grocery page: cost chips per line, plan subtotal, "matched / needs a pick / unmatched" states, "Push to Smith's" with review sheet, and a visible "this list was pushed at HH:MM" marker.

**P5 — Light Phone (later).** Read-only cost + "push list" is realistic; OAuth inside a Kotlin client is not — the phone must delegate to the backend, which already holds the token.

---

## 9. Decisions needed from the owner

**Resolved 2026-12-01** (owner): D1 = first-party in MealForge with the tools on the existing `/mcp` — **no community server at all**, not even for validation. D2 = pickup. D3 = confirm-then-push. D4 = extras separate. D5 = revised: build ingredient data into the first costing release if the API returns it; otherwise a later stage web-searches **branded packaged goods only**, never single-ingredient produce. D6 = server-only OAuth. Full spec: `docs/kroger-integration-spec.md`.

The table below is the original pre-decision record, kept for context.

| # | Decision | Options | Default if silent |
| --- | --- | --- | --- |
| D1 | Architecture | (a) first-party in MealForge, (b) second MCP server, (c) hybrid P0-validation then first-party | (c) |
| D2 | Store + modality | Smith's pickup (default) / delivery / whichever the account uses | pickup at the household Smith's |
| D3 | Push etiquette | confirm-then-push (required by AUP) vs. push-and-notify (not permitted) | confirm |
| D4 | Extras | separate "extras" list excluded from plan cost, or one blended list | separate |
| D5 | Ingredient scoring | use Kroger nutrition if present, OFF fallback, or price-only for v1 | price-only v1, add scoring in P3 |
| D6 | Re-auth | who is allowed to start the OAuth flow (server-side redirect at meals.loosewire.dev) | web app only; phone never |

---

## 10. Risks and what would falsify this plan

- **Store binding is unverified.** If `cart/add` targets a store the household does not shop, the feature needs a "set store on the site first" instruction, and the cost model must use the *same* locationId as the cart — otherwise quoted prices and charged prices diverge.
- **Fuzzy search is unstable.** Same query, different order, different answer. Any optimization that assumes stable results will produce inconsistent budgets. Mitigation: freeze the chosen UPCs per plan at pricing time.
- **Post-tax, post-substitution totals will not match the estimate.** Delivery fees, taxes, substitutions and coupons are invisible pre-checkout. The UI must say "estimate at shelf prices" — never "your total will be $X".
- **Public nutrition may not exist.** If probe #1 fails and OFF coverage is thin for store brands, v1 ships price-only and the ceiling of "cleanest ingredients" is brand heuristics.
- **Terms change.** Acceptable use is the binding document, not the API docs. Re-read it before every phase that stores anything.

---

## 11. Sources (all accessed 2026-12-01)

- developer.kroger.com — Products/Locations/Cart/Identity overviews, API Basics, Quick Start, FAQ, Acceptable Use, Product API public reference, Refresh Token tutorial.
- github.com/philosowaffle/kroger-mcp — README + docs site (tools, env, limitations).
- github.com/CupOfOwls/kroger-mcp — README (tool list, local cart ledger, rate-limit table), MIT.
- github.com/datariot/kroger — README (CE vs Production quirks, promo caveats, PKCE, write-only cart), MIT.
- pypi.org/project/kroger-cart — README (batched add, "first search result" matching, cart-write-only).
- openfoodfacts.github.io/openfoodfacts-server/api — API v2/v3, rate limits, licensing.
- Repo evidence: `apps/api/src/features/{grocery,plans,recipes}`, `apps/api/src/mcp/server.ts`, `apps/api/src/db/schema.ts`, `apps/web/src/routes/grocery.tsx`.
