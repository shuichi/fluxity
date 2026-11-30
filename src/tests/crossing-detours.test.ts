import { expect, it } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { AgentData } from '../simulation/AgentData';
import { CrosswalkFlow } from '../simulation/CrosswalkFlow';
import { Navigation } from '../simulation/Navigation';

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

function crossingFlow({ mark, point, length, ux, uz }: Crossing, crowd: Crowd, sign = 1, enable = true) {
  const flow = new CrosswalkFlow(nav, 150, 42, false, enable);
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
  const start = crossing === diagonal ? 0.16 : 0.28;
  const p = point((sign > 0 ? start : 1 - start) * length, lateral), direction = { x: 0, z: 0 };
  let waypoints: Float32Array | undefined;
  let maxOutside = -Infinity, outsideDistance = 0, selected = false, midOffset = 0;
  for (let step = 0; step < 500; step++) {
    const along = (p.x - mark.from.x) * ux + (p.z - mark.from.z) * uz;
    const across = (p.x - mark.from.x) * uz - (p.z - mark.from.z) * ux;
    const progress = sign > 0 ? along : length - along;
    // Some angled curbs reach the marked centerline before the end of the painted strip.
    if (progress >= 0.82 * length || (progress > length / 2 && nav.urban!.isSidewalk(p.x, p.z, radius))) {
      const rejoinError = Math.abs(across - flow.trackOffset(id)!);
      flow.reset(id);
      return { selected, maxOutside, outsideDistance, midOffset, rejoinError, waypoints };
    }
    const guided = flow.guide(id, life, p.x, p.z, 0, radius, direction, -1, 0, sign * (index + 1), green);
    if (!guided) throw new Error('Lost the committed crossing before returning to the far approach.');
    if (!selected && flow.usingCentralDetour(id)) {
      selected = true;
      waypoints = flow.crossingWaypoints();
    }
    const outside = Math.abs(across) - mark.width / 2;
    maxOutside = Math.max(maxOutside, outside);
    if (outside > 0.5) outsideDistance += 0.12;
    if (progress < 0.5 * length) midOffset = across;
    const nx = p.x + 0.12 * direction.x, nz = p.z + 0.12 * direction.z;
    if (!nav.urban!.detourLine(index, p.x, p.z, nx, nz, radius)) throw new Error('A chosen path clips the mapped boundary.');
    p.x = nx; p.z = nz;
  }
  throw new Error(`Walker ${id} stalled on crossing ${index}, direction ${sign}, at (${p.x}, ${p.z}).`);
}

it('keeps a seeded minority outside the stripe for several metres under counterflow, then rejoins their own tracks', () => {
  const flow = crossingFlow(diagonal, 'full width');
  const results = Array.from({ length: 150 }, (_, id) => traverse(diagonal, flow, id));
  const outer = results.filter(result => result.selected);
  expect(outer.length).toBeGreaterThan(15);
  // At seed 42 the per-life eligibility draw admits 32 of these 150 people.
  expect(outer.length).toBeLessThanOrEqual(32);
  expect(outer.every(result => result.outsideDistance > 4 && result.rejoinError < 0.35)).toBe(true);
  expect(outer.every(result => result.maxOutside + radius < diagonal.mark.centralDetourWidth!)).toBe(true);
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

it.each(crossings)('reports the selected pair outside crossing $index in either travel direction', crossing => {
  const { mark, length, ux, uz } = crossing;
  for (const sign of [-1, 1]) {
    const flow = crossingFlow(crossing, 'full width', sign);
    const trials = Array.from({ length: 32 }, (_, id) => traverse(crossing, flow, id, sign));
    const chosen = trials.find(trial => trial.waypoints && trial.outsideDistance > 0);
    expect(chosen, `crossing ${crossing.index} in direction ${sign}`).toBeDefined();
    const waypoints = chosen!.waypoints!;
    expect(waypoints).toHaveLength(4);
    for (const i of [0, 2]) {
      const dx = waypoints[i] - mark.from.x, dz = waypoints[i + 1] - mark.from.z;
      const fraction = (dx * ux + dz * uz) / length;
      const progress = sign > 0 ? fraction : 1 - fraction;
      expect(progress).toBeGreaterThan(i === 0 ? 0.40 : 0.54);
      expect(progress).toBeLessThan(i === 0 ? 0.46 : 0.60);
      expect(Math.abs(dx * uz - dz * ux)).toBeGreaterThan(mark.width / 2);
    }
    expect(flow.crossingWaypoints()).toHaveLength(0);
  }
});
