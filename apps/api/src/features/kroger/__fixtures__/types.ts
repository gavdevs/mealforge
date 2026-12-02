// synthetic — shaped from developer.kroger.com public reference, 2026-12-01
// Shared shapes for the Kroger Public API responses. Field set is limited to
// what the spec consumes; nothing here is copied from a live response.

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

export interface KrogerProductsResponse {
  data: KrogerProduct[];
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

export interface KrogerLocationsResponse {
  data: KrogerLocation[];
}

export interface KrogerTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: 'bearer';
  scope: string;
}
