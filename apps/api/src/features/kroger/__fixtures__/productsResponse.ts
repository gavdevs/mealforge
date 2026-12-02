// synthetic — shaped from developer.kroger.com public reference, 2026-12-01
// See behavior notes in the spec §6: pack sizes are display strings, prices
// live on items[], stock and pickup eligibility are per item.

import type { KrogerProduct, KrogerProductItem, KrogerProductsResponse } from './types';

type ItemOverrides = Partial<
  Pick<
    KrogerProductItem,
    'inventory' | 'fulfillment' | 'regularPerUnitEstimate' | 'promoPerUnitEstimate'
  >
>;

function item(
  upc: string,
  size: string,
  price: KrogerProductItem['price'],
  overrides: ItemOverrides = {},
): KrogerProductItem {
  return {
    upc,
    size,
    price,
    inventory: { stockLevel: 'HIGH' },
    fulfillment: { instore: true, curbside: true, delivery: true },
    ...overrides,
  };
}

function product(input: {
  productId: string;
  upc: string;
  description: string;
  items: KrogerProductItem[];
  brand?: string;
  ingredientStatement?: string;
}): KrogerProduct {
  const base: KrogerProduct = {
    productId: input.productId,
    upc: input.upc,
    brand: input.brand ?? 'Kroger',
    description: input.description,
    items: input.items,
  };
  return input.ingredientStatement === undefined
    ? base
    : { ...base, nutritionInformation: { ingredientStatement: input.ingredientStatement } };
}

export function responseOf(...data: KrogerProduct[]): KrogerProductsResponse {
  return { data };
}

export const emptyProductsResponse = responseOf();

export const groundBeefOnePound = product({
  productId: '0001111041701',
  upc: '0001111041701',
  description: 'Kroger Ground Beef 80/20',
  items: [item('0001111041701', '1 lb', { regular: 4.99 })],
});

export const groundBeefThreePound = product({
  productId: '0001111041702',
  upc: '0001111041702',
  description: 'Kroger Ground Beef 80/20',
  items: [item('0001111041702', '3 lb', { regular: 12.99 })],
});

// One product, two pack sizes. Per-unit estimates are what Kroger exposes;
// the 2 lb pack is cheaper per unit even though it is dearer per pack.
export const groundBeefTwoSizes = product({
  productId: '0001111041703',
  upc: '0001111041703',
  description: 'Kroger Ground Beef 80/20',
  items: [
    item(
      '0001111041703',
      '12 oz',
      { regular: 3.49 },
      { regularPerUnitEstimate: 4.65, promoPerUnitEstimate: 4.65 },
    ),
    item(
      '0001111041704',
      '2 lb',
      { regular: 6.99 },
      { regularPerUnitEstimate: 3.49, promoPerUnitEstimate: 3.49 },
    ),
  ],
});

export const groundBeefPromo = product({
  productId: '0001111041705',
  upc: '0001111041705',
  description: 'Kroger Ground Beef 80/20',
  items: [item('0001111041705', '1 lb', { regular: 5.99, promo: 3.99 })],
});

export const groundBeefZeroPromo = product({
  productId: '0001111041706',
  upc: '0001111041706',
  description: 'Kroger Ground Beef 80/20',
  items: [item('0001111041706', '1 lb', { regular: 5.99, promo: 0 })],
});

export const groundBeefNoPromoField = product({
  productId: '0001111041707',
  upc: '0001111041707',
  description: 'Kroger Ground Beef 80/20',
  items: [item('0001111041707', '1 lb', { regular: 5.99 })],
});

// Cheapest candidate, but it must be dropped: out of stock at the store.
export const groundBeefOutOfStock = product({
  productId: '0001111041708',
  upc: '0001111041708',
  description: 'Kroger Ground Beef 80/20',
  items: [
    item(
      '0001111041708',
      '1 lb',
      { regular: 2.99 },
      { inventory: { stockLevel: 'TEMPORARILY_OUT_OF_STOCK' } },
    ),
  ],
});

// Also cheapest, also must be dropped for a PICKUP store.
export const groundBeefNoCurbside = product({
  productId: '0001111041709',
  upc: '0001111041709',
  description: 'Kroger Ground Beef 80/20',
  items: [
    item(
      '0001111041709',
      '1 lb',
      { regular: 2.99 },
      { fulfillment: { instore: true, curbside: false, delivery: true } },
    ),
  ],
});

// Three candidates whose pack size cannot be parsed: needs a pick.
export const groundBeefFamilySize = [
  product({
    productId: '0001111041710',
    upc: '0001111041710',
    description: 'Kroger Ground Beef Family Size',
    items: [item('0001111041710', 'family size', { regular: 5.99 })],
  }),
  product({
    productId: '0001111041711',
    upc: '0001111041711',
    description: "Smith's Ground Beef Value Pack",
    items: [item('0001111041711', 'family size', { regular: 6.49 })],
  }),
  product({
    productId: '0001111041712',
    upc: '0001111041712',
    description: 'Kroger Ground Beef Club Pack',
    items: [item('0001111041712', 'family size', { regular: 6.99 })],
  }),
];

// nutritionInformation.ingredientStatement present.
export const groundBeefWithIngredients = product({
  productId: '0001111041713',
  upc: '0001111041713',
  description: 'Kroger Ground Beef 80/20',
  items: [item('0001111041713', '1 lb', { regular: 4.99 })],
  ingredientStatement: 'BEEF, WATER, SALT, NATURAL FLAVOR.',
});

// nutritionInformation absent — the unverified case from the stage-0 probe.
export const groundBeefWithoutIngredients = product({
  productId: '0001111041714',
  upc: '0001111041714',
  description: 'Kroger Ground Beef 80/20',
  items: [item('0001111041714', '1 lb', { regular: 4.99 })],
});

export const freshTomatoes = product({
  productId: '0001111041715',
  upc: '0001111041715',
  description: 'Fresh Roma Tomatoes',
  items: [item('0001111041715', '1 lb', { regular: 1.79 })],
});

export const cannedTomatoes = product({
  productId: '0001111041716',
  upc: '0001111041716',
  description: 'Kroger Canned Diced Tomatoes',
  items: [item('0001111041716', '14.5 oz', { regular: 1.29 })],
});

// Two same-size candidates within 15% of each other, different forms.
export const dicedTomatoesCan = product({
  productId: '0001111041717',
  upc: '0001111041717',
  description: 'Kroger Diced Tomatoes',
  items: [item('0001111041717', '15 oz', { regular: 1.99 })],
});

export const wholeTomatoesCan = product({
  productId: '0001111041718',
  upc: '0001111041718',
  description: 'Kroger Whole Peeled Tomatoes',
  items: [item('0001111041718', '15 oz', { regular: 2.09 })],
});
