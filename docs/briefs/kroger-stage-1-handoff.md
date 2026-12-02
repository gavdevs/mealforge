# K1 handoff — Kroger stage 1: failing tests from the spec

Command (repo root, Node 22.23.3), real output:

    pnpm --filter @mealforge/api test

    Test Files  6 failed | 3 passed | 2 skipped (11)
         Tests  53 failed | 70 passed | 2 todo (125)

Baseline was `70 passed | 2 todo`; every pre-existing test still passes. The only change to an
existing file is 63 added lines in `grocery/aggregate.test.ts` (0 deletions).

## Failing names

`grocery/aggregate.test.ts` (5, assertion-shaped — `expected undefined to be 'ml'`): reports
volume in millilitres…, reports weight in grams…, keeps the count unit for a unit-bearing
countable, reports a bare count of five eggs, leaves both canonical fields null for a to-taste
line.

`kroger/match.test.ts` (29, `Cannot find module '/src/features/kroger/match'`): buildSearchTerm
(strips prep/quality words, parentheticals, leading count and unit; keeps ground/whole/unsalted/
canned/frozen; dozen hint for countables, none when weighed); filterCandidates (out-of-stock,
no-curbside under PICKUP, canned↔fresh both ways); parsePackSize; pack math (2×1 lb, 1×3 lb,
promo, zero promo, absent promo, lowest unit price, needs-pick with no cost); confidence
(matched, unmatched, top-three choices, 15% band differing in form); ingredient data (scored, and
null when the statement is absent).

`kroger/cache.test.ts` (3): one upstream request inside 5 min, second after the TTL, keyed by
location. `kroger/config.test.ts` (7): missing `KROGER_CLIENT_ID`, missing
`KROGER_CLIENT_SECRET`, redirect default vs explicit, `search_stores`+`set_store` instruction,
no stack trace, saved store returned. `kroger/cost.test.ts` (5): extras out of plan subtotal,
manual-only extras, unmatched contributes 0 and is listed, leftover reported not subtracted,
needs-pick never priced. `kroger/token.test.ts` (4): no refresh outside the window, refresh
inside 5 min, one token request for three concurrent callers, rotated refresh token persisted.

Each kroger spec loads its module inside the test body, so all 52 kroger failures are named.

## What the spec left ambiguous (tests pin these; implementation may disagree)

1. Export names are absent except filenames `match.ts`/`token.ts`. Pinned as test seams:
   `buildSearchTerm`, `parsePackSize`, `filterCandidates`, `matchLine`, `createProductCache`,
   `pricePlan`, `readKrogerConfig`, `requireStoreSettings`, `createTokenManager`.
2. §6.1 lists `boneless` as both stripped and kept — left untested, not guessed.
3. §7 `leftover = packs × pack_amount − need` mixes a display-string pack amount with a canonical
   need; leftover is asserted in the line's own unit.
4. Bare counts: `quantity` pinned (5), `unit` deliberately unpinned; count units accept singular
   or plural.
5. "within 15% of cost" and "8 × hits" are shaped so both readings agree (1.99/2.09; one
   `flavor` hit → 92).
6. §5 shows a module-level promise chain; tests inject clock, account store and token POST, so
   the manager is a factory — the only way to test TTL and the refresh window without sleeping.

## git status --short

Before committing: `M apps/api/src/features/grocery/aggregate.test.ts`,
`?? apps/api/src/features/kroger/`, `?? docs/briefs/kroger-stage-1-handoff.md`. Two commits on
`feat/kroger-stage-1` (specs+fixtures, then match specs+this file); tree clean, nothing pushed.
No implementation, `schema.ts` edit, migration, MCP/tRPC wiring or dependency.
