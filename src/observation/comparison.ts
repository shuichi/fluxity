import type { Survey } from './Survey';

export function median(values: number[]): number | undefined {
  if (!values.length) return;
  const sorted = values.slice().sort((a, b) => a - b), mid = sorted.length >> 1;
  return (sorted[mid] + sorted[(sorted.length - 1) >> 1]) / 2;
}

export function movement(s: Survey['crossings'][number]) {
  const turns = s.passages.reduce((sum, p) => sum + p.turns, 0);
  const observedSeconds = s.passages.reduce((sum, p) => sum + p.observedSeconds, 0);
  const passTurns = s.passages.reduce((sum, p) => sum + p.passTurns, 0);
  const passSeconds = s.passages.reduce((sum, p) => sum + p.passSeconds, 0);
  return {
    segments: s.passages.length,
    speed: median(s.passages.map(p => p.speed)),
    lateral: median(s.passages.map(p => p.lateral)),
    pairs: s.distances.length, closest: median(s.distances),
    usable: s.passing.length, passing: median(s.passing),
    turns, observedSeconds, turnRate: observedSeconds ? 100 * turns / observedSeconds : undefined,
    sideSpeed: median(s.passages.flatMap(p => p.sideSpeeds)),
    passTurns, passSeconds, passTurnRate: passSeconds ? 100 * passTurns / passSeconds : undefined,
  };
}

/** Counts, summary statistics and histograms only. No paths or track IDs. */
export function record({ crossings, banks }: Survey) {
  return { crossings: crossings.map(c => ({ route: c.route, ...movement(c) })),
    banks: banks.map(({ route, frames, depths, clearDepths }) => ({ route, frames, depths, clearDepths })) };
}

export function occupancy(cells: number[]) {
  const n = cells.reduce((a, b) => a + b, 0);
  return { n, fractions: n ? cells.map(value => value / n) : undefined };
}

/** Total variation between two distributions on the same curb. */
export function distributionGap(a: number[], b: number[]) {
  const p = occupancy(a).fractions, q = occupancy(b).fractions;
  return p && q ? p.reduce((sum, v, i) => sum + Math.abs(v - q[i]), 0) / 2 : undefined;
}

/** Half-metre bins, each represented by its midpoint. */
export function depthProfile(bins: number[]) {
  const { n, fractions } = occupancy(bins);
  return { n, mean: fractions?.reduce((sum, p, i) => sum + (i + 0.5) * 0.5 * p, 0) };
}

/** Integral of the absolute difference between the two depth CDFs, in metres. */
export function depthGap(a: number[], b: number[]) {
  const p = occupancy(a).fractions, q = occupancy(b).fractions;
  if (!p || !q) return;
  let diff = 0, gap = 0;
  for (let i = 0; i < p.length - 1; i++) {
    diff += p[i] - q[i];
    gap += 0.5 * Math.abs(diff);
  }
  return gap;
}
