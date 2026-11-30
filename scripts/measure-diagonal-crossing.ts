// Compare the same Shibuya population with and without the diagonal's central detour.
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
const diagonal = marks.findIndex(m => m.extra > 0);
assert.ok(diagonal >= 0);
const mark = marks[diagonal];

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

function measure(enabled: boolean) {
  const scene = enabled ? shibuya : { ...shibuya, scramble: { ...layout,
    crosswalks: layout.crosswalks.map(m => ({ ...m, centralDetourWidth: undefined })) } };
  const sim = new Simulation({ ...DEFAULT_CONFIG, count, seed }, undefined, scene);
  const a = sim.agents, urban = sim.navigation.urban!, flow = sim['crosswalkFlow']!;
  const hash = createHash('sha256');
  for (const field of [a.current.x, a.current.z, a.current.vx, a.current.vz, a.targetId, a.targetX, a.targetZ,
    a.preferredSpeed]) hash.update(field);
  const generation = a.generation.slice(), sidewalk = new Uint8Array(count);
  const episodes = new Int32Array(count), consecutive = new Uint16Array(count);
  const central = new Set<number>(), planned = new Set<number>(), sustained = new Set<number>();
  let nextEpisode = 0, closedEntries = 0, vehicleGreenWithPedestrianSteps = 0, maximumOutside = 0;
  for (let step = 0; step <= seconds / FIXED_DT; step++) {
    if (step > 0) sim.step();
    const signal = sim.signal!;
    if (signal.crossing && (signal.eastWest === 'green' || signal.northSouth === 'green')) vehicleGreenWithPedestrianSteps++;
    for (let id = 0; id < count; id++) {
      const x = a.current.x[id], z = a.current.z[id], radius = a.radius[id] + 0.015;
      if (a.generation[id] !== generation[id] || sim.isInPassage(id)) {
        generation[id] = a.generation[id]; sidewalk[id] = episodes[id] = consecutive[id] = 0;
        continue;
      }
      const onSidewalk = urban.isSidewalk(x, z, radius);
      const onRoad = !onSidewalk && urban.occupiesCrossing(x, z, radius);
      if (step && sidewalk[id] && onRoad && signal.pedestrian !== 'green') closedEntries++;
      sidewalk[id] = Number(onSidewalk);
      if (!onRoad) { episodes[id] = consecutive[id] = 0; continue; }
      const diagonalTrack = Math.abs(flow.activeCrossing(id)) === diagonal + 1;
      if (!episodes[id] && diagonalTrack) episodes[id] = ++nextEpisode;
      const dx = x - mark.from.x, dz = z - mark.from.z, along = dx * mark.ux + dz * mark.uz;
      if (!diagonalTrack || signal.pedestrian !== 'green' || along < 0.2 * mark.length || along > 0.8 * mark.length ||
        Math.abs(dx * mark.uz - dz * mark.ux) > mark.halfWidth + mark.extra + 0.1) {
        consecutive[id] = 0; continue;
      }
      const trip = episodes[id], outside = outsidePaint(x, z);
      central.add(trip);
      if (flow.usingCentralDetour(id)) planned.add(trip);
      maximumOutside = Math.max(maximumOutside, outside);
      consecutive[id] = outside > 0.5 ? consecutive[id] + 1 : 0;
      if (consecutive[id] >= 30) sustained.add(trip);
    }
  }
  return { initialSha256: hash.digest('hex'), diagonalTrips: central.size, planned: planned.size,
    sustained: sustained.size, plannedAndSustained: [...sustained].filter(id => planned.has(id)).length,
    maxOutsideMeters: Number(maximumOutside.toFixed(3)), closedEntries, vehicleGreenWithPedestrianSteps };
}

const before = measure(false), after = measure(true);
assert.equal(before.initialSha256, after.initialSha256);
console.log(JSON.stringify({ count, seed, seconds, before, after }, null, 2));
