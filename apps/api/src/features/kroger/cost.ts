// Cost model: spec §7 and §12.1.
//
// Pure arithmetic over already-matched lines. Nothing is invented here: a line
// that carries no cost contributes nothing and is reported as unresolved.

import type { PlanCost, PlanLine, PricedLineInput } from './types';

function roundCents(value: number): number {
  return Math.round(value * 100) / 100;
}

export function pricePlan(input: PricedLineInput[]): PlanCost {
  const lines: PlanLine[] = input.map((line) => ({
    name: line.name,
    isManual: line.isManual,
    confidence: line.match.confidence,
    lineCost: line.match.lineCost,
    leftover: line.match.leftover,
  }));

  let planSubtotal = 0;
  let extrasSubtotal = 0;
  const unresolved: string[] = [];

  for (const line of lines) {
    if (line.lineCost === null) {
      if (!line.isManual) unresolved.push(line.name);
      continue;
    }
    if (line.isManual) {
      extrasSubtotal += line.lineCost;
    } else {
      planSubtotal += line.lineCost;
    }
  }

  const plan = roundCents(planSubtotal);
  const extras = roundCents(extrasSubtotal);

  return {
    planSubtotal: plan,
    extrasSubtotal: extras,
    total: roundCents(plan + extras),
    lines,
    unresolved,
  };
}
