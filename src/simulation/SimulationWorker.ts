import { FIXED_DT, SNAPSHOT_STRIDE, VEHICLE_SNAPSHOT_STRIDE } from '../types';
import type { OverlayData, OverlayOptions, WorkerInput, WorkerOutput } from '../types';
import { CrossingCounter } from './CrossingCounter';
import { Simulation } from './Simulation';

// Keep the simulation package itself independent of DOM/worker global types.
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<WorkerInput>) => void) | null;
  postMessage(message: WorkerOutput, transfer?: Transferable[]): void;
};
let simulation: Simulation | undefined;
let crossingCounter: CrossingCounter | undefined;
let generation = 0;
let paused = false;
let accumulator = 0;
let lastTime = performance.now();
let lastStepMs = 0;
let buffers: ArrayBuffer[] = [];
let expectedBytes = 0;
let pendingPublish = false;
let overlays: OverlayOptions | undefined;
let influenceRevision = 0;
let previousCrossingWaypoints: Float32Array | undefined;

function publishOverlays(includeStatic: boolean): void {
  if (!simulation || !overlays) return;
  const forecourt = simulation.forecourt;
  const traffic = overlays.influence ? simulation.influence : undefined;
  const crossings = overlays.waypoints && simulation.scenario.id === 'shibuya' ? simulation.crossingWaypoints() : undefined;
  const newCrossings = crossings && (includeStatic || crossings !== previousCrossingWaypoints);
  const newTraffic = traffic && (includeStatic || traffic.revision !== influenceRevision);
  if (!includeStatic && !newCrossings && !newTraffic) return;
  const data: OverlayData = {};
  if (includeStatic && overlays.grid) {
    const { bounds, cellSize, columns, rows } = simulation.grid;
    data.grid = { bounds, cellSize, columns, rows };
  }
  if (includeStatic && overlays.waypoints && forecourt) data.waypoints = forecourt.waypointNetwork();
  if (newCrossings) {
    data.crossingWaypoints = crossings;
    previousCrossingWaypoints = crossings;
  }
  if (newTraffic && traffic) {
    data.influence = traffic.influenceMap();
    influenceRevision = traffic.revision;
  }
  if (data.grid || data.waypoints || data.crossingWaypoints || data.influence) {
    scope.postMessage({ type: 'overlays', generation, step: simulation.stepCount, data });
  }
}

function publish(includeStatic = false): void {
  if (!simulation) return;
  if (buffers.length === 0) { pendingPublish = true; return; }
  pendingPublish = false;
  const buffer = buffers.pop()!;
  const crowdFloats = simulation.agents.count * SNAPSHOT_STRIDE;
  simulation.writeSnapshot(new Float32Array(buffer, 0, crowdFloats));
  simulation.writeVehicleSnapshot(new Float32Array(buffer, crowdFloats * Float32Array.BYTES_PER_ELEMENT));
  scope.postMessage({
    type: 'snapshot', generation, buffer, count: simulation.agents.count, vehicleCapacity: simulation.vehicleCapacity,
    step: simulation.stepCount, simulationTime: simulation.time, stepMs: lastStepMs,
    meanSpeed: simulation.stats.meanSpeed, congestion: simulation.stats.congestion,
    signal: simulation.signal, crossingCounts: crossingCounter?.counts, subjectId: simulation.activities?.subjectId,
  }, [buffer]);
  publishOverlays(includeStatic);
}

scope.onmessage = (event: MessageEvent<WorkerInput>): void => {
  try {
    const message = event.data;
    switch (message.type) {
      case 'init':
        generation = message.generation;
        simulation = new Simulation(message.config);
        crossingCounter = simulation.scenario.id === 'shibuya'
          ? new CrossingCounter(simulation.agents, simulation.scenario.scramble!.crosswalks, simulation.signal!) : undefined;
        overlays = message.overlays;
        influenceRevision = 0;
        previousCrossingWaypoints = undefined;
        paused = message.paused; accumulator = 0; lastStepMs = 0; pendingPublish = false;
        expectedBytes = (simulation.agents.count * SNAPSHOT_STRIDE
          + simulation.vehicleCapacity * VEHICLE_SNAPSHOT_STRIDE) * Float32Array.BYTES_PER_ELEMENT;
        buffers = Array.from({ length: 4 }, () => new ArrayBuffer(expectedBytes));
        lastTime = performance.now(); publish(true);
        break;
      case 'overlays':
        if (message.generation !== generation) break;
        overlays = message.options;
        publishOverlays(true);
        break;
      case 'settings':
        simulation?.updateSettings(message.settings);
        // Signal changes are visible immediately, even when no numerical step is running.
        if (simulation && message.settings.signalMode !== undefined) {
          crossingCounter?.observe(simulation.stepCount);
          publish();
        }
        break;
      case 'pause':
        paused = message.paused; accumulator = 0; lastTime = performance.now();
        break;
      case 'recycle':
        if (message.generation === generation && message.buffer.byteLength === expectedBytes && buffers.length < 4) buffers.push(message.buffer);
        if (pendingPublish && buffers.length > 0) publish();
        break;
    }
  } catch (error) {
    paused = true;
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};

setInterval(() => {
  const now = performance.now();
  const elapsed = Math.min(0.1, Math.max(0, (now - lastTime) / 1000)); lastTime = now;
  if (!simulation || paused) return;
  // Keep dt fixed; time scaling changes the number of steps, never their numerical size.
  // Drop overdue time instead of growing an unbounded catch-up queue after stalls.
  accumulator = Math.min(accumulator + elapsed * simulation.settings.simulationSpeed, FIXED_DT * 3);
  let steps = 0, totalMs = 0;
  try {
    while (accumulator + 1e-9 >= FIXED_DT && steps < 3) {
      const start = performance.now();
      simulation.step(FIXED_DT);
      crossingCounter?.observe(simulation.stepCount);
      totalMs += performance.now() - start;
      accumulator -= FIXED_DT; steps++;
    }
    if (steps > 0) { lastStepMs = totalMs / steps; publish(); }
  } catch (error) {
    paused = true;
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
}, 8);
