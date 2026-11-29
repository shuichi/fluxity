import { describe, expect, it } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { AgentData } from '../simulation/AgentData';
import { DoorwayClearance } from '../simulation/DoorwayClearance';
import { Navigation } from '../simulation/Navigation';
import { SidewalkStallRecovery } from '../simulation/SidewalkStallRecovery';
import { Simulation } from '../simulation/Simulation';
import { SpatialGrid } from '../simulation/SpatialGrid';
import { DEFAULT_CONFIG, FIXED_DT } from '../types';

const bounds = { minX: -30, maxX: 30, minZ: -2, maxZ: 2 };
const strip = [{ rings: [[{ x: -30, z: -2 }, { x: 30, z: -2 }, { x: 30, z: 2 }, { x: -30, z: 2 }]] }];
const navigation = new Navigation({ ...shibuya, bounds, obstacles: [],
  urbanMap: { ...shibuya.urbanMap!, sidewalks: strip, walkable: strip },
  targets: [{ x: 25, z: 0 }, { x: -25, z: 0 }], spawnTargets: undefined, targetTransitions: undefined,
  spawnZones: [{ x: 0, z: 0, width: 2, depth: 2 }] });

function sidewalk(seed = 42, map = navigation) {
  const agents = new AgentData(12);
  const grid = new SpatialGrid(map.scenario.bounds, agents.count);
  const controller = new SidewalkStallRecovery(agents, map, grid, seed);
  const eligible = new Uint8Array(agents.count).fill(1);
  agents.preferredSpeed.fill(1.35);
  agents.radius.fill(0.25);
  for (let id = 0; id < agents.count; id++) {
    agents.current.x[id] = (id % 4 - 1.5) * 0.6;
    agents.current.z[id] = (Math.floor(id / 4) - 1) * 0.55;
    agents.targetId[id] = id % map.goals.length;
    agents.targetX[id] = map.goals[agents.targetId[id]].x;
    agents.id[id] = id;
  }
  function sample(time: number) {
    grid.rebuild(agents.current.x, agents.current.z, agents.count);
    controller.update(time, id => !!eligible[id]);
  }
  function direction(id: number) {
    const out = { x: 0, z: 0 };
    return controller.guide(id, out) ? out : undefined;
  }
  return { agents, eligible, sample, direction, controller, grid };
}

describe('sidewalk group dispersal', () => {
  it('expands contact checks only beside a current refuge walker and releases the cells afterward', () => {
    const { controller, agents, grid, sample } = sidewalk();
    for (let second = 0; second <= 30; second++) sample(second);
    controller.updateDispersalNeighborhood();
    const here = grid.cells[0];
    expect(controller.dispersalNeighborhood[here]).toBe(1);
    expect(controller.dispersalNeighborhood[here + 1]).toBe(1);
    expect(controller.dispersalNeighborhood[grid.cellAt(22, 0)]).toBe(0);
    for (const id of agents.id) controller.cancel(id);
    controller.updateDispersalNeighborhood();
    expect(controller.dispersalNeighborhood.some(value => value !== 0)).toBe(false);
  });

  it('can step away from a crowded storefront cell while respecting the closest neighbor', () => {
    const a = new AgentData(150), grid = new SpatialGrid(bounds, a.count);
    const clearance = new DoorwayClearance([{ id: 'door', kind: 'door', width: 1,
      approach: { x: 0, z: 0 }, end: { x: 0, z: 2 } }], grid, a, navigation);
    a.scale.fill(1); a.radius.fill(0.25);
    // These walkers share a broad-phase cell, outside the actual reach of this step.
    a.current.z.fill(1.5); a.current.z[0] = 0;
    a.current.x[149] = 0.52; a.current.z[149] = 0;
    grid.rebuild(a.current.x, a.current.z, a.count);
    const step = { x: 0, z: 0 };
    clearance.limit(0, -0.05, 0, 1 / 30, step, true, true);
    expect(step.x).toBeCloseTo(-0.05);
    clearance.limit(0, 0.05, 0, 1 / 30, step, true, true);
    expect(step.x).toBeGreaterThan(0);
    expect(step.x).toBeLessThanOrEqual(0.02);
  });

  it('gives every stalled walker a repeatable escape direction while retaining their different destinations', () => {
    const first = sidewalk(), replay = sidewalk();
    const goals = first.agents.targetX.slice();
    for (let second = 0; second < 30; second++) { first.sample(second); replay.sample(second); }
    expect(first.agents.id.some(id => first.direction(id) !== undefined)).toBe(false);
    for (let second = 30; second <= 32; second++) { first.sample(second); replay.sample(second); }
    const directions = Array.from(first.agents.id, id => first.direction(id));
    expect(directions).toEqual(Array.from(replay.agents.id, id => replay.direction(id)));
    expect(directions).not.toContain(undefined);
    expect(directions.some(out => out!.x > 0)).toBe(true);
    expect(directions.some(out => out!.x < 0)).toBe(true);
    expect(first.agents.targetX).toEqual(goals);
    for (const id of first.agents.id) expect(first.agents.targetId[id]).toBe(id % 2);
  });

  it('excludes legitimate waits, reused slots and walkers that left the area and came back', () => {
    const { agents, eligible, sample, direction } = sidewalk();
    eligible[0] = 0;
    for (let second = 0; second <= 32; second++) {
      if (second === 18) agents.generation[1]++;
      agents.current.x[2] = second === 17 ? 5 : 0;
      sample(second);
    }
    for (const id of [0, 1, 2]) expect(direction(id)).toBeUndefined();
    expect(direction(3)).toBeDefined();
    agents.generation[3]++;
    expect(direction(3)).toBeUndefined();
    eligible[4] = 0;
    sample(33);
    expect(direction(4)).toBeUndefined();
  });

  it('includes the walker whose only stalled neighbor belongs to an adjacent circle', () => {
    const { agents, eligible, controller, sample, direction } = sidewalk();
    eligible.fill(0, 4);
    agents.current.x.set([0, 0.1, 4.9, 9.8]);
    agents.current.z.fill(0);
    const reported: number[] = [];
    controller.onGroup = (_time, _x, _z, _radius, members) => reported.push(...members);
    for (let second = 0; second <= 30; second++) sample(second);
    expect(reported.sort()).toEqual([0, 1, 2, 3]);
    for (const id of reported) expect(direction(id)).toBeDefined();
  });

  it('walks around several sidewalk corners when the group has no direct line to a refuge', () => {
    const corners = [[-3.2, -0.8], [1.6, -0.8], [1.6, 3.3], [-1.5, 3.3], [-1.5, 15],
      [-3.3, 15], [-3.3, 1.7], [0, 1.7], [0, 0.8], [-3.2, 0.8]];
    const pavement = [{ rings: [corners.map(([x, z]) => ({ x, z }))] }];
    const map = new Navigation({ ...navigation.scenario,
      bounds: { minX: -8, maxX: 8, minZ: -5, maxZ: 18 }, navigationCellSize: 0.5,
      urbanMap: { ...navigation.scenario.urbanMap!, sidewalks: pavement, walkable: pavement },
      targets: [{ x: -2.35, z: 14 }], spawnZones: [{ x: -2.35, z: 14, width: 1, depth: 1 }],
    });
    const { agents, eligible, controller, sample, direction } = sidewalk(42, map);
    eligible.fill(0, 2);
    agents.current.x.set([-2.5, -2.0]); agents.current.z.fill(0);
    let center = { x: NaN, z: NaN };
    controller.onGroup = (_time, x, z) => { center = { x, z }; };
    for (let second = 0; second <= 30; second++) sample(second);
    expect(controller.totalAssigned).toBe(2);
    const out = { x: 0, z: 0 }, clearance = agents.radius[0] + 0.015;
    const turned = [false, false];
    for (let tick = 1; tick <= 600; tick++) {
      for (let id = 0; id < 2; id++) {
        const d = direction(id);
        if (!d) continue;
        const x = agents.current.x[id], z = agents.current.z[id];
        map.urban!.constrain(x, z, x + d.x / 30, z + d.z / 30, clearance, true, out);
        agents.current.x[id] = out.x; agents.current.z[id] = out.z;
        if (out.x > 0 && out.z > 0.8) turned[id] = true;
      }
      if (tick % 30 === 0) sample(30 + tick / 30);
    }
    for (let id = 0; id < 2; id++) {
      expect(turned[id]).toBe(true);
      expect(agents.current.x[id]).toBeLessThan(-1.5);
      expect(agents.current.z[id]).toBeGreaterThan(5);
      expect(Math.hypot(agents.current.x[id] - center.x, agents.current.z[id] - center.z)).toBeGreaterThan(5);
      expect(direction(id)).toBeUndefined();
    }
  });

  it('walks to the refuges in normal simulation steps, then resumes the original trip', () => {
    let blocked = true;
    const sim = new Simulation({ ...DEFAULT_CONFIG, count: 12, crowdPreset: 'none', signalMode: 'pedestrian' }, {
      compute(id, agents, _grid, direction, _settings, out) {
        const speed = blocked ? 0 : agents.preferredSpeed[id];
        out.x = speed * direction.x; out.z = speed * direction.z;
      },
    }, { ...navigation.scenario, targetSpread: 0, spawnTargets: [0], targetTransitions: [1, 0],
      forecourtRouting: false, portals: undefined, scramble: undefined, vehicleLanes: undefined });
    const a = sim.agents;
    for (const id of a.id) {
      a.current.x[id] = (id % 4 - 1.5) * 0.6;
      a.current.z[id] = (Math.floor(id / 4) - 1) * 0.55;
    }
    a.current.vx.fill(0); a.current.vz.fill(0);
    for (let step = 0; step < 32 / FIXED_DT; step++) sim.step();
    expect(sim.sidewalkRecovery!.totalAssigned).toBe(a.count);
    const trips = a.targetId.slice();
    blocked = false;
    let furthestLeft = 0;
    for (let step = 0; step < 15 / FIXED_DT; step++) {
      sim.step();
      furthestLeft = Math.min(furthestLeft, ...a.current.x);
      for (const id of a.id) expect(navigation.urban!.isSidewalk(a.current.x[id], a.current.z[id], a.radius[id])).toBe(true);
    }
    expect(furthestLeft).toBeLessThan(-4);
    expect(a.id.some(id => sim.sidewalkRecovery!.isActive(id))).toBe(false);
    expect(a.targetId).toEqual(trips);
    expect(sim.arrivals).toBe(0);
    for (let step = 0; step < 32 / FIXED_DT && !sim.arrivals; step++) sim.step();
    expect(sim.arrivals).toBeGreaterThan(0);
  });
});
