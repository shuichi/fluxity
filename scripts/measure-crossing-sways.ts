// node --import tsx scripts/measure-crossing-sways.ts --scene=shibuya --count=1000 --seed=42
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Simulation } from '../src/simulation/Simulation';
import { DEFAULT_CONFIG, FIXED_DT, SNAPSHOT_STRIDE, VEHICLE_SNAPSHOT_STRIDE } from '../src/types';
import { crossingScene } from './crossing-coordination-scene';

const { values } = parseArgs({ options: {
  scene: { type: 'string', default: 'shibuya' }, seed: { type: 'string', default: '42' },
  count: { type: 'string', default: '1000' }, marking: { type: 'string', default: 'assigned' },
} });
const controlled = values.scene === 'opposing', seed = Number(values.seed);
const count = controlled ? 60 : Number(values.count);
const occupied = values.marking === 'occupied';
if (!occupied && values.marking !== 'assigned') throw Error('Invalid marking scope');
if ((!controlled && values.scene !== 'shibuya') || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff
  || (!controlled && ![1000, 2000, 3000, 4000, 5000].includes(count))) throw Error('Invalid scene, seed or count');

const sim = controlled ? crossingScene(false, seed) : new Simulation({
  ...DEFAULT_CONFIG, count, seed, signalMode: 'allRed', crossingCoordination: 'individual',
});
const warmup = controlled ? 0 : 15, seconds = controlled ? 24 : 75;
while (sim.stepCount < Math.round(warmup / FIXED_DT)) sim.step();
const snapshot = new Float32Array(count * SNAPSHOT_STRIDE), cars = new Float32Array(sim.vehicleCapacity * VEHICLE_SNAPSHOT_STRIDE);
sim.writeSnapshot(snapshot); sim.writeVehicleSnapshot(cars);
const initial = createHash('sha256').update(Buffer.from(snapshot.buffer)).update(Buffer.from(cars.buffer)).digest('hex');
sim.updateSettings({ crossingCoordination: 'trail', signalMode: controlled ? 'pedestrian' : 'auto' });

const flow = sim['crosswalkFlow']!, people = sim.agents, urban = sim.navigation.urban!;
const half = Math.round(3 / FIXED_DT), full = 2 * half, slots = full + 1;
const crossings = flow['crossings'];
const histories = count * (occupied ? crossings.length : 1);
const along = new Float64Array(histories * slots), side = new Float64Array(histories * slots);
const previousRoute = new Int16Array(histories), lives = new Uint32Array(histories);
const lastFrame = new Int32Array(histories).fill(-1), since = new Int32Array(histories);
const lastDetour = new Int32Array(histories), lastOffAssignment = new Int32Array(histories);
function bucket() {
  return { eligiblePeople: new Set<number>(), swayingPeople: new Set<number>(), largerSwayingPeople: new Set<number>(),
    anySwayingPeople: new Set<number>(), eligibleWindows: 0, swayingWindows: 0, largerSwayingWindows: 0 };
}
type Bucket = ReturnType<typeof bucket>;
function score(b: Bucket, key: number, sways: boolean, larger: boolean) {
  b.eligiblePeople.add(key); b.eligibleWindows++;
  if (!sways) return;
  b.anySwayingPeople.add(key);
  if (larger) { b.largerSwayingPeople.add(key); b.largerSwayingWindows++; }
  else { b.swayingPeople.add(key); b.swayingWindows++; }
}
function summary(b: Bucket) {
  return { eligiblePeople: b.eligiblePeople.size, swayingPeople: b.swayingPeople.size,
    largerSwayingPeople: b.largerSwayingPeople.size, anySwayingPeople: b.anySwayingPeople.size,
    eligibleWindows: b.eligibleWindows, swayingWindows: b.swayingWindows, largerSwayingWindows: b.largerSwayingWindows };
}
const all = bucket(), ordinary = bucket(), detouring = bucket(), offAssignment = bucket();
const byMarking = sim.scenario.scramble!.crosswalks.map(() => bucket());
const twoSeconds = Math.round(2 / FIXED_DT), shiftEligible = new Set<number>(), shifted = new Set<number>();
const sustainedSlants = new Set<number>(), movedTowardLanding = new Set<number>();
// A dense sliding window can count one person's arc many times. Count people once, and
// repeat on a one-second sampling grid with two origins half a second apart.
const wholeSecond = Math.round(1 / FIXED_DT), phaseZero = bucket(), phaseHalf = bucket();
for (let frame = 1; frame <= Math.round(seconds / FIXED_DT); frame++) {
  sim.step();
  const green = sim.signal!.pedestrian === 'green', s = people.current;
  for (let id = 0; id < count; id++) {
    if (!green || sim['crossings']!.clearing[id] || people.portalStage[id]) continue;
    const route = flow['active'][id];
    if (!occupied && !route) continue;
    const assigned = Math.abs(route) - 1;
    const detour = crossings[assigned]?.detours?.['routes'][id];
    const key = people.generation[id] * count + id;
    const first = occupied ? 0 : assigned, last = occupied ? crossings.length - 1 : assigned;
    let onRoad: boolean | undefined;
    for (let index = first; index <= last; index++) {
      const crossing = crossings[index], radius = people.radius[id];
      const dx = s.x[id] - crossing.from.x, dz = s.z[id] - crossing.from.z;
      const longitudinal = dx * crossing.ux + dz * crossing.uz, lateral = dx * crossing.uz - dz * crossing.ux;
      // A displaced exit can take the walker off the paint. Compare with their
      // position when that landing was chosen, along the assigned marking's axis.
      if (index === assigned && detour?.landing && !detour.returning) {
        const offset = detour.via - detour.across;
        if (Math.abs(offset) > 1e-4 && (lateral - detour.across) * Math.sign(offset) >= 2) movedTowardLanding.add(key);
      }
      if (longitudinal < radius || longitudinal > crossing.length - radius
        || Math.abs(lateral) + radius > crossing.width / 2) continue;
      const track = flow['selected'][id];
      const progress = occupied ? longitudinal / crossing.length : (longitudinal - track.start) / (track.end - track.start);
      if (progress <= 0.12 || progress >= 0.88 || !(onRoad ??= urban.occupiesCrossing(s.x[id], s.z[id], radius + 0.015))) continue;
      // Keep each physical marking's history, including both axes where two markings overlap.
      const h = occupied ? index * count + id : id, axis = occupied ? index + 1 : route;
      if (lastFrame[h] !== frame - 1 || axis !== previousRoute[h] || lives[h] !== people.generation[id]) {
        since[h] = frame; previousRoute[h] = axis; lives[h] = people.generation[id];
        lastDetour[h] = lastOffAssignment[h] = -slots;
      }
      lastFrame[h] = frame;
      if (detour) lastDetour[h] = frame;
      if (index !== assigned) lastOffAssignment[h] = frame;
      const base = h * slots, end = base + frame % slots;
      along[end] = longitudinal; side[end] = lateral;
      if (frame - since[h] >= twoSeconds) {
        const start = base + (frame - twoSeconds) % slots;
        const forward = longitudinal - along[start];
        if ((occupied ? Math.abs(forward) : Math.sign(route) * forward) >= 0.5) {
          shiftEligible.add(key);
          if (Math.abs(lateral - side[start]) >= 1) shifted.add(key);
        }
      }
      if (frame - since[h] < full) continue;
      const start = base + (frame - full) % slots, middle = base + (frame - half) % slots;
      const before = along[middle] - along[start], after = longitudinal - along[middle];
      const sign = occupied ? Math.sign(before) : Math.sign(route);
      if (sign * before < 0.8 || sign * after < 0.8) continue;
      const firstSide = side[middle] - side[start], secondSide = lateral - side[middle];
      const shorterShift = Math.min(Math.abs(firstSide), Math.abs(secondSide));
      if (firstSide * secondSide > 0 && shorterShift >= 0.4 && Math.abs(lateral - side[start]) >= 2) {
        sustainedSlants.add(key);
      }
      const sways = firstSide * secondSide < 0 && shorterShift >= 1
        && Math.abs(lateral - side[start]) <= 0.5;
      const larger = Math.max(Math.abs(firstSide), Math.abs(secondSide)) > 2.2;
      score(all, key, sways, larger);
      score(lastDetour[h] >= frame - full ? detouring : ordinary, key, sways, larger);
      if (occupied && lastOffAssignment[h] >= frame - full) score(offAssignment, key, sways, larger);
      score(byMarking[crossing.markIndex], key, sways, larger);
      const phase = (frame - full) % wholeSecond;
      if (phase === 0) score(phaseZero, key, sways, larger);
      if (phase === wholeSecond / 2) score(phaseHalf, key, sways, larger);
    }
  }
}
const sources = createHash('sha256'), dir = new URL('../src/simulation/', import.meta.url);
for (const file of readdirSync(dir).filter(file => file.endsWith('.ts')).sort()) {
  sources.update(file + '\0'); sources.update(readFileSync(new URL(file, dir)));
}
console.log(JSON.stringify({ scene: values.scene, marking: values.marking, count, seed, warmup, seconds, modelSha256: sources.digest('hex'),
  initialSnapshotSha256: initial, all: summary(all), ordinary: summary(ordinary), detouring: summary(detouring),
  twoSecondShift: { eligiblePeople: shiftEligible.size, shiftedAtLeastOneMeter: shifted.size },
  sixSecondSlant: { eligiblePeople: all.eligiblePeople.size, shiftedAtLeastTwoMeters: sustainedSlants.size },
  shiftedTwoMetersTowardChosenLanding: movedTowardLanding.size,
  ...(occupied ? { offAssignment: summary(offAssignment) } : {}),
  byMarking: byMarking.map((b, i) => ({ marking: i + 1, ...summary(b) })),
  oneSecondSampling: { startAtZero: summary(phaseZero), startAtHalfSecond: summary(phaseHalf) } }));
