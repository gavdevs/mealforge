// Matching: spec §6 (term building, candidate filtering, pack math, confidence)
// and §7 (leftover in the pack's own unit).
//
// Pure: no network, no clock, no filesystem. The Kroger client is injected at
// the call site, so everything here is deterministic.

import { VOLUME_ML, WEIGHT_G } from '../grocery/aggregate';
import type {
  GroceryLine,
  KrogerProduct,
  KrogerProductItem,
  LineMatch,
  MatchChoice,
  Modality,
  PackSize,
} from './types';

// Prep/quality words that never change which SKU is bought. Form words —
// ground, whole, boneless, canned, frozen, salted, diced — are deliberately
// absent: they select a different product (spec §6.1).
const PREP_WORDS: Record<string, true> = {
  fresh: true,
  chopped: true,
  large: true,
  medium: true,
  small: true,
  minced: true,
  grated: true,
  shredded: true,
  crushed: true,
  optional: true,
  to: true,
  taste: true,
};

const COUNT_UNITS: Record<string, true> = {
  ct: true,
  count: true,
  each: true,
  pk: true,
  bag: true,
  can: true,
  bunch: true,
  dozen: true,
  clove: true,
  slice: true,
};

const FORM_TOKENS = [
  'canned',
  'fresh',
  'frozen',
  'diced',
  'whole',
  'peeled',
  'salted',
  'unsalted',
  'flavored',
  'plain',
  'ground',
  'boneless',
  'sliced',
];

// Pairs whose presence on opposite sides is a contradiction, not a synonym.
const FORM_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['canned', 'fresh'],
  ['diced', 'whole'],
  ['salted', 'unsalted'],
  ['flavored', 'plain'],
];

// Display aliases Kroger uses for the aggregation unit keys.
const UNIT_ALIASES: Record<string, string> = {
  gal: 'gallon',
  qt: 'quart',
  pt: 'pint',
  pk: 'ct',
  pack: 'ct',
  count: 'ct',
  each: 'each',
};

// Built from the aggregation tables at load time, so it stays at one source.
const PACK_UNITS = new Set<string>([
  ...Object.keys(VOLUME_ML),
  ...Object.keys(WEIGHT_G),
  ...Object.keys(COUNT_UNITS),
  'fl oz',
]);

interface Need {
  quantity: number;
  unit: string | null;
}

interface UnitScale {
  family: 'volume' | 'weight' | 'count';
  factor: number;
}

interface Option {
  product: KrogerProduct;
  item: KrogerProductItem;
  pack: PackSize;
  packs: number;
  leftover: number;
  lineCost: number;
  unitPrice: number;
}

function canonicalUnit(unit: string): UnitScale {
  const alias = UNIT_ALIASES[unit] ?? unit;
  const volume = VOLUME_ML[alias];
  if (volume !== undefined) return { family: 'volume', factor: volume };
  const weight = WEIGHT_G[alias];
  if (weight !== undefined) return { family: 'weight', factor: weight };
  return { family: 'count', factor: 1 };
}

function tokensOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .split(/[^a-z0-9/]+/)
    .filter((token) => token.length > 0);
}

// Floating point makes ceil(680.388 / 453.592) land on 3 unless the quotient
// is snapped to a sane precision first.
function round(value: number, places: number): number {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

function isCountable(unit: string | null): boolean {
  if (unit === null) return true;
  const normalized = unit.trim().toLowerCase();
  const singular = normalized.endsWith('s') ? normalized.slice(0, -1) : normalized;
  return COUNT_UNITS[normalized] === true || COUNT_UNITS[singular] === true;
}

export function buildSearchTerm(line: GroceryLine): string {
  const raw = tokensOf(line.name);

  // Drop a leading count and the unit that follows it ("2 lb ground beef").
  let start = 0;
  while (start < raw.length) {
    const token = raw[start] as string;
    if (!/^\d+(?:[/.]\d+)?$/.test(token) && canonicalUnit(token).family === 'count') break;
    start += 1;
  }

  const term = raw
    .slice(start)
    .filter((token) => PREP_WORDS[token] !== true)
    .join(' ');

  // A size hint only helps countable lines with a real quantity, and only at a
  // batch size where eggs/rolls are actually sold by the dozen.
  const wantsDozen = isCountable(line.unit) && line.quantity !== null && line.quantity >= 6;

  if (term.length === 0) return wantsDozen ? 'dozen' : '';
  return wantsDozen ? `${term} dozen` : term;
}

export function parsePackSize(sizeText: string): PackSize | null {
  const normalized = sizeText.trim().toLowerCase().replace(/\s+/g, ' ');
  if (normalized === 'each') return { amount: 1, unit: 'each' };

  const match = /^(\d+(?:\.\d+)?)\s*([a-z][a-z .]*)$/.exec(normalized);
  if (!match) return null;

  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const unit = (match[2] as string).trim().replace(/\.$/, '');
  if (!PACK_UNITS.has(unit) && !PACK_UNITS.has(UNIT_ALIASES[unit] ?? unit)) return null;

  return { amount, unit };
}

function contradicts(termTokens: string[], descriptionTokens: string[]): boolean {
  return FORM_PAIRS.some(
    ([a, b]) =>
      (termTokens.includes(a) && descriptionTokens.includes(b)) ||
      (termTokens.includes(b) && descriptionTokens.includes(a)),
  );
}

export function filterCandidates(input: {
  term: string;
  modality: Modality;
  candidates: KrogerProduct[];
}): KrogerProduct[] {
  const termTokens = tokensOf(input.term);
  return input.candidates.filter((candidate) => {
    if (candidate.items.every((item) => item.inventory.stockLevel === 'TEMPORARILY_OUT_OF_STOCK')) {
      return false;
    }
    if (
      input.modality === 'PICKUP' &&
      candidate.items.every((item) => item.fulfillment.curbside !== true)
    ) {
      return false;
    }
    return !contradicts(termTokens, tokensOf(candidate.description));
  });
}

function formSignature(description: string): string {
  const descriptionTokens = new Set(tokensOf(description));
  return FORM_TOKENS.filter((token) => descriptionTokens.has(token)).join('|');
}

function effectivePrice(item: KrogerProductItem): number {
  const promo = item.price.promo;
  return promo !== undefined && promo > 0 && promo < item.price.regular
    ? promo
    : item.price.regular;
}

function packOptions(
  products: KrogerProduct[],
  need: Need | null,
): { options: Option[]; unparsed: KrogerProduct[] } {
  const options: Option[] = [];
  const unparsed: KrogerProduct[] = [];

  for (const product of products) {
    for (const item of product.items) {
      if (item.inventory.stockLevel === 'TEMPORARILY_OUT_OF_STOCK') continue;
      const pack = parsePackSize(item.size);
      if (!pack) {
        unparsed.push(product);
        continue;
      }

      const packScale = canonicalUnit(pack.unit);
      const packCanonical = pack.amount * packScale.factor;
      let packs = 1;
      let leftover = 0;

      if (need !== null) {
        const needScale = canonicalUnit(need.unit ?? 'each');
        if (needScale.family !== packScale.family) {
          // A pound of tomatoes cannot become a can count without a deliberate
          // human choice, so the line goes to the picker rather than guessing.
          unparsed.push(product);
          continue;
        }
        const needCanonical = need.quantity * needScale.factor;
        packs = Math.max(1, Math.ceil(round(needCanonical / packCanonical, 9)));
        // Spec §7: leftover is in the pack's own unit, never the line's.
        const needInPackUnit = needCanonical / packScale.factor;
        leftover = round(Math.max(0, packs * pack.amount - needInPackUnit), 6);
      }

      const price = effectivePrice(item);
      options.push({
        product,
        item,
        pack,
        packs,
        leftover,
        lineCost: packs * price,
        unitPrice:
          item.regularPerUnitEstimate !== undefined && item.regularPerUnitEstimate > 0
            ? item.regularPerUnitEstimate
            : price / packCanonical,
      });
    }
  }

  return { options, unparsed };
}

function choiceOf(option: Option): MatchChoice {
  return {
    upc: option.item.upc,
    productName: option.product.description,
    sizeText: option.item.size,
    priceRegular: option.item.price.regular,
    pricePromo: option.item.price.promo ?? null,
    packs: option.packs,
    lineCost: option.lineCost,
  };
}

function uncoveredTokens(term: string, description: string): string[] {
  const descriptionTokens = new Set(tokensOf(description));
  return tokensOf(term).filter((token) => token !== 'dozen' && !descriptionTokens.has(token));
}

// Spec §10.1: 100 − 8 × marker hits, clamped. Null when the API said nothing.
function cleanScoreOf(statement: string | null): number | null {
  if (statement === null) return null;
  const markers = [
    'artificial',
    'preservative',
    'color',
    'flavor',
    'syrup',
    'hydrogenated',
    'maltodextrin',
    'carrageenan',
    'phosphate',
    'msg',
    'sucralose',
    'aspartame',
  ];
  const lowered = statement.toLowerCase();
  const hits = markers.filter((marker) => lowered.includes(marker)).length;
  return Math.max(0, Math.min(100, 100 - 8 * hits));
}

function emptyMatch(confidence: 'needs-pick' | 'unmatched', choices: MatchChoice[]): LineMatch {
  return {
    confidence,
    upc: null,
    productName: null,
    sizeText: null,
    priceRegular: null,
    pricePromo: null,
    packs: null,
    lineCost: null,
    leftover: null,
    leftoverUnit: null,
    choices,
    ingredientSummary: null,
    cleanScore: null,
  };
}

export function matchLine(input: {
  line: GroceryLine;
  candidates: KrogerProduct[];
  modality?: Modality;
}): LineMatch {
  const term = buildSearchTerm(input.line);
  const survivors = filterCandidates({
    term,
    modality: input.modality ?? 'PICKUP',
    candidates: input.candidates,
  });
  if (survivors.length === 0) return emptyMatch('unmatched', []);

  const need: Need | null =
    input.line.quantity !== null && input.line.quantity > 0
      ? { quantity: input.line.quantity, unit: input.line.unit }
      : null;

  const { options } = packOptions(survivors, need);
  if (options.length === 0) {
    // Every survivor has an unparsed size: the human picks, nothing is priced.
    return emptyMatch(
      'needs-pick',
      survivors.map((product) => ({
        upc: product.upc,
        productName: product.description,
        sizeText: product.items[0]?.size ?? null,
        priceRegular: product.items[0]?.price.regular ?? null,
        pricePromo: product.items[0]?.price.promo ?? null,
        packs: null,
        lineCost: null,
      })),
    );
  }

  // Spec §6.4: prefer the lowest unit price when several sizes exist.
  const best = [...options].sort((a, b) => a.unitPrice - b.unitPrice)[0] as Option;
  const byCost = [...options].sort((a, b) => a.lineCost - b.lineCost);
  const cheapest = byCost[0] as Option;
  const cheapestForm = formSignature(cheapest.product.description);
  const ambiguousForm = byCost.some(
    (option) =>
      option.lineCost <= cheapest.lineCost * 1.15 &&
      formSignature(option.product.description) !== cheapestForm,
  );

  if (ambiguousForm || uncoveredTokens(term, best.product.description).length > 0) {
    return emptyMatch('needs-pick', byCost.map(choiceOf));
  }

  const statement = best.product.nutritionInformation?.ingredientStatement ?? null;
  const summary = statement === null || statement.trim().length === 0 ? null : statement.trim();

  return {
    confidence: 'matched',
    upc: best.item.upc,
    productName: best.product.description,
    sizeText: best.item.size,
    priceRegular: best.item.price.regular,
    pricePromo: best.item.price.promo ?? null,
    packs: best.packs,
    lineCost: best.lineCost,
    leftover: need === null ? null : best.leftover,
    leftoverUnit: need === null ? null : best.pack.unit,
    choices: [],
    ingredientSummary: summary,
    cleanScore: cleanScoreOf(summary),
  };
}
