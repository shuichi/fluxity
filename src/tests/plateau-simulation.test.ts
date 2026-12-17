import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, FIXED_DT } from '../types';
import { legacyShibuya, shibuya } from '../scenarios/shibuya';
import { Navigation } from '../simulation/Navigation';
import { Simulation } from '../simulation/Simulation';
import { Steering } from '../simulation/Steering';
import { doorwayRadius } from '../simulation/DoorwayClearance';
import { ActivityRole } from '../simulation/ShibuyaActivities';
import { PolygonRegion } from '../simulation/UrbanGeometry';

function invalidPositions(simulation: Simulation): number {
  const a = simulation.agents;
  let invalid = 0;
  for (let i = 0; i < a.count; i++) {
    const x = a.current.x[i], z = a.current.z[i];
    const urban = simulation.navigation.urban!;
    if (!simulation.navigation.isFree(x, z, a.radius[i]) && !simulation.isInPortalLane(i)
      && !urban.canPassOnCrossing(x, z, a.radius[i]) && !urban.needsDetourClearance(x, z, a.radius[i])) invalid++;
    if (!Number.isFinite(a.current.x[i] + a.current.z[i] + a.current.heading[i])) invalid++;
    let cap = a.preferredSpeed[i] * 1.12;
    const activities = simulation.activities, role = activities?.role[i];
    if (activities && (role === ActivityRole.Runner || role === ActivityRole.Companion)) {
      const pace = role === ActivityRole.Companion ? 1.32 : Math.max(1, activities.pace[i]);
      // A runner ending a sprint can shed up to 3.8 m/s² towards the new cap.
      cap = Math.max(cap * pace, Math.hypot(a.next.vx[i], a.next.vz[i]) - 3.8 * FIXED_DT);
    }
    if (Math.hypot(a.current.vx[i], a.current.vz[i]) > cap + 0.01) invalid++;
  }
  return invalid;
}

describe('PLATEAU Shibuya pedestrian map', () => {
  it('connects every active cell to every destination and keeps spawn cells on sidewalks', () => {
    const navigation = new Navigation(shibuya);
    expect(shibuya.urbanMap?.statistics.lod2Buildings).toBeGreaterThan(0);
    expect(navigation.spawnCells.length).toBeGreaterThan(1000);
    expect(navigation.fields.length).toBe(shibuya.targets.length);
    for (const target of shibuya.targets) expect(navigation.isSpawnable(target.x, target.z, 0.3)).toBe(true);
    let disconnected = 0;
    for (const field of navigation.fields) for (let cell = 0; cell < navigation.walkable.length; cell++) {
      if (navigation.walkable[cell] && !Number.isFinite(field.costs[cell])) disconnected++;
    }
    expect(disconnected).toBe(0);
  });

  it.each(['none', 'mixed'] as const)('holds 1,000 pedestrians on sidewalks at red and releases crossing flows on green (%s)', crowdPreset => {
    const simulation = new Simulation({ ...DEFAULT_CONFIG, count: 1000, signalMode: 'allRed', crowdPreset });
    const a = simulation.agents, geometry = simulation.navigation.scramble!;
    for (let step = 0; step < 120; step++) simulation.step();
    let incursions = 0;
    for (let i = 0; i < a.count; i++) {
      if (!geometry.isSidewalk(a.current.x[i], a.current.z[i], a.radius[i]) && !simulation.isInPortalLane(i)) incursions++;
    }
    expect(incursions).toBe(0); expect(invalidPositions(simulation)).toBe(0);
    expect(simulation.signal?.waiting).toBeGreaterThan(0);
    simulation.updateSettings({ signalMode: 'pedestrian' });
    for (let step = 0; step < 600 && simulation.signal!.pedestrian === 'red'; step++) {
      expect(simulation.signal!.crossing).toBe(0);
      simulation.step();
    }
    expect(simulation.signal!.pedestrian).toBe('green');
    for (let step = 0; step < 180; step++) simulation.step();
    expect(simulation.signal?.crossing).toBeGreaterThan(10);
    // Some initial trips end at a local storefront while others cross the junction.
    expect(simulation.arrivals).toBeGreaterThan(0);
    expect(simulation.stats.meanSpeed).toBeGreaterThan(0.3);
    expect(invalidPositions(simulation)).toBe(0);
  }, 15000);

  it('starts a crowd on both banks within walking distance of the first diagonal green', () => {
    const { agents: a } = new Simulation({ ...DEFAULT_CONFIG, count: 1000, seed: 42 });
    const diagonal = shibuya.scramble!.crosswalks[4];
    for (const [index, end] of [[1, diagonal.from], [3, diagonal.to]] as const) {
      const bank = shibuya.urbanMap!.sidewalks.map(p => new PolygonRegion([p])).find(p => p.contains(end.x, end.z))!;
      let nearby = 0;
      for (let id = index; id < a.count; id += shibuya.spawnZones.length) {
        const x = a.current.x[id], z = a.current.z[id];
        expect(bank.contains(x, z, a.radius[id] + 0.015)).toBe(true);
        if (Math.hypot(x - end.x, z - end.z) < 12) nearby++;
      }
      expect(nearby).toBeGreaterThan(50);
    }
  });

  it('completes repeated trips from the five spawn zones with a constant population', () => {
    const simulation = new Simulation({ ...DEFAULT_CONFIG, count: 5, signalMode: 'pedestrian', crowdPreset: 'none' });
    for (let step = 0; step < 6000; step++) {
      simulation.step();
      if (step % 100 === 0) {
        expect(invalidPositions(simulation)).toBe(0);
        expect(simulation.agents.count).toBe(5);
      }
    }
    expect(simulation.arrivals).toBeGreaterThanOrEqual(5);
    expect(simulation.agents.generation.reduce((sum, life) => sum + life, 0)).toBe(simulation.arrivals);
    expect(Math.max(...simulation.agents.stalledTime)).toBeLessThan(10);
  }, 10000);

  it('keeps all five storefront queues moving after the first crowd reaches them', () => {
    const sim = new Simulation({ ...DEFAULT_CONFIG, count: 300, walkingSpeed: 2.6, signalMode: 'pedestrian', seed: 42 }, undefined, legacyShibuya);
    const a = sim.agents, portals = sim.scenario.portals!;
    for (let step = 0; step < 1800; step++) sim.step();
    const visited = new Set<string>();
    const generation = a.generation.slice(), previousTarget = a.targetId.slice();
    for (let step = 0; step < 1800; step++) {
      generation.set(a.generation); previousTarget.set(a.targetId);
      sim.step();
      for (let i = 0; i < a.count; i++) {
        if (a.generation[i] !== generation[i]) visited.add(portals[previousTarget[i]].id);
      }
    }
    for (const door of portals.filter(p => p.kind === 'door')) expect(visited.has(door.id)).toBe(true);
    expect(a.count).toBe(300);
    expect(a.generation.reduce((sum, life) => sum + life, 0)).toBe(sim.arrivals);
  }, 30000);

  it('starts all 1,000 northwest walkers on their own sidewalk, including overflow beyond the start rectangle', () => {
    const config = { ...DEFAULT_CONFIG, count: 5000, seed: 42 };
    const { agents } = new Simulation(config), { x, z } = agents.current;
    const shop = shibuya.portals!.find(portal => portal.id === 'northwest-shop')!.approach;
    const sidewalk = shibuya.urbanMap!.sidewalks.map(polygon => new PolygonRegion([polygon]))
      .find(region => region.contains(shop.x, shop.z))!;
    const [zone] = shibuya.spawnZones;
    let assigned = 0, onSidewalk = 0, inRectangle = 0, smallestGap = Infinity;
    for (let i = 0; i < agents.count; i += shibuya.spawnZones.length) {
      assigned++;
      if (sidewalk.contains(x[i], z[i], agents.radius[i] + 0.015)) onSidewalk++;
      if (Math.abs(x[i] - zone.x) <= zone.width / 2 && Math.abs(z[i] - zone.z) <= zone.depth / 2) inRectangle++;
      for (let other = 0; other < i; other += shibuya.spawnZones.length) {
        const gap = Math.hypot(x[i] - x[other], z[i] - z[other])
          - doorwayRadius(agents.scale[i]) - doorwayRadius(agents.scale[other]);
        smallestGap = Math.min(smallestGap, gap);
      }
    }
    expect(assigned).toBe(1000);
    expect(onSidewalk).toBe(assigned);
    expect(inRectangle).toBeGreaterThan(0);
    expect(inRectangle).toBeLessThan(assigned);
    expect(smallestGap).toBeGreaterThanOrEqual(-0.0001);
    const replay = new Simulation(config);
    expect(replay.agents.current.x).toEqual(x);
    expect(replay.agents.current.z).toEqual(z);
  });

  it('caps the population at 5,000 with valid initial positions and bounded local work', () => {
    const simulation = new Simulation({ ...DEFAULT_CONFIG, count: 5001, signalMode: 'allRed' });
    const a = simulation.agents, geometry = simulation.navigation.scramble!;
    expect(a.count).toBe(5000);
    let invalid = 0;
    for (let i = 0; i < a.count; i++) {
      if (!geometry.isSidewalk(a.current.x[i], a.current.z[i], a.radius[i])
        || !simulation.navigation.isReachable(a.current.x[i], a.current.z[i], a.targetId[i])) invalid++;
    }
    expect(invalid).toBe(0);
    for (const door of shibuya.portals!.filter(portal => portal.kind === 'door')) {
      // Even when the original spawn zones overflow, the public apron starts clear.
      const nearby: number[] = [];
      for (let i = 0; i < a.count; i++) {
        if (Math.hypot(a.current.x[i] - door.approach.x, a.current.z[i] - door.approach.z) <= 3) nearby.push(i);
      }
      for (const [k, i] of nearby.entries()) for (const j of nearby.slice(k + 1)) {
        const distance = Math.hypot(a.current.x[i] - a.current.x[j], a.current.z[i] - a.current.z[j]);
        expect(distance).toBeGreaterThanOrEqual(doorwayRadius(a.scale[i]) + doorwayRadius(a.scale[j]) - 0.0001);
      }
    }
    for (let step = 0; step < 3; step++) simulation.step();
    expect(simulation.signal?.crossing).toBe(0);
    simulation.updateSettings({ signalMode: 'pedestrian' });
    for (let step = 0; step < 3; step++) simulation.step();
    expect(invalidPositions(simulation)).toBe(0);
    expect((simulation.avoidance as Steering).candidateChecks).toBeLessThanOrEqual(a.count * 96);
  }, 20000);
});
