import { performance } from 'node:perf_hooks';
import { Simulation } from '../src/simulation/Simulation';
import { DEFAULT_CONFIG, FIXED_DT, MAX_AGENTS, POPULATION_COUNTS, SNAPSHOT_STRIDE } from '../src/types';
import { parseSignalMode } from '../src/simulation/TrafficSignal';
import type { ScenarioId } from '../src/types';
import { scenarios } from '../src/scenarios';

const options: Record<string, string | undefined> = Object.fromEntries(process.argv.slice(2).map(argument => argument.replace(/^--/, '').split('=')));
const scenario = (options.scenario ?? 'plaza') as ScenarioId;
const signalMode = parseSignalMode(options.signal ?? 'pedestrian');
const coordination = options.coordination ?? DEFAULT_CONFIG.crossingCoordination;
const warmup = Number(options.warmup ?? 30);
const steps = Number(options.steps ?? 120);
const counts = options.counts?.split(',').map(Number) ?? POPULATION_COUNTS;
if (!(scenario in scenarios) || !signalMode
  || (coordination !== 'individual' && coordination !== 'anticipate' && coordination !== 'follow' && coordination !== 'trail')
  || !Number.isInteger(warmup) || warmup < 0 || warmup > 10000
  || !Number.isInteger(steps) || steps < 1 || steps > 10000
  || counts.some(count => !Number.isInteger(count) || count < 1 || count > MAX_AGENTS)) {
  throw new Error('Use --scenario=shibuya|plaza|corridor|bottleneck|crossing --signal=auto|pedestrian|eastWest|northSouth|allRed --coordination=individual|anticipate|follow|trail --warmup=30 --steps=120 --counts=1000,5000');
}

/** CPU-only, deterministic workload. Browser benchmark separately measures actual rendering. */
console.log(`Fluxity CPU simulation benchmark — ${scenarios[scenario].name}, ${signalMode} signal, seed 42, fixed 30 Hz`);
console.log(`Node ${process.version} / ${process.platform} ${process.arch}`);
if (scenario === 'shibuya') console.log(`Crossing paths: ${coordination}`);
console.log(`${warmup} warmup steps + ${steps} measured steps; rendering and Worker transfer excluded.`);
const rows = [];
for (const count of counts) {
  const simulation = new Simulation({ ...DEFAULT_CONFIG, scenario, signalMode, count, crossingCoordination: coordination });
  const snapshot = new Float32Array(count * SNAPSHOT_STRIDE);
  for (let step = 0; step < warmup; step++) simulation.step(FIXED_DT);
  const measurements = [];
  for (let step = 0; step < steps; step++) {
    const start = performance.now();
    simulation.step(FIXED_DT);
    measurements.push(performance.now() - start);
  }
  const packingStart = performance.now();
  simulation.writeSnapshot(snapshot);
  const packingMs = performance.now() - packingStart;
  measurements.sort((a, b) => a - b);
  rows.push({
    agents: count,
    'mean step ms': +(measurements.reduce((sum, ms) => sum + ms, 0) / measurements.length).toFixed(2),
    'p95 step ms': +measurements[Math.floor(measurements.length * 0.95)].toFixed(2),
    'snapshot ms': +packingMs.toFixed(2),
    'snapshot KiB': snapshot.byteLength / 1024,
  });
}
console.table(rows);
console.log('30 Hz budget: 33.33 ms/step. These numbers do not measure GPU performance or browser FPS.');
