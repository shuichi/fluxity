import type { Survey } from './Survey';

export function median(values: number[]): number | undefined {
  if (!values.length) return;
  const sorted = values.slice().sort((a, b) => a - b), mid = sorted.length >> 1;
  return (sorted[mid] + sorted[(sorted.length - 1) >> 1]) / 2;
}

export function movement(s: Survey['crossings'][number]) {
  return {
    segments: s.passages.length,
    speed: median(s.passages.map(p => p.speed)),
    lateral: median(s.passages.map(p => p.lateral)),
    pairs: s.distances.length, closest: median(s.distances),
  };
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
