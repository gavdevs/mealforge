// Shared shapes for the Kroger read-only modules (spec §6, §7, §9).
// Modelled on the stage-0 recording (`__fixtures__/recorded/README.md`), not the
// published docs: item identity is `items[].itemId`, `nutritionInformation` is a
// panel array or null, `promo` is absent off-sale, and `fulfillment` is camelCase.

export type Modality = 'PICKUP' | 'DELIVERY';

export type StockLevel = 'HIGH' | 'LOW' | 'TEMPORARILY_OUT_OF_STOCK';

export interface KrogerNutritionPanel {
  ingredientStatement?: string;
  servingsPerPackage?: number;
  servingSize?: {
    /** live data can carry servingSize without a quantity (avocado, 2026-12-02) */
    quantity?: number;
    unitOfMeasure?: { abbreviation?: string; name?: string };
  };
}

export interface KrogerProductItem {
  itemId: string;
  size: string;
  price: { regular: number; promo?: number };
  inventory: { stockLevel: StockLevel };
  fulfillment: { inStore: boolean; curbside: boolean; delivery: boolean; shipToHome?: boolean };
}

export interface KrogerProduct {
  productId: string;
  upc: string;
  brand?: string;
  description: string;
  items: KrogerProductItem[];
  nutritionInformation: KrogerNutritionPanel[] | null;
}

export interface GroceryLine {
  name: string;
  quantity: number | null;
  unit: string | null;
}

export interface PackSize {
  amount: number;
  unit: string;
  // Combo sizes ("3 ct / 1 lb") are N items of `eachAmount`; `amount` is the
  // literal N × eachAmount. The priced total is resolved against the nutrition
  // panel in match.ts, because the catalog uses both readings.
  count?: number;
  eachAmount?: number;
}

export type MatchConfidence = 'matched' | 'needs-pick' | 'unmatched';

export interface MatchChoice {
  upc: string;
  productName: string;
  sizeText: string | null;
  priceRegular: number | null;
  pricePromo: number | null;
  packs: number | null;
  lineCost: number | null;
}

export interface LineMatch {
  confidence: MatchConfidence;
  upc: string | null;
  productName: string | null;
  sizeText: string | null;
  priceRegular: number | null;
  pricePromo: number | null;
  packs: number | null;
  lineCost: number | null;
  leftover: number | null;
  // The unit `leftover` is expressed in: the pack's own unit (spec §7).
  leftoverUnit: string | null;
  choices: MatchChoice[];
  ingredientSummary: string | null;
  cleanScore: number | null;
}

export interface PricedMatch {
  confidence: MatchConfidence;
  lineCost: number | null;
  leftover: number | null;
}

export interface PricedLineInput {
  name: string;
  isManual: boolean;
  match: PricedMatch;
}

export interface PlanLine {
  name: string;
  isManual: boolean;
  confidence: MatchConfidence;
  lineCost: number | null;
  leftover: number | null;
}

export interface PlanCost {
  planSubtotal: number;
  extrasSubtotal: number;
  total: number;
  lines: PlanLine[];
  unresolved: string[];
}

export interface KrogerConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  baseUrl: string;
}

export interface KrogerSettings {
  locationId: string;
  chain: string;
  storeName: string;
  modality: string;
}

export interface KrogerLocationAddress {
  addressLine1: string;
  city: string;
  state: string;
  zipCode: string;
}

export interface KrogerLocation {
  locationId: string;
  chain: string;
  name: string;
  address: KrogerLocationAddress;
}

export interface KrogerStatus {
  linked: boolean;
  store: KrogerSettings | null;
  modality: string;
  expiresAt: number | null;
}

// One priced grocery line: the §7 cost fields plus what the match decided, so
// the agent can see confidence, leftover, ingredient data and alternatives.
export interface PricedLine {
  name: string;
  isManual: boolean;
  quantityText: string;
  confidence: MatchConfidence;
  upc: string | null;
  productName: string | null;
  sizeText: string | null;
  priceRegular: number | null;
  pricePromo: number | null;
  packs: number | null;
  lineCost: number | null;
  leftover: number | null;
  leftoverUnit: string | null;
  ingredientSummary: string | null;
  cleanScore: number | null;
  choices: MatchChoice[];
}

export interface PricedPlan {
  planId: number;
  displayName: string;
  store: KrogerSettings;
  estimate: true;
  planSubtotal: number;
  extrasSubtotal: number;
  total: number;
  lines: PricedLine[];
  unresolved: string[];
}

export interface FrequentItem {
  name: string;
  count: number;
}

export interface StoredAccount {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scope: string;
}

export interface KrogerTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: 'bearer';
  scope: string;
}
