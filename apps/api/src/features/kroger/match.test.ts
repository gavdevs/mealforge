// Specs: docs/kroger-integration-spec.md §6 (matching), §7 (leftover), §10.1
// (clean score), corrected against the stage-0 recording in
// `__fixtures__/recorded/` (README item 7 covers every size format below).
//
// Products come from the recording; the handful of rules the recording does not
// contain (out-of-stock is the one real case; no-curbside, unparsable size, form
// conflicts) are built by spreading a recorded product and overriding only the
// field under test.
import { describe, expect, it } from 'vitest';

import {
  cilantroProducts,
  emptyProductsResponse,
  groundBeefProducts,
  milkProducts,
  oliveOilProducts,
  productsPayload,
} from './__fixtures__/productsResponse';
import type { KrogerProduct } from './__fixtures__/types';
import { buildSearchTerm, filterCandidates, matchLine, parsePackSize } from './match';
import type { GroceryLine, PackSize } from './types';

function line(name: string, quantity: number | null, unit: string | null): GroceryLine {
  return { name, quantity, unit };
}

const upcs = (products: KrogerProduct[]): string[] => products.map((p) => p.upc);

/** Override a single field on a recorded product. */
function variant(product: KrogerProduct, overrides: Partial<KrogerProduct>): KrogerProduct {
  return { ...product, ...overrides };
}

const firstGroundBeef = groundBeefProducts[0] as KrogerProduct;

describe('buildSearchTerm', () => {
  it('strips prep and quality words from the grocery line', () => {
    expect(buildSearchTerm(line('fresh chopped large onion', 1, null))).toBe('onion');
  });

  it('strips parentheticals', () => {
    expect(buildSearchTerm(line('cilantro (optional)', 1, null))).toBe('cilantro');
  });

  it('strips a leading count and unit from the name', () => {
    expect(buildSearchTerm(line('2 lb ground beef', 2, 'lb'))).toBe('ground beef');
  });

  it.each([
    'ground beef',
    'whole milk',
    'unsalted butter',
    'canned tomatoes',
    'frozen peas',
  ])('keeps the form word in "%s"', (name) => {
    expect(buildSearchTerm(line(name, 1, null))).toBe(name);
  });

  it('appends a dozen hint for countable lines', () => {
    expect(buildSearchTerm(line('eggs', 6, null))).toMatch(/^eggs\b/);
    expect(buildSearchTerm(line('eggs', 6, null))).toContain('dozen');
  });

  it('adds no count hint when the line is weighed', () => {
    expect(buildSearchTerm(line('2 lb ground beef', 2, 'lb'))).not.toMatch(/dozen/);
  });
});

describe('filterCandidates', () => {
  it('rejects a temporarily out-of-stock candidate from the recording', () => {
    const outOfStock = milkProducts.filter((p) =>
      p.items.some((i) => i.inventory.stockLevel === 'TEMPORARILY_OUT_OF_STOCK'),
    );
    expect(outOfStock.map((p) => p.description)).toEqual([
      "Smith's™ 2% Reduced Fat Milk Half Gallon",
    ]);

    const kept = filterCandidates({
      term: 'milk',
      modality: 'PICKUP',
      candidates: milkProducts,
    });
    expect(upcs(kept)).not.toContain(outOfStock[0]?.upc);
    expect(kept).toHaveLength(milkProducts.length - outOfStock.length);
  });

  it('rejects a candidate without curbside fulfillment when the store is PICKUP', () => {
    const pickupOnly = variant(firstGroundBeef, {
      productId: 'pickup-only',
      upc: 'pickup-only',
      items: [
        {
          ...(firstGroundBeef.items[0] as KrogerProduct['items'][number]),
          fulfillment: { inStore: true, curbside: false, delivery: true },
        },
      ],
    });
    const kept = filterCandidates({
      term: 'ground beef',
      modality: 'PICKUP',
      candidates: [pickupOnly, firstGroundBeef],
    });
    expect(upcs(kept)).toEqual([firstGroundBeef.upc]);
  });

  it('rejects a fresh product when the term asks for canned, and vice versa', () => {
    const canned = variant(firstGroundBeef, {
      productId: 'canned-tomatoes',
      upc: 'canned-tomatoes',
      description: 'Kroger Canned Diced Tomatoes',
    });
    const fresh = variant(firstGroundBeef, {
      productId: 'fresh-tomatoes',
      upc: 'fresh-tomatoes',
      description: 'Fresh Roma Tomatoes',
    });

    expect(
      upcs(
        filterCandidates({
          term: 'canned tomatoes',
          modality: 'PICKUP',
          candidates: [fresh, canned],
        }),
      ),
    ).toEqual(['canned-tomatoes']);
    expect(
      upcs(
        filterCandidates({
          term: 'fresh tomatoes',
          modality: 'PICKUP',
          candidates: [canned, fresh],
        }),
      ),
    ).toEqual(['fresh-tomatoes']);
  });
});

describe('parsePackSize', () => {
  it.each<[string, PackSize]>([
    ['8 ct / 30.4 ounce', { amount: 30.4, unit: 'ounce', count: 8 }],
    ['3 ct / 1 lb', { amount: 3, unit: 'lb', count: 3, eachAmount: 1 }],
    ['1/2 gal', { amount: 0.5, unit: 'gal' }],
    ['16.9 fl oz', { amount: 16.9, unit: 'fl oz' }],
    ['1 ct', { amount: 1, unit: 'ct' }],
    ['1 oz', { amount: 1, unit: 'oz' }],
    ['32 fl oz', { amount: 32, unit: 'fl oz' }],
    ['each', { amount: 1, unit: 'each' }],
  ])('parses the recorded format %s', (text, expected) => {
    expect(parsePackSize(text)).toEqual(expected);
  });

  it('parses every size in the recording', () => {
    const sizes = new Set<string>();
    for (const file of [
      'products-ground-beef.json',
      'products-milk.json',
      'products-olive-oil.json',
      'products-cilantro.json',
    ]) {
      const payload = productsPayload(file) as { data: Array<{ items: Array<{ size: string }> }> };
      for (const product of payload.data) {
        for (const item of product.items) sizes.add(item.size);
      }
    }
    expect(sizes.size).toBeGreaterThan(5);
    for (const size of sizes) expect(parsePackSize(size)).not.toBeNull();
  });

  it('returns null for a size it cannot parse', () => {
    expect(parsePackSize('family size')).toBeNull();
    expect(parsePackSize('2 x 12 oz')).toBeNull();
  });
});

describe('matchLine relevance against live misfires (2026-12-02)', () => {
  // Live data: Kroger search "lime" returns both fresh limes ("Limes", plural)
  // and Sprite ("Lemon-Lime", singular). Token equality alone made the soda a
  // "covering" candidate while the real fruit was not.
  it('prefers the plural-named fruit over a soda whose flavor word matches', () => {
    const freshLimes = variant(milkProducts[0] as KrogerProduct, {
      productId: '0000000004011',
      upc: '0000000004011',
      description: 'Fresh Small Limes - Each',
      items: [
        {
          itemId: '0000000004011',
          size: '1 each',
          price: { regular: 0.25 },
          inventory: { stockLevel: 'HIGH' },
          fulfillment: { inStore: true, curbside: true, delivery: false },
        },
      ],
    });
    const sprite = variant(milkProducts[0] as KrogerProduct, {
      productId: '0000000004012',
      upc: '0000000004012',
      description: 'Sprite® Lemon-Lime Caffeine Free Soda Cans',
      items: [
        {
          itemId: '0000000004012',
          size: '12 pk / 12 fl oz',
          price: { regular: 11.99 },
          inventory: { stockLevel: 'HIGH' },
          fulfillment: { inStore: true, curbside: true, delivery: false },
        },
      ],
    });
    const match = matchLine({ line: line('lime', 2, 'each'), candidates: [sprite, freshLimes] });
    expect(match.confidence).toBe('matched');
    expect(match.productName).toBe('Fresh Small Limes - Each');
    expect(match.lineCost).toBeCloseTo(0.5, 2);
  });

  // Live data: "asparagus" search returns a $1.39 4-oz baby food jar that
  // mentions asparagus; with no quantity parsed, cheapest-package ranking
  // picked it over the 1-lb vegetable.
  it('never matches a derived product (baby food, soda, juice) for a raw ingredient', () => {
    const greenAsparagus = variant(milkProducts[0] as KrogerProduct, {
      productId: '0000000004021',
      upc: '0000000004021',
      description: 'Green Asparagus',
      items: [
        {
          itemId: '0000000004021',
          size: '1 lb',
          price: { regular: 2.99 },
          inventory: { stockLevel: 'HIGH' },
          fulfillment: { inStore: true, curbside: true, delivery: false },
        },
      ],
    });
    const babyFood = variant(milkProducts[0] as KrogerProduct, {
      productId: '0000000004022',
      upc: '0000000004022',
      description: 'Beech-Nut Naturals Stage 2 Baby Food, Peas Green Bean & Asparagus',
      items: [
        {
          itemId: '0000000004022',
          size: '4 oz',
          price: { regular: 1.39 },
          inventory: { stockLevel: 'HIGH' },
          fulfillment: { inStore: true, curbside: true, delivery: false },
        },
      ],
    });
    const match = matchLine({
      line: line('asparagus', null, null),
      candidates: [babyFood, greenAsparagus],
    });
    expect(match.confidence).toBe('matched');
    expect(match.productName).toBe('Green Asparagus');
  });

  // "crushed" is part of the product identity ("crushed tomatoes" is a canned
  // good, not a prep instruction on fresh tomatoes) — the search term must
  // keep it, so the canned candidates can win the covering preference.
  it('keeps "crushed" in the search term so canned tomatoes beat fresh vine ones', () => {
    expect(buildSearchTerm(line('crushed tomatoes', 14, 'oz'))).toBe('crushed tomatoes');
    const canned = variant(milkProducts[0] as KrogerProduct, {
      productId: '0000000004031',
      upc: '0000000004031',
      description: 'Kroger® Crushed Peeled Tomatoes',
      items: [
        {
          itemId: '0000000004031',
          size: '28 oz',
          price: { regular: 1.29 },
          inventory: { stockLevel: 'HIGH' },
          fulfillment: { inStore: true, curbside: true, delivery: false },
        },
      ],
    });
    const vine = variant(milkProducts[0] as KrogerProduct, {
      productId: '0000000004032',
      upc: '0000000004032',
      description: 'Fresh On the Vine Red Tomatoes by the Bunch',
      items: [
        {
          itemId: '0000000004032',
          size: '1 lb',
          price: { regular: 2.49 },
          inventory: { stockLevel: 'HIGH' },
          fulfillment: { inStore: true, curbside: true, delivery: false },
        },
      ],
    });
    const match = matchLine({
      line: line('crushed tomatoes', 14, 'oz'),
      candidates: [vine, canned],
    });
    expect(match.confidence).toBe('matched');
    expect(match.productName).toBe('Kroger® Crushed Peeled Tomatoes');
    expect(match.lineCost).toBeCloseTo(1.29, 2);
  });
});

describe('matchLine pack math on recorded products', () => {
  it('buys one 3 lb multi-pack for a 1.5 lb need and reports leftover in the pack unit', () => {
    const match = matchLine({
      line: line('ground beef', 1.5, 'lb'),
      candidates: [groundBeefProducts[1] as KrogerProduct],
    });
    expect(match.confidence).toBe('matched');
    expect(match.packs).toBe(1);
    expect(match.lineCost).toBeCloseTo(20, 2);
    expect(match.leftover).toBeCloseTo(1.5, 3);
    expect(match.leftoverUnit).toBe('lb');
  });

  it('rounds up 16 oz packs for a 1.5 lb need and reports leftover in the pack unit', () => {
    const wendys = groundBeefProducts[4] as KrogerProduct;
    const match = matchLine({ line: line('ground beef', 1.5, 'lb'), candidates: [wendys] });
    expect(match.packs).toBe(2);
    expect(match.lineCost).toBeCloseTo(17.98, 2);
    // 2 × 16 oz − 24 oz needed = 8 oz, in the pack's own unit
    expect(match.leftover).toBeCloseTo(8, 3);
    expect(match.leftoverUnit).toBe('oz');
  });

  it('uses the promo price when the recording has one below regular', () => {
    const onSale = oliveOilProducts[0] as KrogerProduct; // regular 6.79, promo 6
    const match = matchLine({
      line: line('olive oil', 16.9, 'fl oz'),
      candidates: [onSale],
    });
    expect(match.priceRegular).toBe(6.79);
    expect(match.pricePromo).toBe(6);
    expect(match.lineCost).toBeCloseTo(6, 2);
  });

  it('uses the regular price when no promo field is present', () => {
    const offSale = oliveOilProducts[2] as KrogerProduct; // 25.36 fl oz, promo 7.99
    const noPromo = variant(offSale, {
      items: [
        { ...(offSale.items[0] as KrogerProduct['items'][number]), price: { regular: 9.49 } },
      ],
    });
    const match = matchLine({ line: line('olive oil', 1, 'fl oz'), candidates: [noPromo] });
    expect(match.pricePromo).toBeNull();
    expect(match.lineCost).toBeCloseTo(9.49, 2);
  });

  it('prefers the lowest computed unit price across recorded olive-oil sizes', () => {
    const match = matchLine({
      line: line('olive oil', 8, 'fl oz'),
      candidates: oliveOilProducts,
    });
    // 25.36 fl oz at the 7.99 promo = $0.315/fl oz beats 16.9 fl oz at 6.00.
    expect(match.upc).toBe('0001111015145');
    expect(match.lineCost).toBeCloseTo(7.99, 2);
  });

  it('prices a to-taste line by its cheapest package without a leftover', () => {
    const match = matchLine({ line: line('cilantro', null, null), candidates: cilantroProducts });
    expect(match.confidence).toBe('matched');
    expect(match.upc).toBe('0000000004889');
    expect(match.lineCost).toBeCloseTo(0.99, 2);
    expect(match.leftover).toBeNull();
    expect(match.leftoverUnit).toBeNull();
  });
});

describe('matchLine confidence', () => {
  it('marks a covering candidate with a parsed size as matched', () => {
    const smithsGallon = milkProducts[0] as KrogerProduct;
    const match = matchLine({
      line: line('milk', 1, 'gal'),
      candidates: [smithsGallon],
    });
    expect(match.confidence).toBe('matched');
    expect(match.upc).toBe('0001111041769');
    expect(match.lineCost).toBeCloseTo(3.69, 2);
    expect(match.choices).toEqual([]);
  });

  it('asks for a pick between whole and reduced-fat milk inside the 15% band', () => {
    const match = matchLine({ line: line('milk', 1, 'gal'), candidates: milkProducts });
    expect(match.confidence).toBe('needs-pick');
    expect(match.choices.length).toBeGreaterThan(1);
  });

  it('marks a line with no surviving candidate as unmatched and prices nothing', () => {
    const match = matchLine({
      line: line('ground beef', 1, 'lb'),
      candidates: emptyProductsResponse.data,
    });
    expect(match.confidence).toBe('unmatched');
    expect(match.upc).toBeNull();
    expect(match.lineCost).toBeNull();
    expect(match.priceRegular).toBeNull();
    expect(match.sizeText).toBeNull();
    expect(match.choices).toEqual([]);
  });

  it('carries the three candidates on a needs-pick line', () => {
    const familySizes = [0, 1, 2].map((index) => {
      const base = groundBeefProducts[index] as KrogerProduct;
      const item = base.items[0] as KrogerProduct['items'][number];
      return {
        ...base,
        productId: `family-${index}`,
        upc: `family-${index}`,
        items: [{ ...item, itemId: `family-${index}`, size: 'family size' }],
      };
    });
    const match = matchLine({ line: line('ground beef', 1.5, 'lb'), candidates: familySizes });
    expect(match.confidence).toBe('needs-pick');
    expect(match.choices).toHaveLength(3);
    expect(match.choices.map((c) => c.upc)).toEqual(['family-0', 'family-1', 'family-2']);
  });

  it('asks for a pick when two candidates differ in form and sit within 15% on cost', () => {
    const tomatoes = (id: string, description: string, regular: number): KrogerProduct => {
      const base = firstGroundBeef;
      const item = base.items[0] as KrogerProduct['items'][number];
      return {
        ...base,
        productId: id,
        upc: id,
        description,
        items: [{ ...item, itemId: id, size: '15 oz', price: { regular } }],
      };
    };
    const diced = tomatoes('diced', 'Kroger Diced Tomatoes', 1.99);
    const whole = tomatoes('whole', 'Kroger Whole Peeled Tomatoes', 2.09);
    const match = matchLine({ line: line('tomatoes', 1, 'lb'), candidates: [diced, whole] });
    expect(match.confidence).toBe('needs-pick');
    expect(match.choices.map((c) => c.upc)).toEqual(expect.arrayContaining(['diced', 'whole']));
  });
});

describe('ingredient data (recorded panels)', () => {
  it('scores the first panel of a recorded product', () => {
    const withPanel = milkProducts[0] as KrogerProduct;
    const match = matchLine({ line: line('milk', 1, 'gal'), candidates: [withPanel] });
    expect(match.ingredientSummary).toContain('Vitamin D3');
    expect(match.cleanScore).toBe(100);
  });

  it('leaves cleanScore null when the recording has no panel (Mountain Dairy)', () => {
    const mountainDairy = milkProducts.find((p) => p.description.includes('Mountain Dairy'));
    expect(mountainDairy?.nutritionInformation).toBeNull();
    const match = matchLine({
      line: line('milk', 1, 'gal'),
      candidates: [mountainDairy as KrogerProduct],
    });
    expect(match.confidence).toBe('matched');
    expect(match.ingredientSummary).toBeNull();
    expect(match.cleanScore).toBeNull();
  });

  it('treats an empty panel array as no statement', () => {
    const emptyPanels = variant(milkProducts[0] as KrogerProduct, { nutritionInformation: [] });
    const match = matchLine({ line: line('milk', 1, 'gal'), candidates: [emptyPanels] });
    expect(match.ingredientSummary).toBeNull();
    expect(match.cleanScore).toBeNull();
  });
});
