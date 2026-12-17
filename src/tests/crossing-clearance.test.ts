import { describe, expect, it } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { CrossingClearance } from '../simulation/CrossingClearance';
import { CrosswalkFlow } from '../simulation/CrosswalkFlow';
import { Navigation } from '../simulation/Navigation';
import { Simulation } from '../simulation/Simulation';
import { SpatialGrid } from '../simulation/SpatialGrid';
import { SIGNAL_TIMINGS } from '../simulation/TrafficSignal';
import { DEFAULT_CONFIG, FIXED_DT, SNAPSHOT_STRIDE, VEHICLE_LENGTH } from '../types';
import { syntheticShibuya } from './fixtures/synthetic-shibuya';

function northbound(count = 1): Simulation {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count, signalMode: 'pedestrian' }, undefined, syntheticShibuya);
  const a = sim.agents;
  a.current.x[0] = -27; a.current.z[0] = -19;
  a.current.vx[0] = 0; a.current.vz[0] = a.preferredSpeed[0];
  a.current.heading[0] = 0;
  a.targetId[0] = 2; a.targetX[0] = -27; a.targetZ[0] = 52;
  return sim;
}

function approachOnGreen(sim: Simulation, z: number): void {
  for (let step = 0; step < 1500 && sim.agents.current.z[0] < z; step++) sim.step();
  expect(sim.agents.current.z[0]).toBeGreaterThanOrEqual(z);
  expect(sim.signal!.crossing).toBe(1);
}

function onSidewalk(sim: Simulation, id = 0): boolean {
  const a = sim.agents;
  return sim.navigation.scramble!.isSidewalk(a.current.x[id], a.current.z[id], a.radius[id] + 0.015);
}

function atWarning(sign: number, progress: number, acquireTrack = true): Simulation {
  const sim = northbound(), a = sim.agents;
  const tracks = new CrosswalkFlow(sim.navigation, 1, 42);
  const entrance = tracks.nearestLanding(sign, -27, -19 * sign);
  const exit = tracks.nearestLanding(-sign, -27, 19 * sign);
  a.current.z[0] = -19 * sign;
  a.targetId[0] = sign > 0 ? 2 : 0;
  a.targetZ[0] = 52 * sign;
  a.current.vz[0] = a.preferredSpeed[0] * sign;
  if (acquireTrack) sim.step();
  a.current.z[0] = entrance.z + progress * (exit.z - entrance.z);
  sim.updateSettings({ signalMode: 'eastWest' });
  sim.step();
  return sim;
}

describe('crossing clearance after the light turns red', () => {
  it.each(['baseline', 'enhanced'] as const)('%s reaches the far bank around a stopped line of cars spanning the west zebra', crowdModel => {
    // Keep the queue across the zebra for the entire crossing, including the red phase.
    const lane = { axis: 'eastWest' as const, start: { x: -54.45, z: -5.6 }, end: { x: 40, z: -5.6 },
      stop: 31 + VEHICLE_LENGTH / 2, clear: 55 };
    const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1, crowdModel, crowdPreset: 'none', signalMode: 'pedestrian' },
      undefined, { ...shibuya, vehicleLanes: [lane] });
    const a = sim.agents, traffic = sim['vehicles']!, flow = sim['crosswalkFlow']!, urban = sim.navigation.urban!;
    for (let step = 0; step < 900; step++) traffic.step(FIXED_DT, { eastWest: 'red', northSouth: 'red' });
    a.current.x[0] = -27; a.current.z[0] = -7.75;
    a.current.vx[0] = a.current.vz[0] = 0;
    const radius = a.radius[0] + 0.015, target = a.targetId[0];
    expect(flow.guide(0, a.generation[0], -27, -7.75, target, radius, { x: 0, z: 0 }, -1, 0, 1)).toBe(true);
    const far = flow.runningLanding(0, -27, -7.75, target)!;
    expect(traffic.blocksWalker(0, -27, -7.75, far.x, far.z)).toBe(true);
    sim.updateSettings({ signalMode: 'allRed' });
    let leftStripe = false;
    for (let step = 0; step < 20 / FIXED_DT && !onSidewalk(sim); step++) {
      const x = a.current.x[0], z = a.current.z[0];
      sim.step();
      const nx = a.current.x[0], nz = a.current.z[0];
      expect(traffic.blocksWalker(0, x, z, nx, nz)).toBe(false);
      expect(urban.detourLine(x, z, nx, nz, radius)).toBe(true);
      if (!urban.isWalkable(nx, nz, radius)) leftStripe = true;
    }
    expect(leftStripe).toBe(true);
    expect(onSidewalk(sim)).toBe(true);
    expect(urban.sidewalks.lineInside(a.current.x[0], a.current.z[0], far.x, far.z, radius)).toBe(true);
    expect(a.targetId[0]).toBe(target);
  });

  it('keeps the current leg visible through flashing and red until the whole body is on the sidewalk', () => {
    const sim = atWarning(1, 0.25);
    const first = sim.crossingWaypoints();
    expect(first).toHaveLength(4);
    expect(first.every(Number.isFinite)).toBe(true);
    expect(first[3]).toBeGreaterThan(first[1]);
    expect(sim.crossingWaypoints()).toBe(first);
    sim.updateSettings({ walkingSpeed: 0 });
    for (let tick = 0; tick < 15 / FIXED_DT; tick++) sim.step();
    expect(sim.signal!.pedestrian).toBe('red');
    expect(sim.crossingWaypoints()).toHaveLength(4);
    sim.updateSettings({ walkingSpeed: 1.35 });
    for (let tick = 0; tick < 30 / FIXED_DT && !onSidewalk(sim); tick++) {
      expect(sim.crossingWaypoints()).toHaveLength(4);
      sim.step();
    }
    expect(onSidewalk(sim)).toBe(true);
    expect(sim.crossingWaypoints()).toHaveLength(0);
  });

  it.each([-1, 1])('commits to the far bank at exactly 20 percent in direction %i and keeps running through red', sign => {
    const sim = atWarning(sign, 0.2), a = sim.agents;
    expect(sim.signal!.pedestrian).toBe('flashingGreen');
    expect(sign * a.preferredVZ[0]).toBeGreaterThan(2.2);
    // Hold the crosser through the warning and timed all-red interval.
    sim.updateSettings({ walkingSpeed: 0 });
    for (let step = 0; step < 15 / FIXED_DT; step++) sim.step();
    expect(sim.signal).toMatchObject({ pedestrian: 'red', eastWest: 'green', crossing: 1 });
    sim.updateSettings({ walkingSpeed: 1.35 });
    const snapshot = new Float32Array(SNAPSHOT_STRIDE);
    let ran = false;
    for (let step = 0; step < 30 / FIXED_DT && !onSidewalk(sim); step++) {
      sim.step();
      expect(sim.signal!.eastWest).toBe('green');
      sim.writeSnapshot(snapshot);
      if (snapshot[3] > 2.2 && sign * a.current.vz[0] > 2.2) ran = true;
    }
    expect(ran).toBe(true);
    expect(onSidewalk(sim)).toBe(true);
    expect(sign * a.current.z[0]).toBeGreaterThan(18);
    for (let step = 0; step < 60; step++) sim.step();
    sim.writeSnapshot(snapshot);
    expect(snapshot[3]).toBeGreaterThanOrEqual(0.06);
    expect(snapshot[3]).toBeLessThanOrEqual(2.2);
    expect(sim.signal!.eastWest).toBe('green');
  });

  it.each([-1, 1])('returns just below the 20 percent threshold in direction %i', sign => {
    const sim = atWarning(sign, 0.199), a = sim.agents;
    expect(sign * a.preferredVZ[0]).toBeLessThan(0);
    for (let step = 0; step < 300 && !onSidewalk(sim); step++) sim.step();
    expect(onSidewalk(sim)).toBe(true);
    expect(sign * a.current.z[0]).toBeLessThan(-18);
  });

  it.each([-1, 1])('recognizes the destination of a trip-field walker without a track in direction %i', sign => {
    const sim = atWarning(sign, 0.25, false);
    expect(sign * sim.agents.preferredVZ[0]).toBeGreaterThan(2.2);
  });

  it('finishes toward the opposite bank when crowd pressure has displaced a runner onto the diagonal stripe', () => {
    const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1, signalMode: 'pedestrian' }), a = sim.agents;
    const urban = sim.navigation.urban!, flow = sim['crosswalkFlow']!;
    const east = sim.scenario.scramble!.crosswalks[2];
    const midX = (east.from.x + east.to.x) / 2, midZ = (east.from.z + east.to.z) / 2;
    expect(flow.guide(0, 0, midX, midZ, a.targetId[0], 0.29, { x: 0, z: 0 }, -1, 0, -3)).toBe(true);
    // Observed east-stripe runner in the 5,000-person seed-42 simulation.
    a.current.x[0] = 15.17263; a.current.z[0] = 7.76273;
    a.current.vx[0] = a.current.vz[0] = 0;
    a.radius[0] = 0.27425;
    const radius = a.radius[0] + 0.015;
    const far = flow.runningLanding(0, a.current.x[0], a.current.z[0], a.targetId[0])!;
    expect(urban.isWalkable(a.current.x[0], a.current.z[0], radius)).toBe(true);
    expect(sim.navigation.lineOfSight(a.current.x[0], a.current.z[0], far.x, far.z, radius, true, false)).toBe(false);
    sim.updateSettings({ signalMode: 'allRed' });
    sim.step();
    expect(a.preferredVZ[0]).toBeLessThan(0);
    for (let step = 0; step < 900 && !onSidewalk(sim); step++) sim.step();
    expect(onSidewalk(sim)).toBe(true);
    expect(urban.sidewalks.lineInside(a.current.x[0], a.current.z[0], far.x, far.z, radius)).toBe(true);
  });

  it.each(['pedestrian', 'allRed'] as const)('recovers an unassigned pedestrian behind the south terminal island under %s', signalMode => {
    const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1, signalMode, crowdPreset: 'none' });
    const a = sim.agents, urban = sim.navigation.urban!, radius = a.radius[0] + 0.015;
    a.current.x[0] = -13; a.current.z[0] = 25;
    a.current.vx[0] = a.current.vz[0] = 0;
    const target = a.targetId[0];
    expect(urban.needsDetourClearance(-13, 25, radius)).toBe(true);
    for (let tick = 0; tick < 900 && !onSidewalk(sim); tick++) {
      const x = a.current.x[0], z = a.current.z[0];
      sim.step();
      expect(urban.detourLine(x, z, a.current.x[0], a.current.z[0], radius)).toBe(true);
      expect(Math.hypot(a.current.x[0] - x, a.current.z[0] - z)).toBeLessThan(3.3 * FIXED_DT);
      expect(sim.signal!.crossing).toBe(Number(!onSidewalk(sim)));
      expect(sim.crossingWaypoints()).toHaveLength(onSidewalk(sim) ? 0 : 4);
    }
    expect(onSidewalk(sim)).toBe(true);
    expect(a.targetId[0]).toBe(target);
  });

  it.each([-2, 2])('retains the directed crossing when a green recovery behind the island encounters flashing (route %i)', route => {
    const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1, signalMode: 'pedestrian', crowdPreset: 'none' });
    const a = sim.agents, flow = sim['crosswalkFlow']!, urban = sim.navigation.urban!;
    const mark = sim.scenario.scramble!.crosswalks[1], radius = a.radius[0] + 0.015;
    const x = (mark.from.x + mark.to.x) / 2, z = (mark.from.z + mark.to.z) / 2;
    expect(flow.guide(0, 0, x, z, a.targetId[0], radius, { x: 0, z: 0 }, -1, 0, route)).toBe(true);
    a.current.x[0] = -13; a.current.z[0] = 25;
    a.current.vx[0] = a.current.vz[0] = 0;
    for (let tick = 0; tick < 15; tick++) sim.step();
    const far = flow.runningLanding(0, a.current.x[0], a.current.z[0], a.targetId[0]);
    expect(far).toBeDefined();
    sim.updateSettings({ signalMode: 'eastWest' });
    for (let tick = 0; tick < 900 && !onSidewalk(sim); tick++) {
      sim.step();
      expect(sim.crossingWaypoints()).toHaveLength(onSidewalk(sim) ? 0 : 4);
    }
    expect(onSidewalk(sim)).toBe(true);
    expect(urban.sidewalks.lineInside(a.current.x[0], a.current.z[0], far!.x, far!.z, radius)).toBe(true);
  });

  it('returns a recent entrant to the original curb, holds them there, and resumes their trip on green', () => {
    const sim = northbound(), a = sim.agents;
    approachOnGreen(sim, -17.65);
    sim.updateSettings({ signalMode: 'allRed' });
    for (let step = 0; step < 120 && !onSidewalk(sim); step++) {
      sim.step();
      expect(sim.signal!.crossing).toBe(Number(!onSidewalk(sim)));
    }
    expect(onSidewalk(sim)).toBe(true);
    expect(a.current.z[0]).toBeLessThan(-18);
    for (let step = 0; step < 120; step++) {
      sim.step();
      expect(onSidewalk(sim)).toBe(true);
    }
    expect(a.targetId[0]).toBe(2);
    expect(sim.arrivals).toBe(0);
    sim.updateSettings({ signalMode: 'pedestrian' });
    approachOnGreen(sim, -16);
  });

  it('finishes a decision to return even if green resumes mid-turn', () => {
    const sim = northbound();
    approachOnGreen(sim, -17.65);
    sim.updateSettings({ signalMode: 'allRed' });
    for (let step = 0; step < 60 && sim.agents.current.vz[0] >= 0; step++) sim.step();
    expect(sim.agents.current.vz[0]).toBeLessThan(0);
    expect(onSidewalk(sim)).toBe(false);
    sim.updateSettings({ signalMode: 'pedestrian' });
    for (let step = 0; step < 100 && !onSidewalk(sim); step++) sim.step();
    expect(onSidewalk(sim)).toBe(true);
    expect(sim.agents.current.z[0]).toBeLessThan(-18);
    approachOnGreen(sim, -16);
  });

  it('turns toward the nearer curb at the automatic flashing-green-to-red boundary', () => {
    const sim = northbound(), a = sim.agents;
    // Hold a pedestrian well beyond the former 1.5 m return threshold.
    sim.updateSettings({ signalMode: 'auto', walkingSpeed: 0 });
    a.current.vz[0] = 0;
    const cycleSteps = Math.round((SIGNAL_TIMINGS.pedestrian.green + SIGNAL_TIMINGS.pedestrian.warning) / FIXED_DT);
    for (let step = 0; step < cycleSteps - 1; step++) sim.step();
    expect(sim.signal!.pedestrian).toBe('flashingGreen');
    a.current.z[0] = -9;
    sim.updateSettings({ walkingSpeed: 1.35 });
    sim.step();
    expect(sim.signal!.pedestrian).toBe('red');
    for (let step = 0; step < 230 && !onSidewalk(sim); step++) sim.step();
    expect(onSidewalk(sim)).toBe(true);
    expect(a.current.z[0]).toBeLessThan(-18);
  });

  it('accelerates gradually in the open middle and returns to walking on the far sidewalk', () => {
    const sim = northbound(), a = sim.agents;
    approachOnGreen(sim, 2);
    const walking = a.preferredSpeed[0];
    sim.updateSettings({ signalMode: 'allRed' });
    let previousSpeed = Math.hypot(a.current.vx[0], a.current.vz[0]), topSpeed = previousSpeed;
    for (let step = 0; step < 600 && !onSidewalk(sim); step++) {
      sim.step();
      const speed = Math.hypot(a.current.vx[0], a.current.vz[0]);
      expect(speed - previousSpeed).toBeLessThanOrEqual(3.8 * FIXED_DT + 0.001);
      topSpeed = Math.max(topSpeed, speed);
      previousSpeed = speed;
    }
    expect(topSpeed).toBeGreaterThan(1.15 * walking);
    expect(onSidewalk(sim)).toBe(true);
    expect(a.current.z[0]).toBeGreaterThan(18);
    for (let step = 0; step < 60; step++) sim.step();
    expect(Math.hypot(a.current.vx[0], a.current.vz[0])).toBeLessThanOrEqual(1.12 * walking + 0.001);
    expect(a.preferredSpeed[0]).toBe(walking);
  });

  it('keeps a stationary pedestrian stationary when walking speed is set to zero', () => {
    const sim = northbound(), a = sim.agents;
    approachOnGreen(sim, -2);
    sim.updateSettings({ walkingSpeed: 0, signalMode: 'allRed' });
    for (let step = 0; step < 60; step++) sim.step();
    const x = a.current.x[0], z = a.current.z[0];
    for (let step = 0; step < 60; step++) sim.step();
    expect(a.current.x[0]).toBe(x);
    expect(a.current.z[0]).toBe(z);
    expect(sim.signal!.crossing).toBe(1);
  });

  it('continues to the far sidewalk when red starts one step from the exit', () => {
    const sim = northbound();
    approachOnGreen(sim, 17.8);
    sim.updateSettings({ signalMode: 'allRed' });
    for (let step = 0; step < 60 && !onSidewalk(sim); step++) sim.step();
    expect(onSidewalk(sim)).toBe(true);
    expect(sim.agents.current.z[0]).toBeGreaterThan(18);
    expect(sim.signal!.crossing).toBe(0);
  });

  it('keeps a landing while making progress but changes it if only lateral motion is possible', () => {
    const nav = new Navigation(syntheticShibuya), grid = new SpatialGrid(syntheticShibuya.bounds, 1);
    const clearance = new CrossingClearance(nav, grid, 1);
    const x = new Float32Array([-27]), z = new Float32Array([3]);
    const direction = { x: 0, z: 1 }, radius = 0.27;
    const guide = () => {
      grid.rebuild(x, z, 1);
      clearance.guide(0, x[0], z[0], radius, FIXED_DT, 1.35, direction);
    };
    guide();
    const firstX = clearance.landingX[0], firstZ = clearance.landingZ[0];
    expect(firstX).toBeLessThan(-18);
    expect(firstZ).toBeGreaterThan(18);
    for (let step = 0; step < 90; step++) {
      z[0] += 1.35 * FIXED_DT;
      guide();
      expect(clearance.landingX[0]).toBe(firstX);
      expect(clearance.landingZ[0]).toBe(firstZ);
    }

    // Walk back and forth across the crossing, without getting any nearer the far curb.
    let changed = false;
    for (let step = 0; step < 180 && !changed; step++) {
      x[0] = -27 + 0.6 * Math.sin(step * FIXED_DT * 2);
      guide();
      changed = clearance.landingX[0] !== firstX || clearance.landingZ[0] !== firstZ;
    }
    const nextX = clearance.landingX[0], nextZ = clearance.landingZ[0];
    expect(changed).toBe(true);
    expect(nextX).toBeLessThan(-18);
    expect(nextZ).toBeGreaterThan(18);
    expect(nav.scramble!.isSidewalk(nextX, nextZ, radius)).toBe(true);
    expect(nav.lineOfSight(x[0], z[0], nextX, nextZ, radius)).toBe(true);
  });

  it('lets an exit queue make space for the crosser while staying on its own sidewalk', () => {
    const sim = northbound(6), a = sim.agents;
    a.current.z[0] = 15;
    for (let id = 1; id < a.count; id++) {
      a.current.x[id] = -27 + (id - 3) * 0.72; a.current.z[id] = 18.5;
      a.current.vx[id] = a.current.vz[id] = 0;
      a.targetId[id] = 0; a.targetX[id] = a.current.x[id]; a.targetZ[id] = -52;
    }
    const initialX = a.current.x.slice();
    sim.updateSettings({ signalMode: 'allRed' });
    let madeSpace = false;
    for (let step = 0; step < 240; step++) {
      sim.step();
      for (let id = 1; id < a.count; id++) {
        expect(onSidewalk(sim, id)).toBe(true);
        if (Math.abs(a.current.x[id] - initialX[id]) > 0.2 || a.current.z[id] > 18.7) madeSpace = true;
      }
    }
    expect(madeSpace).toBe(true);
    expect(a.current.z[0]).toBeGreaterThan(19);
    expect(sim.signal!.crossing).toBe(0);
  });
});
