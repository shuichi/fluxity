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
  rain: { type: 'boolean', default: false },
} });
const scene = values.scene, mode = values.mode, seed = Number(values.seed);
if (scene !== 'shibuya' && scene !== 'opposing' && scene !== 'one-way') throw Error('Invalid scene');
if (mode !== 'individual' && mode !== 'anticipate' && mode !== 'follow' && mode !== 'trail') throw Error('Invalid mode');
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
sim.updateSettings({ rain: values.rain });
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
let closePassFrames = 0;
let centralContacts = 0, centralOverlapFrames = 0;
let guidedOnDetour = 0, guidedOnOrdinaryTrack = 0;
const trailFollowers = new Set<number>();
let trailDetourFrames = 0, trailOrdinaryFrames = 0, longestChainPeople = 0;
let previousContacts = new Set<number>();

const stripeMask = new Uint8Array(count), detouring = new Uint8Array(count);
const stripeTotals = { personFrames: 0, contactStarts: 0, overlapFrames: 0, nearFrames: 0, contactsWithDetour: 0 };
const marks = sim.scenario.scramble!.crosswalks.map((c, index) => {
  const dx = c.to.x - c.from.x, dz = c.to.z - c.from.z, length = Math.hypot(dx, dz);
  return { marking: index + 1, from: c.from, ux: dx / length, uz: dz / length, length, halfWidth: c.width / 2,
    personFrames: 0, contactStarts: 0, overlapFrames: 0, nearFrames: 0, contactsWithDetour: 0 };
});
const detourAt = (id: number) => {
  const route = flow['active'][id];
  return !!route && !!flow['crossings'][Math.abs(route) - 1].detours?.['routes'][id];
};
function observeStripe(id: number, x: number, z: number, radius: number) {
  let mask = 0;
  for (const mark of marks) {
    const dx = x - mark.from.x, dz = z - mark.from.z;
    const along = dx * mark.ux + dz * mark.uz, lateral = dx * mark.uz - dz * mark.ux;
    if (along >= radius && along <= mark.length - radius && Math.abs(lateral) + radius <= mark.halfWidth) {
      mask |= 1 << (mark.marking - 1); mark.personFrames++;
    }
  }
  stripeMask[id] = mask;
  if (mask) { stripeTotals.personFrames++; detouring[id] = Number(detourAt(id)); }
}
type ContactWalk = {
  id: number; other: number; life: number; marking: number; detour: boolean; frame: number;
  x: number; z: number; walked: number; maxLateral: number;
};
type WalkSample = { detour: boolean; lateral: number; excess: number };
function walkStudy() {
  return { pending: new Map<number, ContactWalk>(), completed: [] as WalkSample[], started: 0 };
}
const impacts = walkStudy(), closeApproaches = walkStudy();
const widest = new Map<number, ContactWalk>();
const mostExcess = new Map<number, ContactWalk & { excess: number }>();
let contactsWhileFollowing = 0;

function startWalk(study: ReturnType<typeof walkStudy>, id: number, other: number, marking: number, frame: number) {
  if (study.pending.has(id)) return;
  study.started++;
  study.pending.set(id, { id, other, life: a.generation[id], marking, detour: !!detouring[id], frame,
    x: a.current.x[id], z: a.current.z[id], walked: 0, maxLateral: 0 });
}

// Follow the same person for exactly two seconds, including their movement outside the marking.
// One active window per walker avoids repeatedly counting the same subsequent trajectory.
function advanceWalks(study: ReturnType<typeof walkStudy>, frame: number, green: boolean) {
  const { pending, completed } = study;
  for (const [id, w] of pending) {
    if (!green || a.generation[id] !== w.life || a.portalStage[id]) { pending.delete(id); continue; }
    const { x, z } = a.current, dx = x[id] - w.x, dz = z[id] - w.z, mark = marks[w.marking - 1];
    w.walked += Math.hypot(x[id] - a.next.x[id], z[id] - a.next.z[id]);
    w.maxLateral = Math.max(w.maxLateral, Math.abs(dx * mark.uz - dz * mark.ux));
    if (frame - w.frame === stepAt(2)) {
      const excess = Math.max(0, w.walked - Math.hypot(dx, dz));
      completed.push({ detour: w.detour, lateral: w.maxLateral, excess });
      if (study === impacts) {
        if (excess > (mostExcess.get(w.marking)?.excess ?? -1)) mostExcess.set(w.marking, { ...w, excess });
        if (w.maxLateral > (widest.get(w.marking)?.maxLateral ?? -1)) widest.set(w.marking, w);
      }
      pending.delete(id);
    }
  }
}

// Count a new impact once per pair: their body discs touch while closing at >=0.10 m/s.
// Keep the episode open until 5cm of clearance; include pairs with either walker on the road.
function countContacts(frame: number) {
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
          const common = stripeMask[id] & stripeMask[other];
          // Two moving walkers on the road, passing rather than queuing or walking together.
          const { vx, vz } = a.current;
          if (marked[other] && d2 >= rad * rad && vx[id] * vx[other] + vz[id] * vz[other] < 0
            && Math.hypot(vx[id], vz[id]) >= 0.5 && Math.hypot(vx[other], vz[other]) >= 0.5) closePassFrames++;
          // When markings intersect, give this pair a single reproducible measurement axis.
          const mark = common ? marks[31 - Math.clz32(common & -common)] : undefined;
          const before = Math.hypot(old.x[id] - old.x[other], old.z[id] - old.z[other]);
          const approaching = before - Math.sqrt(d2) >= 0.10 * FIXED_DT;
          if (mark) {
            stripeTotals.nearFrames++; mark.nearFrames++;
            if (before > rad + 0.05 && approaching) {
              startWalk(closeApproaches, id, other, mark.marking, frame);
              startWalk(closeApproaches, other, id, mark.marking, frame);
            }
          }
          if (d2 < rad * rad) {
            if (mark) { stripeTotals.overlapFrames++; mark.overlapFrames++; }
            overlappingPairFrames++;
            if (central[id] || central[other]) centralOverlapFrames++;
          }
          if (previousContacts.has(key)) { current.add(key); continue; }
          if (d2 > rad * rad) continue;
          current.add(key);
          if (before >= rad && approaching) {
            contacts++;
            if (mark) {
              stripeTotals.contactStarts++; mark.contactStarts++;
              const leaders = sim['crossingPassages']?.['trails']?.leader;
              if (leaders && (leaders[id] >= 0 || leaders[other] >= 0)) contactsWhileFollowing++;
              if (detouring[id] || detouring[other]) { stripeTotals.contactsWithDetour++; mark.contactsWithDetour++; }
              startWalk(impacts, id, other, mark.marking, frame); startWalk(impacts, other, id, mark.marking, frame);
            }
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
  marked.fill(0); central.fill(0); stripeMask.fill(0);
  advanceWalks(impacts, frame, green); advanceWalks(closeApproaches, frame, green);
  for (let id = 0; id < count; id++) {
    const x = s.x[id], z = s.z[id], radius = a.radius[id] + 0.015;
    const road = urban.occupiesCrossing(x, z, radius);
    if (!green && road && !previousRoad[id] && previousLife[id] === a.generation[id]
      && urban.isSidewalk(a.next.x[id], a.next.z[id], radius)) closedEntries++;
    previousRoad[id] = Number(road); previousLife[id] = a.generation[id];
    if (!green || !road || a.portalStage[id] || (controlled && landed[id])) { lastRoute[id] = 0; continue; }
    marked[id] = 1; roadFrames++;
    observeStripe(id, x, z, radius);
    const leaders = sim['crossingPassages']?.['trails']?.leader;
    if (leaders && leaders[id] >= 0) {
      trailFollowers.add(a.generation[id] * count + id);
      if (detourAt(id)) trailDetourFrames++; else trailOrdinaryFrames++;
      if (controlled) {
        let people = 1;
        for (let j = leaders[id]; j >= 0; j = leaders[j]) {
          if (++people > count) throw Error('Cyclic trail following');
        }
        longestChainPeople = Math.max(longestChainPeople, people);
      }
    }
    const route = flow['active'][id];
    if (!route || sim['crossings']!.clearing[id] || sim.activities?.stationary[id]) { lastRoute[id] = 0; continue; }
    const c = flow['crossings'][Math.abs(route) - 1], t = flow['selected'][id], sign = Math.sign(route);
    const detour = detourAt(id), published = sim['crossingPassages']?.['write'];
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
  if (green) countContacts(frame); else previousContacts.clear();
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
function stripeContacts(t: typeof stripeTotals) {
  return { personSeconds: round(t.personFrames * FIXED_DT), contacts: t.contactStarts,
    contactsPer100PersonSeconds: t.personFrames ? round(100 * t.contactStarts / (t.personFrames * FIXED_DT)) : null,
    includesDetour: t.contactsWithDetour, overlappingPairSeconds: round(t.overlapFrames * FIXED_DT),
    withinFiveCentimetersPairSeconds: round(t.nearFrames * FIXED_DT) };
}
function distribution(values: number[]) {
  if (!values.length) return { mean: null, p90: null };
  values.sort((x, y) => x - y);
  return { mean: round(values.reduce((total, x) => total + x, 0) / values.length),
    p90: round(values[Math.ceil(values.length * 0.9) - 1]) };
}
function postContact(walks: WalkSample[]) {
  return { windows: walks.length, maxLateralMeters: distribution(walks.map(w => w.lateral)),
    lengthMinusChordMeters: distribution(walks.map(w => w.excess)), atLeastOneMeter: walks.filter(w => w.lateral >= 1).length,
    atLeastHalfMeterExcess: walks.filter(w => w.excess >= 0.5).length };
}
midOffsets.sort((x, y) => x - y);
const byRoute = [...new Set(cohort.map(p => p.route))].sort((x, y) => x - y)
  .map(route => ({ route, ...arrivals(cohort.filter(p => p.route === route)) }));
const { normal, detour } = buckets;
console.log(JSON.stringify({ scene, seed, count, mode, rain: values.rain, warmup, observationSeconds: duration, modelSha256, branchSha256,
  roadPersonSeconds: round(roadFrames * FIXED_DT), outsideAssignedStripePersonSeconds: round(outsideFrames * FIXED_DT),
  contacts, contactsPer100RoadPersonSeconds: round(100 * contacts / (roadFrames * FIXED_DT)),
  overlappingPairSeconds: round(overlappingPairFrames * FIXED_DT), closePassPairSeconds: round(closePassFrames * FIXED_DT), closedEntries,
  trailGuidance: { uniquePeople: trailFollowers.size, ordinaryPersonSeconds: round(trailOrdinaryFrames * FIXED_DT),
    detourPersonSeconds: round(trailDetourFrames * FIXED_DT), longestChainPeople: controlled ? longestChainPeople : undefined },
  physicalStripe: { ...stripeContacts(stripeTotals), contactsWhileFollowing, byMarking: marks.map(mark => ({
    marking: mark.marking, ...stripeContacts(mark), widestCompletedWalk: widest.get(mark.marking) ?? null,
    longestExcessWalk: mostExcess.get(mark.marking) ?? null,
  })) },
  afterContact: { seconds: 2, startedWindows: impacts.started, incompleteWindows: impacts.started - impacts.completed.length,
    ...postContact(impacts.completed), ordinary: postContact(impacts.completed.filter(w => !w.detour)),
    detouring: postContact(impacts.completed.filter(w => w.detour)) },
  afterFiveCentimeters: { seconds: 2, startedWindows: closeApproaches.started, windows: closeApproaches.completed.length,
    lengthMinusChordMeters: distribution(closeApproaches.completed.map(w => w.excess)),
    atLeastHalfMeterExcess: closeApproaches.completed.filter(w => w.excess >= 0.5).length },
  centralContacts, centralOverlappingPairSeconds: round(centralOverlapFrames * FIXED_DT),
  detourOnCarriageway: absoluteStops(roadDetour), detourOutsideStripe: absoluteStops(outsideDetour),
  activePassagePersonSeconds: { normal: round(guidedOnOrdinaryTrack * FIXED_DT), detour: round(guidedOnDetour * FIXED_DT) },
  center: summarize({ frames: normal.frames + detour.frames, slow: normal.slow + detour.slow,
    reversals: normal.reversals + detour.reversals, sideTravel: normal.sideTravel + detour.sideTravel }),
  normal: summarize(normal), detour: summarize(detour), cohort: arrivals(cohort), byRoute,
  midlineWidthP90MinusP10: midOffsets.length ? round(midOffsets[Math.floor(midOffsets.length * 0.9)]
    - midOffsets[Math.floor(midOffsets.length * 0.1)]) : null,
}));
