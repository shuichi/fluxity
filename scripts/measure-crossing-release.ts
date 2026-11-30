import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Simulation } from '../src/simulation/Simulation';
import { SpatialGrid } from '../src/simulation/SpatialGrid';
import { SIGNAL_CYCLE_SECONDS, SIGNAL_TIMINGS } from '../src/simulation/TrafficSignal';
import { PolygonRegion } from '../src/simulation/UrbanGeometry';
import { DEFAULT_CONFIG, FIXED_DT, SNAPSHOT_STRIDE, VEHICLE_SNAPSHOT_STRIDE } from '../src/types';
import type { SignalState } from '../src/types';

// Run in each checkout: node --import tsx scripts/measure-crossing-release.ts [snapshot-directory]
// Results go to stdout. Optional frames contain the pedestrian and vehicle buffers in worker order.
const config = { ...DEFAULT_CONFIG, count: 5000, seed: 42, scenario: 'shibuya', signalMode: 'auto' } as const;
const sim = new Simulation(config);
const a = sim.agents, flow = sim['crosswalkFlow']!, queue = sim['signalQueue']!, urban = sim.navigation.urban!;
const stepAt = (seconds: number) => Math.round(seconds / FIXED_DT);
const secondsAt = (step: number) => Number((step * FIXED_DT).toFixed(3));
const release = stepAt(SIGNAL_CYCLE_SECONDS), flash = release + stepAt(SIGNAL_TIMINGS.pedestrian.green);
const stop = 2 * release - 1;
const banks = sim.scenario.urbanMap!.sidewalks.map(p => new PolygonRegion([p]));
const centerEntriesByLife = new Int32Array(a.count).fill(-1), previousLife = a.generation.slice();
const onRoad = new Uint8Array(a.count);
let firstGreenEntries = 0;
const firstGreen: { seconds: number; centerEntered: number; crossing: number }[] = [];
const firstWarning: { seconds: number; waiting: number; crossing: number }[] = [];
const closedEntries = { flashingGreen: 0, red: 0 };
const checkpoints = [0, 1, 3, 5, 10, SIGNAL_TIMINGS.pedestrian.green];
const measurementGrid = new SpatialGrid(sim.scenario.bounds, a.count);
const maxRadius = Math.max(...a.radius);
const cohort: Waiter[] = [];
const frameDir = process.argv[2];
interface Frame { step: number; signal: SignalState }
const frames: Frame[] = [];
let startupFrame: Frame | undefined;

interface Waiter {
  id: number; life: number; route: number; far: number;
  x: number; z: number; distance: number;
  firstEntry: number; lateralFraction: number; moved: boolean; landed: boolean;
}

function hashInitial() {
  const h = createHash('sha256');
  for (const array of [a.current.x, a.current.z, a.current.vx, a.current.vz, a.radius, a.generation, a.targetId]) {
    h.update(Buffer.from(array.buffer, array.byteOffset, array.byteLength));
  }
  return h.digest('hex');
}

function hashModel() {
  const dir = fileURLToPath(new URL('../src/simulation/', import.meta.url));
  const h = createHash('sha256');
  for (const name of readdirSync(dir).filter(s => s.endsWith('.ts')).sort()) {
    h.update(name + '\0'); h.update(readFileSync(join(dir, name))); h.update('\0');
  }
  return h.digest('hex');
}

function captureCohort() {
  for (let id = 0; id < a.count; id++) {
    const route = queue.route[id];
    if (!route) continue;
    const x = a.current.x[id], z = a.current.z[id];
    const near = flow.nearestLanding(route, x, z), far = flow.nearestLanding(-route, x, z);
    const bank = banks.findIndex(b => b.contains(far.x, far.z));
    if (bank < 0 || banks[bank].contains(x, z) || onRoad[id]) throw new Error('Invalid waiting position');
    cohort.push({ id, life: a.generation[id], route, far: bank, x, z,
      distance: Math.hypot(x - near.x, z - near.z), firstEntry: -1, lateralFraction: 0, moved: false, landed: false });
  }
}

function observeWaiters() {
  const inGreen = sim.stepCount < flash;
  for (const p of cohort) {
    if (a.generation[p.id] !== p.life || p.landed) continue;
    const x = a.current.x[p.id], z = a.current.z[p.id];
    if (inGreen && !p.moved && Math.hypot(x - p.x, z - p.z) >= 1) p.moved = true;
    if (inGreen && p.firstEntry < 0 && onRoad[p.id] && urban.occupiesCrossing(x, z, 0)) {
      p.firstEntry = sim.stepCount - release;
      const mark = sim.scenario.scramble!.crosswalks[Math.abs(p.route) - 1];
      const dx = mark.to.x - mark.from.x, dz = mark.to.z - mark.from.z;
      p.lateralFraction = 0.5 + ((x - mark.from.x) * dz - (z - mark.from.z) * dx)
        / (Math.hypot(dx, dz) * mark.width);
    }
    if (p.firstEntry >= 0 && !onRoad[p.id] && banks[p.far].contains(x, z, a.radius[p.id] + 0.015)) p.landed = true;
  }
}

function countContacts() {
  // Count a waiter once if their body discs overlap by at least 10 cm with any walker.
  const { x, z } = a.current, g = measurementGrid;
  g.rebuild(x, z, a.count);
  let people = 0, overlapping = 0;
  for (const p of cohort) {
    const id = p.id;
    if (a.generation[id] !== p.life) continue;
    people++;
    const limit = a.radius[id] + maxRadius;
    const first = g.cellAt(x[id] - limit, z[id] - limit), last = g.cellAt(x[id] + limit, z[id] + limit);
    let contact = false;
    for (let row = Math.floor(first / g.columns); row <= Math.floor(last / g.columns) && !contact; row++) {
      for (let col = first % g.columns; col <= last % g.columns && !contact; col++) {
        const cell = row * g.columns + col;
        for (let k = g.offsets[cell]; k < g.offsets[cell + 1]; k++) {
          const j = g.indices[k];
          if (j === id) continue;
          const distance = a.radius[id] + a.radius[j] - 0.1;
          if ((x[id] - x[j]) ** 2 + (z[id] - z[j]) ** 2 <= distance ** 2) { contact = true; break; }
        }
      }
    }
    if (contact) overlapping++;
  }
  return { people, overlapping };
}

function countAt(seconds: number) {
  const entered = cohort.filter(p => p.firstEntry >= 0).length;
  const sample = { seconds, centerEntered: entered, movedAtLeast1m: cohort.filter(p => p.moved).length,
    hudCrossing: sim.signal!.crossing, contacts: countContacts() };
  console.error('Release', JSON.stringify(sample));
  return sample;
}

function summarize(group: Waiter[]) {
  return { people: group.length, centerEnteredAt5s: group.filter(p => p.firstEntry >= 0 && p.firstEntry <= stepAt(5)).length,
    centerEnteredAt10s: group.filter(p => p.firstEntry >= 0 && p.firstEntry <= stepAt(10)).length,
    centerEnteredInGreen: group.filter(p => p.firstEntry >= 0).length, landedOnPlannedBank: group.filter(p => p.landed).length };
}

function quantile(values: number[], percentile: number) {
  if (!values.length) return null;
  values.sort((x, y) => x - y);
  return Number(values[Math.floor((values.length - 1) * percentile)].toFixed(3));
}

function captureFrame() {
  if (!frameDir) return;
  const step = sim.stepCount;
  const startup = step === stepAt(39.9);
  if (!startup && (step < release - stepAt(2) || step > release + stepAt(12) || step % 3 !== 0)) return;
  const peopleSize = a.count * SNAPSHOT_STRIDE;
  const frame = new Float32Array(peopleSize + sim.vehicleCapacity * VEHICLE_SNAPSHOT_STRIDE);
  sim.writeSnapshot(frame.subarray(0, peopleSize));
  sim.writeVehicleSnapshot(frame.subarray(peopleSize));
  writeFileSync(join(frameDir, step + '.bin'), Buffer.from(frame.buffer));
  const record = { step, signal: { ...sim.signal! } };
  if (startup) startupFrame = record;
  else frames.push(record);
  if (step === release + stepAt(12)) writeFileSync(join(frameDir, 'frames.json'),
    JSON.stringify({ count: a.count, vehicleCapacity: sim.vehicleCapacity, startupFrame, frames }));
}

if (frameDir) mkdirSync(frameDir, { recursive: true });
const initialSha256 = hashInitial(), modelSha256 = hashModel();
for (let id = 0; id < a.count; id++) onRoad[id] = Number(urban.occupiesCrossing(a.current.x[id], a.current.z[id], a.radius[id] + 0.015));
const samples: ReturnType<typeof countAt>[] = [];
const firstGreenSamples = new Set([stepAt(5), stepAt(10), stepAt(20), stepAt(30), stepAt(37) - 1]);
while (sim.stepCount < stop) {
  sim.step();
  const step = sim.stepCount, light = sim.signal!.pedestrian;
  for (let id = 0; id < a.count; id++) {
    const x = a.current.x[id], z = a.current.z[id], radius = a.radius[id] + 0.015;
    const previous = onRoad[id], road = urban.occupiesCrossing(x, z, radius);
    if (road) {
      if (step < stepAt(SIGNAL_TIMINGS.pedestrian.green) && centerEntriesByLife[id] !== a.generation[id]
        && urban.occupiesCrossing(x, z, 0)) {
        firstGreenEntries++; centerEntriesByLife[id] = a.generation[id];
      }
      if (light !== 'green' && !previous && previousLife[id] === a.generation[id] && urban.isSidewalk(a.next.x[id], a.next.z[id], radius)) closedEntries[light]++;
    }
    onRoad[id] = Number(road); previousLife[id] = a.generation[id];
  }
  if (firstGreenSamples.has(step)) {
    const sample = { seconds: secondsAt(step), centerEntered: firstGreenEntries, crossing: sim.signal!.crossing };
    firstGreen.push(sample);
    console.error('First green', JSON.stringify(sample));
  }
  if (step === stepAt(39) || step === stepAt(39.9)) {
    firstWarning.push({ seconds: secondsAt(step), waiting: sim.signal!.waiting, crossing: sim.signal!.crossing });
  }
  if (step === release - 1) captureCohort();
  if (step >= release) {
    observeWaiters();
    // The full-green sample is the final open step, just before the warning.
    const elapsed = step === flash - 1 ? SIGNAL_TIMINGS.pedestrian.green : secondsAt(step - release);
    if (step < flash && checkpoints.includes(elapsed)) samples.push(countAt(elapsed));
  }
  captureFrame();
  if (step % stepAt(60) === 0) console.error('Observed through', secondsAt(step), 's');
}

const routes = [...new Set(cohort.map(p => p.route))].sort((x, y) => x - y);
const byRoute = routes.map(route => {
  const group = cohort.filter(p => p.route === route);
  const positions = group.filter(p => p.firstEntry >= 0 && p.firstEntry <= stepAt(10)).map(p => p.lateralFraction);
  const onStripe = positions.filter(f => f >= 0 && f <= 1);
  return { route, ...summarize(group), first10sWithinStripeWidth: onStripe.length,
    first10sLateralFractionP10: quantile(onStripe, 0.1), first10sLateralFractionP90: quantile(onStripe, 0.9) };
});
const byDistance = [0, 2, 5, 10].map((lo, i, limits) => {
  const hi = limits[i + 1] ?? Infinity;
  return { minExclusiveMeters: i === 0 ? null : lo, maxInclusiveMeters: Number.isFinite(hi) ? hi : null,
    ...summarize(cohort.filter(p => (i === 0 || lo < p.distance) && p.distance <= hi)) };
});
console.log(JSON.stringify({ config, initialSha256, modelSha256, firstGreen, firstWarning, secondGreen: {
  releaseSeconds: secondsAt(release), medianDistanceToMouthMeters: quantile(cohort.map(p => p.distance), 0.5),
  ...summarize(cohort), samples, byDistance, byRoute,
}, closedEntries, lastObservationSeconds: secondsAt(stop) }, null, 2));
