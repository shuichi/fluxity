import { expect, it } from 'vitest';
import { Simulation } from '../simulation/Simulation';
import { DEFAULT_CONFIG, type SimulationConfig } from '../types';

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
