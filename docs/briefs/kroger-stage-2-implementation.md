# K2 brief — Kroger stage 1: make the failing specs pass (pure modules only)

Follows K1 (`docs/briefs/kroger-stage-1-tests.md`, tests committed on `feat/kroger-stage-1`).
Spec of record: `docs/kroger-integration-spec.md`. Run with OMP directly; no network, no credentials.

## Starting state

On branch `feat/kroger-stage-1`:

```
Test Files  6 failed | 3 passed | 2 skipped (11)
     Tests  53 failed | 70 passed | 2 todo (125)
```

53 failing specs across `grocery/aggregate.test.ts`, `kroger/match.test.ts`, `kroger/cache.test.ts`,
`kroger/config.test.ts`, `kroger/cost.test.ts`, `kroger/token.test.ts`. Fixtures live in
`apps/api/src/features/kroger/__fixtures__/`.

## Mission

Make them pass. Implement exactly these modules, no more:

| Module | Exports to satisfy |
| --- | --- |
| `features/kroger/match.ts` | `buildSearchTerm`, `parsePackSize`, `filterCandidates`, `matchLine` |
| `features/kroger/cost.ts` | `pricePlan` |
| `features/kroger/cache.ts` | `createProductCache` |
| `features/kroger/config.ts` | `readKrogerConfig`, `requireStoreSettings` |
| `features/kroger/token.ts` | `createTokenManager` |
| `features/grocery/aggregate.ts` | return canonical `quantity` + `unit` alongside the existing `quantityText` |

Plus a shared `features/kroger/types.ts` if the modules need one (do not put types in a barrel file).

## Rules

- **Tests are the contract.** Do not weaken, skip, delete or simplify a spec to get green. The only permitted
  test edits are where a test contradicts the spec as corrected on 2026-12-02:
  - §6.1 `boneless` is **kept** (a different SKU from bone-in), never stripped.
  - §7 `leftover` is reported in the **pack's own unit**, and is absent when the pack size did not parse.
  If you make such an edit, say exactly which test and why in the handoff.
- **Purity.** No `fetch`, no network, no filesystem, no `Date.now()` read directly — clock, fetcher and token
  store are injected (that is what makes the TTL and refresh-window tests possible without sleeping).
- **`quantityText` is unchanged contract.** Add the numeric fields; do not reformat the existing output.
- **No scope creep.** No schema change, no migration, no tRPC router, no MCP tool, no UI, no OAuth flow,
  no cart push. Those are K3 and later.
- **House style.** Explicit return types on exported functions; Zod only where data crosses a boundary;
  no `try/catch` in these modules (they return typed results — `confidence: 'unmatched'` is how a failure is
  expressed, not an exception); no `any`; camelCase files; no barrel files.
- **Node 22** for `better-sqlite3`; PATH already correct in the dispatch shell.

## Acceptance

1. `pnpm --filter @mealforge/api test` → **0 failed**, ≥123 passed, 2 todo. Paste the real summary line.
2. `git diff --stat main...HEAD -- '*.test.ts'` matches: aggregate.test.ts untouched by you, no other test file
   changed except a permitted correction you named.
3. `pnpm lint` — report the result; if it fails for reasons that predate this branch, say so explicitly rather
   than "fixing" unrelated files.
4. `git status --short` clean; commit on `feat/kroger-stage-1`; **no push, no merge**.
5. Write `docs/briefs/kroger-stage-2-handoff.md` (≤60 lines): what you implemented per module, any test you
   corrected and why, the final test summary, lint result, and anything the spec still leaves ambiguous.

## Ambiguities inherited from K1 (resolve, then record)

K1 pinned these deliberately and flagged them; decide each, implement it, and write the decision in the handoff:

1. `leftover` unit — the corrected spec says the pack's unit.
2. Bare counts (`"3 zucchini"`): `quantity` is pinned, `unit` may be singular or plural.
3. `§6.1` now says `boneless` is kept — implement kept.
4. The 15% "different forms" band and the `8 × marker hits` clean score are shaped so either reading passes;
   pick the simpler one.
5. `createTokenManager` is a factory rather than the spec's module-level promise chain — keep the factory; the
   single-flight guarantee is what matters, not the shape.
