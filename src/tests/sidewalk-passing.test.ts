import { describe, expect, it } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { AgentData } from '../simulation/AgentData';
import { Navigation } from '../simulation/Navigation';
import { SidewalkPassing } from '../simulation/SidewalkPassing';
import { SpatialGrid } from '../simulation/SpatialGrid';

function rectangle(minX: number, maxX: number, minZ: number, maxZ: number) {
  return [{ x: minX, z: minZ }, { x: maxX, z: minZ }, { x: maxX, z: maxZ }, { x: minX, z: maxZ }];
}

function sidewalkEncounter(wall = false) {
  const bounds = { minX: -12, maxX: 12, minZ: -4, maxZ: 4 };
  const rings = [rectangle(-12, 12, -4, 4)];
  if (wall) rings.push(rectangle(0.7, 1, -1.2, 1.2));
  const surface = [{ rings }];
  const nav = new Navigation({ ...shibuya, bounds, obstacles: [], navigationCellSize: 0.5,
    urbanMap: { ...shibuya.urbanMap!, walkable: surface, sidewalks: surface },
    targets: [{ x: 8, z: 0 }], targetTransitions: undefined, spawnTargets: undefined,
    spawnZones: [{ x: -8, z: 0, width: 1, depth: 1 }] });
  const a = new AgentData(3), g = new SpatialGrid(bounds, a.count);
  a.radius.fill(0.25); a.targetX.fill(8); a.preferredSpeed.fill(1);
  a.current.x.set([0.1, 1.35, 2.1]); a.current.vx.set([1, -1, -1]);
  g.rebuild(a.current.x, a.current.z, a.count);
  const passing = new SidewalkPassing(nav, g, a);
  const route = { x: 1, z: 0 };
  return { a, g, nav, passing, route };
}

describe('passing a slow or opposing stream on a sidewalk', () => {
  it('starts a walkable sidestep before contact and releases it when the encounter ends', () => {
    const { a, nav, passing, route } = sidewalkEncounter();
    passing.guide(0, 0, route);
    expect(route.x).toBeGreaterThan(0);
    expect(Math.abs(route.z)).toBeGreaterThan(0.3);
    expect(nav.urban!.sidewalks.lineInside(0.1, 0, 0.1 + route.x * 1.6, route.z * 1.6, 0.265)).toBe(true);
    passing.reset(0);
    route.x = 1; route.z = 0;
    passing.guide(0, 1, route);
    expect(route).toEqual({ x: 1, z: 0 });
    a.current.vx.fill(1);
    passing.guide(0, 15, route);
    expect(route).toEqual({ x: 1, z: 0 });
  });

  it('keeps the route when the approaching people are behind a wall', () => {
    const { passing, route } = sidewalkEncounter(true);
    passing.guide(0, 0, route);
    expect(route).toEqual({ x: 1, z: 0 });
  });

  it('reads oncoming traffic across grid cells and follows a stream moving at the same speed', () => {
    const { a, g, passing } = sidewalkEncounter();
    a.current.x.set([-0.1, 2.5, 3.1]);
    g.rebuild(a.current.x, a.current.z, a.count);
    expect(g.counts[g.cells[0]]).toBe(1);
    const meeting = { x: 1, z: 0 };
    passing.guide(0, 0, meeting);
    expect(Math.abs(meeting.z)).toBeGreaterThan(0.3);

    a.current.vx.fill(1);
    const following = { x: 1, z: 0 };
    passing.guide(0, 15, following);
    expect(following).toEqual({ x: 1, z: 0 });
  });

  it('holds its passing side through a small change in the position of the opposing stream', () => {
    const { a, g, passing } = sidewalkEncounter();
    function review(step: number, offset: number) {
      a.current.z.fill(offset, 1);
      g.rebuild(a.current.x, a.current.z, a.count);
      const route = { x: 1, z: 0 };
      passing.guide(0, step, route);
      return Math.sign(route.z);
    }
    expect(review(0, 0.06)).toBe(-1);
    expect(review(15, -0.06)).toBe(-1);
    passing.reset(0);
    expect(review(30, -0.06)).toBe(1);
  });

  it('keeps the assigned approach when the destination itself is crowded', () => {
    const { a, passing, route } = sidewalkEncounter();
    a.targetX[0] = 2.8;
    passing.guide(0, 0, route);
    expect(route).toEqual({ x: 1, z: 0 });
  });
});
