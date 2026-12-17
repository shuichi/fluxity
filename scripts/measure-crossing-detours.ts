// Compare the same Shibuya population with and without the green-phase road detour surface.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { shibuya } from '../src/scenarios/shibuya';
import { Simulation } from '../src/simulation/Simulation';
import { DEFAULT_CONFIG, FIXED_DT, MAX_AGENTS } from '../src/types';

const { values } = parseArgs({ options: {
  count: { type: 'string', default: '1000' }, seed: { type: 'string', default: '42' },
  seconds: { type: 'string', default: '205' },
} });
const count = Number(values.count), seed = Number(values.seed), seconds = Number(values.seconds);
assert.ok(Number.isSafeInteger(count) && count > 0 && count <= MAX_AGENTS);
assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff);
assert.ok(Number.isSafeInteger(seconds) && seconds > 0);

const layout = shibuya.scramble!;
const marks = layout.crosswalks.map(({ from, to, width }) => {
  const dx = to.x - from.x, dz = to.z - from.z, length = Math.hypot(dx, dz);
  return { from, ux: dx / length, uz: dz / length, length, halfWidth: width / 2 };
});
const names = ['west', 'south', 'east', 'north', 'diagonal'];
assert.equal(marks.length, names.length);

// A person crossing a neighboring painted marking is still on a marked surface.
function outsidePaint(x: number, z: number): number {
  let distance = Infinity;
  for (const { from, ux, uz, length, halfWidth } of marks) {
    const dx = x - from.x, dz = z - from.z;
    const along = dx * ux + dz * uz, across = Math.abs(dx * uz - dz * ux) - halfWidth;
    const beyond = Math.max(0, -along, along - length);
    distance = Math.min(distance, beyond ? Math.hypot(beyond, Math.max(0, across)) : across);
  }
  return distance;
}

function measure(detours: boolean) {
  const scene = detours ? shibuya : { ...shibuya, scramble: { ...layout, detourSurface: undefined } };
  const sim = new Simulation({ ...DEFAULT_CONFIG, count, seed }, undefined, scene);
  const a = sim.agents, urban = sim.navigation.urban!, flow = sim['crosswalkFlow']!;
  const hash = createHash('sha256');
  for (const field of [a.current.x, a.current.z, a.current.vx, a.current.vz, a.targetId, a.targetX, a.targetZ,
    a.preferredSpeed]) hash.update(field);
  const generation = a.generation.slice(), sidewalk = new Uint8Array(count);
  const episodes = new Int32Array(count), lastRoute = new Int16Array(count), consecutive = new Int32Array(count);
  const entered = new Int32Array(count);
  const observations = marks.map(() => ({
    trips: new Set<number>(), planned: new Set<number>(), sustained: new Set<number>(), early: 0, maximumOutside: 0,
  }));
  let nextEpisode = 0, closedEntries = 0, vehicleGreenWithPedestrianSteps = 0;
  for (let step = 0; step <= seconds / FIXED_DT; step++) {
    if (step > 0) sim.step();
    const signal = sim.signal!;
    if (signal.crossing && (signal.eastWest === 'green' || signal.northSouth === 'green')) vehicleGreenWithPedestrianSteps++;
    for (let id = 0; id < count; id++) {
      const x = a.current.x[id], z = a.current.z[id], radius = a.radius[id] + 0.015;
      if (a.generation[id] !== generation[id] || sim.isInPassage(id)) {
        generation[id] = a.generation[id]; sidewalk[id] = lastRoute[id] = consecutive[id] = 0;
        continue;
      }
      const onSidewalk = urban.isSidewalk(x, z, radius);
      const onRoad = !onSidewalk && urban.occupiesCrossing(x, z, radius);
      if (step && sidewalk[id] && onRoad && signal.pedestrian !== 'green') closedEntries++;
      sidewalk[id] = Number(onSidewalk);
      const route = onRoad ? flow.activeCrossing(id) : 0;
      if (route !== lastRoute[id]) {
        lastRoute[id] = route; consecutive[id] = 0;
        if (route) { episodes[id] = ++nextEpisode; entered[id] = step; }
      }
      if (!route) continue;
      const index = Math.abs(route) - 1;
      if (signal.pedestrian !== 'green') {
        consecutive[id] = 0; continue;
      }
      const trip = episodes[id], outside = outsidePaint(x, z);
      const observation = observations[index];
      observation.trips.add(trip);
      if (flow.usingRoadDetour(id)) observation.planned.add(trip);
      observation.maximumOutside = Math.max(observation.maximumOutside, outside);
      consecutive[id] = outside > 0.5 ? consecutive[id] + 1 : 0;
      if (consecutive[id] === 30 && !observation.sustained.has(trip)) {
        observation.sustained.add(trip);
        // The entire one-second excursion must fit in the first five seconds on this road leg.
        if ((step - entered[id]) * FIXED_DT < 5) observation.early++;
      }
    }
  }
  const crossings = observations.map(({ trips, planned, sustained, early, maximumOutside }, i) => ({
    crossing: names[i], crossingTrips: trips.size, planned: planned.size, sustained: sustained.size,
    sustainedInFirstFiveSeconds: early, plannedAndSustained: [...sustained].filter(id => planned.has(id)).length,
    maxOutsideMeters: Number(maximumOutside.toFixed(3)),
  }));
  return { initialSha256: hash.digest('hex'), crossings, closedEntries, vehicleGreenWithPedestrianSteps };
}

const withoutDetours = measure(false), withDetours = measure(true);
assert.equal(withoutDetours.initialSha256, withDetours.initialSha256);
console.log(JSON.stringify({ count, seed, seconds, withoutDetours, withDetours }, null, 2));
