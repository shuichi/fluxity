import { expect, it } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { AgentData } from '../simulation/AgentData';
import { CrosswalkFlow } from '../simulation/CrosswalkFlow';
import { Navigation } from '../simulation/Navigation';
import type { VehicleTraffic } from '../simulation/VehicleTraffic';

const nav = new Navigation(shibuya);
const crossings = shibuya.scramble!.crosswalks.map((mark, index) => {
  const length = Math.hypot(mark.to.x - mark.from.x, mark.to.z - mark.from.z);
  const ux = (mark.to.x - mark.from.x) / length, uz = (mark.to.z - mark.from.z) / length;
  const point = (along: number, across: number) => ({
    x: mark.from.x + along * ux + across * uz, z: mark.from.z + along * uz - across * ux,
  });
  return { mark, index, length, ux, uz, point };
});
type Crossing = typeof crossings[number];
const diagonal = crossings[4];
const radius = 0.27;

type Crowd = 'empty' | 'full width' | 'middle pocket';

function crossingFlow({ mark, point, length, ux, uz }: Crossing, crowd: Crowd, sign = 1, enable = true, vehicles?: VehicleTraffic) {
  const flow = new CrosswalkFlow(nav, 150, 42, false, enable, vehicles);
  if (crowd === 'empty') return flow;
  // Freeze only the traffic samples. Each trial walks independently on the actual Shibuya surface.
  const size = crowd === 'full width' ? 16 : 8;
  const agents = new AgentData(size * size);
  for (let i = 0; i < agents.count; i++) {
    const row = (i % size) / (size - 1), col = Math.floor(i / size) / (size - 1);
    const t = crowd === 'full width' ? 0.30 + 0.40 * row : 0.43 + 0.14 * row;
    const offset = (2 * col - 1) * (crowd === 'full width' ? mark.width / 2 - 0.3 : 1.65);
    const { x, z } = point(t * length, offset);
    agents.current.x[i] = x; agents.current.z[i] = z;
    agents.current.vx[i] = -sign * ux * 1.35; agents.current.vz[i] = -sign * uz * 1.35;
  }
  for (let step = 0; step < 12; step++) flow.updateTraffic(agents, 0.25);
  return flow;
}

function traverse(crossing: Crossing, flow: CrosswalkFlow, id: number, sign = 1, green = true, life = 0) {
  const { mark, index, point, length, ux, uz } = crossing;
  const lateral = ((id % 9) / 4 - 1) * Math.min(4, mark.width / 2 - 1);
  // Start beyond the sloping curb to isolate decisions made after departure.
  const start = crossing === diagonal ? 0.21 : 0.28;
  const p = point((sign > 0 ? start : 1 - start) * length, lateral), direction = { x: 0, z: 0 };
  let waypoints: Float32Array | undefined;
  let maxOutside = -Infinity, outsideDistance = 0, selected = false, midOffset = 0;
  for (let step = 0; step < 500; step++) {
    const along = (p.x - mark.from.x) * ux + (p.z - mark.from.z) * uz;
    const across = (p.x - mark.from.x) * uz - (p.z - mark.from.z) * ux;
    const progress = sign > 0 ? along : length - along;
    // Some angled curbs reach the marked centerline before the end of the painted strip.
    if (progress >= 0.85 * length || (progress > length / 2 && nav.urban!.isSidewalk(p.x, p.z, radius))) {
      const rejoinError = Math.abs(across - flow.trackOffset(id)!);
      flow.reset(id);
      return { selected, maxOutside, outsideDistance, midOffset, rejoinError, waypoints };
    }
    const guided = flow.guide(id, life, p.x, p.z, 0, radius, direction, -1, 0, sign * (index + 1), green);
    if (!guided) throw new Error('Lost the committed crossing before returning to the far approach.');
    if (!selected && flow.usingRoadDetour(id)) {
      selected = true;
      waypoints = flow.crossingWaypoints();
    }
    const outside = Math.abs(across) - mark.width / 2;
    maxOutside = Math.max(maxOutside, outside);
    if (outside > 0.5) outsideDistance += 0.12;
    if (progress < 0.5 * length) midOffset = across;
    const nx = p.x + 0.12 * direction.x, nz = p.z + 0.12 * direction.z;
    if (!nav.urban!.detourLine(p.x, p.z, nx, nz, radius)) throw new Error('A chosen path clips the mapped boundary.');
    p.x = nx; p.z = nz;
  }
  throw new Error(`Walker ${id} stalled on crossing ${index}, direction ${sign}, at (${p.x}, ${p.z}).`);
}

it.each([-1, 1])('chooses an open shoulder at the curb and keeps its own destination bank (direction %s)', sign => {
  const { point, length, ux, uz } = diagonal;
  const target = shibuya.portals!.findIndex(p => p.id === (sign > 0 ? 'south-street-east' : 'north-shop'));
  const start = point(sign > 0 ? 7 : length - 2.8, 7);
  const direction = { x: 0, z: 0 }, urban = nav.urban!;
  expect(urban.isSidewalk(start.x, start.z, radius)).toBe(true);
  const begin = (flow: CrosswalkFlow, green = true) => {
    flow.guide(0, 0, start.x, start.z, target, radius, direction, -1, 0, sign * 5, green);
    return flow.usingRoadDetour(0);
  };
  const flow = crossingFlow(diagonal, 'full width', sign);
  expect(begin(flow)).toBe(true);
  expect(sign * (ux * direction.x + uz * direction.z)).toBeGreaterThan(0.9);
  const [viaX, viaZ, endX, endZ] = flow.crossingWaypoints();
  expect(urban.occupiesCrossing(viaX, viaZ, radius)).toBe(true);
  expect(urban.isWalkable(viaX, viaZ, radius)).toBe(false);
  const far = flow.nearestLanding(-5 * sign, endX, endZ);
  expect(urban.sidewalks.lineInside(far.x, far.z, endX, endZ, radius)).toBe(true);
  expect(flow.runningLanding(0, start.x, start.z, target)).toBeUndefined();
  expect(flow.runningLanding(0, viaX, viaZ, target)).toEqual(flow.destinationLanding(0));
  expect(begin(flow, false)).toBe(false);
  expect(flow.crossingWaypoints()).toHaveLength(0);
  expect(begin(crossingFlow(diagonal, 'full width', sign, false))).toBe(false);
  let mask = 1, blocked = false;
  const vehicles = { protectedCrossings: () => mask, blocksWalker: () => blocked } as unknown as VehicleTraffic;
  const waiting = crossingFlow(diagonal, 'full width', sign, true, vehicles);
  expect(begin(waiting)).toBe(false);
  mask = 0;
  expect(begin(waiting)).toBe(true);
  blocked = true;
  expect(begin(crossingFlow(diagonal, 'full width', sign, true, vehicles))).toBe(false);
});

it('lets some solo walkers take an open shortcut at departure even without counterflow', () => {
  const flow = crossingFlow(crossings[3], 'empty');
  const target = shibuya.portals!.findIndex(p => p.id === 'north-street');
  const x = 2.697, z = -27.749; // Sidewalk beside the north marking.
  expect(nav.urban!.isSidewalk(x, z, radius)).toBe(true);
  const choose = (id: number, group = -1) => {
    flow.guide(id, 0, x, z, target, radius, { x: 0, z: 0 }, group, 0, 0, true);
    const outside = flow.usingRoadDetour(id);
    flow.reset(id);
    return outside;
  };
  const walkers = Array.from({ length: 32 }, (_, id) => id);
  const shortcuts = walkers.filter(id => choose(id));
  expect(shortcuts.length).toBeGreaterThan(0);
  expect(shortcuts.length).toBeLessThan(walkers.length);
  expect(walkers.filter(id => choose(id))).toEqual(shortcuts);
  expect(walkers.some(id => choose(id, 0))).toBe(false);
});

it('keeps a seeded minority outside the stripe for several metres under counterflow, then rejoins their own tracks', () => {
  const flow = crossingFlow(diagonal, 'full width');
  const results = Array.from({ length: 150 }, (_, id) => traverse(diagonal, flow, id));
  const outer = results.filter(result => result.selected);
  expect(outer.length).toBeGreaterThan(15);
  // At seed 42 the per-life eligibility draw admits 32 of these 150 people.
  expect(outer.length).toBeLessThanOrEqual(32);
  expect(outer.every(result => result.outsideDistance > 4 && result.rejoinError < 0.35)).toBe(true);
  expect(outer.some(result => result.maxOutside > 5)).toBe(true); // Cross the open interior beyond the near shoulder.
  expect(new Set(outer.map(result => Math.sign(result.midOffset))).size).toBe(2);
  expect(outer.filter(result => result.midOffset > 0).length).toBeGreaterThan(1);
  expect(new Set(outer.map(result => Math.round(10 * Math.abs(result.midOffset)))).size).toBeGreaterThan(3);
  expect(traverse(diagonal, flow, 0)).toEqual(results[0]);
  const otherLife = Array.from({ length: 32 }, (_, id) => traverse(diagonal, flow, id, 1, true, 1).selected);
  expect(otherLife).not.toEqual(results.slice(0, 32).map(result => result.selected));
});

it('uses the expanded area in the reverse direction and leaves quiet or disabled crossings on the stripe', () => {
  expect(traverse(diagonal, crossingFlow(diagonal, 'full width', -1), 0, -1).outsideDistance).toBeGreaterThan(4);
  const quiet = crossingFlow(diagonal, 'empty'), disabled = crossingFlow(diagonal, 'full width', 1, false);
  const closed = crossingFlow(diagonal, 'full width');
  for (const [flow, green] of [[quiet, true], [disabled, true], [closed, false]] as const) {
    for (let id = 0; id < 24; id++) expect(traverse(diagonal, flow, id, 1, green).maxOutside).toBeLessThan(0);
    expect(flow.crossingWaypoints()).toHaveLength(0);
  }
});

it('uses the open space inside the stripe when only the central pocket is congested', () => {
  const pocket = crossingFlow(diagonal, 'middle pocket'), quiet = crossingFlow(diagonal, 'empty');
  const results = Array.from({ length: 32 }, (_, id) => traverse(diagonal, pocket, id));
  const baseline = Array.from({ length: 32 }, (_, id) => traverse(diagonal, quiet, id));
  expect(results.every(result => !result.selected && result.maxOutside < 0)).toBe(true);
  expect(results.some((result, id) => Math.abs(result.midOffset - baseline[id].midOffset) > 1)).toBe(true);
});

it('replans an existing in-stripe route after a dense queue pushes the walker onto the neighboring stripe', () => {
  const flow = crossingFlow(diagonal, 'middle pocket', -1), quiet = crossingFlow(diagonal, 'empty');
  const guide = (f: CrosswalkFlow, p: { x: number; z: number }, out: { x: number; z: number }) =>
    f.guide(0, 0, p.x, p.z, 0, radius, out, -1, 0, -5, true);
  const p = diagonal.point(0.8 * diagonal.length, 0), out = { x: 0, z: 0 }, ordinary = { x: 0, z: 0 };
  expect(guide(flow, p, out) && guide(quiet, p, ordinary)).toBe(true);
  p.x += 0.12 * out.x; p.z += 0.12 * out.z;
  expect(guide(flow, p, out) && guide(quiet, p, ordinary)).toBe(true);
  expect(Math.hypot(out.x - ordinary.x, out.z - ordinary.z)).toBeGreaterThan(0.1);
  expect(flow.usesDetourSurface(0)).toBe(false);
  const displaced = { x: 6.5, z: 17.5 }, queue = new AgentData(49);
  for (let i = 0; i < queue.count; i++) {
    queue.current.x[i] = displaced.x + 0.4 * (i % 7 - 3);
    queue.current.z[i] = displaced.z + 0.4 * (Math.floor(i / 7) - 3);
  }
  for (let i = 0; i < 12; i++) flow.updateTraffic(queue, 0.25);
  expect(guide(flow, displaced, out)).toBe(true);
  expect(flow.usingForwardMerge(0)).toBe(true);
  expect(flow.activeCrossing(0)).toBe(-5);
});

it.each(crossings)('reports the selected pair outside crossing $index in either travel direction', crossing => {
  const { mark, length, ux, uz } = crossing;
  for (const sign of [-1, 1]) {
    const flow = crossingFlow(crossing, 'full width', sign);
    const trials = Array.from({ length: 32 }, (_, id) => traverse(crossing, flow, id, sign));
    const chosen = trials.find(trial => trial.waypoints && trial.outsideDistance > 0);
    expect(chosen, `crossing ${crossing.index} in direction ${sign}`).toBeDefined();
    const waypoints = chosen!.waypoints!;
    expect(waypoints).toHaveLength(4);
    const displacedExit = nav.urban!.isSidewalk(waypoints[2], waypoints[3], radius);
    let previous = 0;
    for (const i of [0, 2]) {
      const dx = waypoints[i] - mark.from.x, dz = waypoints[i + 1] - mark.from.z;
      const fraction = (dx * ux + dz * uz) / length;
      const progress = sign > 0 ? fraction : 1 - fraction;
      expect(progress).toBeGreaterThan(previous);
      previous = progress;
      if (!displacedExit) {
        expect(progress).toBeGreaterThan(i === 0 ? 0.40 : 0.54);
        expect(progress).toBeLessThan(i === 0 ? 0.46 : 0.60);
      }
      expect(Math.abs(dx * uz - dz * ux)).toBeGreaterThan(mark.width / 2);
    }
    expect(flow.crossingWaypoints()).toHaveLength(0);
  }
});

function finishDiagonal(sign: number, lateCrowd: boolean, urgent: boolean) {
  const { mark, index, length, ux, uz, point } = diagonal;
  const flow = crossingFlow(diagonal, 'empty'), urban = nav.urban!;
  const position = (p: number, offset: number) => point(sign > 0 ? p : length - p, offset);
  const base = position(0.3 * length, 0), direction = { x: 0, z: 0 };
  const target = shibuya.portals!.findIndex(p => p.id === (sign > 0 ? 'south-street-east' : 'north-shop'));
  let curb = length / 2;
  while (curb < length) {
    const p = position(curb, 0);
    if (urban.isSidewalk(p.x, p.z, radius + 0.05)) break;
    curb += 0.2;
  }
  let points: Float32Array | undefined, crowded = false, roadSteps = 0;
  for (let step = 0; step < 450; step++) {
    const along = (base.x - mark.from.x) * ux + (base.z - mark.from.z) * uz;
    const progress = sign > 0 ? along : length - along;
    if (lateCrowd && progress > length * 0.51 && !crowded) {
      // This queue appears after the middle detour decision. It spans the paint
      // through the curb and the first three metres of the destination sidewalk.
      expect(flow.crossingWaypoints()).toHaveLength(0);
      const agents = new AgentData(196);
      for (let i = 0; i < agents.count; i++) {
        const p = position(curb - 2 + 5 * (i % 14) / 13, (Math.floor(i / 14) / 13 * 2 - 1) * (mark.width / 2 + 1));
        agents.current.x[i] = p.x; agents.current.z[i] = p.z;
      }
      for (let sample = 0; sample < 12; sample++) flow.updateTraffic(agents, 0.25);
      crowded = true;
    }
    if (!flow.guideExit(0, base.x, base.z, radius, direction)
      && !flow.guide(0, 0, base.x, base.z, target, radius, direction, -1, 0, sign * (index + 1), true, urgent)) {
      expect(progress).toBeGreaterThan(length / 2);
      expect(urban.isSidewalk(base.x, base.z, radius)).toBe(true);
      expect(flow.crossingWaypoints()).toHaveLength(0);
      return { end: base, points, roadSteps, curb: position(curb, 0) };
    }
    if (flow.usingRoadDetour(0)) points = flow.crossingWaypoints();
    const x = base.x + 0.12 * direction.x, z = base.z + 0.12 * direction.z;
    expect(urban.detourLine(base.x, base.z, x, z, radius)).toBe(true);
    if (!urban.isWalkable(x, z, radius) && !urban.canPassOnCrossing(x, z, radius)) roadSteps++;
    if (!urban.isSidewalk(base.x, base.z, radius) && urban.isSidewalk(x, z, radius)) {
      flow.finishCrossing(0, x, z, target, radius);
    }
    base.x = x; base.z = z;
  }
  throw new Error('Failed to reach the destination sidewalk.');
}

it.each([-1, 1])('skirts a newly crowded exit on the road and finishes behind the queue (direction %s)', sign => {
  const { end, points, roadSteps, curb } = finishDiagonal(sign, true, false);
  expect(points).toHaveLength(4);
  const x = points![2], z = points![3];
  expect(roadSteps).toBeGreaterThan(8);
  expect(nav.urban!.sidewalks.lineInside(curb.x, curb.z, x, z, radius)).toBe(true);
  // End beyond the occupied width, and deep enough to stand freely behind the curb.
  expect(Math.abs((x - diagonal.mark.from.x) * diagonal.uz - (z - diagonal.mark.from.z) * diagonal.ux)).toBeGreaterThan(diagonal.mark.width / 2 + 1);
  expect(nav.urban!.sidewalks.lineInside(x, z, x - sign * diagonal.ux, z - sign * diagonal.uz, radius)).toBe(true);
  expect(Math.hypot(end.x - x, end.z - z)).toBeLessThanOrEqual(0.51);
});

it('chooses a reachable exit beside the current file even when a farther exit shortens the onward trip', () => {
  const navigation = new Navigation(shibuya), west = crossings[0];
  const across = -1.5, p = west.point(0.52 * west.length, across);
  const field = navigation.fields[0].costs;
  const lateral = (x: number, z: number) => (x - west.mark.from.x) * west.uz - (z - west.mark.from.z) * west.ux;
  function choose() {
    const flow = new CrosswalkFlow(navigation, 1, 42, false, true), direction = { x: 0, z: 0 };
    const guide = () => flow.guide(0, 0, p.x, p.z, 0, radius, direction, -1, 0, west.index + 1, true);
    expect(guide()).toBe(true);
    const originalExit = flow.destinationLanding(0)!;
    expect(Math.abs(lateral(originalExit.x, originalExit.z) - across)).toBeGreaterThan(2);
    // A queue fills the assigned exit several metres to the side of the walker.
    const queue = new AgentData(64);
    for (let i = 0; i < queue.count; i++) {
      queue.current.x[i] = originalExit.x + (i % 8 - 3.5) * 0.2;
      queue.current.z[i] = originalExit.z + (Math.floor(i / 8) - 3.5) * 0.2;
    }
    for (let i = 0; i < 12; i++) flow.updateTraffic(queue, 0.25);
    expect(guide()).toBe(true);
    const landing = flow.destinationLanding(0)!;
    expect(navigation.urban!.sidewalks.lineInside(originalExit.x, originalExit.z, landing.x, landing.z, radius)).toBe(true);
    return landing;
  }

  // Travel and crowd costs alone favor the farther edge of this slanted curb.
  const straight = choose(), cell = navigation.cellAt(straight.x, straight.z);
  expect(lateral(straight.x, straight.z)).toBeCloseTo(across);
  field[cell] += 1000;
  expect(choose()).toEqual(straight);
  field[cell] = Infinity;
  const beside = choose();
  expect(Math.abs(lateral(beside.x, beside.z) - across)).toBeCloseTo(2 * radius);
  expect(navigation.isReachable(beside.x, beside.z)).toBe(true);
});

it('keeps an empty crossing on the marked route even in the final seconds of green', () => {
  const ordinary = finishDiagonal(1, false, false), hurried = finishDiagonal(1, false, true);
  expect(hurried).toEqual(ordinary);
  expect(hurried.points).toBeUndefined();
  expect(hurried.roadSteps).toBe(0);
});
