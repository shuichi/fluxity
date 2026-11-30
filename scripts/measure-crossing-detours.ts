// Compare the same Shibuya population with detours on the diagonal alone and on all five crossings.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { shibuya } from '../src/scenarios/shibuya';
import { Simulation } from '../src/simulation/Simulation';
import { DEFAULT_CONFIG, FIXED_DT } from '../src/types';

const { values } = parseArgs({ options: {
  count: { type: 'string', default: '1000' }, seed: { type: 'string', default: '42' },
  seconds: { type: 'string', default: '205' },
} });
const count = Number(values.count), seed = Number(values.seed), seconds = Number(values.seconds);
assert.ok(Number.isSafeInteger(count) && count > 0 && count <= 20000);
assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff);
assert.ok(Number.isSafeInteger(seconds) && seconds > 0);

const layout = shibuya.scramble!;
const marks = layout.crosswalks.map(({ from, to, width, centralDetourWidth }) => {
  const dx = to.x - from.x, dz = to.z - from.z, length = Math.hypot(dx, dz);
  return { from, ux: dx / length, uz: dz / length, length, halfWidth: width / 2, extra: centralDetourWidth ?? 0 };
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

function measure(allCrossings: boolean) {
  const scene = allCrossings ? shibuya : { ...shibuya, scramble: { ...layout,
    crosswalks: layout.crosswalks.map((m, i) => names[i] === 'diagonal' ? m : { ...m, centralDetourWidth: undefined }) } };
  const sim = new Simulation({ ...DEFAULT_CONFIG, count, seed }, undefined, scene);
  const a = sim.agents, urban = sim.navigation.urban!, flow = sim['crosswalkFlow']!;
  const hash = createHash('sha256');
  for (const field of [a.current.x, a.current.z, a.current.vx, a.current.vz, a.targetId, a.targetX, a.targetZ,
    a.preferredSpeed]) hash.update(field);
  const generation = a.generation.slice(), sidewalk = new Uint8Array(count);
  const episodes = new Int32Array(count), lastRoute = new Int16Array(count), consecutive = new Int32Array(count);
  const observations = marks.map(() => ({
    central: new Set<number>(), planned: new Set<number>(), sustained: new Set<number>(), maximumOutside: 0,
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
        if (route) episodes[id] = ++nextEpisode;
      }
      if (!route) continue;
      const index = Math.abs(route) - 1, mark = marks[index];
      const dx = x - mark.from.x, dz = z - mark.from.z, along = dx * mark.ux + dz * mark.uz;
      if (signal.pedestrian !== 'green' || along < 0.2 * mark.length || along > 0.8 * mark.length ||
        Math.abs(dx * mark.uz - dz * mark.ux) > mark.halfWidth + mark.extra + 0.1) {
        consecutive[id] = 0; continue;
      }
      const trip = episodes[id], outside = outsidePaint(x, z);
      const observation = observations[index];
      observation.central.add(trip);
      if (flow.usingCentralDetour(id)) observation.planned.add(trip);
      observation.maximumOutside = Math.max(observation.maximumOutside, outside);
      consecutive[id] = outside > 0.5 ? consecutive[id] + 1 : 0;
      if (consecutive[id] >= 30) observation.sustained.add(trip);
    }
  }
  const crossings = observations.map(({ central, planned, sustained, maximumOutside }, i) => ({
    crossing: names[i], centralTrips: central.size, planned: planned.size, sustained: sustained.size,
    plannedAndSustained: [...sustained].filter(id => planned.has(id)).length,
    maxOutsideMeters: Number(maximumOutside.toFixed(3)),
  }));
  return { initialSha256: hash.digest('hex'), crossings, closedEntries, vehicleGreenWithPedestrianSteps };
}

const diagonalOnly = measure(false), allCrossings = measure(true);
assert.equal(diagonalOnly.initialSha256, allCrossings.initialSha256);
console.log(JSON.stringify({ count, seed, seconds, diagonalOnly, allCrossings }, null, 2));
