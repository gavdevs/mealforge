# MealForge as a product — auth, tenancy and Kroger durability

Status: **superseded 2026-12-01 by P-1 = self-hosted only.** The multi-tenant sections below are kept as the plan
*if* MealForge ever becomes a hosted product; they are not the current design. Current design: §0.

---

## 0. Decision: self-hosted only (owner, 2026-12-01)

> "I don't want anyone else's token, so this is going to be a self-hosted-only thing for now. […] Setting up the MCP
> server and everything will be up to whoever it is that's building it."

Consequences — the whole multi-tenancy section collapses:

| Question | Answer now |
| --- | --- |
| Households table, per-user auth, IDOR scoping | **Not needed.** One instance = one household. |
| Better Auth (owner: "BetterOff" — Better Auth) | Deferred. Adopt it only if a second household ever shares an instance. |
| Kroger accounts per household | Exactly one linked account per instance. One row, one refresh lock. |
| Kroger token encryption | **Kept** — a database file gets copied to backups and synced; a token in it is a password. |
| Quota governance | Not needed. The daily pool belongs to the operator's own app, and one household cannot exhaust it. |
| MCP authentication | One bearer token (`MCP_TOKEN`) the operator generates; replaces the single-user Cloudflare gate. |
| Privacy policy, deletion path, breach reporting | Not applicable — the operator is the only data subject. |

**So what does "durable" mean for a self-hosted app?** Four things, and they are all about *someone else installing it*:

1. **Everything configurable, nothing baked in** — store, credentials, redirect URI, MCP token from the environment; a
   missing value produces an instruction, not a stack trace.
2. **Schema survives upgrades** — every change ships as a Drizzle migration that runs on boot; no manual SQL, no
   "delete your database". The existing `migrateDb` on startup already gives us this shape.
3. **The operator's own Kroger app** — setup docs must say: register a Production app, check Products + Cart +
   Locations, set the redirect URI to *your* domain, put the two credentials in *your* environment. Their app, their
   quota, their account.
4. **State lives outside the container** — SQLite on a volume, `KROGER_TOKEN_KEY` in the environment, so a rebuild or
   upgrade does not silently unlink the store and orphan the push ledger.

Everything below from §1 onward is the hosted-product variant, retained for reference. Do not implement it now.

---

## 1. Conclusion (hosted-product variant — not current scope)

Today's MealForge is single-household by construction: no `users`, no `households`, no auth on the UI or tRPC, and
one Kroger token row. Serving other households needs four things, in this order: **tenancy columns → real auth →
per-household Kroger accounts (encrypted) → quota governance.**

Three external facts decide the product shape, and none of them are negotiable:

1. **Kroger's rate limit is per app, not per user.** "All public APIs have a daily rate limit that is applied equally
   across all clients… we do not currently support individual rate limits by client" (API Basics). One developer app
   = one 10,000 product-call pool per day for **every household combined**. At ~100 calls per priced plan that is
   roughly **100 plans/day, ~700 households planning once a week** before the quota, not the users, is the ceiling.
   Partner access removes the published limit but requires a signed agreement (FAQ: "requires a contractual agreement
   with Kroger").
2. **Developer credentials may not be embedded in open source** (Terms §4b.1). MealForge is AGPL-3.0 and public. So a
   **self-hosted instance must bring its own Kroger app credentials**; only a hosted deployment can hold yours. That
   is a deployment-model decision, not a config detail.
3. **The moment there are other people's Kroger tokens, the terms stop being advisory.** §3b requires "commercially
   reasonable efforts" to protect user information; §3d requires a privacy policy describing what you collect and how
   you share it; `cart.basic:write` is a credential to somebody's grocery account with a saved payment method behind it.

Branding also constrains the UI: the app name may not contain or resemble "Kroger"; a Kroger-family **primary** logo is
allowed only in the Add-to-Cart experience and only while the app is **not monetized** (monetized → partnership request);
and the cart action must always say **which cart** it writes to.

**Aldi is not a Kroger banner.** Aldi US publishes no developer API for products, prices or carts — the only options are
paid third-party scrapers, with different legal footing. Out of scope; it would be a separate integration with its own
decision.

---

## 2. Deployment model (decision P-1)

| | Self-host only | Hosted only | Both (AGPL + a hosted instance) |
| --- | --- | --- | --- |
| Kroger app credentials | Each operator registers their own | You hold yours | Same code, env-driven; self-hosters bring keys |
| Quota | Per installation — effectively unlimited per household | Shared by all customers | Self-hosters unaffected by your pool |
| Privacy/PII obligations | The operator's | **Yours**: policy, deletion, breach reporting | Yours for hosted only |
| OAuth redirect URI | Each operator's own domain — must be registrable per instance | One URI you control | Both paths exercised |
| Effort | Lowest | Medium | Highest, but it is what the AGPL licence already implies |

AGPL plus "no credentials in open source" makes "both" the honest answer: the repo is the software, the hosted service is
a separate deployment with its own keys. Recommend **both, self-host first** — your own instance is stage 1's test bed.

---

## 3. Data model changes

```
households        id, name, created_at
users             managed by the auth library (id, email, …)
members           user_id → users.id, household_id → households.id, role ('owner'|'member')

+ household_id on: recipes, meal_plans, kroger_account, kroger_settings,
                   kroger_line_matches, kroger_cart_pushes
  (meals / recipe_ingredients stay unscoped — reached only through their parent)
```

- **`meal_plans_one_active` must change.** Today it is `uniqueIndex('meal_plans_one_active').on(status).where(status =
  'active')` — a good constraint that becomes wrong with tenants. It becomes `uniqueIndex(...).on(household_id)
  .where(status = 'active' AND household_id IS NOT NULL)`.
- **Backfill:** create household 1, set `household_id = 1` on every existing row. One migration, reversible by dropping
  the columns.
- **IDOR audit.** Several procedures take a bare id and never check ownership: `grocery.setChecked(itemId)`,
  `grocery.removeManualItem(itemId)`, `plans.*`, `recipes.*`. Harmless while there is no auth; with auth they are an
  authorization hole — any household could edit another's list by guessing an integer. Every such query gets a
  `household_id` predicate, and a test per procedure proves a foreign id returns `NOT_FOUND`, not the row.

This is the one piece of "durability" worth doing **before** stage 1 of the Kroger work, because stage 1 adds two new
tables and touching them twice is the expensive version.

---

## 4. Auth (decision P-2)

**Recommendation: Better Auth** (MIT, TypeScript) — it is the shape this repo already is: Drizzle adapter with
`provider: 'sqlite'`, a Hono integration, an **organization** plugin (households with multiple members) and an
**email OTP** plugin (no passwords to store, no reset flow to build). Session cookie for the web app; bearer token for
MCP and the phone.

- Email delivery needs a transactional sender. A Resend key already exists in this household's toolchain.
- Cloudflare Access currently gates `/mcp` to one person. A product cannot sit behind your email allowlist — Access
  gets replaced by per-user credentials, not layered underneath them.
- **MCP auth:** start with **per-user bearer tokens** (`Authorization: Bearer …`) resolved to a household in the request
  context; the existing stateless transport already supports headers. OAuth 2.1 for MCP (Better Auth's OIDC-plugin
  route) is the later, spec-shaped version — worth doing when a third-party client needs to self-register, not before.
- The phone client holds a session/device token only. It never holds a Kroger token (already decided: D6).

Cutover gate: no second user is invited until web + MCP both resolve a household from a credential and every tRPC
procedure that takes an id is scoped.

---

## 5. Per-household Kroger accounts

Changes to `docs/kroger-integration-spec.md`:

| Spec item | Was | Becomes |
| --- | --- | --- |
| `kroger_account` | single row, id = 1 | row per household, `unique(household_id)`, `key_version` column |
| Refresh serialisation | one module-level promise | `Map<householdId, Promise<string>>` — one lock per linked account |
| Token storage | plaintext SQLite | **AES-256-GCM**, key from `KROGER_TOKEN_KEY` (32 bytes, base64), per-row nonce, `key_version` for rotation |
| `kroger_settings` | single row | row per household (store + modality) |
| Disconnect | implied | explicit: delete token, matches, pushes; UI shows "unlinked" and the next push asks to re-link |

An account row is a credential. It must never appear in a tool result, an error message, a log line, or a backup that
leaves the box unencrypted. Encrypting it is not paranoia once other people's accounts are in the table.

**One cart per account, and a real question:** the household currently shops from one Smith's account. If your wife has
her own Kroger login, a household can hold two links and they are different carts. Decide whether a household links
**one account** (shared login, simplest) or **many** (each member links their own, and one is marked "default cart").
Recommend one account per household for v1; the schema above supports many later without migration.

---

## 6. Quota governance

The 10,000/day products pool is the product's real ceiling, so it needs a counter, not optimism.

```
api_quota_usage   day (date), endpoint (text), count (integer)      primary key (day, endpoint)
```

- Middleware increments on every outbound Kroger call; at 90% of a limit it refuses new pricing runs with a message
  naming the reset time (the window resets **24 h after the first call**, not at midnight — so store `first_call_at`).
- Per-household soft budget: ~6 pricing runs/day, 2 pushes/day. Prevents one enthusiastic user eating the pool.
- Efficiency rules that matter at scale: one search per grocery line (not three), 5-minute in-memory cache keyed by
  `(locationId, term)`, price at most 10 of the 20 candidates.
- Platform call (`push_grocery_cart`) is 1 call per plan, so 5,000/day is never the constraint.

Capacity at ~100 calls/plan: **~100 plans/day ≈ 700 weekly households.** Past that, Partner access or shard apps
(multiple registered apps, each with its own pool — check Terms §2c before doing this; it may read as circumvention).

---

## 7. Compliance checklist before the first non-family user

- [ ] Privacy policy describing: account email, household data, linked Kroger account, product/pricing lookups, retention, deletion.
- [ ] "Disconnect store" and "delete my account" both actually delete tokens, matches, pushes.
- [ ] No Kroger client secret in the repo, images, logs or build output (the AGPL constraint).
- [ ] App name and icon pass the branding rules; Add-to-Cart UI names the chain; no primary logo if monetized.
- [ ] Acceptable-use behaviour verified in code: no catalog mirror, no bulk sync, no cross-retailer comparison, confirm before cart write.
- [ ] Breach path: who is told what, and how fast (§3b "promptly report").

---

## 8. Sequencing

| Step | Work | Why here |
| --- | --- | --- |
| 1 | `households` + `household_id` + index change + IDOR scoping (single household = 1) | Cheapest before new tables exist; every later step depends on it |
| 2 | Kroger stage 1 (read-only costing) with household-scoped tables | Ships value while auth is still unbuilt |
| 3 | Better Auth (email OTP + organizations), sessions on web + tRPC | Gate for a second user |
| 4 | Kroger stage 2 (link + push) with encrypted per-household tokens | Only meaningful once (3) exists |
| 5 | MCP bearer tokens, retire the single-user Access gate | Gate for a second MCP client |
| 6 | Quota ledger + per-household budgets | Before the pool can be exhausted by one user |
| 7 | Partner application, if the ceiling or cart-read becomes the constraint | Only after real usage numbers exist |

Steps 1–2 do not need any credentials and are not blocked by the decisions below.

---

## 9. Decisions

**Resolved 2026-12-01:** P-1 self-hosted only (no hosted tier, no other people's tokens). P-2 auth deferred; Better Auth
if a second household ever shares an instance. P-3 one Kroger account per household. P-4 one MCP bearer token per
instance. P-5 not monetized, no product plans. See §0.

| # | Question | Options | Default |
| --- | --- | --- | --- |
| P-1 | Deployment model | self-host only / hosted only / both | both, self-host first |
| P-2 | Auth | Better Auth / Logto / Keycloak / roll own | Better Auth |
| P-3 | Kroger links per household | one shared account / one per member | one shared |
| P-4 | MCP auth | per-user bearer tokens now / OAuth 2.1 now | bearer now |
| P-5 | Monetization | never / later / now | never for v1 (keeps primary-logo use legal and avoids the partner request) |

---

## 10. What would falsify this plan

- If Kroger's quota turns out to be per **client** rather than per app after all, §6 halves in importance — verify with
  a second registered app that the counters don't pool (cheap, one afternoon).
- If self-hosters routinely register Kroger apps without friction, "both" is easy; if app registration requires a
  business identity, self-host collapses to "you host it for friends".
- If Better Auth's organization model fights the "one active plan per household" constraint, plain `household_id` +
  a `members` table is a 30-line replacement — do not let the auth library dictate the domain model.

Sources (accessed 2026-12-01): Kroger API Basics (rate limiting), Terms of Service §2c/§2d/§3b/§3d/§4b, Branding
Guidelines, FAQ (Partner access), better-auth.com docs (Drizzle adapter, Hono integration, organization, email-OTP),
aldi.us API absence confirmed via three independent third-party providers' own documentation.
