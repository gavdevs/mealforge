// Matching: spec §6 (term building, candidate filtering, pack math, confidence)
// and §7 (leftover in the pack's own unit), corrected against the stage-0
// recording (`__fixtures__/recorded/README.md`, 2026-12-02):
//   - item identity is items[].itemId, not items[].upc
//   - nutritionInformation is a panel array or null
//   - there is no per-unit estimate; unit price is computed from the parsed size
//   - sizes include count/weight combos, ASCII fractions and `ounce`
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
// "crushed" is product identity ("crushed tomatoes" is a canned good), not a
// prep instruction — keeping it lets the search find the canned aisle.
const PREP_WORDS: Record<string, true> = {
  fresh: true,
  chopped: true,
  large: true,
  medium: true,
  small: true,
  minced: true,
  grated: true,
  shredded: true,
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

// A single item inside a multi-count package heavier than a pound (or a
// gallon) is almost certainly the package total, not one item. This is what
// separates the recording's two combo formats: "8 ct / 30.4 ounce" is eight
// 3.8 oz patties (30.4 oz total), while "3 ct / 1 lb" is three 1 lb packs.
const COMBO_ITEM_MAX_G = 453.592;
const COMBO_ITEM_MAX_ML = 3785.41;

interface Need {
  quantity: number;
  unit: string | null;
}

interface UnitScale {
  family: 'volume' | 'weight' | 'count';
  factor: number;
}

interface PackReading {
  family: 'volume' | 'weight' | 'count';
  // total in the family's canonical unit (ml, g, or a raw count)
  canonicalAmount: number;
  // the amount and unit leftover is reported in (spec §7)
  displayAmount: number;
  displayUnit: string;
}

interface Option {
  product: KrogerProduct;
  item: KrogerProductItem;
  reading: PackReading;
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

/** Crude English stem: "limes"->"lime", "tomatoes"->"tomato". Applied to both
 * sides of every token comparison so plural product names cover singular terms
 * and vice versa ("lime" must cover "Fresh Small Limes"). Deterministic and
 * symmetric, so the exact transform on each side cancels out. */
function stem(token: string): string {
  if (token.length > 3 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && token.endsWith('oes')) return token.slice(0, -2);
  if (
    token.length > 3 &&
    (token.endsWith('ses') ||
      token.endsWith('xes') ||
      token.endsWith('zes') ||
      token.endsWith('ches') ||
      token.endsWith('shes'))
  ) {
    return token.slice(0, -2);
  }
  if (token.length > 2 && token.endsWith('s')) return token.slice(0, -1);
  return token;
}

function stemTokens(tokens: string[]): string[] {
  return tokens.map(stem);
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

/** "1/2" -> 0.5, "2.5" -> 2.5, "3" -> 3. */
function parseAmount(text: string): number {
  const fraction = /^(\d+)\/(\d+)$/.exec(text);
  if (fraction) return Number(fraction[1]) / Number(fraction[2]);
  return Number(text);
}

function knownUnit(unit: string): string | null {
  const normalized = UNIT_ALIASES[unit] ?? unit;
  return PACK_UNITS.has(unit) || PACK_UNITS.has(normalized) ? unit : null;
}

function comboReading(count: number, amount: number, unit: string): PackSize {
  const scale = canonicalUnit(unit);
  const perItem = amount * scale.factor;
  const perItemTooLarge =
    scale.family === 'weight' ? perItem > COMBO_ITEM_MAX_G : perItem > COMBO_ITEM_MAX_ML;
  // Second component over the per-item ceiling is the package total.
  const total = perItemTooLarge ? amount : round(count * amount, 6);
  if (perItemTooLarge) return { amount: total, unit, count };
  return { amount: total, unit, count, eachAmount: amount };
}

export function parsePackSize(sizeText: string): PackSize | null {
  const normalized = sizeText.trim().toLowerCase().replace(/\s+/g, ' ');
  if (normalized === 'each') return { amount: 1, unit: 'each' };

  // Count/weight combo: "8 ct / 30.4 ounce", "3 ct / 1 lb" (README item 7).
  const combo = /^(\d+)\s*(ct|count|pk|pack)\s*\/\s*(\d+(?:[./]\d+)?)\s*([a-z][a-z .]*)$/.exec(
    normalized,
  );
  if (combo) {
    const unit = knownUnit((combo[4] as string).trim().replace(/\.$/, ''));
    const amount = parseAmount(combo[3] as string);
    if (unit === null || !Number.isFinite(amount) || amount <= 0) return null;
    return comboReading(Number(combo[1]), amount, unit);
  }

  // A leading fraction or decimal: "1/2 gal", "16.9 fl oz", "1 oz".
  const single = /^(\d+(?:[./]\d+)?)\s*([a-z][a-z .]*)$/.exec(normalized);
  if (!single) return null;

  const amount = parseAmount(single[1] as string);
  if (!Number.isFinite(amount) || amount <= 0) return null;

  const unit = knownUnit((single[2] as string).trim().replace(/\.$/, ''));
  return unit === null ? null : { amount, unit };
}

function contradicts(termTokens: string[], descriptionTokens: string[]): boolean {
  return FORM_PAIRS.some(
    ([a, b]) =>
      (termTokens.includes(a) && descriptionTokens.includes(b)) ||
      (termTokens.includes(b) && descriptionTokens.includes(a)),
  );
}

// Categories that mark a derived/prepared product rather than the raw
// ingredient the term names. A candidate whose description carries one of
// these (and whose term does not ask for it) is not a match candidate:
// "asparagus" must not price a baby food jar that mentions asparagus.
const DERIVED_MARKERS: Record<string, true> = {
  baby: true,
  soda: true,
  juice: true,
  candle: true,
  soap: true,
  gummy: true,
  gummies: true,
  supplement: true,
  supplements: true,
  risotto: true,
  cereal: true,
  candy: true,
  dog: true,
  cat: true,
};

export function filterCandidates(input: {
  term: string;
  modality: Modality;
  candidates: KrogerProduct[];
}): KrogerProduct[] {
  const termTokens = tokensOf(input.term);
  const termStems = new Set(stemTokens(termTokens));
  const relevant = input.candidates.filter((candidate) => {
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
  // Derived-category gate with a fallback: only applied when something
  // relevant survives, so an all-derived result set still offers choices.
  const nonDerived = relevant.filter(
    (candidate) =>
      !tokensOf(candidate.description).some(
        (token) => DERIVED_MARKERS[token] === true && !termStems.has(stem(token)),
      ),
  );
  return nonDerived.length > 0 ? nonDerived : relevant;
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

/** The weight/volume the size states, plus a count reading for multi-packs. */
function readingsOf(pack: PackSize): PackReading[] {
  if ((COUNT_UNITS[pack.unit] ?? false) === true) {
    return [
      {
        family: 'count',
        canonicalAmount: pack.amount,
        displayAmount: pack.amount,
        displayUnit: pack.unit,
      },
    ];
  }
  const scale = canonicalUnit(pack.unit);
  const readings: PackReading[] = [
    {
      family: scale.family,
      canonicalAmount: pack.amount * scale.factor,
      displayAmount: pack.amount,
      displayUnit: pack.unit,
    },
  ];
  if (pack.count !== undefined) {
    readings.push({
      family: 'count',
      canonicalAmount: pack.count,
      displayAmount: pack.count,
      displayUnit: 'ct',
    });
  }
  return readings;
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

      const readings = readingsOf(pack);
      // A pound of tomatoes cannot become a can count without a deliberate
      // human choice, so only readings in the need's family can be priced.
      const needScale = need === null ? null : canonicalUnit(need.unit ?? 'each');
      const usable =
        needScale === null
          ? readings.slice(0, 1)
          : readings.filter((r) => r.family === needScale.family);
      if (needScale !== null && usable.length === 0) {
        unparsed.push(product);
        continue;
      }

      const price = effectivePrice(item);
      for (const reading of usable) {
        let packs = 1;
        let leftover = 0;
        if (need !== null) {
          const needCanonical = need.quantity * (needScale?.factor ?? 1);
          packs = Math.max(1, Math.ceil(round(needCanonical / reading.canonicalAmount, 9)));
          const needInPackUnit =
            needCanonical /
            (reading.displayAmount === 0 ? 1 : reading.canonicalAmount / reading.displayAmount);
          leftover = round(Math.max(0, packs * reading.displayAmount - needInPackUnit), 6);
        }
        options.push({
          product,
          item,
          reading,
          packs,
          leftover,
          lineCost: packs * price,
          unitPrice: price / reading.canonicalAmount,
        });
      }
    }
  }

  return { options, unparsed };
}

function choiceOf(option: Option): MatchChoice {
  return {
    upc: option.item.itemId,
    productName: option.product.description,
    sizeText: option.item.size,
    priceRegular: option.item.price.regular,
    pricePromo: option.item.price.promo ?? null,
    packs: option.packs,
    lineCost: option.lineCost,
  };
}

function uncoveredTokens(term: string, description: string): string[] {
  const descriptionStems = new Set(stemTokens(tokensOf(description)));
  return stemTokens(tokensOf(term)).filter(
    (token) => token !== stem('dozen') && !descriptionStems.has(token),
  );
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

/** First panel's statement; the probe showed the array is absent, empty or populated. */
function statementOf(product: KrogerProduct): string | null {
  const panels = product.nutritionInformation;
  if (panels === null || panels.length === 0) return null;
  const statement = panels[0]?.ingredientStatement;
  if (statement === undefined) return null;
  const trimmed = statement.trim();
  return trimmed.length === 0 ? null : trimmed;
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
  let survivors = filterCandidates({
    term,
    modality: input.modality ?? 'PICKUP',
    candidates: input.candidates,
  });
  if (survivors.length === 0) return emptyMatch('unmatched', []);

  // Spec §6.5 : un candidat qui couvre chaque token significatif du terme est
  // la lecture du besoin. "whole milk" doit désigner les gallons Whole Milk,
  // pas rester en concurrence avec le 2% qui ne couvre pas "whole".
  const termTokens = tokensOf(term).filter((token) => token !== 'dozen');
  if (termTokens.length > 0) {
    const termStems = stemTokens(termTokens);
    const covering = survivors.filter((product) => {
      const descriptionStems = new Set(stemTokens(tokensOf(product.description)));
      return termStems.every((token) => descriptionStems.has(token));
    });
    if (covering.length > 0) survivors = covering;
  }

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
        upc: product.items[0]?.itemId ?? product.upc,
        productName: product.description,
        sizeText: product.items[0]?.size ?? null,
        priceRegular: product.items[0]?.price.regular ?? null,
        pricePromo: product.items[0]?.price.promo ?? null,
        packs: null,
        lineCost: null,
      })),
    );
  }
  const byCost = [...options].sort((a, b) => a.lineCost - b.lineCost);
  // Spec §6.4: prefer the lowest unit price when several sizes exist. The unit
  // price is computed from the parsed size — the recording has no estimate
  // field. Without a quantity there is nothing to price per unit, so the
  // cheapest package wins instead of comparing incompatible unit families.
  const best =
    need === null
      ? (byCost[0] as Option)
      : ([...options].sort((a, b) => a.unitPrice - b.unitPrice)[0] as Option);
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

  const summary = statementOf(best.product);

  return {
    confidence: 'matched',
    upc: best.item.itemId,
    productName: best.product.description,
    sizeText: best.item.size,
    priceRegular: best.item.price.regular,
    pricePromo: best.item.price.promo ?? null,
    packs: best.packs,
    lineCost: round(best.lineCost, 2),
    leftover: need === null ? null : best.leftover,
    leftoverUnit: need === null ? null : best.reading.displayUnit,
    choices: [],
    ingredientSummary: summary,
    cleanScore: cleanScoreOf(summary),
  };
}
