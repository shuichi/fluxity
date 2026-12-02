import { expect, it } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { AgentData } from '../simulation/AgentData';
import { CrossingPassages } from '../simulation/CrossingPassages';
import { Navigation } from '../simulation/Navigation';
import { SpatialGrid } from '../simulation/SpatialGrid';
import type { CrossingCoordination } from '../types';
import { crossingScene } from '../../scripts/crossing-coordination-scene';

const nav = new Navigation(shibuya);
const mark = shibuya.scramble!.crosswalks[3];
const length = Math.hypot(mark.to.x - mark.from.x, mark.to.z - mark.from.z);
const ux = (mark.to.x - mark.from.x) / length, uz = (mark.to.z - mark.from.z) / length;

// A walker approaches a head-on encounter with a potential leader just to the left.
// Freeze positions to isolate the short-term direction supplied to local avoidance.
function encounter(mode: CrossingCoordination, leaderRoute: number, opposingRoute: number, order = [0, 1, 2, 3, 4, 5]) {
  const agents = new AgentData(6), grid = new SpatialGrid(shibuya.bounds, agents.count);
  const guides = new CrossingPassages(nav, grid, agents);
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
    guides.beginStep();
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

it.each([{ avoidanceStrength: 0 }, { signalMode: 'allRed' as const }])(
  'leaves encounters to the existing walking or clearance behavior with %o', settings => {
    const reference = crossingScene(), shared = crossingScene();
    reference.updateSettings({ ...settings, crossingCoordination: 'individual' });
    shared.updateSettings({ ...settings, crossingCoordination: 'follow' });
    if ('signalMode' in settings) expect(shared.signal!.pedestrian).toBe('flashingGreen');
    for (let step = 0; step < 90; step++) { reference.step(); shared.step(); }
    expect(shared.agents.current.x).toEqual(reference.agents.current.x);
    expect(shared.agents.current.z).toEqual(reference.agents.current.z);
  },
);
