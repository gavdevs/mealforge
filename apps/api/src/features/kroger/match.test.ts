// Specs: docs/kroger-integration-spec.md §6 (matching) and §12.2 (pack math).
// Every assertion is a behaviour the spec states; see the K1 handoff for the
// contract names the spec leaves open.
import { describe, expect, it } from 'vitest';
import {
  cannedTomatoes,
  dicedTomatoesCan,
  emptyProductsResponse,
  freshTomatoes,
  groundBeefFamilySize,
  groundBeefNoCurbside,
  groundBeefNoPromoField,
  groundBeefOnePound,
  groundBeefOutOfStock,
  groundBeefPromo,
  groundBeefThreePound,
  groundBeefTwoSizes,
  groundBeefWithIngredients,
  groundBeefWithoutIngredients,
  groundBeefZeroPromo,
  wholeTomatoesCan,
} from './__fixtures__/productsResponse';
import type { KrogerProduct, Modality } from './__fixtures__/types';

interface GroceryLine {
  name: string;
  quantity: number | null;
  unit: string | null;
}

interface PackSize {
  amount: number;
  unit: string;
}

interface LineMatch {
  confidence: 'matched' | 'needs-pick' | 'unmatched';
  upc: string | null;
  productName: string | null;
  sizeText: string | null;
  priceRegular: number | null;
  pricePromo: number | null;
  packs: number | null;
  lineCost: number | null;
  leftover: number | null;
  choices: Array<{ upc: string }>;
  ingredientSummary: string | null;
  cleanScore: number | null;
}

interface MatchApi {
  buildSearchTerm(line: GroceryLine): string;
  parsePackSize(sizeText: string): PackSize | null;
  filterCandidates(input: {
    term: string;
    modality: Modality;
    candidates: KrogerProduct[];
  }): KrogerProduct[];
  matchLine(input: {
    line: GroceryLine;
    candidates: KrogerProduct[];
    modality?: Modality;
  }): LineMatch;
}

async function matchApi(): Promise<MatchApi> {
  return (await import('./match')) as unknown as MatchApi;
}

function line(name: string, quantity: number | null, unit: string | null): GroceryLine {
  return { name, quantity, unit };
}

const upcs = (products: KrogerProduct[]): string[] => products.map((p) => p.upc);

describe('buildSearchTerm', () => {
  it('strips prep and quality words from the grocery line', async () => {
    const { buildSearchTerm } = await matchApi();
    expect(buildSearchTerm(line('fresh chopped large onion', 1, null))).toBe('onion');
  });

  it('strips parentheticals', async () => {
    const { buildSearchTerm } = await matchApi();
    expect(buildSearchTerm(line('cilantro (optional)', 1, null))).toBe('cilantro');
  });

  it('strips a leading count and unit from the name', async () => {
    const { buildSearchTerm } = await matchApi();
    expect(buildSearchTerm(line('2 lb ground beef', 2, 'lb'))).toBe('ground beef');
  });

  it.each([
    'ground beef',
    'whole milk',
    'unsalted butter',
    'canned tomatoes',
    'frozen peas',
  ])('keeps the form word in "%s"', async (name) => {
    const { buildSearchTerm } = await matchApi();
    expect(buildSearchTerm(line(name, 1, null))).toBe(name);
  });

  it('appends a dozen hint for countable lines', async () => {
    const { buildSearchTerm } = await matchApi();
    expect(buildSearchTerm(line('eggs', 6, null))).toMatch(/^eggs\b/);
    expect(buildSearchTerm(line('eggs', 6, null))).toContain('dozen');
  });

  it('adds no count hint when the line is weighed', async () => {
    const { buildSearchTerm } = await matchApi();
    expect(buildSearchTerm(line('2 lb ground beef', 2, 'lb'))).not.toMatch(/dozen/);
  });
});

describe('filterCandidates', () => {
  it('rejects a temporarily out-of-stock candidate', async () => {
    const { filterCandidates } = await matchApi();
    const kept = filterCandidates({
      term: 'ground beef',
      modality: 'PICKUP',
      candidates: [groundBeefOutOfStock, groundBeefOnePound],
    });
    expect(upcs(kept)).toEqual([groundBeefOnePound.upc]);
  });

  it('rejects a candidate without curbside fulfillment when the store is PICKUP', async () => {
    const { filterCandidates } = await matchApi();
    const kept = filterCandidates({
      term: 'ground beef',
      modality: 'PICKUP',
      candidates: [groundBeefNoCurbside, groundBeefOnePound],
    });
    expect(upcs(kept)).toEqual([groundBeefOnePound.upc]);
  });

  it('rejects a fresh product when the term asks for canned', async () => {
    const { filterCandidates } = await matchApi();
    const kept = filterCandidates({
      term: 'canned tomatoes',
      modality: 'PICKUP',
      candidates: [freshTomatoes, cannedTomatoes],
    });
    expect(upcs(kept)).toEqual([cannedTomatoes.upc]);
  });

  it('rejects a canned product when the term asks for fresh', async () => {
    const { filterCandidates } = await matchApi();
    const kept = filterCandidates({
      term: 'fresh tomatoes',
      modality: 'PICKUP',
      candidates: [cannedTomatoes, freshTomatoes],
    });
    expect(upcs(kept)).toEqual([freshTomatoes.upc]);
  });
});

describe('parsePackSize', () => {
  it('parses the display sizes Kroger returns', async () => {
    const { parsePackSize } = await matchApi();
    expect(parsePackSize('2.5 lb')).toEqual({ amount: 2.5, unit: 'lb' });
    expect(parsePackSize('12 ct')).toEqual({ amount: 12, unit: 'ct' });
    expect(parsePackSize('1 gal')).toEqual({ amount: 1, unit: 'gal' });
    expect(parsePackSize('each')).toEqual({ amount: 1, unit: 'each' });
  });

  it('returns null for a size it cannot parse', async () => {
    const { parsePackSize } = await matchApi();
    expect(parsePackSize('family size')).toBeNull();
  });
});

describe('matchLine pack math', () => {
  const need = line('ground beef', 1.5, 'lb');

  it('rounds up to two one-pound packs', async () => {
    const { matchLine } = await matchApi();
    const match = matchLine({ line: need, candidates: [groundBeefOnePound] });
    expect(match.packs).toBe(2);
    expect(match.lineCost).toBeCloseTo(9.98, 2);
    expect(match.leftover).toBeCloseTo(0.5, 3);
  });

  it('buys one three-pound pack and keeps the leftover for the report', async () => {
    const { matchLine } = await matchApi();
    const match = matchLine({ line: need, candidates: [groundBeefThreePound] });
    expect(match.packs).toBe(1);
    expect(match.lineCost).toBeCloseTo(12.99, 2);
    expect(match.leftover).toBeCloseTo(1.5, 3);
  });

  it('uses the promo price when it is positive and below regular', async () => {
    const { matchLine } = await matchApi();
    const match = matchLine({ line: line('ground beef', 1, 'lb'), candidates: [groundBeefPromo] });
    expect(match.lineCost).toBeCloseTo(3.99, 2);
  });

  it.each([
    ['zero', groundBeefZeroPromo],
    ['absent', groundBeefNoPromoField],
  ])('uses the regular price when the promo is %s', async (_label, candidate) => {
    const { matchLine } = await matchApi();
    const match = matchLine({ line: line('ground beef', 1, 'lb'), candidates: [candidate] });
    expect(match.lineCost).toBeCloseTo(5.99, 2);
  });

  it('prefers the size with the lowest unit price', async () => {
    const { matchLine } = await matchApi();
    const match = matchLine({ line: need, candidates: [groundBeefTwoSizes] });
    expect(match.upc).toBe('0001111041704');
    expect(match.packs).toBe(1);
    expect(match.lineCost).toBeCloseTo(6.99, 2);
  });

  it('reports needs-pick with no line cost when the pack size cannot be parsed', async () => {
    const { matchLine } = await matchApi();
    const match = matchLine({ line: need, candidates: groundBeefFamilySize });
    expect(match.confidence).toBe('needs-pick');
    expect(match.packs).toBeNull();
    expect(match.lineCost).toBeNull();
    expect(match.leftover).toBeNull();
  });
});

describe('matchLine confidence', () => {
  it('marks a covering candidate with a parsed size as matched', async () => {
    const { matchLine } = await matchApi();
    const match = matchLine({
      line: line('ground beef', 1, 'lb'),
      candidates: [groundBeefOnePound],
    });
    expect(match.confidence).toBe('matched');
    expect(match.upc).toBe(groundBeefOnePound.upc);
    expect(match.choices).toEqual([]);
  });

  it('marks a line with no surviving candidate as unmatched and prices nothing', async () => {
    const { matchLine } = await matchApi();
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

  it('carries the top three candidates on a needs-pick line', async () => {
    const { matchLine } = await matchApi();
    const match = matchLine({
      line: line('ground beef', 1.5, 'lb'),
      candidates: groundBeefFamilySize,
    });
    expect(match.confidence).toBe('needs-pick');
    expect(match.choices).toHaveLength(3);
    expect(match.choices.map((c) => c.upc)).toEqual(groundBeefFamilySize.map((p) => p.upc));
  });

  it('asks for a pick when two candidates differ in form and sit within 15% on cost', async () => {
    const { matchLine } = await matchApi();
    const match = matchLine({
      line: line('tomatoes', 1, 'lb'),
      candidates: [dicedTomatoesCan, wholeTomatoesCan],
    });
    expect(match.confidence).toBe('needs-pick');
    expect(match.choices.map((c) => c.upc)).toEqual(
      expect.arrayContaining([dicedTomatoesCan.upc, wholeTomatoesCan.upc]),
    );
  });
});

describe('ingredient data', () => {
  it('scores the ingredient statement when the response carries one', async () => {
    const { matchLine } = await matchApi();
    const match = matchLine({
      line: line('ground beef', 1, 'lb'),
      candidates: [groundBeefWithIngredients],
    });
    expect(match.ingredientSummary).toContain('BEEF');
    // one marker hit ("flavor") at 8 points each, per spec §10
    expect(match.cleanScore).toBe(92);
  });

  it('leaves cleanScore null when the response carries no ingredient statement', async () => {
    const { matchLine } = await matchApi();
    const match = matchLine({
      line: line('ground beef', 1, 'lb'),
      candidates: [groundBeefWithoutIngredients],
    });
    expect(match.confidence).toBe('matched');
    expect(match.ingredientSummary).toBeNull();
    expect(match.cleanScore).toBeNull();
  });
});
