import { describe, expect, it } from 'vitest';
import { Observation, type ObservationFrame } from '../observation/Observation';
import { readLights, type Light } from '../observation/signal';
import type { Detection, Gate } from '../observation/tracking';

function gate(index: number, x: number): Gate {
  return { index, ax: x, ay: 70, bx: x, by: 190, dx: 1, dy: 0 };
}

function walkers(line: number, offset: number, direction = 1): Detection[] {
  return [100, 130].map(y => ({ x: line + direction * offset - 5, y: y - 30, width: 10, height: 30, score: 0.85 }));
}

function signal(colour: 'red' | 'green'): Light {
  const frame = new Uint8ClampedArray(960 * 540 * 4);
  const red = colour === 'red';
  for (const [x, y] of red ? [[137, 177], [543, 131]] : [[138, 180], [544, 134]]) {
    for (const row of [y, y + 1]) frame.set(red ? [220, 45, 66, 255] : [40, 220, 200, 255], (row * 960 + x) * 4);
  }
  return readLights(frame);
}

describe('camera observations from signal pixels and pedestrian detections', () => {
  it('isolates complete cycles, masks unseen or weak directions and retains late crossings', () => {
    const observer = new Observation([gate(4, 100), gate(1, 300), gate(2, 500), gate(3, 700)]);
    const stop = signal('red'), walk = signal('green');
    const frames: ObservationFrame[] = [];
    for (let i = 0; i <= 145 * 4; i++) {
      const time = i / 4;
      const light = time < 4 || (time >= 48 && time < 144) ? stop : walk;
      const offset = (i % 4) * 6 - 9;
      const second = Math.floor(time);
      const boxes = second === 2 || second === 7 ? [...walkers(100, offset), ...walkers(300, offset), ...walkers(700, offset)]
        : second === 12 ? walkers(100, offset, -1).slice(0, 1)
          : second === 49 ? walkers(500, offset, -1) : [];
      // South is obscured throughout. North is clear on two distinct red frames.
      const visible = light === walk || time === 51 || time === 52 ? [2, 3, 3, 4] : [2, 4];
      frames.push(observer.update(time, light, boxes, visible));
      if (time === 51) observer.update(time, light, boxes, visible);
    }
    expect(frames[11].counts).toEqual(new Array(10).fill(0));
    expect(frames[28].tracks).toHaveLength(0);
    expect(frames[30].tracks).toHaveLength(6);
    expect(frames[31].tracks[0].id).toBe(frames[30].tracks[0].id);
    expect(frames[143 * 4].counts).toEqual([0, 0, 2, 0, 0, 2, 2, 0, 2, 1]);
    const completed = frames.filter(frame => frame.complete);
    expect(completed).toHaveLength(1);
    expect(completed[0].complete).toEqual({ start: 4.5, end: 144.5, survey: expect.any(Object),
      raw: [0, 0, 2, 0, 0, 2, 2, 0, 2, 1],
      confidence: [0, 0, 0, 0, 0, 0.58, 0, 0, 0.58, 0], counts: [
      undefined, undefined, undefined, undefined, undefined, 2, undefined, undefined, 2, undefined,
    ] });
    expect(completed[0]).toMatchObject({ active: true, elapsed: 0, counts: new Array(10).fill(0), lost: false });
  });

  it.each([1, 8.1, NaN])('discards the partial count on seek or interrupted tracking at %s', time => {
    const observer = new Observation([gate(4, 100)]);
    for (let i = 0; i < 28; i++) observer.update(i / 4, i < 12 ? 'red' : 'green', walkers(100, (i - 25) * 6), [4]);
    const broken = observer.update(time, 'green', [], [4]);
    expect(broken).toMatchObject({ lost: true, active: false, elapsed: 0, counts: new Array(10).fill(0) });
    expect(broken.complete).toBeUndefined();
    for (let i = 0; i < 40; i++) expect(observer.update(10 + i / 4, 'green', [], []).active).toBe(false);
  });

  it('loses obscured signals, reacquires a cycle and never extrapolates from absent gates', () => {
    const observer = new Observation([]);
    let losses = 0;
    for (let i = 0; i < 40; i++) {
      if (observer.update(i / 2, i < 6 ? 'red' : i < 20 ? 'green' : 'unknown', [], []).lost) losses++;
    }
    expect(losses).toBe(1);
    for (let i = 40; i <= 332; i++) {
      const light = i < 50 || (i >= 140 && i < 330) ? 'red' : 'green';
      const frame = observer.update(i / 2, light, walkers(100, (i - 60) * 6), [4]);
      if (i === 332) expect(frame.complete?.counts).toEqual(new Array(10).fill(undefined));
    }
    observer.reset();
    expect(observer.update(166.5, 'green', [], [])).toMatchObject({ active: false, elapsed: 0, lost: false });
  });
});
