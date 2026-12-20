import { expect, it } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { AgentData } from '../simulation/AgentData';
import { CrossingPassages } from '../simulation/CrossingPassages';
import { DoorwayClearance } from '../simulation/DoorwayClearance';
import { Navigation } from '../simulation/Navigation';
import { SpatialGrid } from '../simulation/SpatialGrid';
import { Simulation } from '../simulation/Simulation';
import { DEFAULT_CONFIG, type CrossingCoordination } from '../types';
import { crossingScene } from '../../scripts/crossing-coordination-scene';

const nav = new Navigation(shibuya);
const mark = shibuya.scramble!.crosswalks[3];
const length = Math.hypot(mark.to.x - mark.from.x, mark.to.z - mark.from.z);
const ux = (mark.to.x - mark.from.x) / length, uz = (mark.to.z - mark.from.z) / length;

// A walker approaches a head-on encounter with a potential leader just to the left.
// Freeze positions to isolate the short-term direction supplied to local avoidance.
function encounter(mode: CrossingCoordination, leaderRoute: number, opposingRoute: number, order = [0, 1, 2, 3, 4, 5]) {
  const agents = new AgentData(6), grid = new SpatialGrid(shibuya.bounds, agents.count);
  const guides = new CrossingPassages(nav, grid, agents, 42);
  const routes = [4, leaderRoute, opposingRoute, opposingRoute, 4, 4];
  const along = [0, 2.7, 4.5, 5.4, -1.2, -1.2], across = [0, -1.15, 0, 0, -0.5, 0.5];
  for (let id = 0; id < agents.count; id++) {
    const sign = Math.sign(routes[id]);
    agents.current.x[id] = mark.from.x + (length / 2 + along[id]) * ux + across[id] * uz;
    agents.current.z[id] = mark.from.z + (length / 2 + along[id]) * uz - across[id] * ux;
    agents.preferredSpeed[id] = 1.35; agents.radius[id] = 0.25;
    const speed = id === 0 ? 0.65 : 1.35;
    agents.current.vx[id] = sign * ux * speed; agents.current.vz[id] = sign * uz * speed;
  }
  grid.rebuild(agents.current.x, agents.current.z, agents.count);
  const lateral: number[] = [];
  for (let step = 0; step < 24; step++) {
    guides.beginStep(step, mode);
    for (const id of order) {
      const sign = Math.sign(routes[id]), dir = { x: sign * ux, z: sign * uz };
      guides.guide(id, step, routes[id], dir, false, mode);
      if (id === 0) lateral.push(dir.x * uz - dir.z * ux);
    }
  }
  return lateral;
}

it('shares a forward walker’s passing space on the same signed crossing', () => {
  const alone = encounter('anticipate', 4, -4);
  expect(alone.at(-1)).toBeGreaterThan(0.1);
  const shared = encounter('follow', 4, -4);
  expect(shared.at(-1)).toBeLessThan(-0.1);
  expect(encounter('follow', 3, -4)).toEqual(alone);
  expect(encounter('follow', 4, -4, [5, 4, 3, 2, 1, 0])).toEqual(shared);
});

it('keeps the route bearing in one-way flow without a passing decision ahead', () => {
  expect(encounter('follow', 4, 4).every(v => Math.abs(v) < 1e-6)).toBe(true);
});

it('measures lateral speed across the occupied marking or the active road detour', () => {
  const a = new AgentData(1), grid = new SpatialGrid(shibuya.bounds, 3), passages = new CrossingPassages(nav, grid, a, 42);
  a.radius[0] = 0.25;
  a.current.x[0] = (mark.from.x + mark.to.x) / 2; a.current.z[0] = (mark.from.z + mark.to.z) / 2;
  grid.rebuild(a.current.x, a.current.z, 1); passages.beginStep(0, 'trail');
  const diagonal = { x: 0.8 * ux + 0.6 * uz, z: 0.8 * uz - 0.6 * ux };
  passages.guide(0, 0, 3, { ...diagonal }, false, 'trail');
  expect(passages.crossingBearing).toMatchObject({ x: ux, z: uz });
  passages.guide(0, 0, 3, { ...diagonal }, true, 'trail');
  expect(passages.crossingBearing).toEqual(diagonal);
  passages.guide(0, 0, 3, { ...diagonal }, false, 'follow');
  expect(passages.crossingBearing).toBeUndefined();
});

it.each(['follow', 'trail'] as const)('disables %s guidance during clearance or with avoidance off', mode => {
  for (const settings of [{ avoidanceStrength: 0 }, { signalMode: 'allRed' as const }]) {
    const reference = crossingScene(), shared = crossingScene();
    reference.updateSettings({ ...settings, crossingCoordination: 'individual' });
    shared.updateSettings({ ...settings, crossingCoordination: mode });
    if ('signalMode' in settings) expect(shared.signal!.pedestrian).toBe('flashingGreen');
    for (let step = 0; step < 90; step++) { reference.step(); shared.step(); }
    expect(shared.agents.current.x).toEqual(reference.agents.current.x);
    expect(shared.agents.current.z).toEqual(reference.agents.current.z);
  }
});

// Two successive walkers traverse the north marking. The front walker makes a
// small S-shaped pass and has already returned to the original track by step 100.
function trailWalk({ otherRoute = 4, reverse = false, obstruct = false, stall = false, edge = 0, reset = false,
  reverseOrder = false, alongShift = 0, seed = 42, generation = 0, followerOffset = 0 } = {}) {
  const a = new AgentData(3), grid = new SpatialGrid(shibuya.bounds, 3), passages = new CrossingPassages(nav, grid, a, seed);
  a.generation[0] = generation;
  const s = a.current;
  function place(id: number, along: number, side: number, speed: number) {
    s.x[id] = mark.from.x + (length / 2 + alongShift + along) * ux + (edge + side) * uz;
    s.z[id] = mark.from.z + (length / 2 + alongShift + along) * uz - (edge + side) * ux;
    s.vx[id] = speed * ux; s.vz[id] = speed * uz;
    a.radius[id] = 0.25; a.preferredSpeed[id] = 1.35;
  }
  const history: { leader: number; side: number; limit?: number }[] = [];
  for (let step = 0; step <= 100; step++) {
    const t = stall ? Math.min(90, step) : step;
    const along = -2.7 + t * 0.04, bend = stall ? 0 : 0.65 * Math.max(0, 1 - Math.abs(along + 0.5));
    const gap = stall ? Math.max(0.60, 1.25 - Math.max(0, step - 88) * 0.06) : 2.7;
    place(0, along - gap, followerOffset, 1.2); place(1, along, bend, reverse ? -1.2 : stall && step > 90 ? 0 : 1.2);
    place(2, along + (step === 100 && obstruct ? 0 : 6), 0, 0);
    if (reset && step === 100) { a.generation[1]++; passages.reset(1); }
    grid.rebuild(s.x, s.z, a.count); passages.beginStep(step, 'trail');
    for (const id of reverseOrder ? [1, 0] : [0, 1]) {
      const sign = id === 1 && reverse ? -1 : 1, dir = { x: sign * ux, z: sign * uz };
      const limit = passages.guide(id, step, id === 0 ? 4 : sign * otherRoute, dir, otherRoute !== 4, 'trail');
      if (id === 0) history.push({ leader: passages['trails']!.leader[id], side: dir.x * uz - dir.z * ux, limit });
    }
  }
  return history;
}

it('steers along a bend already walked after the leader has returned to the straight track', () => {
  const actual = trailWalk(), last = actual.at(-1)!;
  expect(last.leader).toBe(1);
  expect(last.side).toBeGreaterThan(0.3);
  expect(trailWalk({ reverseOrder: true })).toEqual(actual);
  expect(trailWalk({ otherRoute: 3 }).at(-1)).toEqual(last);
});

it('varies willingness to turn onto a trail by seed and life, then keeps a leader through a bend', () => {
  // At step 80 the nearest trail point is 45 cm to one side and the aim is another 60 cm ahead.
  const offset = { followerOffset: -0.45 };
  const willing = trailWalk(offset);
  expect(willing[80].leader).toBe(1);
  expect(trailWalk({ ...offset, reverseOrder: true })).toEqual(willing);
  for (const walker of [{ generation: 1 }, { seed: 47 }]) {
    expect(trailWalk({ ...offset, ...walker })[80].leader).toBe(-1);
    const aligned = trailWalk(walker);
    expect(aligned.slice(80).every(sample => sample.leader === 1)).toBe(true);
    expect(aligned.at(-1)!.side).toBeGreaterThan(0.3);
  }
});

it('can follow recorded footsteps where the route own landing is less than three metres ahead', () => {
  const shift = 7.9, along = length / 2 + shift - 1.4;
  const x = mark.from.x + along * ux, z = mark.from.z + along * uz;
  expect(nav.urban!.isSidewalk(x + 3 * ux, z + 3 * uz)).toBe(true);
  expect(nav.urban!.occupiesCrossing(x, z, 0.265)).toBe(true);
  expect(trailWalk({ alongShift: shift }).at(-1)!.leader).toBe(1);
});

it.each([{ reverse: true }, { obstruct: true }, { edge: 6 }, { reset: true }])(
  'releases a reversed, contacted, off-marking or replaced trail %o', setup => {
    expect(trailWalk(setup).at(-1)!.leader).toBe(-1);
  },
);

it('keeps the gap when an attached leader slows to a stop', () => {
  const run = trailWalk({ stall: true });
  expect(run[90].leader).toBe(1);
  expect(run.at(-1)).toMatchObject({ leader: 1, limit: 0 });
});

it.each([false, true])('gets both opposing groups across without carrying a walker backwards (rain=%s)', rain => {
  const sim = crossingScene(false, 42);
  sim.updateSettings({ crossingCoordination: 'trail', rain });
  const a = sim.agents, landed = new Set<number>();
  const peak = new Float64Array(a.count).fill(-Infinity);
  let worst = 0;
  for (let step = 0; step < 24 * 30 && landed.size < a.count; step++) {
    sim.step();
    for (let i = 0; i < a.count; i++) {
      if (landed.has(i)) continue;
      const x = a.current.x[i], z = a.current.z[i];
      const along = (x - mark.from.x) * ux + (z - mark.from.z) * uz;
      const progress = (i % 2 ? -1 : 1) * (along - length / 2);
      if (sim.navigation.urban!.isSidewalk(x, z, a.radius[i] + 0.015)) {
        if (peak[i] === -Infinity) continue; // Rear rows can start on the approach.
        expect(progress).toBeGreaterThan(0);
        landed.add(i);
      } else {
        peak[i] = Math.max(peak[i], progress);
        worst = Math.max(worst, peak[i] - progress);
      }
    }
  }
  expect(worst).toBeLessThan(0.5);
  expect(landed.size).toBe(a.count);
});

it('forms a chain of at least three moving walkers in the two-way crossing', () => {
  const sim = crossingScene();
  sim.updateSettings({ crossingCoordination: 'trail' });
  let longestRun = 0, consecutive = 0;
  for (let step = 0; step < 360; step++) {
    sim.step();
    const leaders = sim['crossingPassages']!['trails']!.leader;
    const chain = leaders.some((front, rear) => {
      if (front < 0) return false;
      const head = leaders[front];
      return head >= 0 && head !== rear && head !== front && front !== rear;
    });
    consecutive = chain ? consecutive + 1 : 0;
    longestRun = Math.max(longestRun, consecutive);
  }
  expect(longestRun).toBeGreaterThanOrEqual(15);
});

it.each(['individual', 'anticipate', 'follow', 'trail'] as const)(
  'reserves both steps across the curb in %s, including the person still on the sidewalk', crossingCoordination => {
    const sim = new Simulation({ ...DEFAULT_CONFIG, count: 2, crossingCoordination, signalMode: 'pedestrian', crowdPreset: 'none' }, {
      resolvedNextVelocity: true,
      compute(id, _agents, _grid, _direction, _settings, velocity) {
        const speed = id === 0 ? -1.2 : 1.2;
        velocity.x = speed * ux; velocity.z = speed * uz;
      },
    }, { ...shibuya, portals: undefined, vehicleLanes: undefined });
    const a = sim.agents;
    a.radius.fill(0.25); a.scale.fill(1);
    // The walker on the road goes first. Ignoring the other step would leave a 2 cm overlap.
    for (const id of [0, 1]) {
      const along = 7.61 - id * 0.56;
      a.current.x[id] = mark.from.x + along * ux;
      a.current.z[id] = mark.from.z + along * uz;
      expect(nav.urban!.occupiesCrossing(a.current.x[id], a.current.z[id], 0.265)).toBe(id === 0);
    }
    sim.step();
    const { x, z } = a.current, separation = Math.hypot(x[1] - x[0], z[1] - z[0]);
    expect(separation).toBeGreaterThanOrEqual(0.50);
    expect(separation).toBeLessThan(0.501);
  },
);

it('guards a follower and a diagonal entrant at the marking edge without adding speed', () => {
  const a = new AgentData(2), grid = new SpatialGrid(shibuya.bounds, 2);
  const guard = new DoorwayClearance([], grid, a, nav);
  const point = (along: number, side: number) => ({
    x: mark.from.x + (length / 2 + along) * ux + side * uz,
    z: mark.from.z + (length / 2 + along) * uz - side * ux,
  });
  // The forward walker is just inside the band. The second walker approaches from
  // outside on a diagonal, reaching the band with a shoulder during this step.
  const half = mark.width / 2, radius = 0.25;
  const start = [point(0, half - 0.21), point(0.17, half + 0.27)];
  const wanted = [point(0.065, half - 0.21), point(0.14, half + 0.22)];
  for (let id = 0; id < 2; id++) {
    a.current.x[id] = start[id].x; a.current.z[id] = start[id].z;
    a.radius[id] = radius; a.scale[id] = 1;
  }
  grid.rebuild(a.current.x, a.current.z, 2);
  expect(nav.urban!.occupiesCrossing(start[1].x, start[1].z, radius)).toBe(true);
  expect(nav.urban!.occupiesCrossing(wanted[1].x, wanted[1].z, radius)).toBe(true);
  const plain = { x: 0, z: 0 };
  expect(guard.limit(1, wanted[1].x, wanted[1].z, 1 / 30, plain, false)).toBe(true);
  expect(plain).toEqual(wanted[1]);
  for (let id = 0; id < 2; id++) {
    const goal = wanted[id], accepted = { ...goal };
    guard.limit(id, goal.x, goal.z, 1 / 30, accepted, false, false, true, true);
    a.next.x[id] = accepted.x; a.next.z[id] = accepted.z;
    expect(Math.hypot(accepted.x - start[id].x, accepted.z - start[id].z))
      .toBeLessThanOrEqual(Math.hypot(goal.x - start[id].x, goal.z - start[id].z) + 1e-5);
  }
  expect(Math.hypot(wanted[0].x - wanted[1].x, wanted[0].z - wanted[1].z)).toBeLessThan(2 * radius);
  expect(Math.hypot(a.next.x[0] - a.next.x[1], a.next.z[0] - a.next.z[1])).toBeGreaterThanOrEqual(2 * radius);
});
