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
    // Keep crossing routes idle so only the influence samples change during this test.
    const config = { ...DEFAULT_CONFIG, count: 256, signalMode: 'allRed' as const };
    const sampleWindowMs = 320;
    const all = { waypoints: true, influence: true, grid: true };
    send({ type: 'init', config, generation: 1, paused: true });
    send({ type: 'overlays', generation: 0, options: all });
    expect(layers).toHaveLength(0);
    send({ type: 'overlays', generation: 1, options: all });
    expect(snapshots).toHaveLength(1);
    expect(layers).toHaveLength(1);
    expect(layers[0]).toMatchObject({ generation: 1, step: 0, data: { grid: { cellSize: 2.4 }, influence: { cellSize: 1.6 } } });
    const { grid, waypoints, influence } = layers[0].data;
    expect(waypoints!.nodes.length).toBeGreaterThan(1);
    expect(waypoints!.edges.length).toBeGreaterThan(0);
    expect(waypoints!.edges.every(([from, to]) => from < to && !!waypoints!.nodes[from] && !!waypoints!.nodes[to])).toBe(true);
    expect(influence!.bounds).toEqual(grid!.bounds);
    const { minX, maxX, minZ, maxZ } = grid!.bounds;
    expect(influence!.columns).toBe(Math.ceil((maxX - minX) / influence!.cellSize));
    expect(influence!.rows).toBe(Math.ceil((maxZ - minZ) / influence!.cellSize));
    expect(influence!.values).toHaveLength(influence!.columns * influence!.rows * 3);
    expect(influence!.values.every(value => value === 0)).toBe(true);

    send({ type: 'pause', paused: false });
    vi.advanceTimersByTime(sampleWindowMs);
    // One crowd buffer now becomes available to publish the latest numerical step.
    send({ type: 'recycle', buffer: snapshots[0].buffer, generation: 1 });
    expect(layers).toHaveLength(2);
    expect(layers[1].step).toBe(snapshots.at(-1)!.step);
    expect(Object.keys(layers[1].data)).toEqual(['influence']);
    const sample = layers[1].data.influence!;
    // The northern half of Shibuya is entirely outside the Hachikō forecourt.
    const northRows = Math.floor(-minZ / sample.cellSize);
    const north = sample.values.subarray(0, northRows * sample.columns * 3);
    expect(north.some((value, i) => i % 3 === 0 && value > 0)).toBe(true);
    expect(north.some((value, i) => i % 3 !== 0 && value !== 0)).toBe(true);
    expect(influence!.values.every(value => value === 0)).toBe(true);
    send({ type: 'overlays', generation: 1, options: { grid: true, waypoints: false, influence: false } });
    vi.advanceTimersByTime(sampleWindowMs);
    send({ type: 'recycle', buffer: snapshots[1].buffer, generation: 1 });
    expect(layers).toHaveLength(3);
    expect(Object.keys(layers[2].data)).toEqual(['grid']);
    send({ type: 'pause', paused: true });
    send({ type: 'overlays', generation: 1, options: all });
    const pausedSample = layers[3].data.influence!;
    expect(pausedSample.values.some((value, i) => value !== sample.values[i])).toBe(true);
    const pausedFrame = snapshots.at(-1)!;
    expect(layers[3].step).toBe(pausedFrame.step);

    // Replay the same elapsed time with all overlays disabled. Walking and traffic history must match.
    send({ type: 'init', config, generation: 2, paused: false });
    const replayStart = snapshots.at(-1)!;
    vi.advanceTimersByTime(2 * sampleWindowMs);
    send({ type: 'recycle', buffer: replayStart.buffer, generation: 2 });
    const replayFrame = snapshots.at(-1)!;
    expect(replayFrame.step).toBe(pausedFrame.step);
    expect(new Uint8Array(replayFrame.buffer)).toEqual(new Uint8Array(pausedFrame.buffer));
    send({ type: 'overlays', generation: 2, options: all });
    expect(layers[4].data.influence!.values).toEqual(pausedSample.values);

    send({ type: 'init', config: { ...config, scenario: 'plaza' }, generation: 3, paused: true, overlays: all });
    send({ type: 'overlays', generation: 1, options: all });
    expect(layers).toHaveLength(6);
    expect(layers[5]).toMatchObject({ generation: 3, step: 0 });
    expect(Object.keys(layers[5].data)).toEqual(['grid']);
  });

  it('publishes live crossing waypoints only on route changes and refreshes them when enabled while paused', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const { Simulation } = await import('../simulation/Simulation');
    const active = new Float32Array([2, 3, 8, 9]);
    const empty = new Float32Array(0);
    const observe = vi.spyOn(Simulation.prototype, 'crossingWaypoints').mockReturnValue(active);
    const layers: Extract<WorkerOutput, { type: 'overlays' }>[] = [];
    vi.stubGlobal('postMessage', (message: WorkerOutput, transfer: Transferable[] = []) => {
      const copy = structuredClone(message, { transfer });
      if (copy.type === 'overlays') layers.push(copy);
      if (copy.type === 'error') throw new Error(copy.message);
    });
    await import('../simulation/SimulationWorker');
    const scope = globalThis as unknown as { onmessage(event: { data: WorkerInput }): void };
    const send = (data: WorkerInput): void => scope.onmessage({ data });
    const options = { grid: false, influence: false, waypoints: true };
    const config = { ...DEFAULT_CONFIG, count: 4 };
    send({ type: 'init', config, generation: 1, paused: true });
    expect(observe).not.toHaveBeenCalled();
    send({ type: 'overlays', generation: 1, options });
    expect(layers).toHaveLength(1);
    expect(layers[0].data.crossingWaypoints).toEqual(active);
    expect(layers[0].data.waypoints).toBeDefined();
    send({ type: 'pause', paused: false });
    vi.advanceTimersByTime(48);
    expect(layers).toHaveLength(1);
    observe.mockReturnValue(empty);
    vi.advanceTimersByTime(40);
    expect(layers[1].data).toEqual({ crossingWaypoints: empty });
    send({ type: 'pause', paused: true });
    send({ type: 'overlays', generation: 1, options: { ...options, waypoints: false } });
    observe.mockReturnValue(active);
    send({ type: 'overlays', generation: 1, options });
    expect(layers[2].data.crossingWaypoints).toEqual(active);
    expect(layers[2].step).toBe(layers[1].step);
    observe.mockReturnValue(empty);
    send({ type: 'init', config, generation: 2, paused: true, overlays: options });
    expect(layers).toHaveLength(4);
    expect(layers[3]).toMatchObject({ generation: 2, step: 0, data: { crossingWaypoints: empty } });
    observe.mockRestore();
  });
});
