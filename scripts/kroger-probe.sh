#!/usr/bin/env bash
# Stage-0 read-only probe for the Kroger integration.
#
# Answers what the docs leave ambiguous:
#   1. does a Production app token work (and what is the real expires_in)?
#   2. which Smith's locations exist near a ZIP?
#   3. what a real product response contains at that store — price, promo,
#      stock, aisle, pack size — for the store the household actually shops.
#   4. is nutritionInformation.ingredientStatement populated (the fact that
#      decides whether "cleanest ingredients" is free or needs a fallback)?
#
# It never writes to a cart, never prints a token, and stores only the raw
# responses under ~/.cache/mealforge-probe for inspection.
#
# Usage: scripts/kroger-probe.sh <zip-code>
# Credentials: ~/.config/mealforge/kroger.env (chmod 600), never argv.

set -uo pipefail

ENV_FILE="${KROGER_ENV_FILE:-$HOME/.config/mealforge/kroger.env}"
BASE="${KROGER_API_BASE:-https://api.kroger.com/v1}"
OUT_DIR="${KROGER_PROBE_OUT:-$HOME/.cache/mealforge-probe}"
ZIP="${1:-}"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

[[ -f "$ENV_FILE" ]] || fail "missing $ENV_FILE"
# shellcheck disable=SC1090
source "$ENV_FILE"
: "${KROGER_CLIENT_ID:?set KROGER_CLIENT_ID in $ENV_FILE}"
: "${KROGER_CLIENT_SECRET:?set KROGER_CLIENT_SECRET in $ENV_FILE}"
[[ -n "$ZIP" ]] || fail "usage: $0 <zip-code>"

mkdir -p "$OUT_DIR"

# --- 1. app token (client credentials) -------------------------------------
TOKEN_RESP="$(curl -s -u "$KROGER_CLIENT_ID:$KROGER_CLIENT_SECRET" \
  -X POST "$BASE/connect/oauth2/token" \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'grant_type=client_credentials&scope=product.compact')"

TOKEN="$(jq -r '.access_token // empty' <<<"$TOKEN_RESP" 2>/dev/null || true)"
if [[ -z "$TOKEN" ]]; then
  printf 'raw response: %s\n' "$TOKEN_RESP"
  fail "no access_token — 'invalid credentials' here means the app is registered in the Certification environment (api-ce.kroger.com) or the secret is wrong. Production credentials must be created on developer.kroger.com."
fi
printf '1. token OK — expires_in=%ss, scope=%s\n' \
  "$(jq -r '.expires_in' <<<"$TOKEN_RESP")" \
  "$(jq -r '.scope // "n/a"' <<<"$TOKEN_RESP")"

# --- 2. locations ----------------------------------------------------------
curl -s -H "Authorization: Bearer $TOKEN" \
  "$BASE/locations?filter.zipCode.near=$ZIP&filter.radiusInMiles=20&filter.limit=50" \
  >"$OUT_DIR/locations.json"

CHAIN_COUNT="$(jq -r '[.data[]?] | length' "$OUT_DIR/locations.json")"
if [[ "$CHAIN_COUNT" == "0" ]]; then
  printf 'raw response: %s\n' "$(jq -c '.' "$OUT_DIR/locations.json")"
  fail "no locations returned for ZIP $ZIP."
fi

printf '\n2. locations near %s (%s total)\n' "$ZIP" "$CHAIN_COUNT"
jq -r '.data[]? | [.locationId, .chain, .name, (.address.addressLine1 // "")] | @tsv' \
  "$OUT_DIR/locations.json" | awk -F'\t' '{printf "   %-10s %-12s %-34s %s\n", $1, $2, $3, $4}'

SMITHS_ID="$(jq -r '[.data[]? | select((.chain // "" | ascii_upcase) | test("SMITH"))] | .[0].locationId // empty' \
  "$OUT_DIR/locations.json")"

if [[ -z "$SMITHS_ID" ]]; then
  printf "\n   no Smith's in range — using the first location for the product probe\n"
  SMITHS_ID="$(jq -r '.data[0].locationId' "$OUT_DIR/locations.json")"
fi
printf '\n   probing store: %s\n' "$SMITHS_ID"

# --- 3. products at that store --------------------------------------------
TERMS=("ground beef" "cilantro" "milk" "olive oil")
NUTRITION_HITS=0
PRICE_HITS=0
AISLE_HITS=0
PROBED=0

printf '\n3. product responses at %s\n' "$SMITHS_ID"
for term in "${TERMS[@]}"; do
  ENC="$(jq -rn --arg t "$term" '$t|@uri')"
  FILE="$OUT_DIR/products-$(tr ' ' '-' <<<"$term").json"
  curl -s -H "Authorization: Bearer $TOKEN" \
    "$BASE/products?filter.term=$ENC&filter.locationId=$SMITHS_ID&filter.limit=5" >"$FILE"

  printf '\n   "%s"\n' "$term"
  jq -r '
    .data[]? as $p
    | ($p.nutritionInformation | (if type=="array" then .[0] else . end)) as $nut
    | $p.items[]? as $i
    | [
        ($p.description // "?"),
        ($i.itemId // $i.upc // "?"),
        ($i.size // "?"),
        (if $i.price then ("$" + (($i.price.promo // 0) as $pr
           | if $pr > 0 and $pr < ($i.price.regular // 0) then ($pr|tostring) + " (was " + (($i.price.regular // 0)|tostring) + ")"
             else (($i.price.regular // 0)|tostring) end)) else "no-price" end),
        ($i.inventory.stockLevel // "-"),
        (if ($i.fulfillment.curbside // false) then "curbside" else "no-curbside" end),
        (if (($nut.ingredientStatement // "") != "") then "ingredients" else "-" end)
      ] | @tsv' "$FILE" |
    awk -F'\t' '{printf "     %-46s %-14s %-16s %-18s %-6s %-11s %s\n", substr($1,1,46), $2, $3, $4, $5, $6, $7}'

  PROBED=$((PROBED + $(jq -r '[.data[]? | .items[]?] | length // 0' "$FILE" 2>/dev/null || echo 0)))
  NUTRITION_HITS=$((NUTRITION_HITS + $(jq -r '[.data[]? | ((.nutritionInformation | (if type=="array" then .[0] else . end)).ingredientStatement // "") != ""] | map(if . then 1 else 0 end) | add // 0' "$FILE" 2>/dev/null || echo 0)))
  PRICE_HITS=$((PRICE_HITS + $(jq -r '[.data[]? | .items[]? | select(.price != null)] | length' "$FILE" 2>/dev/null || echo 0)))
  AISLE_HITS=$((AISLE_HITS + $(jq -r '[.data[]? | select((.aisleLocations // []) | length > 0)] | length' "$FILE" 2>/dev/null || echo 0)))
done

# --- 4. verdict ------------------------------------------------------------
printf '\n4. answers\n'
printf '   items returned:            %s\n' "$PROBED"
printf '   items with a price:        %s\n' "$PRICE_HITS"
printf '   products with an aisle:    %s\n' "$AISLE_HITS"
if [[ "$NUTRITION_HITS" -gt 0 ]]; then
  printf '   products with ingredient statement: %s  <-- clean-ingredient scoring is available from Kroger directly\n' "$NUTRITION_HITS"
else
  printf '   products with ingredient statement: 0  <-- not populated for this store/API tier; a fallback would be needed\n'
fi
printf '\n   raw payloads: %s\n' "$OUT_DIR"
