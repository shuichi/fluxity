import { describe, expect, it } from 'vitest';
import { PedestrianTracker, type Detection, type Gate } from '../observation/tracking';

const diagonal: Gate = { index: 4, ax: 100, ay: 90, bx: 100, by: 120, dx: 1, dy: 0 };
const foot = (x: number, y = 100, height = 30): Detection =>
  ({ x: x - 5, y: y - height, width: 10, height, score: 0.8 });

describe('anonymous foot tracking in the live camera frame', () => {
  it('uses one-to-one assignments when the closest box is needed to continue another track', () => {
    const tracker = new PedestrianTracker([diagonal]);
    const [a, b] = tracker.update(0, [foot(100), foot(115)]);
    const result = tracker.update(0.25, [foot(106), foot(86)]);
    expect(result).toEqual([{ id: b.id, x: 106, y: 100, confirmed: false }, { id: a.id, x: 86, y: 100, confirmed: false }]);
  });

  it.each([2, 3, 5, 10])('keeps two opposing tracks through a merged detection at %i Hz', hz => {
    const tracker = new PedestrianTracker([diagonal]);
    const [a, b] = tracker.update(0, [foot(84), foot(116)]);
    for (let i = 1; i < 2 * hz; i++) {
      const offset = 16 * (i / hz - 1);
      const boxes = [foot(100 + offset), foot(100 - offset)];
      if (i % 2) boxes.reverse();
      if (i === hz) boxes.pop();
      const result = tracker.update(i / hz, boxes);
      expect(result).toHaveLength(boxes.length);
      expect(new Set(result.map(t => t.id)).size).toBe(boxes.length);
    }
    expect(tracker.update(2, [foot(84), foot(116)]).map(t => t.id)).toEqual([b.id, a.id]);
    expect(tracker.counts).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 1]);
  });

  it('delays the first crossing until a third sighting and excludes a second crossing of the same gate', () => {
    const tracker = new PedestrianTracker([diagonal]);
    tracker.update(0, [foot(92)]);
    tracker.update(0.25, [foot(104)]);
    expect(tracker.counts[8]).toBe(0);
    tracker.update(0.5, [foot(109)]);
    expect(tracker.counts[8]).toBe(1);
    for (const [i, x] of [111, 109, 104, 99, 94].entries()) tracker.update(0.75 + 0.25 * i, [foot(x)]);
    expect(tracker.counts.slice(8)).toEqual([1, 0]);
  });

  it('uses the actual intersection within the painted segment, including its endpoints', () => {
    for (const [y, expected] of [[89.8, 0], [90, 1], [120, 1], [120.2, 0]]) {
      const tracker = new PedestrianTracker([diagonal]);
      for (const [i, dx] of [-8, -1, 1, 8].entries()) {
        tracker.update(0.2 * i, [foot(100 + dx, y + dx / 2)]);
      }
      expect(tracker.counts[8]).toBe(expected);
    }
  });

  it('orients an oblique gate by the specified travel vector and can count a different gate later', () => {
    const second = { index: 1, ax: 106, ay: 94, bx: 118, by: 106, dx: -20, dy: 3 };
    for (const gate of [second, { ...second, ax: 118, ay: 106, bx: 106, by: 94 }]) {
      const tracker = new PedestrianTracker([gate, diagonal]);
      for (let i = 0; i < 9; i++) tracker.update(i / 4, [foot(92 + 4 * i)]);
      expect(tracker.counts).toEqual([0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
    }
  });

  it('ignores sub-margin jitter and does not extrapolate missing boxes through a line', () => {
    const tracker = new PedestrianTracker([diagonal]);
    for (const [i, x] of [96, 99, 101, 98, 102, 99, 100, 102].entries()) {
      tracker.update(i / 10, [foot(x)]);
    }
    expect(tracker.update(0.9, [])).toEqual([]);
    expect(tracker.update(1.3, [])).toEqual([]);
    expect(tracker.counts[8]).toBe(0);
  });

  it('uses weak observations for continuity but requires one stronger observation to count', () => {
    for (const peak of [0.03, 0.04]) {
      const tracker = new PedestrianTracker([diagonal]);
      const ids = [90, 95, 100, 105, 110].map((x, i) =>
        tracker.update(i / 4, [{ ...foot(x), score: i === 4 ? peak : 0.015 }])[0].id);
      expect(new Set(ids).size).toBe(1);
      expect(tracker.counts[8]).toBe(peak === 0.04 ? 1 : 0);
    }
  });

  it('rejects a fixed head with a moving box bottom and a foot zigzag across a gate', () => {
    const horizontal = { index: 2, ax: 80, ay: 20, bx: 120, by: 20, dx: 0, dy: 1 };
    const stationary = new PedestrianTracker([horizontal]);
    [16, 17, 19, 21, 23, 23, 21, 17, 16, 15].forEach((h, i) =>
      stationary.update(i / 5, [foot(100, h, h)]));
    expect(stationary.counts.slice(4, 6)).toEqual([0, 0]);
    const zigzag = new PedestrianTracker([diagonal]);
    [95, 100, 97, 100, 98, 101, 104].forEach((x, i) =>
      zigzag.update(i / 4, [foot(x, 100 + i * 4)]));
    expect(zigzag.counts[8]).toBe(0);
  });

  it('expires lost people, ignores stale frames and never joins positions across a cycle reset', () => {
    const tracker = new PedestrianTracker([diagonal]);
    const [a] = tracker.update(0, [foot(89)]);
    tracker.update(0.25, [foot(94)]);
    expect(tracker.update(0.25, [foot(103)])).toEqual([]);
    expect(tracker.update(0.15, [foot(109)])).toEqual([]);
    const [b] = tracker.update(1.4, [foot(104)]);
    expect(b.id).not.toBe(a.id);
    tracker.update(1.65, [foot(99)]);
    tracker.update(1.9, [foot(95)]);
    expect(tracker.counts.slice(8)).toEqual([0, 1]);
    tracker.reset();
    tracker.update(0, [foot(105)]);
    tracker.update(0.25, [foot(110)]);
    expect(tracker.counts).toEqual(Array(10).fill(0));
  });
});
