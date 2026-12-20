import { afterEach, describe, expect, it, vi } from 'vitest';
import layout from '../../data/shibuya/layout.json';
import { AgentData } from '../simulation/AgentData';
import { CrossingCounter } from '../simulation/CrossingCounter';
import { TrafficSignal } from '../simulation/TrafficSignal';
import { DEFAULT_CONFIG } from '../types';
import type { SnapshotMessage, WorkerInput, WorkerOutput } from '../types';

const east = { from: { x: -5, z: 0 }, to: { x: 5, z: 0 }, width: 4 };

describe('directional crossing counts', () => {
  it('matches the five Shibuya midsections in layout order and distinguishes both directions', () => {
    const a = new AgentData(10), meter = new CrossingCounter(a, layout.crosswalks, new TrafficSignal().state);
    for (const [i, { from, to }] of layout.crosswalks.entries()) {
      const x = (from.x + to.x) / 2, z = (from.z + to.z) / 2;
      for (let id = 0; id < a.count; id++) {
        const sign = id <= i ? 1 : -1;
        const dx = sign * (to.x - from.x) / 1000, dz = sign * (to.z - from.z) / 1000;
        a.next.x[id] = x - dx; a.next.z[id] = z - dz;
        a.current.x[id] = x + dx; a.current.z[id] = z + dz;
      }
      meter.observe(i + 1);
    }
    expect(meter.counts.current).toEqual([1, 9, 2, 8, 3, 7, 4, 6, 5, 5]);
  });

  it('interpolates the foot position on the segment, includes both edges and ignores jitter and portal jumps', () => {
    const a = new AgentData(5), meter = new CrossingCounter(a, [east], new TrafficSignal().state);
    a.next.x.fill(-0.25);
    a.current.x.fill(0.75);
    a.next.z.set([1.8, 2.2, 2, -2, 0]);
    a.current.z.set([2.2, 1.8, 2, -2, 0]);
    a.generation[4]++;
    meter.observe(1);
    expect(meter.counts.current).toEqual([3, 0]);
    // Go back through the same line. Slot 4 is now a real new trip.
    a.swap();
    meter.observe(2);
    expect(meter.counts.current).toEqual([3, 1]);
    a.generation[4]++;
    a.swap();
    meter.observe(3);
    expect(meter.counts.current).toEqual([3, 1]);
    a.swap();
    meter.observe(4);
    expect(meter.counts.current).toEqual([3, 2]);
  });

  it('includes late movement through red and rolls the completed counts only on the next green', () => {
    const a = new AgentData(3), signal = new TrafficSignal();
    const meter = new CrossingCounter(a, [east], signal.state);
    expect(meter.counts).toEqual({ cycle: 1, startStep: 0, current: [0, 0] });
    a.current.x.fill(-1);
    for (const [id, time] of [5, 40, 50].entries()) {
      a.next.x.set(a.current.x);
      a.current.x[id] = 1;
      signal.update(time);
      meter.observe(time * 30);
    }
    expect(meter.counts.current).toEqual([3, 0]);
    a.next.x.set(a.current.x);
    signal.update(140);
    meter.observe(4200);
    expect(meter.counts).toEqual({ cycle: 2, startStep: 4200, current: [0, 0], previous: { startStep: 0, counts: [3, 0] } });
    a.current.x[0] = -1;
    meter.observe(4201);
    expect(meter.counts.current).toEqual([0, 1]);
    expect(meter.counts.previous?.counts).toEqual([3, 0]);
  });

  it('starts a held green at the paused step without replaying the last displacement', () => {
    const a = new AgentData(1), signal = new TrafficSignal('allRed');
    const meter = new CrossingCounter(a, [east], signal.state);
    a.next.x[0] = -1; a.current.x[0] = 1;
    meter.observe(10);
    expect(meter.counts.cycle).toBe(0);
    signal.setMode('pedestrian', 10 / 30);
    meter.observe(10);
    expect(meter.counts).toEqual({ cycle: 1, startStep: 10, current: [0, 0] });
    signal.update(300);
    a.swap();
    meter.observe(9000);
    expect(meter.counts).toEqual({ cycle: 1, startStep: 10, current: [0, 1] });
  });
});

describe('crossing counts in worker snapshots', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); });

  it('tracks unpublished steps, resets on reinitialization and excludes other scenarios', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const frames: SnapshotMessage[] = [];
    vi.stubGlobal('postMessage', (message: WorkerOutput, transfer: Transferable[] = []) => {
      if (message.type === 'snapshot') frames.push(structuredClone(message, { transfer }));
      if (message.type === 'error') throw new Error(message.message);
    });
    await import('../simulation/SimulationWorker');
    const scope = globalThis as unknown as { onmessage(event: { data: WorkerInput }): void };
    const send = (data: WorkerInput) => scope.onmessage({ data });
    const config = { ...DEFAULT_CONFIG, count: 16 };
    send({ type: 'init', config: { ...config, signalMode: 'allRed' }, generation: 1, paused: true });
    expect(frames[0].crossingCounts?.cycle).toBe(0);
    send({ type: 'settings', settings: { signalMode: 'pedestrian' } });
    expect(frames[1].crossingCounts?.cycle).toBe(1);
    send({ type: 'pause', paused: false });
    vi.advanceTimersByTime(20000);
    expect(frames).toHaveLength(4);
    send({ type: 'recycle', buffer: frames[0].buffer, generation: 1 });
    expect(frames[4].step).toBe(600);
    expect(frames[4].crossingCounts!.current.some(n => n > 0)).toBe(true);
    expect(frames[1].crossingCounts!.current).toEqual(new Array(10).fill(0));
    send({ type: 'init', config, generation: 2, paused: true });
    expect(frames[5].crossingCounts).toEqual({ cycle: 1, startStep: 0, current: new Array(10).fill(0) });
    send({ type: 'init', config: { ...config, scenario: 'plaza' }, generation: 3, paused: true });
    expect(frames[6].crossingCounts).toBeUndefined();
  });
});
