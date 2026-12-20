import { describe, expect, it } from 'vitest';
import { countingInterval, crossingCSV, observationConfidence } from '../app/CrossingPanel';
import { compareCounts } from '../observation/fit';
import { DEFAULT_CONFIG } from '../types';

describe('directional crossing comparisons', () => {
  it('includes real zero counts but excludes missing directions from signed errors and the mean', () => {
    expect(compareCounts([300, 3, 5, 0], [undefined, 0, 10, 0])).toEqual({
      differences: [undefined, 3, -5, 0], samples: 3, mean: 8 / 3,
    });
  });

  it('reports no metric before a walk phase or without a reference', () => {
    expect(compareCounts(undefined, [10, 0]).mean).toBeUndefined();
    expect(compareCounts([1, 0], [undefined, undefined])).toEqual({
      differences: [undefined, undefined], samples: 0, mean: undefined,
    });
  });

  it('compares the fitted full cycle while the main simulation restarts', () => {
    const prediction = [103, 14, 83, 49, 57, 51, 47, 38, 94, 48];
    const fit = countingInterval(undefined, 0, false, prediction)!;
    expect(fit).toMatchObject({ cycle: 1, start: 0, end: 4200, complete: true, simulated: prediction });
    expect(crossingCSV(fit, [], DEFAULT_CONFIG)).toContain('42,1000,1,fit,0,4200');
  });

  it('exports both directions with applied weights and the exact interval even with manual signals', () => {
    const counts = { cycle: 2, startStep: 9870, current: Array(10).fill(0),
      previous: { startStep: 4680, counts: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19] } };
    expect(countingInterval(undefined, 0, false)).toBeUndefined();
    expect(countingInterval(counts, 9940, false)).toMatchObject({ cycle: 2, start: 9870, end: 9940, complete: false });
    const last = countingInterval(counts, 9940, true)!;
    const rows = crossingCSV(last, [undefined, 0, 14], { ...DEFAULT_CONFIG, crossingWeights: [1, 1, 0.5, 1, 1, 1, 1, 1, 1, 2] }).split('\r\n');
    expect(rows).toHaveLength(11);
    expect(rows[1]).toBe('42,1000,1,complete,4680,9870,West,NW,SW,10,,,1,manual,,,,,0,0');
    const video = { start: 18.5, end: 158.8, counts: [undefined, undefined, 14, 10],
      raw: [0, 0, 11, 8], confidence: [0, 0, 0.55, 0.22], survey: { crossings: [], banks: [] } };
    expect(crossingCSV(last, video.counts, DEFAULT_CONFIG, video)).toContain('South,SW,Hachikō,12,14,-2,1,video,18.5,158.8,11,14,0.55,0.55');
    expect(crossingCSV(last, video.counts, DEFAULT_CONFIG, video)).toContain('video,18.5,158.8,8,10,0.22,0');
    const edited = new Set([3]);
    const manual = [undefined, undefined, 14, 0];
    expect(observationConfidence(manual, video, edited)).toEqual([0, 0, 0.55, 1]);
    expect(crossingCSV(last, manual, DEFAULT_CONFIG, video, edited)).toContain('manual,18.5,158.8,8,10,1,1');
    expect(rows[2]).toContain('West,SW,NW,11,0,11,1');
    expect(rows[3]).toContain('South,SW,Hachikō,12,14,-2,0.5');
    expect(rows[10]).toContain('Diagonal,Hachikō,North,19,,,2');
  });
});
