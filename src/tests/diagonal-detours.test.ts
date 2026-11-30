import { expect, it } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { AgentData } from '../simulation/AgentData';
import { CrosswalkFlow } from '../simulation/CrosswalkFlow';
import { Navigation } from '../simulation/Navigation';

const nav = new Navigation(shibuya);
const mark = shibuya.scramble!.crosswalks.find(m => m.centralDetourWidth)!;
const route = shibuya.scramble!.crosswalks.indexOf(mark) + 1;
const length = Math.hypot(mark.to.x - mark.from.x, mark.to.z - mark.from.z);
const ux = (mark.to.x - mark.from.x) / length, uz = (mark.to.z - mark.from.z) / length;
const radius = 0.27;

function point(along: number, across: number) {
  return { x: mark.from.x + along * ux + across * uz, z: mark.from.z + along * uz - across * ux };
}

type Crowd = 'empty' | 'full width' | 'middle pocket';

function crossingFlow(crowd: Crowd, sign = 1, enable = true) {
  const flow = new CrosswalkFlow(nav, 150, 42, false, enable);
  if (crowd === 'empty') return flow;
  // Freeze only the traffic samples. Each trial walks independently on the actual Shibuya surface.
  const size = crowd === 'full width' ? 16 : 8;
  const agents = new AgentData(size * size);
  for (let i = 0; i < agents.count; i++) {
    const row = (i % size) / (size - 1), col = Math.floor(i / size) / (size - 1);
    const t = crowd === 'full width' ? 0.30 + 0.40 * row : 0.43 + 0.14 * row;
    const offset = (2 * col - 1) * (crowd === 'full width' ? 5.2 : 1.65);
    const { x, z } = point(t * length, offset);
    agents.current.x[i] = x; agents.current.z[i] = z;
    agents.current.vx[i] = -sign * ux * 1.35; agents.current.vz[i] = -sign * uz * 1.35;
  }
  for (let step = 0; step < 12; step++) flow.updateTraffic(agents, 0.25);
  return flow;
}

function traverse(flow: CrosswalkFlow, id: number, sign = 1, green = true, life = 0) {
  const p = point((sign > 0 ? 0.16 : 0.84) * length, (id % 9) - 4), direction = { x: 0, z: 0 };
  let maxOutside = -Infinity, outsideDistance = 0, selected = false, midOffset = 0;
  for (let step = 0; step < 500; step++) {
    const along = (p.x - mark.from.x) * ux + (p.z - mark.from.z) * uz;
    const across = (p.x - mark.from.x) * uz - (p.z - mark.from.z) * ux;
    const progress = sign > 0 ? along : length - along;
    if (progress >= 0.82 * length) {
      const rejoinError = Math.abs(across - flow.trackOffset(id)!);
      flow.reset(id);
      return { selected, maxOutside, outsideDistance, midOffset, rejoinError };
    }
    const guided = flow.guide(id, life, p.x, p.z, 0, radius, direction, -1, 0, sign * route, green);
    if (!guided) throw new Error('Lost the committed crossing before returning to the far approach.');
    selected ||= flow.usingCentralDetour(id);
    const outside = Math.abs(across) - mark.width / 2;
    maxOutside = Math.max(maxOutside, outside);
    if (outside > 0.5) outsideDistance += 0.12;
    if (progress < 0.5 * length) midOffset = across;
    const nx = p.x + 0.12 * direction.x, nz = p.z + 0.12 * direction.z;
    if (!nav.urban!.detourLine(p.x, p.z, nx, nz, radius)) throw new Error('A chosen path clips the mapped boundary.');
    p.x = nx; p.z = nz;
  }
  throw new Error('Did not cross the test section.');
}

it('keeps a seeded minority outside the stripe for several metres under counterflow, then rejoins their own tracks', () => {
  const flow = crossingFlow('full width');
  const results = Array.from({ length: 150 }, (_, id) => traverse(flow, id));
  const outer = results.filter(result => result.selected);
  expect(outer.length).toBeGreaterThan(15);
  // At seed 42 the per-life eligibility draw admits 32 of these 150 people.
  expect(outer.length).toBeLessThanOrEqual(32);
  expect(outer.every(result => result.outsideDistance > 4 && result.rejoinError < 0.35)).toBe(true);
  expect(outer.every(result => result.maxOutside + radius < mark.centralDetourWidth!)).toBe(true);
  expect(new Set(outer.map(result => Math.sign(result.midOffset))).size).toBe(2);
  expect(outer.filter(result => result.midOffset > 0).length).toBeGreaterThan(1);
  expect(new Set(outer.map(result => Math.round(10 * Math.abs(result.midOffset)))).size).toBeGreaterThan(3);
  expect(traverse(flow, 0)).toEqual(results[0]);
  const otherLife = Array.from({ length: 32 }, (_, id) => traverse(flow, id, 1, true, 1).selected);
  expect(otherLife).not.toEqual(results.slice(0, 32).map(result => result.selected));
});

it('uses the expanded area in the reverse direction and leaves quiet or disabled crossings on the stripe', () => {
  expect(traverse(crossingFlow('full width', -1), 0, -1).outsideDistance).toBeGreaterThan(4);
  const quiet = crossingFlow('empty'), disabled = crossingFlow('full width', 1, false), closed = crossingFlow('full width');
  for (const [flow, green] of [[quiet, true], [disabled, true], [closed, false]] as const) {
    for (let id = 0; id < 24; id++) expect(traverse(flow, id, 1, green).maxOutside).toBeLessThan(0);
  }
});

it('uses the open space inside the stripe when only the central pocket is congested', () => {
  const pocket = crossingFlow('middle pocket'), quiet = crossingFlow('empty');
  const results = Array.from({ length: 32 }, (_, id) => traverse(pocket, id));
  const baseline = Array.from({ length: 32 }, (_, id) => traverse(quiet, id));
  expect(results.every(result => !result.selected && result.maxOutside < 0)).toBe(true);
  expect(results.some((result, id) => Math.abs(result.midOffset - baseline[id].midOffset) > 1)).toBe(true);
});
