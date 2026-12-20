import { describe, expect, it } from 'vitest';
import { PassageQuality } from '../observation/PassageQuality';
import { PedestrianTracker } from '../observation/tracking';

describe('directional passage estimates', () => {
  const visible = new Uint32Array(5).fill(3);

  it('requires crowding and weak tracking together, and limits the adjustment', () => {
    const q = new PassageQuality();
    for (let i = 0; i < 12; i++) {
      q.record(0, 1, 0.5, 0.05);
      q.record(2, 5, 1, 0.5);
      q.record(4, 5, 0.4, 0.05);
      q.record(6, 5, 0.4, 0.05);
      q.record(7, 5, 1, 0.5);
    }
    const raw = [12, 0, 12, 0, 12, 0, 12, 12, 0, 0];
    const result = q.estimate(raw, visible, 4, 1);
    expect(result.counts).toEqual([12, undefined, 12, undefined, 18, undefined, 18, 12, undefined, undefined]);
    expect(result.confidence[4]).toBeLessThan(result.confidence[2]);
    expect(result.confidence[0]).toBeGreaterThan(result.confidence[4]);
    expect(result.raw).toEqual(raw);
  });

  it('discounts slow sampling, a late onset and small samples, leaving missing directions blank', () => {
    const q = new PassageQuality();
    for (let i = 0; i < 12; i++) q.record(2, 0, 1, 1);
    for (let i = 0; i < 2; i++) q.record(3, 4, 0.5, 0.05);
    const raw = [1, 0, 12, 2, 0, 0, 0, 0, 0, 0];
    const result = q.estimate(raw, visible, 3, 0);
    expect(result.counts.slice(0, 4)).toEqual([undefined, undefined, 12, 2]);
    expect(result.confidence.slice(0, 3)).toEqual([0, 0, 1]);
    expect(result.confidence[3]).toBeLessThan(0.3);
    expect(q.estimate(raw, visible, 1.5, 6).confidence[2]).toBe(0.25);
    expect(q.estimate(raw, new Uint32Array(5).fill(2), 4, 0).confidence.every(v => !v)).toBe(true);
  });

  it('damps the smaller direction instead of copying the dominant flow into it', () => {
    const q = new PassageQuality();
    for (let i = 0; i < 12; i++) q.record(2, 4, 0.8, 0.1);
    for (let i = 0; i < 36; i++) q.record(3, 4, 0.8, 0.1);
    const result = q.estimate([0, 0, 12, 36, 0, 0, 0, 0, 0, 0], visible, 4, 1);
    expect(result.counts.slice(2, 4)).toEqual([15, 54]);
  });

  it('uses measured neighbours and clears evidence with the tracker at the next walk', () => {
    const tracker = new PedestrianTracker([{ index: 1, ax: 100, ay: 0, bx: 100, by: 140, dx: 1, dy: 0 }]);
    function cross(n: number) {
      for (let i = 0; i < 5; i++) {
        tracker.update(i / 4, Array.from({ length: n }, (_, j) => ({
          x: 84 + 6 * i, y: j * 5, width: 8, height: 40, score: 0.05,
        })));
      }
      return tracker.quality.estimate(tracker.counts, visible, 4, 1);
    }
    const crowded = cross(12);
    expect(crowded.raw[2]).toBe(12);
    expect(crowded.counts[2]).toBe(18);
    tracker.reset();
    expect(cross(2).counts[2]).toBe(2);
    expect(crowded.raw[2]).toBe(12);
  });
});
