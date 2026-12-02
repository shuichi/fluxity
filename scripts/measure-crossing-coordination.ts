import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Simulation } from '../src/simulation/Simulation';
import { SpatialGrid } from '../src/simulation/SpatialGrid';
import { PolygonRegion } from '../src/simulation/UrbanGeometry';
import { DEFAULT_CONFIG, FIXED_DT, SNAPSHOT_STRIDE, VEHICLE_SNAPSHOT_STRIDE } from '../src/types';
import { crossingScene } from './crossing-coordination-scene';

// One independently reproducible row per invocation; stdout contains only JSON.
const { values } = parseArgs({ options: {
  scene: { type: 'string', default: 'shibuya' }, mode: { type: 'string', default: 'individual' },
  seed: { type: 'string', default: '42' }, count: { type: 'string', default: '1000' },
} });
const scene = values.scene, mode = values.mode, seed = Number(values.seed);
if (scene !== 'shibuya' && scene !== 'opposing' && scene !== 'one-way') throw Error('Invalid scene');
if (mode !== 'individual' && mode !== 'anticipate' && mode !== 'follow') throw Error('Invalid mode');
if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw Error('Invalid seed');
const controlled = scene !== 'shibuya', count = controlled ? 60 : Number(values.count);
if (!controlled && ![1000, 2000, 3000, 4000, 5000].includes(count)) throw Error('Invalid count');
const sources = createHash('sha256');
const simulationDir = new URL('../src/simulation/', import.meta.url);
for (const name of readdirSync(simulationDir).filter(name => name.endsWith('.ts')).sort()) {
  sources.update(name + '\0'); sources.update(readFileSync(new URL(name, simulationDir)));
}
const modelSha256 = sources.digest('hex');
const sim = controlled ? crossingScene(scene === 'one-way', seed) : new Simulation({
  ...DEFAULT_CONFIG, count, seed, signalMode: 'allRed', crossingCoordination: 'individual',
});
const stepAt = (seconds: number) => Math.round(seconds / FIXED_DT);
const round = (n: number) => Number(n.toFixed(4));
const warmup = controlled ? 0 : 15, duration = controlled ? 24 : 75;
while (sim.stepCount < stepAt(warmup)) sim.step();
const a = sim.agents, flow = sim['crosswalkFlow']!, queue = sim['signalQueue']!, urban = sim.navigation.urban!;
const banks = sim.scenario.urbanMap!.sidewalks.map(p => new PolygonRegion([p]));
const cohort: { id: number; life: number; route: number; bank: number; entered: boolean; landed: boolean }[] = [];
for (let id = 0; id < count; id++) {
  const route = controlled ? flow.activeCrossing(id) : queue.route[id];
  if (!route) continue;
  const x = a.current.x[id], z = a.current.z[id], far = flow.nearestLanding(-route, x, z);
  const bank = banks.findIndex(b => b.contains(far.x, far.z));
  if (bank < 0 || banks[bank].contains(x, z)) throw Error('Invalid crossing cohort');
  cohort.push({ id, life: a.generation[id], route, bank,
    entered: urban.occupiesCrossing(x, z, 0), landed: false });
}
const branchHash = createHash('sha256');
const snapshots = new Float32Array(count * SNAPSHOT_STRIDE), vehicles = new Float32Array(sim.vehicleCapacity * VEHICLE_SNAPSHOT_STRIDE);
sim.writeSnapshot(snapshots); sim.writeVehicleSnapshot(vehicles);
for (const buffer of [snapshots, vehicles, a.current.vx, a.current.vz, a.targetId, a.targetX, a.targetZ,
  a.generation, queue.route, a.preferredSpeed]) branchHash.update(Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength));
branchHash.update(JSON.stringify([sim.random['state'], sim.signal, cohort]));
const branchSha256 = branchHash.digest('hex');
if (controlled) sim.updateSettings({ crossingCoordination: mode });
else sim.updateSettings({ crossingCoordination: mode, signalMode: 'auto' });

const grid = new SpatialGrid(sim.scenario.bounds, count), marked = new Uint8Array(count), central = new Uint8Array(count);
const previousRoad = new Uint8Array(count), previousLife = a.generation.slice();
for (let id = 0; id < count; id++) previousRoad[id] = Number(urban.occupiesCrossing(a.current.x[id], a.current.z[id], a.radius[id] + 0.015));
const landed = new Uint8Array(count), midOffsets: number[] = [], passedMiddle = new Uint8Array(count);
const lastSide = new Int8Array(count), lastStep = new Int32Array(count), lastRoute = new Int8Array(count);
const buckets = { normal: fresh(), detour: fresh() };
function fresh() { return { frames: 0, slow: 0, reversals: 0, sideTravel: 0 }; }
const roadDetour = { frames: 0, stopped: 0 }, outsideDetour = { frames: 0, stopped: 0 };
let roadFrames = 0, outsideFrames = 0, contacts = 0, overlappingPairFrames = 0, closedEntries = 0;
let centralContacts = 0, centralOverlapFrames = 0;
let guidedOnDetour = 0, guidedOnOrdinaryTrack = 0;
let previousContacts = new Set<number>();

// Count a new impact once per pair: their body discs touch while closing at >=0.10 m/s.
// Keep the episode open until 5cm of clearance; include pairs with either walker on the road.
function countContacts() {
  const { x, z } = a.current, old = a.next;
  grid.rebuild(x, z, count);
  const current = new Set<number>();
  for (let id = 0; id < count; id++) {
    if (!marked[id]) continue;
    const cell = grid.cells[id], col = cell % grid.columns, row = Math.floor(cell / grid.columns);
    for (let r = Math.max(0, row - 1); r <= Math.min(grid.rows - 1, row + 1); r++) {
      for (let c = Math.max(0, col - 1); c <= Math.min(grid.columns - 1, col + 1); c++) {
        const g = r * grid.columns + c;
        for (let j = grid.offsets[g]; j < grid.offsets[g + 1]; j++) {
          const other = grid.indices[j];
          if (other === id || (marked[other] && other < id) || a.portalStage[other]) continue;
          const rad = a.radius[id] + a.radius[other], d2 = (x[id] - x[other]) ** 2 + (z[id] - z[other]) ** 2;
          if (d2 > (rad + 0.05) ** 2) continue;
          const key = Math.min(id, other) * count + Math.max(id, other);
          if (d2 < rad * rad) {
            overlappingPairFrames++;
            if (central[id] || central[other]) centralOverlapFrames++;
          }
          if (previousContacts.has(key)) { current.add(key); continue; }
          if (d2 > rad * rad) continue;
          current.add(key);
          const before = Math.hypot(old.x[id] - old.x[other], old.z[id] - old.z[other]);
          if (before >= rad && before - Math.sqrt(d2) >= 0.10 * FIXED_DT) {
            contacts++;
            if (central[id] || central[other]) centralContacts++;
          }
        }
      }
    }
  }
  previousContacts = current;
}

for (let frame = 1; frame <= stepAt(duration); frame++) {
  sim.step();
  const green = sim.signal!.pedestrian === 'green', s = a.current;
  marked.fill(0); central.fill(0);
  for (let id = 0; id < count; id++) {
    const x = s.x[id], z = s.z[id], radius = a.radius[id] + 0.015;
    const road = urban.occupiesCrossing(x, z, radius);
    if (!green && road && !previousRoad[id] && previousLife[id] === a.generation[id]
      && urban.isSidewalk(a.next.x[id], a.next.z[id], radius)) closedEntries++;
    previousRoad[id] = Number(road); previousLife[id] = a.generation[id];
    if (!green || !road || a.portalStage[id] || (controlled && landed[id])) { lastRoute[id] = 0; continue; }
    marked[id] = 1; roadFrames++;
    const route = flow['active'][id];
    if (!route || sim['crossings']!.clearing[id] || sim.activities?.stationary[id]) { lastRoute[id] = 0; continue; }
    const c = flow['crossings'][Math.abs(route) - 1], t = flow['selected'][id], sign = Math.sign(route);
    const detour = !!c.detours?.['routes'][id], published = sim['crossingPassages']?.['write'];
    if (published?.route[id] && Number.isFinite(published.aimX[id])) {
      if (detour) guidedOnDetour++; else guidedOnOrdinaryTrack++;
    }
    const dx = x - c.from.x, dz = z - c.from.z;
    const along = dx * c.ux + dz * c.uz, progress = (along - t.start) / (t.end - t.start);
    const side = dx * c.uz - dz * c.ux;
    const outside = Math.abs(side) + radius > c.width / 2 || along < radius || along > c.length - radius;
    if (detour) {
      const stopped = s.vx[id] ** 2 + s.vz[id] ** 2 < 0.2 ** 2;
      roadDetour.frames++; roadDetour.stopped += Number(stopped);
      if (outside) { outsideDetour.frames++; outsideDetour.stopped += Number(stopped); }
    }
    if (outside) { outsideFrames++; lastRoute[id] = 0; continue; }
    if (progress < 0.25 || progress > 0.75) { lastRoute[id] = 0; continue; }
    central[id] = 1;
    if (controlled && !passedMiddle[id] && (progress - 0.5) * sign >= 0) {
      midOffsets.push(side); passedMiddle[id] = 1;
    }
    const b = detour ? buckets.detour : buckets.normal;
    const forward = sign * (s.vx[id] * c.ux + s.vz[id] * c.uz);
    const lateral = sign * (s.vx[id] * c.uz - s.vz[id] * c.ux);
    b.frames++; if (forward < 0.2) b.slow++;
    b.sideTravel += Math.abs(lateral) * FIXED_DT;
    if (lastRoute[id] !== route) lastSide[id] = 0;
    lastRoute[id] = route;
    if (Math.abs(lateral) >= 0.20) {
      if (lastSide[id] === -Math.sign(lateral) && frame - lastStep[id] <= stepAt(1)) b.reversals++;
      lastSide[id] = Math.sign(lateral); lastStep[id] = frame;
    }
  }
  if (green) countContacts();
  for (const p of cohort) {
    if (p.landed || a.generation[p.id] !== p.life) continue;
    const x = s.x[p.id], z = s.z[p.id], radius = a.radius[p.id] + 0.015;
    if (green && !p.entered && previousRoad[p.id] && urban.occupiesCrossing(x, z, 0)) p.entered = true;
    if (p.entered && !previousRoad[p.id] && banks[p.bank].contains(x, z, radius)) {
      p.landed = true; landed[p.id] = 1;
    }
  }
}

function summarize(b: ReturnType<typeof fresh>) {
  return { personSeconds: round(b.frames * FIXED_DT), slowPersonSeconds: round(b.slow * FIXED_DT),
    slowPercent: b.frames ? round(100 * b.slow / b.frames) : null,
    lateralMeters: round(b.sideTravel), reversals: b.reversals };
}
function arrivals(group: typeof cohort) {
  return { people: group.length, entered: group.filter(p => p.entered).length, landed: group.filter(p => p.landed).length };
}
function absoluteStops(samples: typeof roadDetour) {
  return { personSeconds: round(samples.frames * FIXED_DT), stoppedPersonSeconds: round(samples.stopped * FIXED_DT),
    stoppedPercent: samples.frames ? round(100 * samples.stopped / samples.frames) : null };
}
midOffsets.sort((x, y) => x - y);
const byRoute = [...new Set(cohort.map(p => p.route))].sort((x, y) => x - y)
  .map(route => ({ route, ...arrivals(cohort.filter(p => p.route === route)) }));
const { normal, detour } = buckets;
console.log(JSON.stringify({ scene, seed, count, mode, warmup, observationSeconds: duration, modelSha256, branchSha256,
  roadPersonSeconds: round(roadFrames * FIXED_DT), outsideAssignedStripePersonSeconds: round(outsideFrames * FIXED_DT),
  contacts, contactsPer100RoadPersonSeconds: round(100 * contacts / (roadFrames * FIXED_DT)),
  overlappingPairSeconds: round(overlappingPairFrames * FIXED_DT), closedEntries,
  centralContacts, centralOverlappingPairSeconds: round(centralOverlapFrames * FIXED_DT),
  detourOnCarriageway: absoluteStops(roadDetour), detourOutsideStripe: absoluteStops(outsideDetour),
  activePassagePersonSeconds: { normal: round(guidedOnOrdinaryTrack * FIXED_DT), detour: round(guidedOnDetour * FIXED_DT) },
  center: summarize({ frames: normal.frames + detour.frames, slow: normal.slow + detour.slow,
    reversals: normal.reversals + detour.reversals, sideTravel: normal.sideTravel + detour.sideTravel }),
  normal: summarize(normal), detour: summarize(detour), cohort: arrivals(cohort), byRoute,
  midlineWidthP90MinusP10: midOffsets.length ? round(midOffsets[Math.floor(midOffsets.length * 0.9)]
    - midOffsets[Math.floor(midOffsets.length * 0.1)]) : null,
}));
