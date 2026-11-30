# Client read cache for MealForge

Status: approved by owner in chat, 2026-11-29.
Scope: `apps/light-phone` native client and `apps/web` React client.
Baseline: `feat/light-phone` at `e977cea4af761961f642623fb8b482e819647bda`.

## Problem

Cold starts and section switches can sit on a full-screen loading state for tens of seconds while the server round-trip completes. If the app exits or the user changes context mid-click, the same wait repeats. The owner wants the last known-good content visible immediately, with a refresh still running in the background.

## Required behavior

1. The client must restore the last successfully loaded read for the current server before the first network refresh completes.
2. While cached content is displayed, the client must continue refreshing from the server in the background.
3. Cached content must remain visible during that refresh; it must not be replaced by a blank loading state.
4. A visible stale indicator must mark cached-only content, and mutations must stay disabled until a fresh server read confirms the current state.
5. A successful refresh must replace the cached content and update the persisted cache.
6. A failed refresh must keep the cached content, mark it stale, and show the failure without wiping the screen.
7. Cache entries must be keyed by server origin and route parameters; changing the server must never show another server’s data.
8. Corrupt, oversized, or schema-incompatible cache entries must be ignored and replaced, not crash the client.
9. Cache storage must be bounded; it must not grow without limit across plans, recipes, filters, or refreshes.
10. The server remains the source of truth. No offline write queue, mutation replay, or synthetic successful write is allowed.

### Light Phone coverage

- Plans: active, upcoming, completed, favorites, and per-plan detail.
- Recipes: list per filter combination and per-recipe detail.
- Grocery: active plan plus grocery items.
- Storage: Android `DataStore`, keyed by the configured server URL.
- Existing server-confirmed write behavior and interruption handling must remain unchanged.

### Web coverage

- TanStack Query cache must persist across browser reloads and app exits.
- Use an official TanStack Query persistence adapter and IndexedDB; do not add a second bespoke storage layer.
- Cached query data must hydrate before the route renders its loading state.
- Existing Vite PWA shell caching stays as-is; do not add a duplicate service-worker data cache.
- Existing mutation invalidation/update behavior must remain correct after cache hydration.

## Non-goals

- No backend schema, API, or authentication changes.
- No offline-first write support.
- No new cross-client synchronization protocol.
- No changes to `/mcp`.
- No secret storage in the client cache.

## Acceptance tests

### Light Phone

- Restoring a saved cache renders plan, recipe, and grocery content without waiting for the network.
- A slow or failing refresh leaves cached content visible and stale-labelled.
- A successful refresh replaces cached content and persists the new read.
- A server URL change does not restore the previous server’s cache.
- A corrupt or oversized cache is ignored without crashing.
- Mutations remain disabled while content is stale.

### Web

- A reload with a populated persisted cache renders the previous data before the fresh fetch resolves.
- A slow or failing refetch keeps cached data visible and does not return the route to a blank loading state.
- A successful refetch updates the rendered data and the persisted cache.
- Mutations still invalidate and update the relevant persisted query cache.
- Storage stays bounded and ignores corrupt entries.

## Verification commands

- Light Phone: `apps/light-phone/gradlew :app:testDebugUnitTest :app:assembleDebug -DlightSdk.unsigned=true`
- Web: `pnpm --filter @mealforge/web test && pnpm --filter @mealforge/web build`
- Repository lint: `pnpm exec biome check <changed TypeScript files>`
