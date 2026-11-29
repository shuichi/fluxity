import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, SNAPSHOT_STRIDE, VEHICLE_SNAPSHOT_STRIDE } from '../types';
import type { SnapshotMessage, WorkerInput, WorkerOutput } from '../types';

describe('worker transfer ownership and clock', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); });

  it('publishes while paused, reuses a bounded pool, and rejects buffers from an old generation', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const received: SnapshotMessage[] = [];
    vi.stubGlobal('postMessage', (message: WorkerOutput, transfer: Transferable[] = []) => {
      const copy = structuredClone(message, { transfer });
      if (copy.type === 'snapshot') received.push(copy);
      else throw new Error(copy.type === 'error' ? copy.message : 'Unexpected overlays with no layers requested');
    });
    await import('../simulation/SimulationWorker');
    const scope = globalThis as unknown as { onmessage(event: { data: WorkerInput }): void };
    const send = (data: WorkerInput): void => scope.onmessage({ data });
    send({ type: 'init', config: { ...DEFAULT_CONFIG, count: 10 }, generation: 1, paused: true });
    expect(received.length).toBe(1); expect(received[0].step).toBe(0);
    expect(received[0].vehicleCapacity).toBeGreaterThan(0);
    const frameBytes = (10 * SNAPSHOT_STRIDE + received[0].vehicleCapacity * VEHICLE_SNAPSHOT_STRIDE) * 4;
    expect(received[0].buffer.byteLength).toBe(frameBytes);
    vi.advanceTimersByTime(200); expect(received.length).toBe(1);
    send({ type: 'pause', paused: false });
    vi.advanceTimersByTime(1000);
    // The consumer has retained all four buffers: simulation continues without allocating more.
    expect(received.length).toBe(4);
    const firstBuffer = received[0].buffer;
    send({ type: 'recycle', buffer: firstBuffer, generation: 1 });
    vi.advanceTimersByTime(40);
    expect(received.length).toBe(5); expect(received[4].step).toBeGreaterThanOrEqual(30);
    expect(firstBuffer.byteLength).toBe(0); // The reused allocation was transferred again.
    const oldBuffer = received[1].buffer;
    send({ type: 'init', config: { ...DEFAULT_CONFIG, count: 10 }, generation: 2, paused: false });
    expect(received[5].generation).toBe(2); expect(received[5].step).toBe(0);
    send({ type: 'recycle', buffer: oldBuffer, generation: 1 });
    vi.advanceTimersByTime(1000);
    expect(received.length).toBe(9); // Exactly four fresh-generation allocations.
    expect(oldBuffer.byteLength).toBe(frameBytes);
  });

  it('publishes requested layers while paused, then only changed influence samples for the active generation', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const snapshots: SnapshotMessage[] = [];
    const layers: Extract<WorkerOutput, { type: 'overlays' }>[] = [];
    vi.stubGlobal('postMessage', (message: WorkerOutput, transfer: Transferable[] = []) => {
      const copy = structuredClone(message, { transfer });
      if (copy.type === 'overlays') layers.push(copy);
      else if (copy.type === 'snapshot') snapshots.push(copy);
      else throw new Error(copy.message);
    });
    await import('../simulation/SimulationWorker');
    const scope = globalThis as unknown as { onmessage(event: { data: WorkerInput }): void };
    const send = (data: WorkerInput): void => scope.onmessage({ data });
    const config = { ...DEFAULT_CONFIG, count: 256 };
    const all = { waypoints: true, influence: true, grid: true };
    send({ type: 'init', config, generation: 1, paused: true });
    send({ type: 'overlays', generation: 0, options: all });
    expect(layers).toHaveLength(0);
    send({ type: 'overlays', generation: 1, options: all });
    expect(snapshots).toHaveLength(1);
    expect(layers).toHaveLength(1);
    expect(layers[0]).toMatchObject({ generation: 1, step: 0, data: { grid: { cellSize: 2.4 }, influence: { cellSize: 1.6 } } });
    const { waypoints, influence } = layers[0].data;
    expect(waypoints!.nodes.length).toBeGreaterThan(1);
    expect(waypoints!.edges.length).toBeGreaterThan(0);
    expect(waypoints!.edges.every(([from, to]) => from < to && !!waypoints!.nodes[from] && !!waypoints!.nodes[to])).toBe(true);
    expect(influence!.values).toHaveLength(influence!.columns * influence!.rows * 3);
    expect(influence!.values.every(value => value === 0)).toBe(true);

    send({ type: 'pause', paused: false });
    vi.advanceTimersByTime(300);
    // One crowd buffer now becomes available to publish the latest numerical step.
    send({ type: 'recycle', buffer: snapshots[0].buffer, generation: 1 });
    expect(layers).toHaveLength(2);
    expect(layers[1].step).toBe(snapshots.at(-1)!.step);
    expect(Object.keys(layers[1].data)).toEqual(['influence']);
    expect(layers[1].data.influence!.values.some((value, i) => i % 3 === 0 && value > 0)).toBe(true);
    expect(influence!.values.every(value => value === 0)).toBe(true);
    send({ type: 'overlays', generation: 1, options: { grid: true, waypoints: false, influence: false } });
    vi.advanceTimersByTime(350);
    send({ type: 'recycle', buffer: snapshots[1].buffer, generation: 1 });
    expect(layers).toHaveLength(3);
    expect(Object.keys(layers[2].data)).toEqual(['grid']);

    send({ type: 'init', config: { ...config, scenario: 'plaza' }, generation: 2, paused: true, overlays: all });
    send({ type: 'overlays', generation: 1, options: all });
    expect(layers).toHaveLength(4);
    expect(layers[3]).toMatchObject({ generation: 2, step: 0 });
    expect(Object.keys(layers[3].data)).toEqual(['grid']);
  });
});
