import { describe, expect, it } from 'vitest';
import { FNN_LAMPS, readLamp, readLights, WalkCycle, type Light } from '../observation/signal';
import observations from '../../docs/results/shibuya-fnn-signals.json';
import laterObservations from '../../docs/results/shibuya-fnn-10h-signals.json';
import noonObservations from '../../docs/results/shibuya-fnn-noon-signals.json';

describe('camera walk signal', () => {
  const lamp = { x: 200, y: 250, radius: 6 };
  const stop = [203, 64, 73, 255], walk = [46, 178, 193, 255];
  function frame() {
    const data = new Uint8ClampedArray(960 * 540 * 4);
    return { data, pixel: (x: number, y: number, rgb: number[]) => data.set(rgb, 4 * (y * 960 + x)) };
  }

  it('identifies small red and green/cyan lights in the same circular window', () => {
    const { data, pixel } = frame();
    pixel(200, 247, stop);
    expect(readLamp(data, lamp)).toBe('unknown');
    pixel(201, 247, stop);
    expect(readLamp(data, lamp)).toBe('red');
    pixel(200, 247, [0, 0, 0, 255]);
    pixel(199, 252, walk);
    pixel(199, 253, walk);
    expect(readLamp(data, lamp)).toBe('green');
    pixel(200, 247, stop);
    expect(readLamp(data, lamp)).toBe('unknown');
  });

  it('rejects highlights, weak colours, neighbouring lights, invalid crops and row wrapping', () => {
    const { data, pixel } = frame();
    for (const rgb of [[248, 244, 234, 255], [70, 27, 26, 255], [179, 183, 65, 255], [35, 66, 210, 255]]) {
      pixel(200, 250, rgb);
      pixel(201, 250, rgb);
      pixel(205, 255, stop);
      pixel(205, 256, stop);
      expect(readLamp(data, lamp)).toBe('unknown');
    }
    pixel(959, 0, walk);
    pixel(0, 1, walk);
    expect(readLamp(data, { x: 959, y: 0, radius: 4 })).toBe('unknown');
    expect(readLamp(data, { ...lamp, x: NaN })).toBe('unknown');
    expect(readLamp(data.subarray(0, 64), lamp)).toBe('unknown');
  });

  it('uses dim cyan only at a calibrated walk bulb, with a strong stop taking priority', () => {
    const { data, pixel } = frame();
    const lamp = FNN_LAMPS[2];
    const dim = [58, 79, 72, 255];
    pixel(678, 296, dim);
    pixel(678, 297, dim);
    pixel(673, 291, dim);
    expect(readLamp(data, lamp)).toBe('unknown');
    pixel(673, 292, dim);
    expect(readLights(data)).toBe('single green');
    pixel(673, 288, [106, 78, 78, 255]);
    pixel(674, 288, [106, 78, 78, 255]);
    expect(readLights(data)).toBe('single red');
  });

  it('requires two FNN walk signals to agree even with an obstruction or contrary light', () => {
    const { data, pixel } = frame();
    const mark = (x: number, y: number, rgb: number[]) => {
      pixel(x, y, rgb);
      pixel(x, y + 1, rgb);
    };
    mark(137, 177, stop);
    expect(readLights(data)).toBe('single red');
    mark(543, 131, stop);
    expect(readLights(data)).toBe('red');
    mark(678, 295, walk);
    expect(readLights(data)).toBe('red');
    mark(543, 131, [0, 0, 0, 255]);
    expect(readLights(data)).toBe('unknown');
    mark(544, 134, walk);
    expect(readLights(data)).toBe('green');
    mark(137, 177, [0, 0, 0, 255]);
    expect(readLights(data)).toBe('green');
    mark(678, 295, [0, 0, 0, 255]);
    expect(readLights(data)).toBe('single green');
    mark(137, 177, stop);
    expect(readLights(data)).toBe('unknown');
    mark(137, 177, [0, 0, 0, 255]);
    mark(138, 180, walk);
    expect(readLights(data)).toBe('green');
  });
});

/** Three samples per second, including black frames during the warning. */
function run(cycle: WalkCycle, from: number, to: number, light: Light | ((frame: number) => Light)) {
  const events = [];
  for (let i = from * 3; i < to * 3; i++) {
    const event = cycle.update(i / 3, typeof light === 'string' ? light : light(i));
    if (event) events.push(event);
  }
  return events;
}

describe('observed walk cycles', () => {
  it('recovers the morning and noon intervals from the recorded FNN lamp votes', () => {
    // Replay the three lamp colours and the original sampling times, not video.
    const rgba = new Uint8ClampedArray(960 * 540 * 4);
    for (const { start, end, readings } of [...observations, ...laterObservations, ...noonObservations]) {
      const cycle = new WalkCycle(), events = [];
      for (const [ms, lamps] of readings) {
        if (typeof ms !== 'number' || typeof lamps !== 'string') throw new Error('Invalid signal observation');
        FNN_LAMPS.forEach(({ x, y }, i) => {
          const pixel = lamps[i] === 'g' ? [40, 210, 185, 255] : lamps[i] === 'r' ? [230, 60, 40, 255] : [0, 0, 0, 255];
          const offset = 4 * (960 * y + x);
          rgba.set(pixel, offset);
          rgba.set(pixel, offset + 4);
        });
        const event = cycle.update(ms / 1000, readLights(rgba));
        if (event) events.push([ms, event]);
      }
      expect(events).toEqual([[start, 'start'], [end, 'complete']]);
    }
  });

  it('requires three agreeing pairs even when single green bridges a delayed start', () => {
    const cycle = new WalkCycle();
    run(cycle, 0, 5, 'red');
    run(cycle, 5, 9, 'unknown');
    expect(run(cycle, 9, 11, 'single green')).toEqual([]);
    expect(cycle.update(11, 'green')).toBeUndefined();
    expect(cycle.update(11.5, 'green')).toBeUndefined();
    expect(run(cycle, 12, 13, 'single green')).toEqual([]);
    expect(cycle.update(13.5, 'green')).toBe('start');
    cycle.reset();
    run(cycle, 0, 5, 'red');
    run(cycle, 5, 16, 'single green');
    expect(run(cycle, 16, 20, 'green')).toEqual([]);
  });

  it('keeps an established walk phase through dim lamps and the dark end of flashing', () => {
    const cycle = new WalkCycle();
    run(cycle, 0, 5, 'red');
    expect(run(cycle, 5, 8, 'green')).toEqual(['start']);
    // In the rainy FNN feed a single light could remain legible for
    // more than five seconds, followed by dark frames near the red edge.
    expect(run(cycle, 8, 24, i => i % 3 === 0 ? 'single green' : 'unknown')).toEqual([]);
    expect(run(cycle, 24, 41, 'green')).toEqual([]);
    expect(run(cycle, 41, 50, 'unknown')).toEqual([]);
    expect(run(cycle, 50, 145, 'red')).toEqual([]);
    expect(run(cycle, 145, 147, 'green')).toEqual(['complete']);
  });

  it('waits for a stop during flashing without letting solitary red votes establish a transition', () => {
    for (const stop of ['red', 'single red'] as const) {
      const cycle = new WalkCycle();
      run(cycle, 0, 5, 'red');
      expect(run(cycle, 5, 35, 'green')).toEqual(['start']);
      expect(run(cycle, 35, 51, i => i % 18 === 0 ? 'single red' : 'unknown')).toEqual([]);
      expect(run(cycle, 51, 145, stop)).toEqual(stop === 'red' ? [] : ['lost']);
      expect(run(cycle, 145, 148, 'green')).toEqual(stop === 'red' ? ['complete'] : []);
    }
    const cycle = new WalkCycle();
    run(cycle, 0, 5, 'red');
    run(cycle, 5, 8, 'green');
    expect(run(cycle, 8, 17, 'single red')).toEqual(['lost']);
  });

  it('cannot trigger an edge with just one lamp or coast past a missing stop', () => {
    const cycle = new WalkCycle();
    run(cycle, 0, 4, 'red');
    expect(run(cycle, 4, 8, 'single green')).toEqual([]);
    expect(cycle.active).toBe(false);
    run(cycle, 8, 10, 'red');
    expect(run(cycle, 10, 40, 'green')).toEqual(['start']);
    expect(run(cycle, 40, 52, 'unknown')).toEqual(['lost']);
    expect(run(cycle, 52, 55, 'green')).toEqual([]);
  });

  it('ignores the first partial green, flashes, and noise, and rolls over on real green edges', () => {
    const cycle = new WalkCycle();
    expect(run(cycle, 0, 15, 'green')).toEqual([]);
    expect(cycle.active).toBe(false);
    expect(run(cycle, 15, 27, i => i % 10 === 0 ? 'green' : 'red')).toEqual([]);
    expect(run(cycle, 27, 64, 'green')).toEqual(['start']);
    expect(cycle.active).toBe(true);
    expect(run(cycle, 64, 74, i => i % 3 === 0 ? 'green' : 'unknown')).toEqual([]);
    expect(run(cycle, 74, 167, 'red')).toEqual([]);
    expect(run(cycle, 167, 206, 'green')).toEqual(['complete']);
    expect(run(cycle, 206, 295, 'red')).toEqual([]);
    expect(run(cycle, 295, 298, 'green')).toEqual(['complete']);
    expect(cycle.active).toBe(true);
  });

  it('never infers an edge from time alone, rejects missing phases and resets between clips', () => {
    const cycle = new WalkCycle();
    run(cycle, 0, 8, 'red');
    expect(run(cycle, 8, 10, 'green')).toEqual(['start']);
    expect(run(cycle, 10, 99, 'green')).toEqual(['lost']);
    expect(cycle.active).toBe(false);
    run(cycle, 99, 106, 'red');
    expect(run(cycle, 106, 146, 'green')).toEqual(['start']);
    expect(run(cycle, 146, 400, 'red')).toEqual(['lost']);
    cycle.reset();
    expect(run(cycle, 400, 409, 'green')).toEqual([]);
    expect(cycle.active).toBe(false);
  });

  it('aborts incomplete or occluded intervals and waits for a fresh stop and walk', () => {
    for (const failure of ['gap', 'seek', 'invalid', 'occlusion', 'short', 'shortGreen']) {
      const cycle = new WalkCycle();
      run(cycle, 0, 6, 'red');
      expect(run(cycle, 6, 12, 'green')).toEqual(['start']);
      if (failure === 'shortGreen') expect(run(cycle, 12, 20, 'red')).toEqual(['lost']);
      else if (failure === 'occlusion') expect(run(cycle, 12, 25, 'unknown')).toEqual(['lost']);
      else if (failure === 'short') {
        run(cycle, 12, 35, 'green');
        run(cycle, 35, 53, 'red');
        expect(run(cycle, 53, 57, 'green')).toEqual(['lost']);
      } else {
        expect(cycle.update(failure === 'seek' ? 2 : failure === 'gap' ? 18 : NaN, 'green')).toBe('lost');
      }
      expect(cycle.active).toBe(false);
      expect(run(cycle, 80, 90, 'green')).toEqual([]);
      expect(run(cycle, 90, 97, 'red')).toEqual([]);
      expect(run(cycle, 97, 100, 'green')).toEqual(['start']);
    }
  });

  it('requires media time to advance and resets stale red evidence before acquisition', () => {
    const cycle = new WalkCycle();
    run(cycle, 0, 4, 'red');
    for (let i = 0; i < 10; i++) expect(cycle.update(4, 'green')).toBeUndefined();
    expect(cycle.active).toBe(false);
    expect(run(cycle, 4, 16, 'unknown')).toEqual([]);
    expect(run(cycle, 16, 20, 'green')).toEqual([]);
    expect(cycle.active).toBe(false);
  });
});
