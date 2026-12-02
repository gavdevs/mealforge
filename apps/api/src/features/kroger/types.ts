// Shared shapes for the Kroger read-only modules (spec §6, §7, §9).
// Field set is limited to what the spec consumes; response validation happens
// where the HTTP payloads cross the boundary (K3), not here.

export type Modality = 'PICKUP' | 'DELIVERY';

export type StockLevel = 'HIGH' | 'LOW' | 'TEMPORARILY_OUT_OF_STOCK';

export interface KrogerProductItem {
  upc: string;
  size: string;
  price: { regular: number; promo?: number };
  regularPerUnitEstimate?: number;
  promoPerUnitEstimate?: number;
  inventory: { stockLevel: StockLevel };
  fulfillment: { instore: boolean; curbside: boolean; delivery: boolean };
}

export interface KrogerProduct {
  productId: string;
  upc: string;
  brand: string;
  description: string;
  items: KrogerProductItem[];
  nutritionInformation?: { ingredientStatement?: string };
}

export interface GroceryLine {
  name: string;
  quantity: number | null;
  unit: string | null;
}

export interface PackSize {
  amount: number;
  unit: string;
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
}

export interface KrogerSettings {
  locationId: string;
  chain: string;
  storeName: string;
  modality: string;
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
