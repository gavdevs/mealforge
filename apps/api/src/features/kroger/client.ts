// Kroger HTTP client: Products + Locations, app credentials only (spec §3a, §5,
// §8). Client credentials have no refresh token: a token is fetched when absent
// or expired, single-flight, and never persisted. Fetch, clock and config are
// injected; every payload is validated here, at the boundary.

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import type {
  KrogerConfig,
  KrogerLocation,
  KrogerNutritionPanel,
  KrogerProduct,
  KrogerProductItem,
  KrogerTokenResponse,
} from './types';

const PRODUCT_LIMIT = 10;
const LOCATION_LIMIT = 50;
const LOCATION_RADIUS_MILES = 20;

const stockLevelSchema = z.enum(['HIGH', 'LOW', 'TEMPORARILY_OUT_OF_STOCK']);

const nutritionPanelSchema = z.object({
  ingredientStatement: z.string().optional(),
  servingsPerPackage: z.union([z.number(), z.object({ value: z.number().optional() })]).nullish(),
  servingSize: z
    .object({
      // live data: servingSize can be present without a quantity
      // (e.g. { unitOfMeasure: {} } on Fresh Medium Ripe Avocado, 2026-12-02)
      quantity: z.number().optional(),
      unitOfMeasure: z.object({ abbreviation: z.string().optional() }).optional(),
    })
    .nullish(),
});

const itemSchema = z.object({
  itemId: z.string().min(1),
  size: z.string().default(''),
  // live data: random-weight/counter items can carry no price object at all
  // (Large Ripe Avocado, Melissa's Ginger & Turmeric, 2026-12-02)
  price: z.object({ regular: z.number().nonnegative(), promo: z.number().optional() }).nullish(),
  inventory: z.object({ stockLevel: stockLevelSchema }).nullish(),
  fulfillment: z
    .object({
      inStore: z.boolean().optional(),
      curbside: z.boolean().optional(),
      delivery: z.boolean().optional(),
      shipToHome: z.boolean().optional(),
    })
    .nullish(),
});

const productSchema = z.object({
  productId: z.string().min(1),
  upc: z.string().optional(),
  brand: z.string().optional(),
  description: z.string().min(1),
  items: z.array(itemSchema).min(1),
  nutritionInformation: z.array(nutritionPanelSchema).nullish(),
});

const productsResponseSchema = z.object({ data: z.array(productSchema) });

const locationSchema = z.object({
  locationId: z.string().min(1),
  chain: z.string().default(''),
  name: z.string().default(''),
  address: z.object({
    addressLine1: z.string().default(''),
    city: z.string().default(''),
    state: z.string().default(''),
    zipCode: z.string().default(''),
  }),
});

const locationsResponseSchema = z.object({ data: z.array(locationSchema) });

const singleLocationResponseSchema = z.object({ data: locationSchema });

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  token_type: z.string().optional(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
});

function malformed(kind: 'product' | 'location', detail: string): TRPCError {
  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: `Kroger returned a ${kind} response in an unexpected shape (${detail}): retry, and re-record the fixture if it persists`,
  });
}

function toPanel(panel: z.infer<typeof nutritionPanelSchema>): KrogerNutritionPanel {
  const servings = panel.servingsPerPackage;
  const servingsPerPackage =
    typeof servings === 'number' ? servings : (servings?.value ?? undefined);
  const size = panel.servingSize;
  const result: KrogerNutritionPanel = {};
  if (panel.ingredientStatement !== undefined) {
    result.ingredientStatement = panel.ingredientStatement;
  }
  if (servingsPerPackage !== undefined) result.servingsPerPackage = servingsPerPackage;
  if (size != null) {
    const unit = size.unitOfMeasure?.abbreviation;
    result.servingSize = {
      ...(size.quantity !== undefined ? { quantity: size.quantity } : {}),
      ...(unit !== undefined ? { unitOfMeasure: { abbreviation: unit } } : {}),
    };
  }
  return result;
}

type ParsedItem = z.infer<typeof itemSchema>;
type PricedItem = ParsedItem & { price: NonNullable<ParsedItem['price']> };

/** Convert one schema-parsed item. Callers must pre-filter price-less items
 * (toProduct does) — `price` is nullish on the raw schema type. */
function toItem(item: PricedItem): KrogerProductItem {
  const price: KrogerProductItem['price'] = { regular: item.price.regular };
  if (item.price.promo !== undefined) price.promo = item.price.promo;
  return {
    itemId: item.itemId,
    size: item.size,
    price,
    inventory: { stockLevel: item.inventory?.stockLevel ?? 'HIGH' },
    fulfillment: {
      inStore: item.fulfillment?.inStore === true,
      curbside: item.fulfillment?.curbside === true,
      delivery: item.fulfillment?.delivery === true,
      shipToHome: item.fulfillment?.shipToHome === true,
    },
  };
}

function toProduct(product: z.infer<typeof productSchema>): KrogerProduct | null {
  // items without a price cannot be purchased, so they are not match
  // candidates; a product whose every item is price-less is dropped
  const items = product.items.filter((item): item is PricedItem => item.price != null).map(toItem);
  if (items.length === 0) return null;
  const result: KrogerProduct = {
    productId: product.productId,
    upc: product.upc ?? product.productId,
    description: product.description,
    items,
    nutritionInformation:
      product.nutritionInformation == null ? null : product.nutritionInformation.map(toPanel),
  };
  if (product.brand !== undefined) result.brand = product.brand;
  return result;
}

/** Validate one recorded/live product payload. Exported for the fixture loaders.
 * Returns null for products whose every item is price-less (not purchasable). */
export function parseProduct(raw: unknown): KrogerProduct | null {
  const parsed = productSchema.safeParse(raw);
  if (!parsed.success) throw malformed('product', parsed.error.issues[0]?.message ?? 'no detail');
  return toProduct(parsed.data);
}

/** Validate one recorded/live location payload. Exported for the fixture loaders. */
export function parseLocation(raw: unknown): KrogerLocation {
  const parsed = locationSchema.safeParse(raw);
  if (!parsed.success) throw malformed('location', parsed.error.issues[0]?.message ?? 'no detail');
  return parsed.data;
}

function httpError(status: number): TRPCError {
  if (status === 401 || status === 403) {
    return new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'Kroger rejected the app credentials: set KROGER_CLIENT_ID and KROGER_CLIENT_SECRET in your environment, then restart',
    });
  }
  if (status === 429) {
    return new TRPCError({
      code: 'TOO_MANY_REQUESTS',
      message:
        "Kroger's daily product API limit is reached: price fewer lines now and try again tomorrow",
    });
  }
  if (status === 404) {
    return new TRPCError({
      code: 'BAD_GATEWAY',
      message: 'Kroger API path not found: check KROGER_API_BASE, then restart',
    });
  }
  return new TRPCError({
    code: 'BAD_GATEWAY',
    message: `Kroger answered HTTP ${status}: retry shortly`,
  });
}

export type CartWriteResult =
  | { status: 'ok' }
  | { status: 'unauthorized'; message: string }
  | { status: 'rejected'; message: string };

function readCartFailure(status: number, raw: unknown, locationId: string): CartWriteResult {
  const parsed = cartErrorSchema.safeParse(raw);
  const first = parsed.success ? parsed.data.errors?.[0] : undefined;
  const detail =
    first === undefined
      ? `HTTP ${status}`
      : `${first.code ?? `HTTP ${status}`}: ${first.message ?? 'rejected'}`;
  const store = ` for store ${locationId}`;
  if (status === 401) {
    return {
      status: 'unauthorized',
      message: `Kroger rejected the cart token${store}: the account needs re-linking (link_kroger_account)`,
    };
  }
  return {
    status: 'rejected',
    message:
      `Kroger rejected cart/add${store} (${detail}): the cart cannot be read or decremented through the API, ` +
      "so check the Smith's app before trying again",
  };
}

const cartErrorSchema = z.object({
  errors: z
    .array(z.object({ code: z.string().optional(), message: z.string().optional() }))
    .optional(),
});

export interface CartItem {
  upc: string;
  quantity: number;
  /** Kroger cartItemModel field; the store picker may offer a substitute. */
  allowSubstitutes?: boolean;
}

export interface KrogerClient {
  searchProducts(locationId: string, term: string): Promise<KrogerProduct[]>;
  searchLocations(zipCode: string): Promise<KrogerLocation[]>;
  searchLocation(locationId: string): Promise<KrogerLocation | null>;
  /** A refusal is returned as a value: business logic branches instead of catching. */
  addToCart(accessToken: string, items: CartItem[], locationId: string): Promise<CartWriteResult>;
}

export function createKrogerClient(options: {
  config: KrogerConfig;
  fetch: typeof fetch;
  now: () => number;
}): KrogerClient {
  const baseUrl = options.config.baseUrl.replace(/\/+$/, '');
  let token: { value: string; expiresAt: number } | null = null;
  let inflight: Promise<string> | null = null;

  async function requestToken(): Promise<string> {
    const credentials = Buffer.from(
      `${options.config.clientId}:${options.config.clientSecret}`,
    ).toString('base64');
    const response = await options.fetch(`${baseUrl}/connect/oauth2/token`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${credentials}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        // no scope => a token with no permissions (AUTH-1007 on products)
        scope: 'product.compact',
      }).toString(),
    });
    if (!response.ok) throw httpError(response.status);

    const parsed = tokenResponseSchema.safeParse(await response.json());
    if (!parsed.success) throw malformed('product', 'token response');

    token = {
      value: parsed.data.access_token,
      expiresAt: options.now() + parsed.data.expires_in * 1000,
    };
    return token.value;
  }

  async function accessToken(): Promise<string> {
    if (token !== null && options.now() < token.expiresAt) return token.value;
    if (inflight !== null) return inflight;
    inflight = requestToken().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  async function getJson(url: URL): Promise<unknown> {
    const response = await options.fetch(url, {
      headers: {
        authorization: `Bearer ${await accessToken()}`,
        accept: 'application/json',
      },
    });
    if (!response.ok) throw httpError(response.status);
    return response.json();
  }

  return {
    async searchLocation(locationId: string): Promise<KrogerLocation | null> {
      const response = await options.fetch(
        `${baseUrl}/locations/${encodeURIComponent(locationId)}`,
        {
          headers: {
            authorization: `Bearer ${await accessToken()}`,
            accept: 'application/json',
          },
        },
      );
      if (response.status === 404) return null;
      if (!response.ok) throw httpError(response.status);
      // the live single-location endpoint wraps the location as { data: {...} }
      const parsed = singleLocationResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw malformed('location', parsed.error.issues[0]?.message ?? 'no detail');
      }
      return parsed.data.data;
    },

    async addToCart(
      accessTokenValue: string,
      items: CartItem[],
      locationId: string,
    ): Promise<CartWriteResult> {
      const response = await options.fetch(`${baseUrl}/cart/add`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${accessTokenValue}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          // Substitutions are always allowed (owner decision 2026-12-02): the
          // shopper may swap an out-of-stock item instead of dropping it.
          items: items.map((item) => ({ ...item, allowSubstitutes: true })),
        }),
      });
      if (response.ok) return { status: 'ok' };
      // A refusal body is JSON in practice; an empty or non-JSON one is still a refusal.
      const raw: unknown = await response.json().then(
        (body: unknown) => body,
        () => ({}),
      );
      return readCartFailure(response.status, raw, locationId);
    },

    async searchProducts(locationId: string, term: string): Promise<KrogerProduct[]> {
      const url = new URL(`${baseUrl}/products`);
      url.searchParams.set('filter.term', term);
      url.searchParams.set('filter.locationId', locationId);
      url.searchParams.set('filter.limit', String(PRODUCT_LIMIT));

      const parsed = productsResponseSchema.safeParse(await getJson(url));
      if (!parsed.success) {
        throw malformed('product', parsed.error.issues[0]?.message ?? 'no detail');
      }
      return parsed.data.data
        .map(toProduct)
        .filter((product): product is KrogerProduct => product !== null);
    },

    async searchLocations(zipCode: string): Promise<KrogerLocation[]> {
      const url = new URL(`${baseUrl}/locations`);
      url.searchParams.set('filter.zipCode.near', zipCode);
      url.searchParams.set('filter.radiusInMiles', String(LOCATION_RADIUS_MILES));
      url.searchParams.set('filter.limit', String(LOCATION_LIMIT));

      const parsed = locationsResponseSchema.safeParse(await getJson(url));
      if (!parsed.success) {
        throw malformed('location', parsed.error.issues[0]?.message ?? 'no detail');
      }
      return parsed.data.data;
    },
  };
}

export type { KrogerTokenResponse };
