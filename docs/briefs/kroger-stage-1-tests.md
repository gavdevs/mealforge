# K1 brief — Kroger stage 1: failing tests from the spec

Run this with OMP directly (`omp -p`, `--cwd /home/gav/Projects/mealforge`). It is a **tests-only** brief:
no implementation, no network, no credentials.

Spec of record: `docs/kroger-integration-spec.md` (commit `84a8897`). Evidence and API facts:
`docs/kroger-integration-research.md`. Self-host decisions: `docs/multi-tenant-auth-plan.md` §0.

---

## Why

The owner's grocery order came in at ~$200 against a ~$150 normal week, and he cannot tell whether that was the
meal plan or the cereal riding along. The fix is to price a plan at the actual store *before* buying it. He and his
wife shop almost exclusively at Smith's (a Kroger banner, so the Kroger Public API reaches it), and he wants Chef
to pick recipes against a budget instead of picking them blind.

## This brief is tests ONLY

`AGENTS.md`: *"Session 1: Write failing tests from the spec. Do not implement. […] If you see implementation before
tests exist, stop and ask for the spec."* This is session 1. Implementation is a separate run.
If the spec is ambiguous or wrong somewhere, **say so and stop** — do not guess and encode the guess in a test.

## What already exists (read before writing a line)

- `apps/api/src/features/grocery/aggregate.ts` already normalises units into canonical totals (`bucket.total`: ml
  for volume, g for weight, raw count for countables) and then **throws the number away** after formatting
  `quantityText`. The cost model needs it, so the spec adds `quantity` (real) and `unit` (text) to `grocery_items`
  — the aggregation already produces exactly those values.
- `apps/api/src/features/grocery/service.ts` returns `GroceryItemRow`; `apps/api/src/db/schema.ts` has
  `groceryItems` with `quantityText`, `isManual`, `normalizedKey`.
- `apps/api/src/features/plans/service.ts` derives the list via `aggregateIngredients`.
- `apps/api/src/mcp/server.ts` is where tools live; `apps/api/src/trpc.ts` registers routers.
- Conventions: vitest, tests sit next to what they test, no mocking internal modules (mock the network boundary
  only), behaviour-named tests.

## Constraints that are not negotiable

- **Self-hosted, one household per instance.** No auth, no households table, no tenant scoping. One Kroger account
  row, one store row.
- **No catalog database.** Kroger's acceptable use forbids gathering product responses into a database. Cache is
  in-memory, TTL 5 minutes, keyed by `(locationId, term|upc)`. Tests must pin the TTL behaviour.
- **Pickup**, and **never invent a price**: an unresolved line contributes `0` and reports itself.
- **Extras are separate**: `isManual = 1` lines are excluded from the plan subtotal, included in the total.
- **Node 22** for `better-sqlite3` (ABI-bound). In a backgrounded shell prefix `PATH="/usr/sbin:/usr/bin:$PATH"` —
  the mise default is Node 26 and the DB will fail to load.

## Mission — write these failing tests

Create `apps/api/src/features/kroger/` test files (and nothing but tests + fixtures). Every test must express one
of the spec's acceptance criteria (§12) or a rule in §6/§7/§9.

1. **Aggregation exposes canonical quantities** (`grocery/aggregate.test.ts` additions): volume lines return a
   `quantity` in ml and `unit: 'ml'`; weight in g; countables keep their count unit; `quantityText` output is
   unchanged from today. To-taste lines (`quantity: null`) stay null.
2. **Term building** (`kroger/match.test.ts`): prep/quality words stripped (`fresh`, `chopped`, `large`, leading
   counts, parentheticals); form words kept (`ground`, `whole`, `unsalted`, `canned`, `frozen` — a `canned`
   ingredient must not match a fresh product and vice versa); a size hint is appended only for countables
   (`"eggs"` → includes a dozen hint; `"2 lb ground beef"` does not get a count hint).
3. **Candidate filtering**: `inventory.stockLevel === 'TEMPORARILY_OUT_OF_STOCK'` rejected; a product whose
   `fulfillment.curbside` is false rejected when the store's modality is PICKUP; form contradictions rejected via
   the description.
4. **Pack math** (§6.4): need 1.5 lb against a 1 lb pack → 2 packs; against a 3 lb pack → 1; a pack size that
   cannot be parsed → confidence `needs-pick` with **no** `lineCost`; `promo > 0 && promo < regular` → promo used;
   `promo` absent or 0 → regular; several sizes of the same item → lowest unit price wins.
5. **Confidence** (§6.5): `matched` / `needs-pick` (unparsed size, or two candidates within 15% of cost with
   different forms) / `unmatched` (no candidates). `needs-pick` carries the top 3 candidates; `unmatched` carries
   no price at all.
6. **Cost model** (§7): `planSubtotal` sums only `is_manual = 0` lines; `extrasSubtotal` only `is_manual = 1`;
   `total` is their sum; `leftover` is reported per line and never subtracted; an unmatched line contributes 0 and
   appears in the unresolved list.
7. **Cache TTL** (§9): two identical searches inside 5 minutes make exactly one upstream request; after the TTL,
   two. Inject the clock — do not `sleep` in a test.
8. **Configuration errors are instructions, not stack traces** (§3a): missing `KROGER_CLIENT_ID` names the
   variable; pricing with no store row names `search_stores` + `set_store`. Assert on message content.
9. **Token refresh is single-flight and rotates** (§5, §12.7): concurrent callers during a refresh cause exactly
   one token request, and the returned `refresh_token` replaces the stored one. Fake the HTTP boundary.

## Fixtures

`apps/api/src/features/kroger/__fixtures__/` as typed modules, header stating
`synthetic — shaped from developer.kroger.com public reference, 2026-12-01`. Rules:

- Do **not** invent fields the docs do not show. Where presence is genuinely unverified — specifically
  `nutritionInformation.ingredientStatement` — ship **two** fixtures (present / absent) and assert the downstream
  behaviour: absent → `cleanScore: null`, never a fabricated summary.
- One module per response kind (`productsResponse.ts`, `locationsResponse.ts`, `tokenResponse.ts`) so a later live
  re-record only replaces fixtures.

## Acceptance criteria

1. New specs exist for all nine areas and **fail** for assertion-shaped reasons where possible (a missing export is
   acceptable; a test that trivially passes is not).
2. Record the real failure output (`pnpm --filter @mealforge/api test` from the repo root, or
   `pnpm nx run @mealforge/api:test`) — the failing names, not a summary.
3. Existing tests still run: report pass/fail counts, and confirm no pre-existing test was weakened, skipped or
   deleted.
4. `git status --short` shows only new test files and fixtures. No `src/features/kroger/*.ts` implementation, no
   migration, no `schema.ts` edit, no MCP/tRPC wiring.
5. No new dependency. No network calls in any test.
6. Work on branch `feat/kroger-stage-1`. Commit there. **Do not push, do not merge.**
7. Finish with a short handoff: what failed, what the spec left ambiguous, and the exact command you ran.

## Non-goals

- No Kroger HTTP client, no OAuth, no cart push, no UI, no Chef prompt changes.
- No live API calls and no credentials — the stage-0 probe is separate; this must pass without them.
- Do not change `aggregate.ts` behaviour other than adding the numeric fields; `quantityText` is contract.

## Notes

- `quantityText` is the only quantity signal today; do not reverse-parse it. Use the bucket totals.
- The store's `locationId` is not known yet (no credentials), so fixtures must supply one.
- If `@mealforge/api` has no explicit nx target, `pnpm --filter @mealforge/api test` is authoritative.
