import { expect, it, vi } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { FIXED_DT, type Point2, type Polygon2, type Scenario } from '../types';
import { AgentData } from '../simulation/AgentData';
import { CrossingExits } from '../simulation/CrossingExits';
import { CrossingClearance } from '../simulation/CrossingClearance';
import { Navigation } from '../simulation/Navigation';
import { SpatialGrid } from '../simulation/SpatialGrid';
import { PolygonRegion } from '../simulation/UrbanGeometry';
import { VehicleTraffic } from '../simulation/VehicleTraffic';
import { syntheticShibuya } from './fixtures/synthetic-shibuya';

function polygon(vertices: [number, number][]): Polygon2 {
  return { rings: [vertices.map(([x, z]) => ({ x, z }))] };
}

const crossings = shibuya.scramble!.crosswalks.map((mark, index) => ({ mark, index }));
it.each(crossings)('provides a reachable curb from the road beside crossing $index', ({ mark, index }) => {
  const nav = new Navigation(shibuya), urban = nav.urban!, exits = new CrossingExits(nav, new SpatialGrid(shibuya.bounds, 1));
  const dx = mark.to.x - mark.from.x, dz = mark.to.z - mark.from.z, length = Math.hypot(dx, dz);
  const point = (fraction: number, offset: number) => ({
    x: mark.from.x + fraction * dx + offset * dz / length,
    z: mark.from.z + fraction * dz - offset * dx / length,
  });
  const radius = 0.3, landing = { x: 0, z: 0 }, next = { x: 0, z: 0 };
  for (const sign of [-1, 1]) {
    const half = mark.width / 2;
    // The south crossing's outer shoulder clears the terminal island east of its midpoint.
    const fraction = index === 1 && sign < 0 ? 0.7 : 0.5;
    const painted = point(fraction, sign * (half - 1)), shoulder = point(fraction, sign * (half + 1.4));
    expect(urban.detourLine(painted.x, painted.z, shoulder.x, shoulder.z, radius)).toBe(true);
    expect(urban.crossingLine(painted.x, painted.z, shoulder.x, shoulder.z, radius)).toBe(false);
    expect(urban.needsDetourClearance(shoulder.x, shoulder.z, radius)).toBe(true);
    expect(urban.occupiesCrossing(shoulder.x, shoulder.z, radius)).toBe(true);
    expect(exits.choose(shoulder.x, shoulder.z, radius, landing, next)).toBe(true);
    expect(urban.isSidewalk(landing.x, landing.z, radius)).toBe(true);
    expect(nav.lineOfSight(shoulder.x, shoulder.z, next.x, next.z, radius, true)).toBe(true);
    expect(exits.waypoint(shoulder.x, shoulder.z, radius, landing.x, landing.z, next)).toBe(true);
  }
});

it('finds a sidewalk from the asphalt behind the south terminal island and keeps a committed bank past a stopped car', () => {
  const nav = new Navigation(shibuya), urban = nav.urban!, people = new AgentData(1);
  const x = -13, z = 25, radius = 0.28;
  people.current.x[0] = people.next.x[0] = x; people.current.z[0] = people.next.z[0] = z;
  people.scale[0] = 1.06;
  const traffic = new VehicleTraffic(42, people, shibuya.vehicleLanes!);
  for (let step = 0; step < 900; step++) traffic.step(FIXED_DT, { eastWest: 'red', northSouth: 'red' });
  const blocked = (sx: number, sz: number, tx: number, tz: number) => traffic.blocksWalker(0, sx, sz, tx, tz);
  const exits = new CrossingExits(nav, new SpatialGrid(shibuya.bounds, 1), blocked);
  const surface = new PolygonRegion(shibuya.scramble!.detourSurface!);
  expect(urban.occupiesCrossing(x, z, radius)).toBe(true);
  expect(urban.needsDetourClearance(x, z, radius)).toBe(true);
  const committed = { x: -26.2, z: 19.8 };
  // From the eastern tip of the island the direct line to this bank clips a bumper.
  expect(surface.lineInside(0.625, 22.375, committed.x, committed.z, radius)).toBe(true);
  expect(blocked(0.625, 22.375, committed.x, committed.z)).toBe(true);

  for (const landing of [{ x: 0, z: 0 }, committed]) {
    const next = { x: 0, z: 0 };
    let px = x, pz = z;
    const found = landing === committed
      ? exits.waypoint(px, pz, radius, landing.x, landing.z, next, true)
      : exits.choose(px, pz, radius, landing, next, undefined, true);
    expect(found).toBe(true);
    expect(surface.lineInside(px, pz, landing.x, landing.z, radius)).toBe(false);
    for (let leg = 0; leg < 12; leg++) {
      expect(surface.lineInside(px, pz, next.x, next.z, radius)).toBe(true);
      expect(blocked(px, pz, next.x, next.z)).toBe(false);
      expect(Math.hypot(next.x - px, next.z - pz)).toBeGreaterThan(0.05);
      px = next.x; pz = next.z;
      if (urban.isSidewalk(px, pz, radius)) break;
      expect(exits.waypoint(px, pz, radius, landing.x, landing.z, next, true)).toBe(true);
    }
    expect(urban.sidewalks.lineInside(px, pz, landing.x, landing.z, radius)).toBe(true);
  }
});

it('finishes a stalled crossing in one stride when a shoulder is still over the curb', () => {
  const nav = new Navigation(shibuya), exits = new CrossingExits(nav, new SpatialGrid(shibuya.bounds, 1));
  const x = 19.2, z = 12.5, radius = 0.27;
  const landing = { x: 16.375, z: 14.125 }, next = { x: 0, z: 0 };
  expect(nav.scramble!.isSidewalk(x, z)).toBe(true);
  expect(nav.scramble!.isSidewalk(x, z, radius)).toBe(false);
  expect(exits.reselect(x, z, radius, landing.x, landing.z, next)).toBe(true);
  expect(Math.hypot(next.x - x, next.z - z)).toBeLessThan(1);
  expect(nav.lineOfSight(x, z, next.x, next.z, radius)).toBe(true);
  expect(nav.scramble!.isSidewalk(next.x, next.z, radius)).toBe(true);
  // The walker is still in the same spot at the next stalled-progress review.
  const alternate = { x: 0, z: 0 };
  expect(exits.reselect(x, z, radius, next.x, next.z, alternate)).toBe(true);
  expect(Math.hypot(alternate.x - next.x, alternate.z - next.z)).toBeGreaterThan(0.6);
  expect(nav.lineOfSight(x, z, alternate.x, alternate.z, radius)).toBe(true);
  expect(nav.scramble!.isSidewalk(alternate.x, alternate.z, radius)).toBe(true);
});

it('waits without a landing, then finds a sidewalk through a gap beside two stopped queues', () => {
  const nav = new Navigation(shibuya), grid = new SpatialGrid(shibuya.bounds, 1), people = new AgentData(1);
  let x = -27, z = -2.65;
  const radius = 0.28, direction = { x: 0, z: 0 };
  people.scale[0] = 1;
  people.current.x[0] = people.next.x[0] = x; people.current.z[0] = people.next.z[0] = z;
  const lanes = [-5.6, 0.3].map(z => ({ axis: 'eastWest' as const, start: { x: -54.45, z }, end: { x: 40, z },
    stop: 33.2, clear: 55 }));
  const cars = new VehicleTraffic(42, people, lanes);
  for (let step = 0; step < 900; step++) cars.step(FIXED_DT, { eastWest: 'red', northSouth: 'red' });
  const clearance = new CrossingClearance(nav, grid, 1, cars);
  const guide = () => clearance.guide(0, x, z, radius, FIXED_DT, 1.35, direction);
  const closed = vi.spyOn(cars, 'blocksWalker').mockReturnValue(true);
  for (let step = 0; step < 3 / FIXED_DT; step++) {
    guide();
    expect(direction).toEqual({ x: 0, z: 0 });
    expect(clearance.landingX[0]).toBeNaN();
  }
  closed.mockRestore();
  // Both queues still cut across the painted stripe. The opening lies out on the road.
  for (let step = 0; step < 3 / FIXED_DT && !Number.isFinite(clearance.waypointX[0]); step++) guide();
  expect(clearance.roadAccess[0]).toBe(1);
  for (let leg = 0; leg < 12 && !nav.urban!.isSidewalk(x, z, radius); leg++) {
    const tx = clearance.waypointX[0], tz = clearance.waypointZ[0];
    expect(nav.urban!.detourLine(x, z, tx, tz, radius)).toBe(true);
    expect(cars.blocksWalker(0, x, z, tx, tz)).toBe(false);
    x = tx; z = tz;
    guide();
  }
  expect(nav.urban!.isSidewalk(x, z, radius)).toBe(true);
});

it('backs away from a blocked queue, then takes a car-clear route to the same southwest sidewalk', () => {
  const nav = new Navigation(shibuya), grid = new SpatialGrid(shibuya.bounds, 1);
  const start = { x: -20.4858093, z: 20.2595882 }, curb = { x: -22.625, z: 18.625 };
  const people = new AgentData(1);
  people.scale[0] = 1.0916351;
  const radius = people.scale[0] * 0.25 + 0.015;
  const cars = new VehicleTraffic(42, people, shibuya.vehicleLanes!);
  for (let step = 0; step < 900; step++) cars.step(FIXED_DT, { eastWest: 'red', northSouth: 'red' });
  const blocked = (x: number, z: number, tx: number, tz: number) => cars.blocksWalker(0, x, z, tx, tz);
  const exits = new CrossingExits(nav, grid, blocked);
  const next = { x: 0, z: 0 }, landing = { x: 0, z: 0 };
  expect(exits.bypass(start.x, start.z, radius, curb.x, curb.z, 1.35, 1.35, landing, next)).toBe(false);
  // The direct line fits. A step deflected toward the stopped northbound car is vetoed.
  expect(exits.visible(start.x, start.z, curb.x, curb.z, radius, true)).toBe(true);
  expect(blocked(start.x, start.z, start.x - 0.00414, start.z - 0.00085)).toBe(true);
  for (let i = 0; i < grid.counts.length; i++) {
    const px = grid.bounds.minX + (i % grid.columns + 0.5) * grid.cellSize;
    const pz = grid.bounds.minZ + (Math.floor(i / grid.columns) + 0.5) * grid.cellSize;
    if (Math.hypot(px - curb.x, pz - curb.z) < 4) grid.counts[i] = 95;
  }
  const clearance = new CrossingClearance(nav, grid, 1, cars, undefined, true);
  const direction = { x: 0, z: 0 };
  clearance.guide(0, start.x, start.z, radius, FIXED_DT, 1.35, direction, undefined, curb);
  expect(clearance.bypassLanding(0)).toBeUndefined();
  for (let step = 0; step < 65; step++) {
    clearance.observeStep(0, false, true);
    clearance.guide(0, start.x, start.z, radius, FIXED_DT, 1.35, direction);
  }
  const via = { x: clearance.waypointX[0], z: clearance.waypointZ[0] };
  const end = { x: clearance.landingX[0], z: clearance.landingZ[0] };
  expect(clearance.bypassLanding(0)).toEqual(end);
  expect(clearance.roadAccess[0]).toBe(1);
  expect((via.x - start.x) * (curb.x - start.x) + (via.z - start.z) * (curb.z - start.z)).toBeLessThan(0);
  expect(nav.urban!.occupiesCrossing(via.x, via.z, radius)).toBe(true);
  expect(exits.visible(start.x, start.z, via.x, via.z, radius, true)).toBe(true);
  expect(exits.visible(via.x, via.z, end.x, end.z, radius, true)).toBe(true);
  const bank = shibuya.urbanMap!.sidewalks.map(p => new PolygonRegion([p])).find(p => p.contains(curb.x, curb.z))!;
  expect(bank.contains(end.x, end.z, radius)).toBe(true);
  expect(grid.counts[grid.cellAt(end.x, end.z)]).toBe(0);
  clearance.guide(0, via.x, via.z, radius, FIXED_DT, 1.35, direction);
  expect([clearance.waypointX[0], clearance.waypointZ[0]]).toEqual([end.x, end.z]);
  // A vehicle temporarily cuts off every leg. Keep the chosen bank and retry
  // the assigned landing even when a crowded first stride rules out new bypasses.
  grid.counts.fill(95);
  const obstruction = vi.spyOn(cars, 'blocksWalker').mockReturnValue(true);
  clearance.guide(0, via.x, via.z, radius, FIXED_DT, 1.35, direction);
  expect(clearance.waypointX[0]).toBeNaN();
  obstruction.mockRestore();
  for (let step = 0; step < 65; step++) clearance.guide(0, via.x, via.z, radius, FIXED_DT, 1.35, direction);
  expect([clearance.waypointX[0], clearance.waypointZ[0]]).toEqual([end.x, end.z]);
  expect(clearance.bypassLanding(0)).toEqual(end);
  // If this finite leg also fails for two reviews, the usual same-bank landing search reopens.
  for (let step = 0; step < 130; step++) clearance.guide(0, via.x, via.z, radius, FIXED_DT, 1.35, direction);
  expect(clearance.bypassLanding(0)).toBeUndefined();
  expect(bank.contains(clearance.landingX[0], clearance.landingZ[0], radius)).toBe(true);
  expect(clearance.runningToExit(0)).toBe(true);
  clearance.observeStep(0, true);
  expect(clearance.runningToExit(0)).toBe(false);
});

it('follows a bend when the only reachable sidewalk is hidden at the first red step', () => {
  const bounds = { minX: -3, minZ: -3, maxX: 12, maxZ: 12 };
  const scenario: Scenario = {
    id: 'shibuya', name: 'Bent crossing', description: '', bounds, obstacles: [], navigationCellSize: 0.5,
    targets: [{ x: -1, z: 0 }, { x: 8, z: 10 }], spawnZones: [{ x: -1, z: 0, width: 1, depth: 1 }],
    urbanMap: {
      schemaVersion: 1, renderBounds: bounds, origin: { latitude: 0, longitude: 0, crs: 'local' },
      walkable: [polygon([[-2,-1],[9,-1],[9,11],[7,11],[7,1],[-2,1]])],
      sidewalks: [polygon([[7,8],[9,8],[9,11],[7,11]])],
      roads: [], buildingFootprints: [], statistics: { buildings: 0, lod1Buildings: 0, lod2Buildings: 0, triangles: 0 },
      mesh: { vertices: '', indices: '', vertexCount: 0, indexCount: 0, vertexSha256: '', indexSha256: '' },
    },
  };
  const nav = new Navigation(scenario), exits = new CrossingExits(nav, new SpatialGrid(bounds, 1));
  const landing: Point2 = { x: 0, z: 0 }, waypoint = { x: 0, z: 0 };
  const radius = 0.25;
  let x = 3, z = 0;
  expect(exits.choose(x, z, radius, landing, waypoint)).toBe(true);
  expect(landing.z).toBeGreaterThan(8);
  expect(nav.lineOfSight(x, z, landing.x, landing.z, radius)).toBe(false);
  for (let leg = 0; leg < 6; leg++) {
    expect(nav.lineOfSight(x, z, waypoint.x, waypoint.z, radius)).toBe(true);
    x = waypoint.x; z = waypoint.z;
    if (x === landing.x && z === landing.z) break;
    expect(exits.waypoint(x, z, radius, landing.x, landing.z, waypoint)).toBe(true);
  }
  expect({ x, z }).toEqual(landing);
  expect(nav.scramble!.isSidewalk(x, z, radius)).toBe(true);
});

it('picks the nearer bank on a diagonal even a few centimeters from the midpoint', () => {
  const nav = new Navigation(syntheticShibuya), grid = new SpatialGrid(syntheticShibuya.bounds, 1);
  const exits = new CrossingExits(nav, grid), landing = { x: 0, z: 0 }, waypoint = { x: 0, z: 0 };
  for (const sign of [-1, 1]) {
    // A dense queue on the near bank must never send someone to the opposite bank.
    grid.counts.fill(0);
    grid.counts[grid.cellAt(18.28 * sign, -18.28 * sign)] = 100;
    expect(exits.choose(0.035 * sign, -0.035 * sign, 0.27, landing, waypoint)).toBe(true);
    expect(landing.x * sign).toBeGreaterThan(18);
    expect(landing.z * sign).toBeLessThan(-18);
    expect(waypoint).toEqual(landing);
  }
});

it("uses the closest adjacent curb on Shibuya's shared diagonal and straight crossing approach", () => {
  const nav = new Navigation(shibuya), exits = new CrossingExits(nav, new SpatialGrid(shibuya.bounds, 1));
  const x = 19.2, z = 12.5, radius = 0.27, landing = { x: 0, z: 0 }, waypoint = { x: 0, z: 0 };
  expect(nav.scramble!.isSidewalk(x, z)).toBe(true);
  expect(nav.scramble!.isSidewalk(x, z, radius)).toBe(false);
  expect(exits.choose(x, z, radius, landing, waypoint)).toBe(true);
  expect(nav.scramble!.isSidewalk(landing.x, landing.z, radius)).toBe(true);
  expect(Math.hypot(landing.x - x, landing.z - z)).toBeLessThan(0.3);
});

it('lets a stalled walker use the open part of the same Shibuya bank past a packed corner', () => {
  const nav = new Navigation(shibuya), grid = new SpatialGrid(shibuya.bounds, 1);
  const exits = new CrossingExits(nav, grid), first = { x: 0, z: 0 }, alternate = { x: 0, z: 0 };
  const x = -18.9, z = 17.28, radius = 0.27;
  expect(exits.choose(x, z, radius, first, alternate)).toBe(true);
  const bank = shibuya.urbanMap!.sidewalks.map(p => new PolygonRegion([p])).find(p => p.contains(first.x, first.z, radius))!;
  for (let cz = 10; cz < 21; cz += 0.3) for (let cx = -22; cx < -18; cx += 0.3) {
    grid.counts[grid.cellAt(cx, cz)] = 85;
  }
  expect(exits.reselect(x, z, radius, first.x, first.z, alternate)).toBe(true);
  expect(bank.contains(alternate.x, alternate.z, radius)).toBe(true);
  expect(nav.lineOfSight(x, z, alternate.x, alternate.z, radius)).toBe(true);
  expect(grid.counts[grid.cellAt(alternate.x, alternate.z)]).toBe(0);
});

it('keeps the southwest curb reachable across the seam between the road and sidewalk', () => {
  const nav = new Navigation(shibuya);
  const x = -23.339244842529297, z = 20.530488967895508, radius = 0.24680432617664338;
  // A folded edge in the rounded surface used to obstruct this straight approach.
  expect(nav.lineOfSight(x, z, -22.82927131652832, 18.863954544067383, radius, true)).toBe(true);
});

it('finds the near bank around an obstructed mouth after being pushed outside the Shibuya markings', () => {
  const nav = new Navigation(shibuya), exits = new CrossingExits(nav, new SpatialGrid(shibuya.bounds, 1));
  const x = -23.34, z = 20.53, radius = 0.24;
  // This landing lies around the bend beyond the western end of the crossing.
  const old = { x: -26, z: 22 }, landing = { x: 0, z: 0 }, waypoint = { x: 0, z: 0 };
  const bank = shibuya.urbanMap!.sidewalks.map(p => new PolygonRegion([p])).find(p => p.contains(old.x, old.z))!;
  expect(nav.urban!.canPassOnCrossing(x, z, radius)).toBe(true);
  expect(nav.lineOfSight(x, z, old.x, old.z, radius, true)).toBe(false);
  expect(exits.choose(x, z, radius, landing, waypoint)).toBe(true);
  expect(bank.contains(landing.x, landing.z, radius)).toBe(true);
  expect(exits.recoverLanding(x, z, radius, old.x, old.z, landing, waypoint)).toBe(true);
  expect(bank.contains(landing.x, landing.z, radius)).toBe(true);
  expect(nav.lineOfSight(x, z, waypoint.x, waypoint.z, radius, true)).toBe(true);
  expect(Math.hypot(waypoint.x - x, waypoint.z - z)).toBeGreaterThan(0);
});
