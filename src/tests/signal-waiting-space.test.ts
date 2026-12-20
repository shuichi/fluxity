import { expect, it } from 'vitest';
import { Simulation } from '../simulation/Simulation';
import { DEFAULT_CONFIG, type Point2, type SimulationConfig } from '../types';

function waitingCrowd(settings: Partial<SimulationConfig> = {}) {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 43, seed: 42, signalMode: 'allRed', crowdPreset: 'none', ...settings });
  const a = sim.agents, queue = sim['signalQueue']!, flow = sim['crosswalkFlow']!;
  const lone = a.count - 1;
  // Two outgoing queues share the southeast sidewalk. A lone control waits at the southwest curb.
  for (let i = 0; i < a.count; i++) {
    const x = i === lone ? -27 : 15 + (i % 7) * 0.6;
    const z = i === lone ? 18 : 20 + Math.floor(i / 7) * 0.6;
    const destination = i === lone ? 'northwest-shop' : i % 2 ? 'north-shop' : 'southwest-shop';
    const target = sim.scenario.portals!.findIndex(portal => portal.id === destination);
    sim['assignTarget'](i, target);
    a.current.x[i] = x; a.current.z[i] = z;
    a.current.vx[i] = a.current.vz[i] = 0;
    queue.route[i] = flow.plannedRoute(i, x, z, target);
  }
  const x0 = a.current.x.slice(), z0 = a.current.z.slice();
  const distance = (id: number) => Math.hypot(a.current.x[id] - x0[id], a.current.z[id] - z0[id]);
  return { sim, a, urban: sim.navigation.urban!, queue, flow, lone, distance };
}

it('spreads a crowded red queue across the same sidewalk and releases its walkers to their original crossings', () => {
  const { sim, a, urban, queue, flow, lone, distance } = waitingCrowd();
  const routes = queue.route.slice(), targets = a.targetId.slice();
  expect(new Set(routes)).toEqual(new Set([-1, -2, -5]));
  const closePairs = () => {
    let pairs = 0;
    for (let i = 0; i < lone; i++) for (let j = 0; j < i; j++) {
      if (Math.hypot(a.current.x[i] - a.current.x[j], a.current.z[i] - a.current.z[j]) < 1.6) pairs++;
    }
    return pairs;
  };
  const initialPairs = closePairs();
  let leftSidewalk = false, furthest = 0, loneMovement = 0;
  for (let step = 0; step < 540; step++) {
    sim.step();
    expect(sim.signal!.waiting).toBe(a.count);
    expect(sim.signal!.crossing).toBe(0);
    for (let i = 0; i < a.count; i++) {
      if (!urban.isSidewalk(a.current.x[i], a.current.z[i], a.radius[i] + 0.015)) leftSidewalk = true;
      furthest = Math.max(furthest, distance(i));
    }
    loneMovement = Math.max(loneMovement, distance(lone));
  }
  expect(leftSidewalk).toBe(false);
  expect(loneMovement).toBeLessThan(0.02);
  expect(furthest).toBeLessThan(7.4);
  expect(closePairs()).toBeLessThan(initialPairs * 0.8);
  expect(queue.route).toEqual(routes);
  const movedRoutes = new Set([...routes].filter((_, id) => distance(id) > 0.8));
  expect(movedRoutes).toEqual(new Set([-2, -5]));

  sim.updateSettings({ signalMode: 'pedestrian' });
  const departed = new Set<number>();
  for (let step = 0; step < 1200 && departed.size < a.count; step++) {
    sim.step();
    for (let id = 0; id < a.count; id++) {
      if (departed.has(id) || urban.isSidewalk(a.current.x[id], a.current.z[id], a.radius[id] + 0.015)) continue;
      expect(sim.signal!.pedestrian).toBe('green');
      expect(flow.activeCrossing(id)).toBe(routes[id]);
      expect(a.targetId[id]).toBe(targets[id]);
      departed.add(id);
    }
  }
  expect(departed.size).toBe(a.count);
});

it.each(['flashing green', 'disabled avoidance'])('keeps a settled crowd in place with %s', condition => {
  const flashing = condition === 'flashing green';
  const { sim, a, distance } = waitingCrowd(flashing ? { signalMode: 'pedestrian' } : { avoidanceStrength: 0 });
  if (flashing) sim.updateSettings({ signalMode: 'eastWest' });
  let furthest = 0;
  for (let step = 0; step < 180; step++) {
    sim.step();
    expect(sim.signal!.pedestrian).toBe(flashing ? 'flashingGreen' : 'red');
    expect(sim.signal!.waiting).toBe(a.count);
    for (let id = 0; id < a.count; id++) furthest = Math.max(furthest, distance(id));
  }
  expect(furthest).toBeLessThan(0.02);
});

it('fills several open departure lanes on red without settling on the arrival curb', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 16, signalMode: 'allRed', crowdPreset: 'none' });
  const a = sim.agents, flow = sim['crosswalkFlow']!, queue = sim['signalQueue']!;
  const target = sim.scenario.portals!.findIndex(portal => portal.id === 'southwest-shop');
  const route = flow.plannedRoute(0, 15, 22, target);
  for (let id = 0; id < a.count; id++) {
    sim['assignTarget'](id, target);
    const x = a.current.x[id] = 15 + (id % 4 - 1.5) * 0.38;
    const z = a.current.z[id] = 22 + (Math.floor(id / 4) - 1.5) * 0.38;
    a.current.vx[id] = a.current.vz[id] = 0;
    queue.route[id] = route;
    const departure = flow.nearestLanding(route, x, z, true);
    expect(Math.hypot(x - departure.x, z - departure.z)).toBeGreaterThan(4);
  }
  // Give the entire crowd time to find and walk to their waiting spots.
  for (let step = 0; step < 450; step++) {
    sim.step();
    expect(sim.signal!.crossing).toBe(0);
  }
  let inFront = 0;
  const lanes = new Set<Point2>();
  for (let id = 0; id < a.count; id++) {
    const x = a.current.x[id], z = a.current.z[id];
    const curb = flow.nearestLanding(route, x, z), departure = flow.nearestLanding(route, x, z, true);
    if (Math.hypot(x - departure.x, z - departure.z) < 2) { inFront++; lanes.add(departure); }
    if (Math.hypot(curb.x - departure.x, curb.z - departure.z) > 1.6) {
      expect(Math.hypot(x - curb.x, z - curb.z)).toBeGreaterThan(1.6);
    }
  }
  expect(inFront).toBeGreaterThanOrEqual(5);
  expect(lanes.size).toBeGreaterThanOrEqual(3);
});

it('moves a small group off the arrival curb, closes open gaps and settles again on red', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 6, signalMode: 'allRed', crowdPreset: 'none' });
  const a = sim.agents, queue = sim['signalQueue']!, flow = sim['crosswalkFlow']!;
  const target = sim.scenario.portals!.findIndex(portal => portal.id === 'southwest-shop');
  const route = flow.plannedRoute(0, 15, 22, target);
  for (let i = 0; i < a.count; i++) {
    sim['assignTarget'](i, target);
    a.current.x[i] = 12.3 + (i % 3) * 0.8;
    a.current.z[i] = 17.4 + Math.floor(i / 3) * 0.8;
    a.current.vx[i] = a.current.vz[i] = 0;
    queue.route[i] = route;
  }
  const rows = () => {
    let arrival = 0, departure = 0;
    for (let i = 0; i < a.count; i++) {
      const x = a.current.x[i], z = a.current.z[i];
      const landing = flow.waitingLanding(route, x, z, flow.nearestLanding(route, x, z));
      if (!landing) arrival++;
      else if (Math.hypot(x - landing.x, z - landing.z) < 1.6) departure++;
    }
    return { arrival, departure };
  };
  expect(rows().arrival).toBeGreaterThan(0);
  expect(rows().departure).toBe(0);
  for (let step = 0; step < 540; step++) {
    sim.step();
    expect(sim.signal!.crossing).toBe(0);
    expect(sim.signal!.waiting).toBe(a.count);
  }
  expect(rows().arrival).toBe(0);
  expect(rows().departure).toBeGreaterThanOrEqual(2);
  const x = a.current.x.slice(), z = a.current.z.slice();
  for (let step = 0; step < 120; step++) sim.step();
  for (let i = 0; i < a.count; i++) {
    expect(Math.hypot(a.current.x[i] - x[i], a.current.z[i] - z[i])).toBeLessThan(0.02);
    expect(queue.route[i]).toBe(route);
  }
});

it('uses the whole mouth to find a nearby queue even when its departure half is further around the corner', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 3, signalMode: 'allRed', rain: true });
  const a = sim.agents, flow = sim['crosswalkFlow']!, space = sim['waitingSpace']!;
  // The northern zebra starts beside the diagonal. Two people wait behind the walker.
  const route = 4, x = -2, z = -16;
  a.current.x.set([x, x - 1.1, x - 1.1]);
  a.current.z.set([z, z - 0.65, z + 0.65]);
  a.opacity.fill(1);
  sim.grid.rebuild(a.current.x, a.current.z, a.count);
  const curb = flow.nearestLanding(route, x, z);
  const departure = flow.nearestLanding(route, x, z, true);
  expect(Math.hypot(x - curb.x, z - curb.z)).toBeLessThan(4);
  expect(Math.hypot(x - departure.x, z - departure.z)).toBeGreaterThan(4);
  const out = { x: 0, z: 0 };
  expect(space.guide(0, route, 0, out, true)).toBe(true);
  expect(out.x * (departure.x - x) + out.z * (departure.z - z)).toBeGreaterThan(0);
  expect(space.shiftedRoute[0]).toBe(route);

  space.reset(0);
  for (let i = 0; i < a.count; i++) a.current.x[i] -= 3;
  sim.grid.rebuild(a.current.x, a.current.z, a.count);
  const far = flow.nearestLanding(route, x - 3, z);
  expect(Math.hypot(x - 3 - far.x, z - far.z)).toBeGreaterThan(4);
  expect(space.guide(0, route, 0, out, true)).toBe(false);
});

it('takes one short step into a clear front-row gap and keeps space for an umbrella ahead', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 4, signalMode: 'allRed', rain: true });
  const a = sim.agents, flow = sim['crosswalkFlow']!, space = sim['waitingSpace']!;
  const route = -2, z = 23.4;
  const tryStep = (x: number, occupied: boolean) => {
    // Two people behind and a possible front neighbour on the southern crossing.
    a.current.x.set([x, x + 1.1, x + 1.1, 9.3]);
    a.current.z.set([z, z + 0.65, z - 0.65, z]);
    a.opacity.fill(1);
    a.opacity[3] = Number(occupied);
    sim.grid.rebuild(a.current.x, a.current.z, a.count);
    space.reset(0);
    return space.guide(0, route, 0, { x: 0, z: 0 }, true);
  };
  const curb = flow.nearestLanding(route, 10.4, z, true);
  const distance = (x: number) => Math.hypot(curb.x - x, curb.z - z);
  expect(distance(10.4)).toBeGreaterThan(1);
  expect(distance(10.4)).toBeLessThan(1.6);
  expect(tryStep(10.4, false)).toBe(true);
  const target = space['waits'][0]!.target!;
  expect(Math.hypot(target.x - 10.4, target.z - z)).toBeCloseTo(0.8);
  expect(Math.hypot(target.x - curb.x, target.z - curb.z)).toBeLessThan(distance(10.4) - 0.6);
  expect(tryStep(10.4, true)).toBe(false);
  expect(tryStep(9.8, false)).toBe(false);
});

it.each([
  { crowdModel: 'enhanced', rain: false, moves: true },
  { crowdModel: 'enhanced', rain: true, moves: false },
  { crowdModel: 'baseline', rain: false, moves: false },
] as const)('checks the way through a pair of waiters ($crowdModel, rain=$rain)', ({ crowdModel, rain, moves }) => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 3, signalMode: 'allRed', crowdPreset: 'none', crowdModel, rain });
  const a = sim.agents;
  // The free space beyond this pair fits an umbrella, but the way through does not.
  a.current.x.set([13.4, 12.4, 12.4]);
  a.current.z.set([21.4, 20.7, 22.1]);
  a.opacity.fill(1);
  sim.grid.rebuild(a.current.x, a.current.z, a.count);
  const out = { x: 0, z: 0 };
  expect(sim['waitingSpace']!.guide(0, -2, 0, out, rain)).toBe(moves);
  if (moves) expect(out.x).toBeLessThan(0);
});

it('separates touching waiters even when neighboring grid cells are crowded', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 102, signalMode: 'allRed', crowdPreset: 'none' });
  const a = sim.agents, grid = sim.grid, queue = sim['signalQueue']!, flow = sim['crosswalkFlow']!;
  const target = sim.scenario.portals!.findIndex(portal => portal.id === 'southwest-shop');
  const cell = grid.cellAt(16, 22), size = grid.cellSize;
  const x = grid.bounds.minX + (cell % grid.columns + 0.5) * size;
  const z = grid.bounds.minZ + (Math.floor(cell / grid.columns) + 0.5) * size;
  const route = flow.plannedRoute(0, x, z, target);
  const adjacent = [[-1, -1], [0, -1], [1, -1], [-1, 0]];
  for (let id = 0; id < a.count; id++) {
    sim['assignTarget'](id, target);
    if (id < 2) {
      a.current.x[id] = x + id * 0.36; a.current.z[id] = z;
    } else {
      // 25 people in each of four earlier grid cells exhaust the 96-neighbor budget.
      const index = id - 2, [dx, dz] = adjacent[Math.floor(index / 25)];
      a.current.x[id] = x + dx * size + (index % 5 - 2) * 0.38;
      a.current.z[id] = z + dz * size + (Math.floor(index / 5) % 5 - 2) * 0.38;
    }
    a.current.vx[id] = a.current.vz[id] = 0;
    queue.route[id] = route;
  }
  for (let step = 0; step < 4; step++) sim.step();
  expect(queue.route[0]).toBe(route);
  expect(queue.route[1]).toBe(route);
  expect(a.current.x[1] - a.current.x[0]).toBeGreaterThan(0.385);
});
