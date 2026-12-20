import { afterEach, describe, expect, it, vi } from 'vitest';
import { fitDemand, type FitInput, type FitOutput } from '../observation/fit';
import { DEFAULT_CONFIG, type SimulationConfig } from '../types';

const confidence = Array(10).fill(1);
const missing = (): FitInput['observed'] => Array(10).fill(undefined);

describe('directional demand fitting', () => {
  it('attenuates steps, freezes weak directions and prefers smaller confidence-weighted error', () => {
    const observed = missing();
    observed[2] = observed[3] = observed[4] = 20;
    const scores = [0, 0, 1, 0.5, 0.29, 0, 0, 0, 0, 0];
    const result = fitDemand({ config: DEFAULT_CONFIG, observed, confidence: scores }, (settings, { trial }) => {
      const counts = Array(10).fill(10);
      expect(settings.crossingWeights![4]).toBe(1);
      if (trial > 1) {
        counts[2] = 20;
        counts[3] = 39; // raw sum 19
      }
      if (trial === 2) expect(settings.crossingWeights!.slice(2, 5)).toEqual([1.8, 1.4, 1]);
      if (trial >= 3) {
        counts[2] = 10;
        counts[3] = 20; // raw sum 10 but worse weighted error
      }
      return counts;
    });
    expect(result.baselineError).toBe(10);
    expect(result.bestError).toBeCloseTo(19 / 3);
    expect(result.weights.slice(2, 5)).toEqual([1.8, 1.4, 1]);
  });

  it('does not start simulation trials with invalid or entirely weak confidence', () => {
    const replay = vi.fn(() => Array(10).fill(0));
    for (const scores of [[], Array(10).fill(0.25), Array(10).fill(NaN), Array(10).fill(1.01)]) {
      expect(() => fitDemand({ config: DEFAULT_CONFIG, observed: Array(10).fill(4), confidence: scores }, replay)).toThrow();
    }
    expect(replay).not.toHaveBeenCalled();
  });

  it('replays the same settings, preserves missing directions and can recover from zero supply', () => {
    const config = { ...DEFAULT_CONFIG, crossingWeights: [0.7, 2, 0, 1, 5, 1, 1, 1, 1, 1] };
    const observed = missing();
    observed[2] = 8;
    observed[3] = 0;
    observed[4] = 70;
    const original = structuredClone({ config, observed });
    const result = fitDemand({ confidence, config, observed }, trial => {
      const { crossingWeights, ...settings } = trial;
      expect({ ...settings, crossingWeights: config.crossingWeights }).toEqual(config);
      return crossingWeights!.map(w => Math.round(w * 10));
    });
    expect({ config, observed }).toEqual(original);
    expect(result.weights).toEqual([0.7, 2, 0.8, 0, 5, 1, 1, 1, 1, 1]);
    expect(result.baselineError).toBe(38 / 3);
    expect(result.bestError).toBe(20 / 3);
    expect(result.predicted.slice(2, 5)).toEqual([8, 0, 50]);
  });

  it('shrinks a rejected proposal and keeps the best replay when the last one is worse', () => {
    const observed = missing();
    observed[8] = 200;
    const weights: number[] = [];
    const result = fitDemand({ confidence, config: DEFAULT_CONFIG, observed }, ({ crossingWeights }, { trial }) => {
      weights.push(crossingWeights![8]);
      return Array(10).fill([100, 97, 170, 160][trial - 1]);
    });
    expect(weights).toEqual([1, 1.8, 1.4, 1.5]);
    expect(result.weights[8]).toBe(1.4);
    expect(result.baseline[8]).toBe(100);
    expect(result.predicted[8]).toBe(170);
    expect(result.bestError).toBe(30);
  });

  it('returns unchanged settings without repeating a quantized trial on a tie', () => {
    const observed = missing();
    observed[9] = 51;
    const replay = vi.fn(() => Array(10).fill(50));
    const result = fitDemand({ confidence, config: DEFAULT_CONFIG, observed }, replay);
    expect(replay).toHaveBeenCalledTimes(2);
    expect(result.weights).toEqual(DEFAULT_CONFIG.crossingWeights);
    expect(result.bestError).toBe(result.baselineError);
  });

  it('rejects unmeasured or invalid inputs before starting a replay', () => {
    const replay = vi.fn(() => Array(10).fill(0));
    const observed = missing();
    observed[5] = 4;
    for (const value of [undefined, -1, 1.5, Infinity, NaN]) {
      const counts = missing();
      counts[5] = value;
      expect(() => fitDemand({ confidence, config: DEFAULT_CONFIG, observed: counts }, replay)).toThrow();
    }
    expect(() => fitDemand({ confidence, config: DEFAULT_CONFIG, observed: [1] }, replay)).toThrow();
    const invalid: Partial<SimulationConfig>[] = [{ scenario: 'plaza' }, { signalMode: 'pedestrian' }, { count: 0 },
      { seed: NaN }, { crossingWeights: [] }, { crossingWeights: Array(10).fill(6) }];
    for (const settings of invalid) {
      expect(() => fitDemand({ confidence, config: { ...DEFAULT_CONFIG, ...settings }, observed }, replay)).toThrow();
    }
    expect(replay).not.toHaveBeenCalled();
  });
});

describe('fit worker', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

  async function run(input: FitInput) {
    const messages: FitOutput[] = [];
    vi.stubGlobal('onmessage', null);
    vi.stubGlobal('postMessage', (message: FitOutput) => messages.push(structuredClone(message)));
    await import('../observation/FitWorker');
    const scope = globalThis as unknown as { onmessage(event: { data: FitInput }): void };
    scope.onmessage({ data: input });
    return messages;
  }

  it('finishes the actual Auto cycle and returns immediately on a matched baseline', async () => {
    const observed = missing();
    observed[8] = 0;
    const messages = await run({ confidence, config: { ...DEFAULT_CONFIG, count: 1 }, observed });
    expect(messages[0]).toMatchObject({ type: 'progress', trial: 1, step: 0, totalSteps: 4200 });
    expect(messages.at(-2)).toMatchObject({ type: 'progress', trial: 1, step: 4200 });
    expect(messages.at(-1)).toMatchObject({
      type: 'result', bestError: 0, baselineError: 0, weights: DEFAULT_CONFIG.crossingWeights,
      baseline: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    });
  });

  it('returns a single error instead of fitting empty observations', async () => {
    expect(await run({ confidence, config: DEFAULT_CONFIG, observed: missing() })).toEqual([{ type: 'error', message: expect.any(String) }]);
  });
});
