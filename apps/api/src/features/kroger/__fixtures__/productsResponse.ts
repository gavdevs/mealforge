// Fixtures are the stage-0 probe recordings in ./recorded (2026-12-02), read
// through the client's boundary schemas so every spec sees the real response
// shape: nutritionInformation is a panel array, item identity is items[].itemId,
// promo is absent off-sale, fulfillment is camelCase.
//
// Rules the recording does not exercise (zero promo, no curbside, unparsable
// size, form contradiction) are built at the call site by spreading a recorded
// product and overriding only the field under test — never by inventing a
// response shape.

import { readFileSync } from 'node:fs';

import { parseProduct } from '../client';
import type { KrogerProduct } from '../types';

interface RecordedProductsFile {
  data: unknown[];
}

function loadRecorded(name: string): RecordedProductsFile {
  const text = readFileSync(new URL(`./recorded/${name}`, import.meta.url), 'utf8');
  return JSON.parse(text) as RecordedProductsFile;
}

/** The raw JSON the API answered, for faking the HTTP boundary. */
export function productsPayload(name: string): unknown {
  return loadRecorded(name);
}

export function productsFrom(name: string): KrogerProduct[] {
  return loadRecorded(name)
    .data.map((product) => parseProduct(product))
    .filter((product): product is KrogerProduct => product !== null);
}

export function responseOf(data: KrogerProduct[]): { data: KrogerProduct[] } {
  return { data };
}

export const emptyProductsResponse = responseOf([]);

export const groundBeefProducts = productsFrom('products-ground-beef.json');
export const milkProducts = productsFrom('products-milk.json');
export const oliveOilProducts = productsFrom('products-olive-oil.json');
export const cilantroProducts = productsFrom('products-cilantro.json');
