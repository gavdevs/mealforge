# Kroger developer app — registration values

Used when registering at https://developer.kroger.com/manage/apps/register.
Constraints verified 2026-12-01 against Kroger's "Applications" support page and Branding Guidelines.

---

## Fields

| Field | Value |
| --- | --- |
| Application Name | `MealForge` |
| Support Email Address | your own address |
| Environment | **Production** (the certification environment has no shopper accounts and returns no per-store prices, so cart and pricing cannot be tested there) |
| API Products to select | **Products**, **Cart**, **Locations** — leave **Identity** unchecked; `profile.compact` buys nothing this app needs and an extra scope is an extra thing to justify |
| Redirect URI | `https://meals.loosewire.dev/kroger/callback` |

Name rules: unique in the marketplace, no "Kroger" anywhere, must not sound like Kroger or imply endorsement.
`MealForge` passes. The name is what the household sees on the consent screen, so it should be the product name,
not an internal codename.

One app = one redirect URI set. If MealForge is ever self-hosted by someone else, they register their **own** app with
their own domain — Kroger's terms forbid shipping credentials inside an open-source project, so there is no shared app
to hand out.

---

## Application Description — short (≈500 chars)

> MealForge is a private household meal-planning app. It helps a family decide what to cook for the week, turns those
> recipes into a grocery list, and looks up products and current shelf prices at one Kroger-family store so the plan can
> be compared against a budget before anything is bought. The household reviews the list and confirms it; only then are
> the chosen items added to their own cart for pickup. It does not check out, place orders, apply coupons, or compare
> prices with other retailers.

## Application Description — long (use if the field allows ~1,000 chars)

> MealForge is a private household meal-planning app. A family plans a week of meals in chat or in the app, which
> produces recipes and a combined grocery list with quantities. The app then searches the product catalog for the
> household's chosen Kroger-family store (currently Smith's) and reads current shelf prices, promotions, package sizes
> and stock levels there, so the grocery list can be reviewed against a budget before anything is bought.
>
> Flow: the household sees each ingredient matched to a specific product with its price and package size, adjusts or
> excludes anything it does not want, and explicitly confirms. Only after that confirmation does the app add the chosen
> items to the household's own cart, for pickup at their store. Cart writes use the Authorization Code flow with PKCE;
> the account is linked once, and the tokens are stored encrypted and can be revoked by the user at any time.
>
> Out of scope: no checkout or order placement, no coupon clipping, no multi-buy or loyalty-card manipulation, no price
> comparison against other retailers, and no storage of catalog data as a product database — product lookups are cached
> for minutes only, to serve the household's own shopping session.

## One line (consent screen / About page)

> Plan the week's meals, see what they cost at your store, then send the confirmed list to your own cart.

---

## Wording rules behind those paragraphs

Every clause is there for a reason:

- **"own cart", "their chosen store", "reviews and confirms"** — the Acceptable Use document requires that items are
  only added to a cart the customer is *explicitly requesting within your experience*. Saying "we fill the cart for you"
  reads as the prohibited version.
- **"one Kroger-family store (currently Smith's)"** — a real store scope, not a promise of nationwide coverage.
- **"does not check out, place orders, apply coupons, or compare prices with other retailers"** — each of these is
  either impossible in the public API or actively prohibited. Declaring them keeps a support review short.
- **"cached for minutes only"** — the acceptable-use rule against gathering response data into a database.
- No sentence may suggest partnership, sponsorship or endorsement, and no primary Kroger-family logo goes in the UI
  unless the app is non-monetized (Branding Guidelines: monetized apps need a Partnership Request). The *integration*
  logo is always allowed.

---

## After registering

1. Copy the **Client ID and Client Secret** immediately — the secret is shown once.
2. Do not paste them into the repo, a doc, a screenshot, or chat. They go into the server environment as
   `KROGER_CLIENT_ID` / `KROGER_CLIENT_SECRET` (see `docs/kroger-integration-spec.md` §5).
3. Then the stage-0 probe: client-credentials token → one Smith's product search with `filter.locationId` →
   authorize flow → one cart add, and answer the four open questions in the spec's §14.
