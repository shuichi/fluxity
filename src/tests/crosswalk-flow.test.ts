import { expect, it } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { CrosswalkFlow } from '../simulation/CrosswalkFlow';
import { Navigation } from '../simulation/Navigation';
import { Simulation } from '../simulation/Simulation';
import { DEFAULT_CONFIG } from '../types';

const mark = shibuya.scramble!.crosswalks[3];
const length = Math.hypot(mark.to.x - mark.from.x, mark.to.z - mark.from.z);
const ux = (mark.to.x - mark.from.x) / length, uz = (mark.to.z - mark.from.z) / length;
type StartsAtEast = (id: number) => boolean;

function cohort() {
  // The cohort starts at identical positions to isolate how CrosswalkFlow assigns
  // the entry width. Disable both steering and final body reservations for this route-only fixture.
  return new Simulation({ ...DEFAULT_CONFIG, count: 64, signalMode: 'pedestrian', crossingCoordination: 'individual', avoidanceStrength: 0 }, {
    compute(id, agents, _grid, dir, _settings, out, pace = 1) {
      out.x = dir.x * agents.preferredSpeed[id] * pace;
      out.z = dir.z * agents.preferredSpeed[id] * pace;
    },
  }, { ...shibuya, portals: undefined, scramble: { ...shibuya.scramble!, detourSurface: undefined } });
}

function lineUp(sim: Simulation, startsAtEast: StartsAtEast) {
  const a = sim.agents;
  for (let i = 0; i < a.count; i++) {
    const along = startsAtEast(i) ? length - 3 : 5;
    a.current.x[i] = mark.from.x + along * ux; a.current.z[i] = mark.from.z + along * uz;
    a.current.vx[i] = a.current.vz[i] = 0;
    const target = startsAtEast(i) ? 1 : 2; // North shop ↔ east shop
    a.targetId[i] = target;
    a.targetX[i] = shibuya.targets[target].x; a.targetZ[i] = shibuya.targets[target].z;
    expect(sim.navigation.scramble!.isSidewalk(a.current.x[i], a.current.z[i], a.radius[i])).toBe(true);
  }
}

function midsection(sim: Simulation, startsAtEast: StartsAtEast) {
  const a = sim.agents, positions: number[][] = [[], []], crossed = new Set<number>();
  for (let step = 0; step < 600 && crossed.size < a.count; step++) {
    sim.step();
    for (let i = 0; i < a.count; i++) {
      if (crossed.has(i)) continue;
      const x = a.current.x[i] - mark.from.x, z = a.current.z[i] - mark.from.z;
      const progress = x * ux + z * uz - length / 2;
      if ((startsAtEast(i) ? -progress : progress) < 0) continue;
      expect(sim.navigation.isFree(a.current.x[i], a.current.z[i], a.radius[i])).toBe(true);
      positions[Number(startsAtEast(i))].push(0.5 + (x * uz - z * ux) / mark.width);
      crossed.add(i);
    }
  }
  expect(crossed.size).toBe(a.count);
  return positions;
}

it('spreads fixed trips over the north zebra and favors opposite sides for opposing flows', () => {
  const sim = cohort(), startsAtEast = (id: number) => id % 2 === 1;
  lineUp(sim, startsAtEast);
  const positions = midsection(sim, startsAtEast);
  const bins = new Set(positions.flat().map(x => Math.floor(x * 5)));
  expect([...bins].sort()).toEqual([0, 1, 2, 3, 4]);
  const mean = (xs: number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
  expect(mean(positions[0]) - mean(positions[1])).toBeGreaterThan(0.25);
});

it('uses both edges for one-way traffic after a red phase clears the preceding opposite flow', () => {
  const sim = cohort();
  lineUp(sim, () => true);
  for (let step = 0; step < 180; step++) sim.step();
  expect(sim.signal!.crossing).toBe(sim.agents.count);
  sim.updateSettings({ signalMode: 'allRed' });
  for (let step = 0; step < 750 && sim.signal!.crossing > 0; step++) sim.step();
  expect(sim.signal!.crossing).toBe(0);
  // Reuse the slots for a single controlled approach from the other end. A stale
  // counter for the first group would reserve half the width for an empty flow.
  lineUp(sim, () => false);
  sim.updateSettings({ signalMode: 'pedestrian' });
  while (sim.signal!.pedestrian !== 'green' && sim.time < 60) sim.step();
  expect(sim.signal!.pedestrian).toBe('green');
  const [positions] = midsection(sim, () => false);
  expect(positions.filter(x => x < 0.2).length).toBeGreaterThan(3);
  expect(positions.filter(x => x > 0.8).length).toBeGreaterThan(3);
});

it('skips degenerate or narrower-than-body markings and leaves the ordinary trip direction available', () => {
  const nav = new Navigation({ ...shibuya, scramble: { ...shibuya.scramble!, crosswalks: [
    { ...mark, to: mark.from }, { ...mark, width: 0.4 },
  ] } });
  const flow = new CrosswalkFlow(nav, 1, 42), out = { x: 0.7, z: 0.3 };
  expect(flow.guide(0, 0, mark.from.x + 5 * ux, mark.from.z + 5 * uz, 2, 0.27, out)).toBe(false);
  expect(out).toEqual({ x: 0.7, z: 0.3 });
});

it.each([
  { count: 1, turnRed: false }, { count: 11, turnRed: false }, { count: 11, turnRed: true },
])('keeps the north zebra track or rejoins after passing (count=$count, red=$turnRed)', ({ count, turnRed }) => {
  // These starting positions reproduce a particular baseline encounter at the paint edge.
  const sim = new Simulation({ ...DEFAULT_CONFIG, count, seed: 0, signalMode: 'pedestrian',
    crowdModel: 'baseline', crowdPreset: 'none' }, undefined,
    { ...shibuya, portals: undefined });
  const a = sim.agents, radius = 0.25, clearance = radius + 0.015;
  // One eastbound walker on the outside track; two staggered, body-clear
  // files immediately to their side are approaching from the east.
  for (let i = 0; i < count; i++) {
    const along = length / 2 + (i === 0 ? 0 : ((i - 1) % 5 - 1) * 0.55 + 0.275);
    const across = -(mark.width / 2 - 0.28) + (i === 0 ? 0 : 0.45 + Math.floor((i - 1) / 5) * 0.55);
    a.current.x[i] = mark.from.x + along * ux + across * uz;
    a.current.z[i] = mark.from.z + along * uz - across * ux;
    const sign = i === 0 ? 1 : -1;
    a.current.vx[i] = ux * 1.3 * sign; a.current.vz[i] = uz * 1.3 * sign;
    a.radius[i] = radius; a.preferredSpeed[i] = 1.35;
    const target = i === 0 ? 2 : 1;
    a.targetId[i] = target;
    a.targetX[i] = shibuya.targets[target].x; a.targetZ[i] = shibuya.targets[target].z;
  }
  const geometry = sim.navigation.urban!;
  let maxOutside = -Infinity, leftPaint = -1, rejoined = -1, landed = false;
  for (let tick = 0; tick < (turnRed ? 360 : 120); tick++) {
    const oldX = a.current.x[0], oldZ = a.current.z[0];
    if (turnRed && tick === 20) {
      expect(leftPaint).toBeGreaterThanOrEqual(0);
      expect(geometry.isWalkable(oldX, oldZ)).toBe(false);
      sim.updateSettings({ signalMode: 'allRed' });
    }
    sim.step();
    const x = a.current.x[0], z = a.current.z[0];
    const outside = Math.abs((x - mark.from.x) * uz - (z - mark.from.z) * ux) - mark.width / 2;
    maxOutside = Math.max(maxOutside, outside);
    expect(geometry.crossingLine(oldX, oldZ, x, z, clearance)).toBe(true);
    if (outside > 0 && leftPaint < 0) leftPaint = tick;
    if (leftPaint >= 0 && rejoined < 0 && geometry.isWalkable(x, z, clearance)) rejoined = tick;
    if (turnRed && geometry.isSidewalk(x, z, clearance)) {
      // At the warning the eastbound walker is past the run-to-exit threshold, even in the passing margin.
      expect((x - mark.from.x) * ux + (z - mark.from.z) * uz).toBeGreaterThan(length / 2);
      landed = true;
      break;
    }
  }
  if (count === 1) expect(maxOutside + clearance).toBeLessThan(0);
  else {
    expect(maxOutside).toBeGreaterThan(0.1);
    expect(maxOutside + clearance).toBeLessThanOrEqual(0.8);
    expect(rejoined).toBeGreaterThan(leftPaint);
    expect(rejoined - leftPaint).toBeLessThan(60);
  }
  expect(geometry.isWalkable(a.current.x[0], a.current.z[0], clearance)).toBe(true);
  if (turnRed) expect(landed).toBe(true);
});

it('keeps all five carriageway margins out of the trip graph and clips the full body on both edges', () => {
  const nav = new Navigation(shibuya), urban = nav.urban!, radius = 0.265;
  for (const [index, crossing] of shibuya.scramble!.crosswalks.entries()) {
    const dx = crossing.to.x - crossing.from.x, dz = crossing.to.z - crossing.from.z;
    const distance = Math.hypot(dx, dz);
    // Sample the full south margin east of the terminal island.
    const along = index === 1 ? 0.7 : 0.5;
    const centerX = crossing.from.x + dx * along, centerZ = crossing.from.z + dz * along;
    for (const sign of [-1, 1]) {
      const nx = sign * dz / distance, nz = -sign * dx / distance;
      const at = (outside: number) => ({
        x: centerX + (crossing.width / 2 + outside) * nx,
        z: centerZ + (crossing.width / 2 + outside) * nz,
      });
      const start = at(-0.35), pass = at(0.45), far = at(2), result = { ...start };
      expect(nav.lineOfSight(start.x, start.z, pass.x, pass.z, radius)).toBe(false);
      expect(urban.crossingLine(start.x, start.z, pass.x, pass.z, radius)).toBe(true);
      expect(urban.crossingLine(start.x, start.z, far.x, far.z, radius)).toBe(false);
      urban.constrain(start.x, start.z, far.x, far.z, radius, false, result, true);
      const outside = (result.x - centerX) * nx + (result.z - centerZ) * nz - crossing.width / 2;
      expect(outside + radius).toBeCloseTo(0.8, 3);
    }
  }
});

it('keeps the body clear of the south terminal island where it narrows the passing margin', () => {
  const urban = new Navigation(shibuya).urban!, radius = 0.265;
  const start = { x: -4.402, z: 21.876 }, edge = { x: -4.496, z: 22.671 }, result = { ...start };
  // The center fits in front of the island, but the outer shoulder would overlap its nose.
  expect(urban.crossingLine(start.x, start.z, edge.x, edge.z, 0)).toBe(true);
  expect(urban.crossingLine(start.x, start.z, edge.x, edge.z, radius)).toBe(false);
  expect(urban.canPassOnCrossing(-4.5, 23.4, 0)).toBe(false);
  urban.constrain(start.x, start.z, -4.5, 23.4, radius, false, result, true);
  expect(result.z).toBeGreaterThan(start.z);
  expect(result.z).toBeLessThan(edge.z);
  expect(urban.crossingLine(start.x, start.z, result.x, result.z, radius)).toBe(true);
});

it('approaches the diagonal on the forecourt sidewalk without stepping onto the adjacent south zebra', () => {
  const nav = new Navigation(shibuya), flow = new CrosswalkFlow(nav, 1, 42);
  const x = 9, z = 23, radius = 0.27, direction = { x: 0, z: 0 };
  const northShop = shibuya.portals!.findIndex(p => p.id === 'north-shop');
  expect(nav.urban!.isSidewalk(x, z, radius)).toBe(true);
  expect(flow.guide(0, 0, x, z, northShop, radius, direction)).toBe(true);
  // The first 1.5 m towards this crossing are still on the forecourt.
  expect(nav.urban!.sidewalks.lineInside(x, z, x + 1.5 * direction.x, z + 1.5 * direction.z, radius)).toBe(true);
});

it('waits to select the next track while the walker is on a different zebra', () => {
  const nav = new Navigation(shibuya), flow = new CrosswalkFlow(nav, 1, 42);
  const x = 22, z = 12, radius = 0.27, direction = { x: 0, z: 0 };
  expect(nav.urban!.isSidewalk(x, z, radius)).toBe(false);
  expect(nav.urban!.occupiesCrossing(x, z, radius)).toBe(true);
  // This point is on the east zebra. The southwest shop's trip will later
  // use the south zebra, while the east shop's trip can already use this one.
  const southwest = shibuya.portals!.findIndex(p => p.id === 'southwest-shop');
  const east = shibuya.portals!.findIndex(p => p.id === 'east-shop');
  expect(flow.plannedRoute(0, x, z, southwest)).toBe(-2);
  expect(flow.guide(0, 0, x, z, southwest, radius, direction)).toBe(false);
  expect(flow.guide(0, 0, x, z, east, radius, direction)).toBe(true);
  expect(flow.activeCrossing(0)).toBe(-3);
});

it('walks past the east curb on red and waits at the south crossing used by the trip', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1, crowdPreset: 'none', signalMode: 'allRed' });
  const a = sim.agents, flow = sim['crosswalkFlow']!, urban = sim.navigation.urban!;
  const southwest = shibuya.portals!.findIndex(p => p.id === 'southwest-shop');
  const east = shibuya.portals!.findIndex(p => p.id === 'east-shop');
  const x = 24.08, z = 13.50, radius = 0.255, direction = { x: 0, z: 0 };
  sim.navigation.direction(x, z, east, shibuya.targets[east].x, shibuya.targets[east].z, direction, radius);
  const curb = urban.brakeAtCurb(x, z, direction, radius);
  const eastRoute = flow.plannedRoute(0, x, z, east), southRoute = flow.plannedRoute(0, x, z, southwest);
  expect(curb).toBeLessThan(0.45);
  expect([eastRoute, southRoute]).toEqual([-3, -2]);
  expect(flow.approachingMouth(eastRoute, x, z, curb)).toBe(true);
  expect(flow.approachingMouth(southRoute, x, z, curb)).toBe(false);

  // This southwest-bound walker previously froze at the first step, 15 m from their own mouth.
  a.current.x[0] = 26.75; a.current.z[0] = 15.95; a.current.vx[0] = a.current.vz[0] = 0;
  a.radius[0] = radius - 0.015;
  a.targetId[0] = southwest; a.targetX[0] = shibuya.targets[southwest].x; a.targetZ[0] = shibuya.targets[southwest].z;
  let distance = Infinity;
  for (let step = 0; step < 600; step++) {
    sim.step();
    const px = a.current.x[0], pz = a.current.z[0], landing = flow.nearestLanding(southRoute, px, pz);
    distance = Math.hypot(landing.x - px, landing.z - pz);
    expect(urban.isSidewalk(px, pz, a.radius[0] + 0.015)).toBe(true);
    if (distance > 5) expect(sim.signal!.waiting).toBe(0);
  }
  expect(distance).toBeLessThan(1);
  expect(sim.signal!.waiting).toBe(1);
  expect(Math.hypot(a.current.vx[0], a.current.vz[0])).toBe(0);
});

it('leaves the far curb along the sidewalk toward the current destination', () => {
  const nav = new Navigation(shibuya), flow = new CrosswalkFlow(nav, 1, 42);
  const radius = 0.26, x = -19.887812, z = 16.608594; // West end of the south crossing.
  const dir = { x: 0, z: 0 };
  for (const [portal, signZ] of [['northwest-shop', -1], ['southwest-shop', 1]] as const) {
    const target = shibuya.portals!.findIndex(p => p.id === portal);
    flow.finishCrossing(0, x, z, target, radius, true);
    expect(flow.guideExit(0, x, z, radius, dir)).toBe(true);
    expect(signZ * dir.z).toBeGreaterThan(0.3);
    const px = x + 2.4 * dir.x, pz = z + 2.4 * dir.z;
    expect(nav.urban!.sidewalks.lineInside(x, z, px, pz, radius)).toBe(true);
    expect(nav.fields[target].costs[nav.cellAt(px, pz)]).toBeLessThan(nav.fields[target].costs[nav.cellAt(x, z)]);
    expect(flow.guideExit(0, px, pz, radius, dir)).toBe(false);
  }
  const southwest = shibuya.portals!.findIndex(p => p.id === 'southwest-shop');
  flow.finishCrossing(0, x, z, southwest, radius, true);
  expect(flow.guideExit(0, x, z, radius, dir, 2)).toBe(false); // A blocked leg hands back to ordinary routing.
  flow.finishCrossing(0, x, z, southwest, radius, true);
  flow.reset(0);
  expect(flow.guideExit(0, x, z, radius, dir)).toBe(false);
});

it('releases the north crossing on the landing step and continues along the sidewalk to the east shop', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1, crowdPreset: 'none' });
  lineUp(sim, () => false);
  const a = sim.agents, target = a.targetId[0], flow = sim['crosswalkFlow']!;
  const radius = a.radius[0] + 0.015;
  const distanceToShop = () => Math.hypot(a.targetX[0] - a.current.x[0], a.targetZ[0] - a.current.z[0]);
  while (!sim.signal!.crossing && sim.time < 10) sim.step();
  expect(sim.signal!.pedestrian).toBe('green');
  expect(sim.signal!.crossing).toBe(1);
  expect(flow.activeCrossing(0)).toBe(4);
  while (sim.signal!.crossing && sim.time < 37) sim.step();
  expect(sim.signal!.crossing).toBe(0);
  expect(flow.activeCrossing(0)).toBe(0);
  expect((a.current.x[0] - mark.from.x) * ux + (a.current.z[0] - mark.from.z) * uz).toBeGreaterThan(length / 2);
  const landed = distanceToShop();
  for (let step = 0; step < 60; step++) {
    sim.step();
    expect(sim.navigation.urban!.isSidewalk(a.current.x[0], a.current.z[0], radius)).toBe(true);
    expect(sim.signal!.waiting).toBe(0);
  }
  expect(a.targetId[0]).toBe(target);
  expect(distanceToShop()).toBeLessThan(landed - 1);
});

it('keeps an adjacent onward crossing available and gives a retreat its original crossing back', () => {
  const nav = new Navigation(shibuya), flow = new CrosswalkFlow(nav, 1, 42), dir = { x: 0, z: 0 };
  const target = shibuya.portals!.findIndex(p => p.id === 'north-shop');
  const south = shibuya.scramble!.crosswalks[1], radius = 0.26;
  const mx = (south.from.x + south.to.x) / 2, mz = (south.from.z + south.to.z) / 2;
  expect(flow.guide(0, 0, mx, mz, target, radius, dir, -1, 0, 2)).toBe(true);
  const x = 9.837016, z = 20.699469; // On the forecourt, within a few strides of the diagonal entrance.
  flow.finishCrossing(0, x, z, target, radius);
  expect(flow.activeCrossing(0)).toBe(0);
  expect(flow.guideExit(0, x, z, radius, dir)).toBe(false);
  expect(flow.plannedRoute(0, x, z, target)).toBe(-5);

  expect(flow.guide(0, 0, mx, mz, target, radius, dir, -1, 0, 2)).toBe(true);
  const entry = flow.nearestLanding(2, mx, mz);
  flow.finishCrossing(0, entry.x, entry.z, target, radius);
  expect(flow.activeCrossing(0)).toBe(0);
  expect(flow.guideExit(0, entry.x, entry.z, radius, dir)).toBe(false);
  expect(flow.plannedRoute(0, entry.x, entry.z, target)).toBe(2);
});

it('continues the last safe stride through a clearance gap only when it is still nearby on the arrival bank', () => {
  const nav = new Navigation(shibuya), flow = new CrosswalkFlow(nav, 1, 42), dir = { x: 0, z: 0 };
  const target = shibuya.portals!.findIndex(p => p.id === 'southwest-shop');
  const x = -19.887812, z = 16.608594, radius = 0.26;
  const gap = { x: x - 1, z: z - 0.2 };
  flow.finishCrossing(0, x, z, target, radius, true, gap);
  expect(flow.guideExit(0, x, z, radius, dir)).toBe(true);
  expect(dir.x).toBeCloseTo(-1 / Math.hypot(1, 0.2));
  expect(dir.z).toBeCloseTo(-0.2 / Math.hypot(1, 0.2));
  expect(flow.guideExit(0, gap.x, gap.z, radius, dir)).toBe(false);

  // A landing far along the sidewalk, or back across the curb, cannot redirect the trip.
  for (const missed of [{ x: x - 3, z: z - 0.6 }, { x: x + 1, z }]) {
    flow.finishCrossing(0, x, z, target, radius, true, missed);
    expect(flow.guideExit(0, x, z, radius, dir)).toBe(true);
    expect(dir.z).toBeGreaterThan(0.3);
  }
});
