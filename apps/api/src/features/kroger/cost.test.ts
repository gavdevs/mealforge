// Specs: docs/kroger-integration-spec.md §7 (cost model) and §12.1.
import { describe, expect, it } from 'vitest';

type Confidence = 'matched' | 'needs-pick' | 'unmatched';

interface LineMatchInput {
  confidence: Confidence;
  lineCost: number | null;
  leftover: number | null;
}

interface PricedLineInput {
  name: string;
  isManual: boolean;
  match: LineMatchInput;
}

interface PlanLine {
  name: string;
  isManual: boolean;
  confidence: Confidence;
  lineCost: number | null;
  leftover: number | null;
}

interface PlanCost {
  planSubtotal: number;
  extrasSubtotal: number;
  total: number;
  lines: PlanLine[];
  unresolved: string[];
}

interface CostApi {
  pricePlan(input: PricedLineInput[]): PlanCost;
}

// Dynamic import keeps each spec failing on its own line while the module is
// still missing; a static import would collapse the whole file at collection.
async function costApi(): Promise<CostApi> {
  return (await import('./cost')) as unknown as CostApi;
}

function matched(name: string, lineCost: number, leftover = 0): PricedLineInput {
  return { name, isManual: false, match: { confidence: 'matched', lineCost, leftover } };
}

function extra(name: string, lineCost: number): PricedLineInput {
  return { name, isManual: true, match: { confidence: 'matched', lineCost, leftover: 0 } };
}

const unmatched = (name: string): PricedLineInput => ({
  name,
  isManual: false,
  match: { confidence: 'unmatched', lineCost: null, leftover: null },
});

describe('pricePlan', () => {
  it('keeps extras out of the plan subtotal but inside the total', async () => {
    const { pricePlan } = await costApi();
    const cost = pricePlan([
      matched('ground beef', 9.98),
      matched('tomatoes', 12.99),
      extra('cereal', 3.49),
    ]);
    expect(cost.planSubtotal).toBeCloseTo(22.97, 2);
    expect(cost.extrasSubtotal).toBeCloseTo(3.49, 2);
    expect(cost.total).toBeCloseTo(26.46, 2);
  });

  it('counts every manual line in extras and none in the plan subtotal', async () => {
    const { pricePlan } = await costApi();
    const cost = pricePlan([extra('cereal', 3.49), extra('foil', 2.5)]);
    expect(cost.planSubtotal).toBe(0);
    expect(cost.extrasSubtotal).toBeCloseTo(5.99, 2);
    expect(cost.total).toBeCloseTo(5.99, 2);
  });

  it('contributes nothing for an unmatched line and names it in unresolved', async () => {
    const { pricePlan } = await costApi();
    const cost = pricePlan([matched('ground beef', 9.98), unmatched('gochujang')]);
    expect(cost.planSubtotal).toBeCloseTo(9.98, 2);
    expect(cost.total).toBeCloseTo(9.98, 2);
    expect(cost.unresolved).toEqual(['gochujang']);
  });

  it('reports leftover per line without subtracting it from the cost', async () => {
    const { pricePlan } = await costApi();
    const cost = pricePlan([matched('ground beef', 9.98, 0.5)]);
    expect(cost.planSubtotal).toBeCloseTo(9.98, 2);
    expect(cost.lines[0]?.leftover).toBeCloseTo(0.5, 3);
  });

  it('never prices a needs-pick line', async () => {
    const { pricePlan } = await costApi();
    const cost = pricePlan([
      matched('ground beef', 9.98),
      {
        name: 'saffron',
        isManual: false,
        match: { confidence: 'needs-pick', lineCost: null, leftover: null },
      },
    ]);
    expect(cost.planSubtotal).toBeCloseTo(9.98, 2);
    expect(cost.total).toBeCloseTo(cost.planSubtotal, 2);
    expect(cost.lines.find((l) => l.name === 'saffron')?.lineCost).toBeNull();
  });
});
