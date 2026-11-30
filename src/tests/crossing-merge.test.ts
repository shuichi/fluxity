import { expect, it } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { AgentData } from '../simulation/AgentData';
import { CrosswalkFlow } from '../simulation/CrosswalkFlow';
import { Navigation } from '../simulation/Navigation';
import { Simulation } from '../simulation/Simulation';
import { VehicleTraffic } from '../simulation/VehicleTraffic';
import { DEFAULT_CONFIG, FIXED_DT, type Point2 } from '../types';

const nav = new Navigation(shibuya), radius = 0.27, id = 1;
const stripes = shibuya.scramble!.crosswalks.map(({ from, to, width }) => {
  const length = Math.hypot(to.x - from.x, to.z - from.z);
  const ux = (to.x - from.x) / length, uz = (to.z - from.z) / length;
  const across = (p: Point2) => (p.x - from.x) * uz - (p.z - from.z) * ux;
  return { from, to, width, length, ux, uz, across, distance(p: Point2) {
    const along = (p.x - from.x) * ux + (p.z - from.z) * uz;
    return Math.hypot(Math.max(0, -along, along - length), Math.max(0, Math.abs(across(p)) - width / 2));
  } };
});
// Cells occupied by the original seed-42 queues near the shared southeast corner.
const south = { route: -2, adjacent: -5, x: 9.5, z: 9.5 };
const diagonal = { route: -5, adjacent: -2, x: 6.5, z: 17.5 };

function displacedWalker(origin: typeof south, crowd: 'empty' | 'local' | 'ahead', vehicles?: VehicleTraffic) {
  const flow = new CrosswalkFlow(nav, 2, 42, false, true, vehicles);
  const stripe = stripes[-origin.route - 1], direction = { x: 0, z: 0 };
  const guide = (p: Point2, green = true) => flow.guide(id, 0, p.x, p.z, 0, radius, direction, -1, 0, origin.route, green);
  const start = { x: stripe.to.x - 0.3 * stripe.length * stripe.ux, z: stripe.to.z - 0.3 * stripe.length * stripe.uz };
  expect(guide(start)).toBe(true);
  expect(flow.activeCrossing(id)).toBe(origin.route);
  expect(stripe.distance(origin)).toBeGreaterThan(radius);
  expect(stripes[-origin.adjacent - 1].distance(origin)).toBe(0);
  if (crowd !== 'empty') {
    // Freeze a local queue. The larger fixture also fills the direct path and near shoulder.
    const agents = new AgentData(49 + (crowd === 'ahead' ? 11 * 33 : 0));
    for (let i = 0; i < 49; i++) {
      agents.current.x[i] = origin.x + 0.4 * (i % 7 - 3);
      agents.current.z[i] = origin.z + 0.4 * (Math.floor(i / 7) - 3);
    }
    for (let i = 49; i < agents.count; i++) {
      const row = i - 49, along = 4 + (row % 11) * 0.45, across = 3 + (Math.floor(row / 11) - 16) * 0.5;
      agents.current.x[i] = origin.x - along * stripe.ux + across * stripe.uz;
      agents.current.z[i] = origin.z - along * stripe.uz - across * stripe.ux;
    }
    for (let i = 0; i < 12; i++) flow.updateTraffic(agents, 0.25);
  }
  return { flow, guide, stripe, direction };
}

it.each([south, diagonal])('rejoins the original forward track after displacement onto crossing $adjacent', origin => {
  const { flow, guide, stripe, direction } = displacedWalker(origin, 'local');
  const trackOffset = flow.trackOffset(id)!;
  const p = { ...origin };
  expect(guide(p)).toBe(true);
  expect(flow.usingForwardMerge(id)).toBe(true);
  const [,, x, z] = flow.crossingWaypoints();
  expect(stripe.across({ x, z })).toBeCloseTo(trackOffset, 5);
  expect((p.x - x) * stripe.ux + (p.z - z) * stripe.uz).toBeGreaterThan(8);
  let travelled = 0;
  while (flow.usingForwardMerge(id) && travelled < 40) {
    const nx = p.x + 0.12 * direction.x, nz = p.z + 0.12 * direction.z;
    expect((p.x - nx) * stripe.ux + (p.z - nz) * stripe.uz).toBeGreaterThan(0);
    expect(nav.urban!.detourLine(p.x, p.z, nx, nz, radius)).toBe(true);
    p.x = nx; p.z = nz; travelled += 0.12;
    expect(guide(p)).toBe(true);
  }
  expect(flow.usingForwardMerge(id)).toBe(false);
  expect(flow.activeCrossing(id)).toBe(origin.route);
  expect(Math.abs(stripe.across(p) - trackOffset)).toBeLessThan(0.7);
});

it('starts no forward merge on a quiet adjacent stripe or after the green ends', () => {
  for (const [crowd, green] of [['empty', true], ['local', false]] as const) {
    const { flow, guide } = displacedWalker(south, crowd);
    guide(south, green);
    expect(flow.usesDetourSurface(id)).toBe(false);
    expect(flow.crossingWaypoints()).toHaveLength(0);
  }
});

it('traverses the open interior when the direct corridor and near shoulder are crowded', () => {
  const { flow, guide, stripe, direction } = displacedWalker(diagonal, 'ahead');
  const p = { ...diagonal };
  expect(guide(p)).toBe(true);
  const [x, z] = flow.crossingWaypoints();
  expect(stripe.distance({ x, z })).toBeGreaterThan(7);
  let furthest = 0;
  for (let i = 0; i < 400 && flow.usingForwardMerge(id); i++) {
    const nx = p.x + 0.12 * direction.x, nz = p.z + 0.12 * direction.z;
    expect(nav.urban!.detourLine(p.x, p.z, nx, nz, radius)).toBe(true);
    p.x = nx; p.z = nz;
    furthest = Math.max(furthest, Math.min(...stripes.map(s => s.distance(p))));
    guide(p);
  }
  expect(furthest).toBeGreaterThan(3);
  expect(flow.usingForwardMerge(id)).toBe(false);
  expect(Math.abs(stripe.across(p) - flow.trackOffset(id)!)).toBeLessThan(0.7);
});

it('hands an active merge on bare asphalt to clearance when the green ends', () => {
  const { flow, guide, direction } = displacedWalker(diagonal, 'ahead');
  const p = { ...diagonal };
  for (let i = 0; i < 400 && !nav.urban!.needsDetourClearance(p.x, p.z, radius); i++) {
    expect(guide(p)).toBe(true);
    p.x += 0.12 * direction.x; p.z += 0.12 * direction.z;
  }
  expect(nav.urban!.needsDetourClearance(p.x, p.z, radius)).toBe(true);
  expect(flow.usingForwardMerge(id)).toBe(true);
  guide(p, false);
  expect(flow.usingForwardMerge(id)).toBe(false);
  expect(flow.needsRoadReturn(id)).toBe(true);
  expect(flow.usesDetourSurface(id)).toBe(true);
});

it('checks both forward-merge legs against vehicle bodies before granting road access', () => {
  const free = displacedWalker(diagonal, 'local');
  free.guide(diagonal);
  const [x, z] = free.flow.crossingWaypoints();
  const agents = new AgentData(2);
  agents.scale.fill(1);
  // Place a real car over the otherwise preferred bend using one stationary snapshot.
  const traffic = new VehicleTraffic(42, agents, [{ axis: 'eastWest', start: { x, z }, end: { x: x + 50, z }, stop: 20, clear: 40 }]);
  traffic.step(0, { eastWest: 'red', northSouth: 'red' });
  expect(traffic.blocksWalker(id, diagonal.x, diagonal.z, x, z)).toBe(true);
  const { flow, guide } = displacedWalker(diagonal, 'local', traffic);
  guide(diagonal);
  expect(flow.usingForwardMerge(id)).toBe(true);
  const [bx, bz, tx, tz] = flow.crossingWaypoints();
  expect(traffic.blocksWalker(id, diagonal.x, diagonal.z, bx, bz)).toBe(false);
  expect(traffic.blocksWalker(id, bx, bz, tx, tz)).toBe(false);
});

it('slides around a neighbor on authorized asphalt beside a doorway without entering an occupied body', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 2, seed: 42 });
  const flow = sim['crosswalkFlow']!, doorway = sim['doorways']!, a = sim.agents;
  const start = { x: -34.983, z: -12.625 }, direction = { x: 0, z: 0 }, queue = new AgentData(49);
  // The west crossing meets the northwest doorway's clearance zone here.
  expect(flow.guide(0, 0, -27, -8, 0, 0.285, direction, -1, 0, 1, true)).toBe(true);
  for (let i = 0; i < queue.count; i++) {
    queue.current.x[i] = start.x + (i % 7 - 3) * 0.4;
    queue.current.z[i] = start.z + (Math.floor(i / 7) - 3) * 0.4;
  }
  for (let i = 0; i < 12; i++) flow.updateTraffic(queue, 0.25);
  expect(flow.guide(0, 0, start.x, start.z, 0, 0.285, direction, -1, 0, 1, true)).toBe(true);
  expect(flow.usingForwardMerge(0)).toBe(true);
  a.radius.fill(0.27); a.scale.fill(1);
  a.current.x.set([start.x, start.x + 0.46 * direction.x + 0.29 * direction.z]);
  a.current.z.set([start.z, start.z + 0.46 * direction.z - 0.29 * direction.x]);
  sim.grid.rebuild(a.current.x, a.current.z, a.count);
  const tx = start.x + 0.05 * direction.x, tz = start.z + 0.05 * direction.z;
  const step = { x: 0, z: 0 };
  expect(nav.urban!.isWalkable(start.x, start.z, 0.285)).toBe(false);
  expect(doorway.cells[sim.grid.cells[0]]).toBe(1);
  for (const [sidewalkOnly, roadAccess] of [[false, false], [true, true], [false, flow.usesDetourSurface(0)]]) {
    doorway.limit(0, tx, tz, FIXED_DT, step, sidewalkOnly, false, roadAccess);
    const walk = Math.hypot(step.x - a.current.x[0], step.z - a.current.z[0]);
    if (!sidewalkOnly && roadAccess) {
      expect(walk).toBeGreaterThan(0.02);
      expect(nav.urban!.detourLine(start.x, start.z, step.x, step.z, 0.285)).toBe(true);
      expect(Math.hypot(step.x - a.current.x[1], step.z - a.current.z[1])).toBeGreaterThanOrEqual(0.54);
    } else expect(walk).toBe(0);
  }
});
