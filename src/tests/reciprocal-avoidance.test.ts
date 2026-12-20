import { describe, expect, it } from 'vitest';
import { AgentData } from '../simulation/AgentData';
import { EncounterState } from '../simulation/EncounterState';
import { collisionTime, PEDESTRIAN_ACCELERATION, ReciprocalAvoidance } from '../simulation/ReciprocalAvoidance';
import { SpatialGrid } from '../simulation/SpatialGrid';
import { Steering } from '../simulation/Steering';
import { DEFAULT_CONFIG, FIXED_DT, UMBRELLA_RADIUS, type Scenario } from '../types';

const path: Scenario = {
  id: 'corridor', name: 'Open path', description: '', bounds: { minX: -20, maxX: 20, minZ: -12, maxZ: 12 },
  obstacles: [], spawnZones: [], targets: [],
};

function encounter(speeds: [number, number], separation: number, stationary = new Uint8Array(2)) {
  const agents = new AgentData(2), e = new EncounterState(2, 42), grid = new SpatialGrid(path.bounds, 2);
  agents.radius.fill(0.25);
  agents.current.x.set([0, separation]); agents.current.vx.set(speeds);
  agents.preferredSpeed.set(speeds.map(Math.abs));
  const steering = new Steering(path, undefined, undefined, e);
  function tick(crossingDensity?: number, rain = false, onMarking = false, onRoad = false) {
    const { current, next } = agents;
    grid.rebuild(current.x, current.z, 2);
    for (let id = 0; id < 2; id++) {
      const v = { x: 0, z: 0 };
      if (!stationary[id]) {
        e.advance(id, FIXED_DT);
        steering.compute(id, agents, grid, { x: Math.sign(speeds[id]), z: 0 }, { ...DEFAULT_CONFIG, rain }, v, 1, false,
          { reciprocal: true, stationary, crossingDensity, crossingBearing: onMarking ? { x: 1, z: 0 } : undefined,
            progressAxis: onRoad ? { x: Math.sign(speeds[id]), z: 0 } : undefined });
        expect(steering.resolvedNextVelocity).toBe(true);
        expect(Math.hypot(v.x - current.vx[id], v.z - current.vz[id])).toBeLessThanOrEqual(PEDESTRIAN_ACCELERATION * FIXED_DT + 1e-6);
      }
      next.vx[id] = v.x; next.vz[id] = v.z;
      next.heading[id] = current.heading[id];
      next.x[id] = current.x[id] + v.x * FIXED_DT; next.z[id] = current.z[id] + v.z * FIXED_DT;
    }
    agents.swap();
    return Math.hypot(agents.current.x[0] - agents.current.x[1], agents.current.z[0] - agents.current.z[1]);
  }
  return { agents, tick, e, grid, steering };
}

describe('finite-horizon pedestrian avoidance', () => {
  it('stops reinforcing reverse motion on a forward recovery leg but allows a planned retreat', () => {
    const { agents, grid, steering } = encounter([1.35, -1.35], 0.53);
    agents.current.vx[0] = -0.25;
    grid.rebuild(agents.current.x, agents.current.z, 2);
    function recovery(x: number, onRoad: boolean) {
      const v = { x: 0, z: 0 };
      steering.compute(0, agents, grid, { x, z: 0 }, DEFAULT_CONFIG, v, 1, false,
        { roadAccess: true, progressAxis: onRoad ? { x: 1, z: 0 } : undefined });
      return v.x;
    }
    expect(recovery(1, false)).toBeLessThan(0);
    expect(recovery(1, true)).toBeCloseTo(0);
    expect(recovery(-1, true)).toBeLessThan(0);
  });

  it.each([false, true])('steps around a stopped head-on pair even without measured approach (rain=%s)', rain => {
    const { agents, tick } = encounter([1.35, -1.35], 0.64);
    agents.current.vx.fill(0);
    let separation = Infinity;
    for (let frame = 0; frame < 60; frame++) {
      separation = Math.min(separation, tick(1, rain, true, true));
      const { x, vx, z } = agents.current;
      expect(vx[0]).toBeGreaterThanOrEqual(-1e-6);
      expect(vx[1]).toBeLessThanOrEqual(1e-6);
      if (frame === 9) {
        expect(z[0]).toBeLessThan(-0.05);
        expect(z[1]).toBeGreaterThan(0.05);
      }
      if (frame === 59) expect(x[0] - x[1]).toBeGreaterThan(0.5);
    }
    expect(separation).toBeGreaterThanOrEqual(0.5);
  });

  it.each([-1, 1])('takes one anticipatory step on side %i before a close umbrella pass', side => {
    const { agents, tick } = encounter([1.35, -1.35], 3);
    agents.current.z[1] = side * 1.18;
    let minimum = Infinity;
    for (let frame = 0; frame < 75; frame++) {
      minimum = Math.min(minimum, tick(0.5, true, true));
      const { vx, vz } = agents.current;
      if (!frame) expect(vz[0] * side).toBeLessThan(-0.01);
      expect(vz[0] * side).toBeLessThanOrEqual(0.001);
      expect(vz[1]).toBeCloseTo(-vz[0], 5);
      expect(vx[0]).toBeGreaterThan(1.30);
    }
    expect(minimum).toBeGreaterThan(1.22);
    expect(agents.current.x[0]).toBeGreaterThan(agents.current.x[1]);
    expect(Math.abs(agents.current.vz[0])).toBeLessThan(0.005);
  });

  it('leaves an open lane, a parallel walker and a departing pair alone', () => {
    for (const [otherSpeed, distance, offset] of [[-1.35, 3, 1.8], [1.35, 3, 1.18], [-1.35, -1, 1.18]]) {
      const { agents, tick } = encounter([1.35, otherSpeed], distance);
      agents.current.z[1] = offset;
      tick(0.5, true, true);
      expect(agents.current.vz[0]).toBeCloseTo(0);
      expect(agents.current.vz[1]).toBeCloseTo(0);
    }
  });

  it('reserves the extra passing step for moving umbrella pairs on a marked path', () => {
    for (const [rain, marked, fixed] of [[false, true, false], [true, false, false], [true, true, true]] as const) {
      const { agents, tick } = encounter([1.35, fixed ? 0 : -1.35], 3, new Uint8Array([0, Number(fixed)]));
      agents.current.z[1] = rain ? 1.18 : 0.68;
      tick(0.5, rain, marked);
      expect(agents.current.vz[0]).toBeCloseTo(0, 6);
    }
  });

  it.each([-1, 1])('starts a shared pass on side %i before either personal reaction window', side => {
    const { agents, e, tick } = encounter([1.35, -1.35], 5.8);
    agents.current.z[1] = 0.15 * side;
    e.horizon.set([1.4, 1.85]);
    agents.generation.set([5, 8]);
    // Time to contact is about 1.94 s. Braking on just one side
    // would put both walkers on an intersecting path again.
    let minimum = tick(0.8);
    expect(Array.from(e.gazeTarget)).toEqual([1, 0]);
    expect(Array.from(e.gazeLife)).toEqual([8, 5]);
    expect(agents.current.vz[0] * side).toBeLessThan(-0.05);
    expect(agents.current.vz[0]).toBeCloseTo(-agents.current.vz[1], 6);
    expect(agents.current.vx[0]).toBeGreaterThan(1.3);
    for (let frame = 1; frame <= 90; frame++) {
      minimum = Math.min(minimum, tick(0.8));
      if (agents.current.x[0] < agents.current.x[1]) {
        expect(agents.current.vz[0] * side).toBeLessThanOrEqual(0.001);
        expect(agents.current.vz[1] * side).toBeGreaterThanOrEqual(-0.001);
      }
    }
    expect(minimum).toBeGreaterThan(0.5);
    expect(agents.current.x[0]).toBeGreaterThan(agents.current.x[1]);
    expect(Array.from(e.gazeTarget)).toEqual([-1, -1]);
  });

  it('keeps a clear oncoming path and a same-direction pair out of the shared correction', () => {
    const passing = encounter([1.35, -1.35], 5.8), following = encounter([1.35, 0.75], 1.8);
    passing.agents.current.z[1] = 0.8;
    for (const { agents, tick, e } of [passing, following]) {
      e.horizon.fill(1.4);
      tick(0.8);
      expect(e.gazeTarget[0]).toBe(-1);
      expect(agents.current.vz[0]).toBeCloseTo(0);
      expect(agents.current.vx[0]).toBeCloseTo(1.35);
    }
  });

  it('anticipates an umbrella conflict even when the two bodies could pass abreast', () => {
    const { agents, e, tick } = encounter([1.35, -1.35], 4);
    agents.current.z[1] = 0.8;
    let minimum = tick(1, true);
    expect(e.gazeTarget[0]).toBe(1);
    for (let frame = 1; frame < 90; frame++) minimum = Math.min(minimum, tick(1, true));
    expect(minimum).toBeGreaterThanOrEqual(2 * UMBRELLA_RADIUS);
    expect(agents.current.x[0]).toBeGreaterThan(agents.current.x[1]);
    expect(e.contactEvents).toBe(0);
  });

  it.each([-1, 1])('preserves forward speed for a close pass on side %i in a crowd, while retracting that shoulder', side => {
    const crowded = encounter([1.35, -1.35], 1.35), sparse = encounter([1.35, -1.35], 1.35);
    for (const { agents } of [crowded, sparse]) {
      agents.current.heading.set([Math.PI / 2, -Math.PI / 2]);
      agents.current.z[1] = -0.54 * side;
    }
    crowded.tick(1); sparse.tick(0);
    expect(crowded.e.gazeTarget[0]).toBe(-1);
    expect(sparse.e.gazeTarget[0]).toBe(1);
    const { agents, e, tick } = crowded;
    let minimum = Infinity;
    for (let frame = 1; frame <= 65; frame++) {
      minimum = Math.min(minimum, tick(1));
      if (frame === 9) {
        expect(agents.current.x[0]).toBeLessThan(agents.current.x[1]);
        expect(e.shoulderTurn[0] * side).toBeGreaterThan(0.7);
        expect(e.shoulderTurn[1] * side).toBeGreaterThan(0.7);
      }
    }
    expect(minimum).toBeCloseTo(0.54);
    expect(agents.current.vx[0]).toBeCloseTo(1.35);
    expect(e.contactEvents).toBe(0);
    expect(e.shoulderTurn[0]).toBe(0);
    expect(e.shoulderTurn[1]).toBe(0);
  });

  it('keeps the full head-on margin across crowd densities and resets the pose and personal spacing on replacement', () => {
    const sparse = encounter([1.35, -1.35], 2.5), crowded = encounter([1.35, -1.35], 2.5);
    sparse.tick(0); crowded.tick(1);
    expect(crowded.agents.current.vz).toEqual(sparse.agents.current.vz);
    expect(crowded.e.gazeTarget[0]).toBe(1);
    const { e } = crowded, previous = e.closeMargin[0];
    e.shoulderTurn[0] = e.shoulderTarget[0] = 1;
    e.reset(0, 1);
    expect(e.shoulderTarget[0]).toBe(0); expect(e.shoulderTurn[0]).toBe(0);
    expect(e.closeMargin[0]).not.toBe(previous);
    expect(e.closeMargin[0]).toBeGreaterThanOrEqual(0.01);
    expect(e.closeMargin[0]).toBeLessThanOrEqual(0.03);
    sparse.e.reset(0, 1);
    expect(e.closeMargin[0]).toBe(sparse.e.closeMargin[0]);
  });

  it('keeps a feasible sideways step small and eases out of an existing turn', () => {
    const agents = new AgentData(1), solver = new ReciprocalAvoidance();
    agents.radius[0] = 0.25;
    for (const sign of [-1, 1]) {
      agents.current.vx[0] = 1;
      for (const sideways of [0.24, 0.6]) {
        agents.current.vz[0] = sign * sideways;
        const v = { x: 0, z: 0 };
        solver.solve(0, agents, 1, sign, 1.8, FIXED_DT, 1.5, undefined, 1, 0, v, { x: 1, z: 0 });
        expect(v.x).toBeCloseTo(1);
        expect(sign * v.z).toBeCloseTo(Math.max(0.25, sideways - PEDESTRIAN_ACCELERATION * FIXED_DT / 2));
      }
    }
  });

  it.each([-1, 1])('allows 1.25 umbrella radii per second towards side %i for a clear sidestep', sign => {
    const agents = new AgentData(1), solver = new ReciprocalAvoidance();
    agents.radius[0] = 0.25;
    agents.current.vx[0] = 1;
    agents.current.vz[0] = sign * (UMBRELLA_RADIUS * 1.25 - 0.02);
    const axis = { x: 1, z: 0 }, v = { x: 0, z: 0 };
    solver.solve(0, agents, 1, sign, 1.8, FIXED_DT, 1.5, undefined, 1, UMBRELLA_RADIUS, v, axis);
    expect(sign * v.z).toBeCloseTo(UMBRELLA_RADIUS * 1.25);
    expect(v.x).toBeCloseTo(1);
  });

  it.each([-1, 1])('finishes a sideways step before reversing on the crossing, sign %i', sign => {
    const agents = new AgentData(1), solver = new ReciprocalAvoidance();
    const axis = { x: 0.6, z: 0.8 }, v = { x: 0, z: 0 };
    agents.radius[0] = 0.25;
    agents.current.vx[0] = axis.x + axis.z * sign * 0.22;
    agents.current.vz[0] = axis.z - axis.x * sign * 0.22;
    let reversed = false;
    for (let frame = 0; frame < 60; frame++) {
      const vx = agents.current.vx[0], vz = agents.current.vz[0];
      solver.solve(0, agents, axis.x - axis.z * sign * 0.6, axis.z + axis.x * sign * 0.6,
        1.8, FIXED_DT, 1.5, undefined, 1, 0, v, axis, axis);
      const across = (v.x * axis.z - v.z * axis.x) * sign;
      if (!frame) expect(across).toBeCloseTo(0.22 - 0.11 * FIXED_DT / 0.3, 5);
      expect(v.x * axis.x + v.z * axis.z).toBeCloseTo(1, 5);
      expect(Math.hypot(v.x - vx, v.z - vz)).toBeLessThanOrEqual(PEDESTRIAN_ACCELERATION * FIXED_DT + 1e-6);
      agents.current.vx[0] = v.x;
      agents.current.vz[0] = v.z;
      if (across < -0.2) reversed = true;
    }
    expect(reversed).toBe(true);
  });

  it('recovers pace faster with an open umbrella, respecting acceleration even after a stop', () => {
    const { agents, tick } = encounter([1.35, 1.35], 12);
    for (const [speed, rain] of [[0, true], [1, true], [1, false]] as const) {
      agents.current.vx[0] = speed;
      tick(0, rain);
      const acceleration = Math.min((1.35 - speed) / (rain ? 0.2 : 0.3), PEDESTRIAN_ACCELERATION);
      expect(agents.current.vx[0] - speed).toBeCloseTo(acceleration * FIXED_DT, 6);
    }
  });

  it('takes a wider step when a body beside the walker prevents a narrow pass', () => {
    const agents = new AgentData(2), solver = new ReciprocalAvoidance();
    agents.radius.fill(0.25); agents.current.vz[0] = 0.30; agents.current.z[1] = -0.578;
    solver.consider(1, 0.578, 0, 1.5, 0.59);
    const axis = { x: 1, z: 0 }, withoutLimit = { x: 0, z: 0 }, withLimit = { x: 0, z: 0 };
    const fixed = new Uint8Array([0, 1]);
    solver.solve(0, agents, 0, 0.5, 1.5, FIXED_DT, 1.5, fixed, 1, 0, withoutLimit);
    solver.solve(0, agents, 0, 0.5, 1.5, FIXED_DT, 1.5, fixed, 1, 0, withLimit, axis);
    expect(withLimit).toEqual(withoutLimit);
    expect(withLimit.z).toBeGreaterThan(0.35);
    expect(-agents.current.z[1] + withLimit.z * FIXED_DT).toBeCloseTo(0.59);
  });

  it('locates first body contact within the horizon, including a tangential encounter and overlap at rest', () => {
    expect(collisionTime(3, 0, 2, 0, 0.5, 2)).toBeCloseTo(1.25);
    expect(collisionTime(3, 0, 2, 0, 0.5, 1)).toBe(Infinity);
    expect(collisionTime(3, 0.5, 2, 0, 0.5, 2)).toBeCloseTo(1.5);
    expect(collisionTime(3, 0, -2, 0, 0.5, 8)).toBe(Infinity);
    expect(collisionTime(0.1, 0, 0, 0, 0.5, 1)).toBe(0);
  });

  it('shares a head-on correction, keeps the same passing side, and clears both bodies', () => {
    const { tick, agents } = encounter([1.35, -1.35], 4);
    let minimum = 4;
    for (let i = 0; i < 90; i++) {
      minimum = Math.min(minimum, tick());
      if (i === 10) {
        expect(agents.current.z[0]).toBeLessThan(-0.01);
        expect(agents.current.z[1]).toBeGreaterThan(0.01);
      }
    }
    expect(minimum).toBeGreaterThan(0.50);
    expect(agents.current.x[0]).toBeGreaterThan(agents.current.x[1]);
  });

  it('anticipates a runner passing a stationary photographer before the baseline search radius', () => {
    const { agents, tick, e, grid } = encounter([3, 0], 3.8, new Uint8Array([0, 1]));
    tick();
    expect(agents.current.x[1] - agents.current.x[0]).toBeGreaterThan(grid.cellSize);
    expect(e.gazeTarget[0]).toBe(1);
    let minimum = 3.8;
    for (let i = 0; i < 90; i++) minimum = Math.min(minimum, tick());
    expect(minimum).toBeGreaterThan(0.50);
    expect(agents.current.x[0]).toBeGreaterThan(6);
    expect(agents.current.x[1]).toBeCloseTo(3.8); expect(agents.current.z[1]).toBe(0);
  });

  it('lets a runner overtake a slower walker while both keep moving down the street', () => {
    const { agents, tick, e } = encounter([3.05, 1.05], 3.2);
    tick();
    expect(e.gazeTarget[0]).toBe(1);
    let minimum = 3.2;
    for (let i = 0; i < 100; i++) minimum = Math.min(minimum, tick());
    expect(minimum).toBeGreaterThan(0.50);
    expect(agents.current.x[0]).toBeGreaterThan(agents.current.x[1] + 1);
    expect(agents.current.x[1]).toBeGreaterThan(5);
  });

  it('assigns the whole correction to the walker when the other person is stationary', () => {
    const { agents } = encounter([1.2, 0], 2), solver = new ReciprocalAvoidance();
    const lateral = (fixed: number) => {
      solver.reset(); solver.consider(1, 2, 1.25, 2, 0.5);
      const out = { x: 0, z: 0 };
      solver.solve(0, agents, 1.2, 0, 1.8, 0.1, 2, new Uint8Array([0, fixed]), 1, 0, out);
      return Math.abs(out.z);
    };
    expect(lateral(1)).toBeCloseTo(2 * lateral(0), 5);
  });

  it('lets the reachable solution control braking without applying a held legacy yield twice', () => {
    const go = encounter([1.35, -1.35], 3.4), yielding = encounter([1.35, -1.35], 3.4);
    for (const run of [go, yielding]) {
      run.agents.current.z[1] = 0.48;
      run.e.reconsiderIn[0] = 1;
      run.e.hold(0);
    }
    yielding.e.yielding[0] = 1;
    go.tick(); yielding.tick();
    expect(yielding.e.gazeTarget[0]).toBe(1);
    expect(yielding.agents.current.vx[0]).toBe(go.agents.current.vx[0]);
    expect(yielding.agents.current.vz[0]).toBe(go.agents.current.vz[0]);
  });

  it('keeps infeasible corrections deterministic and attainable while the speed limit falls', () => {
    const agents = new AgentData(3), solver = new ReciprocalAvoidance();
    agents.current.x.set([0, 0.15, -0.15]); agents.current.vx[0] = 2; agents.radius.fill(0.25);
    const run = () => {
      solver.reset(); solver.consider(1, 0.15, 0, 1, 0.5); solver.consider(2, 0.15, 0, 1, 0.5);
      const out = { x: 0, z: 0 };
      solver.solve(0, agents, 0, 0, 0, FIXED_DT, 1.5, undefined, 1, 0, out);
      return out;
    };
    const v = run();
    expect(run()).toEqual(v);
    expect(Math.hypot(v.x, v.z)).toBeCloseTo(2 - PEDESTRIAN_ACCELERATION * FIXED_DT, 5);
    expect(Math.hypot(v.x - 2, v.z)).toBeCloseTo(PEDESTRIAN_ACCELERATION * FIXED_DT, 5);
  });
});
