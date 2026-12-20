import { DEFAULT_CONFIG, MAX_AGENTS, type SimulationConfig } from '../types';

export interface FitInput {
  config: SimulationConfig;
  /** A complete observed walk-to-walk interval in layout order. Missing directions stay undefined. */
  observed: (number | undefined)[];
}

export interface FitResult {
  type: 'result';
  weights: number[];
  baselineError: number;
  bestError: number;
  baseline: number[];
  predicted: number[];
}

interface Trial { trial: number; trials: number; bestError?: number }
export type FitOutput = FitResult
  | (Trial & { type: 'progress'; step: number; totalSteps: number })
  | { type: 'error'; message: string };

export function compareCounts(simulated: number[] | undefined, observed: (number | undefined)[]) {
  let absoluteError = 0, samples = 0;
  const differences = observed.map((value, i) => {
    if (!simulated || value === undefined) return undefined;
    const delta = simulated[i] - value;
    absoluteError += Math.abs(delta);
    samples++;
    return delta;
  });
  return { differences, samples, mean: samples ? absoluteError / samples : undefined };
}

/** Compare complete, same-seed replays. A destination multiplier can affect several crossings. */
export function fitDemand({ config, observed }: FitInput, replay: (config: SimulationConfig, trial: Trial) => number[]): FitResult {
  if (config.scenario !== 'shibuya' || config.signalMode !== 'auto') throw new Error('Fitting requires Shibuya and Auto signals.');
  if (!Number.isInteger(config.count) || config.count < 1 || config.count > MAX_AGENTS
    || !Number.isInteger(config.seed) || config.seed < 0 || config.seed > 0xffffffff) throw new Error('Invalid population or seed.');
  const directions = DEFAULT_CONFIG.crossingWeights.length;
  if (!Array.isArray(observed) || observed.length !== directions || observed.every(n => n === undefined)
    || observed.some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0))) {
    throw new Error('Provide at least one measured count and leave unseen directions blank.');
  }
  const initial = config.crossingWeights ?? DEFAULT_CONFIG.crossingWeights;
  if (!Array.isArray(initial) || initial.length !== directions || [...initial].some(w => !Number.isFinite(w) || w < 0 || w > 5)) {
    throw new Error('Invalid directional weights.');
  }

  const trials = 4;
  const baseline = replay({ ...config, crossingWeights: initial }, { trial: 1, trials });
  const baselineError = compareCounts(baseline, observed).mean!;
  const best: FitResult = { type: 'result', weights: initial, baselineError, bestError: baselineError, baseline, predicted: baseline };
  const tried = new Set([initial.join(',')]);
  let gain = 0.8;
  for (let trial = 2; trial <= trials && best.bestError > 0; trial++) {
    const weights = best.weights.map((weight, i) => {
      const target = observed[i], predicted = best.predicted[i];
      if (target === undefined || target === predicted) return weight;
      // Limit the effect of a small denominator. A zero multiplier can recover if people were observed.
      const change = (target - predicted) / Math.max(1, predicted) * Math.max(0.5, weight);
      const step = Math.sign(change) * Math.max(0.1, gain * Math.min(1, Math.abs(change)));
      return Math.max(0, Math.min(5, Math.round((weight + step) * 10) / 10));
    });
    const key = weights.join(',');
    if (tried.has(key)) break;
    tried.add(key);
    const predicted = replay({ ...config, crossingWeights: weights }, { trial, trials, bestError: best.bestError });
    const error = compareCounts(predicted, observed).mean!;
    if (error < best.bestError) {
      best.weights = weights;
      best.predicted = predicted;
      best.bestError = error;
    } else {
      gain /= 2;
    }
  }
  return best;
}
