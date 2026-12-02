# Recorded Kroger responses — stage-0 probe

Source: live Production API, `https://api.kroger.com/v1`, 2026-12-02, app credentials of the owner.
Store: **Smith's Marketplace – North Ogden Marketplace, 2434 N 400 E** — `locationId` **70600279** (ZIP 84414).

| File | Call |
| --- | --- |
| `locations.json` | `GET /v1/locations?filter.zipCode.near=84414&filter.radiusInMiles=20&filter.limit=50` |
| `products-*.json` | `GET /v1/products?filter.term=<term>&filter.locationId=70600279&filter.limit=5` for `ground beef`, `cilantro`, `milk`, `olive oil` |

**These are test fixtures, not a catalog.** Five searches, 20 products, captured once to pin the real response
shape after the documentation proved wrong in several places. Do not add to them routinely — Kroger's acceptable
use forbids building a database from API responses. If a shape changes, re-record the specific file.

## Shape corrections vs. the documentation (this is the point of these files)

1. **`nutritionInformation` is an ARRAY of panels**, not an object, and it **is populated on the public tier**:
   14 of 20 products carry a non-empty `ingredientStatement` (store-brand and produce items often do not —
   `Wendy's Ground Beef Patties`, `Mountain Dairy`, `Pompeian` had none). Panel fields: `ingredientStatement`,
   `nutrients[]` (15 for ground beef), `servingSize`, `servingsPerPackage`, `preparationState`.
2. **Item identity is `items[].itemId`** (14-digit zero-padded, equals the UPC). The product object also has
   `upc`. Cart writes take UPC — use `itemId`.
3. **`price`** is `{ regular: <dollars as number>, effectiveDate, expirationDate }`. **`promo` appears only when
   the item is on sale** (olive oil: `regular 6.79`, `promo 6`) and is absent otherwise. Absent means "no promo",
   not "0".
4. **No `regularPerUnitEstimate` / `promoPerUnitEstimate`** on this tier/store (0 occurrences in 20 items).
   Unit-price ranking must be computed from the parsed pack size, not read from the API.
5. **`fulfillment` is camelCase**: `inStore`, `curbside`, `delivery`, `shipToHome` (docs show lowercase).
6. **`inventory` is an object**: `{ stockLevel: "HIGH" | "LOW" | "TEMPORARILY_OUT_OF_STOCK" }` — as documented.
7. **`size` strings observed** (the pack parser must handle all of these):
   `8 ct / 30.4 ounce`, `3 ct / 1 lb`, `1/2 gal`, `16.9 fl oz`, `32 fl oz`, `1 gal`, `1 ct`, `1 oz`, `4 oz`,
   `0.35 oz`, `0.5 oz`. That is: count/weight **combos** separated by ` / `, ASCII **fractions** (`1/2 gal`),
   and **`ounce` spelled out**. K2's `parsePackSize` handles none of the combos or fractions yet — K3 extends it
   against these files.
8. **Token**: `expires_in: 1800` (30 minutes) for client credentials — matches third-party docs, not the 48 h in
   the official sample. Scope was echoed as absent for this grant.
9. `meta.pagination` present (`{start, limit, total}`).

## Probe answers so far

| Stage-0 question | Answer |
| --- | --- |
| Ingredient statement on public tier? | **Yes**, 14/20 products (produce/branded gaps remain) |
| Token lifetime + validity | Production credentials valid; `expires_in=1800` |
| Cart lands in the Smith's cart? | **Unverified** — needs an OAuth link (stage 2) |
| Negative quantity decrements? | **Unverified** — needs the same link |
