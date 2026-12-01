import { expect, it } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { AgentData } from '../simulation/AgentData';
import { VehicleTraffic } from '../simulation/VehicleTraffic';
import { VehiclePath } from '../simulation/VehiclePath';
import { SHIBUYA_VEHICLE_LANES } from '../simulation/VehicleLanes';
import { Simulation } from '../simulation/Simulation';
import { DEFAULT_CONFIG, FIXED_DT, VEHICLE_LENGTH, VEHICLE_SNAPSHOT_STRIDE, VEHICLE_WIDTH } from '../types';

const halfDiagonal = Math.hypot(VEHICLE_WIDTH, VEHICLE_LENGTH) / 2;
const stride = VEHICLE_SNAPSHOT_STRIDE;
const paths = SHIBUYA_VEHICLE_LANES.map(lane => new VehiclePath(lane));

// Independent of traffic permissions and the simulator's collision solver. In the
// car's frame, bound how much the distance to the oriented body can change between
// two poses. Subdivide only intervals whose midpoint cannot prove the pair clear.
function separated(x: number, z: number, dx: number, dz: number, heading: number, turn: number, radius: number): boolean {
  const travel = Math.hypot(dx, dz) + Math.abs(turn) * halfDiagonal;
  if (Math.hypot(x, z) > halfDiagonal + radius + travel) return true;
  function interval(t: number, half: number): boolean {
    const rx = x + t * dx, rz = z + t * dz, angle = heading + t * turn;
    const sin = Math.sin(angle), cos = Math.cos(angle);
    const lateral = Math.max(0, Math.abs(rx * cos - rz * sin) - VEHICLE_WIDTH / 2);
    const along = Math.max(0, Math.abs(rx * sin + rz * cos) - VEHICLE_LENGTH / 2);
    const gap = Math.hypot(lateral, along) - radius;
    if (gap > half * travel) return true;
    if (gap <= 0 || half < 1e-5) return false;
    return interval(t - half / 2, half / 2) && interval(t + half / 2, half / 2);
  }
  return interval(0.5, 0.5);
}

function observeTraffic(sim: Simulation) {
  const a = sim.agents, lives = a.generation.slice();
  let before = new Float32Array(sim.vehicleCapacity * stride), after = before.slice();
  sim.writeVehicleSnapshot(before);
  const laneStride = before.length / paths.length;
  const urban = sim.navigation.urban!;

  return (dt = FIXED_DT) => {
    const old = a.current;
    lives.set(a.generation);
    sim.step(dt);
    sim.writeVehicleSnapshot(after);
    const lights = sim.signal!;
    // Check every sidewalk-to-crosswalk transition, including during clearance.
    if (lights.pedestrian !== 'green') {
      for (let i = 0; i < a.count; i++) {
        const x = a.current.x[i], z = a.current.z[i], radius = a.radius[i] + 0.015;
        if (urban.inCrossingArea(x, z) && !urban.isSidewalk(x, z, radius) &&
          (lives[i] !== a.generation[i] || urban.isSidewalk(old.x[i], old.z[i], radius))) {
          throw Error(`Pedestrian ${i} entered on ${lights.pedestrian} at step ${sim.stepCount}`);
        }
      }
    }
    let occupiedAxis: 'eastWest' | 'northSouth' | undefined;
    for (let slot = 0; slot < after.length; slot += stride) {
      if (!after[slot + 3]) continue;
      const sameCar = after[slot + 3] === before[slot + 3];
      const laneId = Math.floor(slot / laneStride), lane = SHIBUYA_VEHICLE_LANES[laneId];
      const path = paths[laneId];
      const bumperAt = (frame: Float32Array) => path.distanceAt(frame[slot], frame[slot + 1]) + VEHICLE_LENGTH / 2;
      const front = bumperAt(after), entry = lane.entry ?? lane.stop;
      if (front > entry + 1e-4 && front - VEHICLE_LENGTH < lane.clear - 1e-4) {
        if (occupiedAxis && occupiedAxis !== lane.axis) throw Error(`Cross traffic in the junction at step ${sim.stepCount}`);
        occupiedAxis = lane.axis;
        if ((!sameCar || bumperAt(before) <= entry + 1e-4) && lights[lane.axis] === 'red') {
          throw Error(`Car crossed a red stop line on ${lane.axis} at step ${sim.stepCount}`);
        }
      }
      for (let i = 0; i < a.count; i++) {
        const continuous = sameCar && a.generation[i] === lives[i];
        const x = a.current.x[i] - after[slot], z = a.current.z[i] - after[slot + 1];
        const fromX = continuous ? old.x[i] - before[slot] : x;
        const fromZ = continuous ? old.z[i] - before[slot + 1] : z;
        const heading = continuous ? before[slot + 2] : after[slot + 2];
        const angle = after[slot + 2] - heading;
        const limbReach = 0.746 * a.scale[i]; // Farthest rendered heel in a full-speed stride.
        if (!separated(fromX, fromZ, x - fromX, z - fromZ, heading, Math.atan2(Math.sin(angle), Math.cos(angle)), limbReach)) {
          throw Error(`Car ${slot / stride} touches pedestrian ${i} during step ${sim.stepCount}`);
        }
      }
    }
    [before, after] = [after, before];
    return before;
  };
}

// The west end of the north zebra, with the east shop as destination.
function waitAtNorthZebra(sim: Simulation, along = 5): void {
  const a = sim.agents, mark = shibuya.scramble!.crosswalks[3];
  const dx = mark.to.x - mark.from.x, dz = mark.to.z - mark.from.z, length = Math.hypot(dx, dz);
  a.current.x[0] = mark.from.x + along * dx / length;
  a.current.z[0] = mark.from.z + along * dz / length;
  a.current.vx[0] = a.current.vz[0] = 0;
  const target = shibuya.portals!.findIndex(p => p.id === 'east-shop');
  a.targetId[0] = target;
  a.targetX[0] = shibuya.targets[target].x; a.targetZ[0] = shibuya.targets[target].z;
}

function onSidewalk(sim: Simulation): boolean {
  const a = sim.agents;
  return sim.navigation.urban!.isSidewalk(a.current.x[0], a.current.z[0], a.radius[0] + 0.015);
}

it('reaches the far curb when cars queue before or after the north crossing detour is selected', () => {
  const mark = shibuya.scramble!.crosswalks[3];
  const dx = mark.to.x - mark.from.x, dz = mark.to.z - mark.from.z, length = Math.hypot(dx, dz);
  const ux = dx / length, uz = dz / length;
  // Reuse the same observed counterflow toward the west, leaving the side with the car quiet.
  const crowd = new AgentData(128);
  for (let id = 0; id < crowd.count; id++) {
    const along = 0.36 + 0.28 * (id % 16) / 15;
    const across = -mark.width / 2 - 3 + (mark.width + 3) * Math.floor(id / 16) / 7;
    crowd.current.x[id] = mark.from.x + along * dx + across * uz;
    crowd.current.z[id] = mark.from.z + along * dz - across * ux;
    crowd.current.vx[id] = -ux * 1.35; crowd.current.vz[id] = -uz * 1.35;
  }
  for (const traffic of ['empty', 'queued', 'arriving'] as const) {
    const config = { ...DEFAULT_CONFIG, seed: 42, count: 1, signalMode: 'pedestrian' as const,
      crowdPreset: 'none' as const, densityGuidance: false };
    const sim = new Simulation(config, undefined, traffic === 'empty' ? { ...shibuya, vehicleLanes: undefined } : shibuya);
    const flow = sim['crosswalkFlow']!, cars = sim['vehicles'], a = sim.agents;
    if (traffic === 'queued') for (let tick = 0; tick < 900; tick++) cars!.step(FIXED_DT, { eastWest: 'red', northSouth: 'red' });
    if (traffic === 'arriving') for (const lane of cars!['lanes']) lane['spawnIn'] = 6;
    waitAtNorthZebra(sim, 0.01 * length);
    // Approach from the side where this counterflow makes the outside route attractive.
    a.current.x[0] += 2 * uz; a.current.z[0] -= 2 * ux;
    a.current.vx[0] = ux; a.current.vz[0] = uz;
    expect(onSidewalk(sim)).toBe(true);
    for (let sample = 0; sample < 12; sample++) flow.updateTraffic(crowd, 0.25);
    const step = observeTraffic(sim);
    let maxOutside = 0, selected = false, lostPlanOutside = false, landed = false;
    for (let tick = 0; tick < 900 && !landed; tick++) {
      if (tick % 8 === 0) flow.updateTraffic(crowd, 0.25);
      step();
      const x = a.current.x[0] - mark.from.x, z = a.current.z[0] - mark.from.z;
      const outside = x * uz - z * ux - mark.width / 2;
      if (!onSidewalk(sim)) maxOutside = Math.max(maxOutside, outside);
      if (sim.crossingWaypoints().length) selected = true;
      else if (selected && !onSidewalk(sim) && outside > 0.5) lostPlanOutside = true;
      landed = x * ux + z * uz > length / 2 && onSidewalk(sim);
    }
    if (traffic === 'empty') expect(maxOutside).toBeGreaterThan(1);
    if (traffic === 'queued') expect(selected).toBe(false);
    if (traffic === 'arriving') {
      expect(selected).toBe(true);
      expect(lostPlanOutside).toBe(false);
    }
    expect(landed).toBe(true);
  }
});

const shoulders = shibuya.scramble!.crosswalks.flatMap((mark, index) => [-1, 1].map(side => ({ index, mark, side })));
it.each(shoulders)('opens the requested vehicle green on time while a pedestrian clears side $side of crossing $index', ({ mark, index, side }) => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1, crowdPreset: 'none', signalMode: 'pedestrian', walkingSpeed: 0 });
  const dx = mark.to.x - mark.from.x, dz = mark.to.z - mark.from.z;
  const offset = side * (mark.width / 2 + 2) / Math.hypot(dx, dz);
  const a = sim.agents;
  const fraction = index === 1 && side < 0 ? 0.7 : 0.5; // Beyond the terminal island on the south shoulder.
  a.current.x[0] = mark.from.x + dx * fraction + offset * dz;
  a.current.z[0] = mark.from.z + dz * fraction - offset * dx;
  a.current.vx[0] = a.current.vz[0] = 0;
  const urban = sim.navigation.urban!, radius = a.radius[0] + 0.015;
  expect(urban.needsDetourClearance(a.current.x[0], a.current.z[0], radius)).toBe(true);
  const step = observeTraffic(sim);
  sim.updateSettings({ signalMode: 'eastWest' });
  expect(sim.signal!.pedestrian).toBe('flashingGreen');
  for (let tick = 1; tick < 14 / FIXED_DT; tick++) step();
  expect(sim.signal).toMatchObject({ pedestrian: 'red', eastWest: 'red', northSouth: 'red', crossing: 1 });
  step();
  expect(sim.signal).toMatchObject({ pedestrian: 'red', eastWest: 'green', northSouth: 'red', crossing: 1 });

  sim.updateSettings({ walkingSpeed: 1.35 });
  for (let tick = 0; tick < 60 / FIXED_DT && !onSidewalk(sim); tick++) step();
  expect(onSidewalk(sim)).toBe(true);
  expect(sim.signal!.crossing).toBe(0);
});

it('checks continuous body clearance as a car steers around a bend toward a crossing pedestrian', () => {
  const lane = { axis: 'eastWest' as const, start: { x: 0, z: 0 }, via: [{ x: 25, z: 0 }, { x: 40, z: 10 }],
    end: { x: 63, z: 10 }, stop: 14, clear: 48 };
  const path = new VehiclePath(lane), people = new AgentData(1);
  const traffic = new VehicleTraffic(41, people, [lane]), aspect = { eastWest: 'green', northSouth: 'red' } as const;
  people.scale[0] = 1;
  const conflict = path.sample(42);
  let before = new Float32Array(traffic.capacity * stride), after = before.slice();
  let turned = false, stopped = false, resumed = false;
  for (let tick = 0; tick < 700 && !resumed; tick++) {
    // Crossing repeatedly from side to side exercises the full sweep, including clear endpoints.
    const offset = tick % 2 ? 4 : -4;
    const crossing = traffic.occupiesCrossing('eastWest') && tick < 350;
    const from = crossing ? offset : 16, to = crossing ? -offset : 16;
    people.current.x[0] = conflict.x + from * conflict.uz; people.current.z[0] = conflict.z - from * conflict.ux;
    people.next.x[0] = conflict.x + to * conflict.uz; people.next.z[0] = conflict.z - to * conflict.ux;
    traffic.step(0.1, aspect); traffic.writeSnapshot(after);
    if (after[3] && after[3] === before[3]) {
      const rx = people.current.x[0] - before[0], rz = people.current.z[0] - before[1];
      const dx = people.next.x[0] - after[0] - rx, dz = people.next.z[0] - after[1] - rz;
      const turn = after[2] - before[2];
      expect(separated(rx, rz, dx, dz, before[2], Math.atan2(Math.sin(turn), Math.cos(turn)), 0.746)).toBe(true);
      const distance = path.distanceAt(after[0], after[1]);
      if (tick < 350) {
        expect(distance + VEHICLE_LENGTH / 2).toBeLessThan(42);
        turned ||= Math.abs(after[2] - Math.PI / 2) > 0.4;
        stopped ||= turned && after[4] === 0;
      } else if (stopped && distance > 49) resumed = true;
    }
    [before, after] = [after, before];
  }
  expect({ turned, stopped, resumed }).toEqual({ turned: true, stopped: true, resumed: true });
});

it('distinguishes a shop entrance by the north zebra from a person occupying its carriageway', () => {
  const urban = new Simulation({ ...DEFAULT_CONFIG, count: 1 }).navigation.urban!;
  // A walker emerging from a storefront can straddle its facade near a crossing landing.
  const radius = 0.29;
  expect(urban.inCrossingArea(28.843, -15.528)).toBe(true);
  expect(urban.isSidewalk(28.843, -15.528, radius)).toBe(false);
  expect(urban.occupiesCrossing(28.843, -15.528, radius)).toBe(false);
  expect(urban.occupiesCrossing(10, -18, radius)).toBe(true);
});

it('serves all four approaches and the pedestrian scramble over an automatic cycle without contact', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 32 });
  waitAtNorthZebra(sim);
  const step = observeTraffic(sim), directions = new Set<string>();
  let started = false, crossed = false;
  for (let tick = 0; tick < 5700; tick++) {
    const cars = step(), sidewalk = onSidewalk(sim);
    if (!started && !sidewalk) {
      expect(sim.signal!.pedestrian).toBe('green');
      started = true;
    }
    if (started && sidewalk && sim.agents.current.x[0] > 15) crossed = true;
    for (let i = 0; i < cars.length; i += stride) {
      if (!cars[i + 3] || Math.hypot(cars[i], cars[i + 1]) > 10 || cars[i + 4] <= 1) continue;
      const dx = Math.sin(cars[i + 2]), dz = Math.cos(cars[i + 2]);
      directions.add(Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? 'east' : 'west') : (dz > 0 ? 'south' : 'north'));
    }
  }
  expect(crossed).toBe(true);
  expect([...directions].sort()).toEqual(['east', 'north', 'south', 'west']);
}, 20000);

it('serves a manual pedestrian request after the vehicle yellow and all-red while protecting the crossing', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1, signalMode: 'eastWest', avoidanceStrength: 0 });
  waitAtNorthZebra(sim);
  const step = observeTraffic(sim);
  let occupied = false;
  for (let tick = 0; tick < 900 && !occupied; tick++) {
    const cars = step();
    for (let i = 0; i < cars.length; i += stride) {
      if (cars[i + 3] && Math.hypot(cars[i], cars[i + 1]) < 4) occupied = true;
    }
  }
  expect(occupied).toBe(true);
  sim.updateSettings({ signalMode: 'pedestrian' });
  expect(sim.signal!.pedestrian).toBe('red');
  for (let tick = 1; tick < 6 / FIXED_DT; tick++) {
    step();
    expect(sim.signal!.pedestrian).toBe('red');
  }
  step();
  expect(sim.signal!.pedestrian).toBe('green');
  let entered = !onSidewalk(sim);
  for (let tick = 0; tick < 1200 && !entered; tick++) {
    step();
    entered = !onSidewalk(sim);
    if (entered) expect(sim.signal!.pedestrian).toBe('green');
  }
  expect(entered).toBe(true);
}, 15000);

it.each(['baseline', 'enhanced'] as const)('yields only the affected green curb to a departing car with %s walking', crowdModel => {
  const scene = { ...shibuya, vehicleLanes: [shibuya.vehicleLanes![3]] }; // Northbound through the south and north zebras.
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 3, crowdPreset: 'none', crowdModel, signalMode: 'allRed' }, undefined, scene);
  const a = sim.agents, cars = sim['vehicles']!, urban = sim.navigation.urban!;
  const onBank = (id: number) => urban.isSidewalk(a.current.x[id], a.current.z[id], a.radius[id] + 0.015);
  function place(id: number, x: number, z: number, destination: string) {
    const target = scene.portals!.findIndex(portal => portal.id === destination);
    a.current.x[id] = x; a.current.z[id] = z;
    a.current.vx[id] = a.current.vz[id] = 0;
    a.targetId[id] = target; a.targetX[id] = scene.targets[target].x; a.targetZ[id] = scene.targets[target].z;
  }
  place(0, 3.81255, -19.26071, 'east-shop');    // North curb in the car's path.
  place(1, -26.8912, -12.0840, 'north-shop');  // West curb on an independent crossing.
  place(2, -42, -40, 'northwest-shop');
  for (let tick = 0; tick < 150; tick++) sim.step();
  expect(sim.signal!.waiting).toBe(2);
  expect(cars.protectedCrossings()).toBe(0); // A car queued before its stripe grants walkers both curbs.
  // Stage the handoff with one car already past its stripe and one pedestrian already on the road.
  for (let tick = 0; tick < 1200 && !cars.occupiesCrossing('northSouth'); tick++) {
    cars.step(FIXED_DT, { eastWest: 'red', northSouth: 'green' });
  }
  place(2, 8.75857, -18.52796, 'east-shop');
  sim.updateSettings({ signalMode: 'pedestrian' });
  expect(sim.signal).toMatchObject({ pedestrian: 'green', waiting: 1 });
  let westEntered = false, crosserMoved = false, northEntered = false;
  for (let tick = 0; tick < 650 && !northEntered; tick++) {
    const mask = cars.protectedCrossings(), northHeld = !!(mask & 1 << 3);
    const x = a.current.x[2], z = a.current.z[2];
    sim.step();
    if (northHeld) {
      expect(onBank(0)).toBe(true);
      if (tick === 0) {
        // An approach labeled west still cannot enter the protected north marking.
        expect(sim['crosswalkFlow']!.entryHeld(mask, 8.76, -18.53, a.radius[0], 1)).toBe(true);
        expect(sim['permitsRoadEntry'](8.76, -18.53, a.radius[0])).toBe(false);
      }
      westEntered ||= !onBank(1);
      crosserMoved ||= !onBank(2) && Math.hypot(a.current.x[2] - x, a.current.z[2] - z) > 0.005;
      if (tick === 30) {
        sim.updateSettings({ signalMode: 'auto' }); // Same step and green, including a paused mode change.
        expect(sim.signal!.waiting).toBe(1);
      }
    } else northEntered = !onBank(0);
  }
  expect({ westEntered, crosserMoved, northEntered }).toEqual({ westEntered: true, crosserMoved: true, northEntered: true });
  expect(sim.signal).toMatchObject({ pedestrian: 'green', waiting: 0 });
});

it('checks the accepted step where the diagonal approach clips the north zebra at a fast pace', () => {
  for (const withCar of [false, true]) {
    const scene = { ...shibuya, vehicleLanes: [shibuya.vehicleLanes![3]] };
    const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1, walkingSpeed: 4, crowdPreset: 'none', signalMode: 'pedestrian' }, {
      resolvedNextVelocity: true, allowCrossingMargin: true,
      compute(_id, _agents, _grid, _direction, _settings, out) { out.x = 1.664; out.z = 4.017; },
    }, scene);
    const a = sim.agents, cars = sim['vehicles']!, flow = sim['crosswalkFlow']!;
    // Position a northbound car after the diagonal but before the north zebra.
    if (withCar) {
      a.current.x[0] = a.next.x[0] = a.current.z[0] = a.next.z[0] = -100;
      for (let tick = 0; tick < 1000 && cars.protectedCrossings() !== 1 << 3; tick++) {
        cars.step(FIXED_DT, { eastWest: 'red', northSouth: 'green' });
      }
      expect(cars.protectedCrossings()).toBe(1 << 3);
    }
    a.current.x[0] = 5.44; a.current.z[0] = -24.44;
    const target = scene.portals!.findIndex(portal => portal.id === 'northwest-shop');
    a.targetId[0] = target; a.targetX[0] = scene.targets[target].x; a.targetZ[0] = scene.targets[target].z;
    const radius = a.radius[0] + 0.015, route = flow.plannedRoute(0, a.current.x[0], a.current.z[0], target);
    expect(Math.abs(route)).toBe(5);
    expect(flow.entryHeld(cars.protectedCrossings(), a.current.x[0], a.current.z[0], radius + 0.3, route)).toBe(false);
    sim.step(0.1);
    expect(sim.navigation.urban!.occupiesCrossing(a.current.x[0], a.current.z[0], radius)).toBe(!withCar);
  }
});

it('lets one lane pass while a committed car yields to a pedestrian on the diagonal', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1, seed: 137, walkingSpeed: 0,
    avoidanceStrength: 0, signalMode: 'pedestrian' });
  const a = sim.agents, diagonal = shibuya.scramble!.crosswalks[4];
  const dx = diagonal.to.x - diagonal.from.x, dz = diagonal.to.z - diagonal.from.z;
  // Pick the intersection of the mapped diagonal and the actual eastbound trajectory.
  const path = paths[0];
  let x = 0, z = 0, distanceToDiagonal = Infinity;
  for (let d = SHIBUYA_VEHICLE_LANES[0].stop; d <= SHIBUYA_VEHICLE_LANES[0].clear; d += 0.1) {
    const p = path.sample(d);
    const distance = Math.abs((p.x - diagonal.from.x) * dz - (p.z - diagonal.from.z) * dx) / Math.hypot(dx, dz);
    if (distance < distanceToDiagonal) { x = Math.fround(p.x); z = Math.fround(p.z); distanceToDiagonal = distance; }
  }
  expect(distanceToDiagonal).toBeLessThan(0.1);
  expect(sim.navigation.isFree(x, z, a.radius[0])).toBe(true);
  sim.updateSettings({ signalMode: 'eastWest' });
  const step = observeTraffic(sim);
  // Move the pedestrian into this lane after its leading car crosses the stripe.
  let committed = false;
  for (let tick = 0; tick < 350 && !committed; tick++) {
    const cars = step(0.1);
    committed = !!cars[3] && path.distanceAt(cars[0], cars[1]) + VEHICLE_LENGTH / 2 > SHIBUYA_VEHICLE_LANES[0].entry!;
  }
  expect(committed).toBe(true);
  a.current.x[0] = x; a.current.z[0] = z;
  a.current.vx[0] = a.current.vz[0] = 0;
  expect(onSidewalk(sim)).toBe(false);
  const blockedAt = path.distanceAt(x, z);
  let yielded = false, oppositePassed = false;
  for (let tick = 0; tick < 350; tick++) {
    const cars = step(0.1);
    if (sim.signal!.eastWest !== 'green') continue;
    const laneStride = cars.length / paths.length;
    for (let i = 0; i < 2 * laneStride; i += stride) {
      if (!cars[i + 3]) continue;
      if (i < laneStride) {
        const front = path.distanceAt(cars[i], cars[i + 1]) + VEHICLE_LENGTH / 2;
        expect(front).toBeLessThan(blockedAt);
        if (front > SHIBUYA_VEHICLE_LANES[0].stop && cars[i + 4] === 0) yielded = true;
      } else if (paths[1].distanceAt(cars[i], cars[i + 1]) > SHIBUYA_VEHICLE_LANES[1].clear) {
        oppositePassed = true;
      }
    }
  }
  expect({ yielded, oppositePassed }).toEqual({ yielded: true, oppositePassed: true });
  expect(a.current.x[0]).toBe(x);
  expect(a.current.z[0]).toBe(Math.fround(z));
  // The eastbound leader is committed inside the junction. Cross traffic gets its
  // scheduled green but must wait behind the stop line until this car clears.
  sim.updateSettings({ signalMode: 'northSouth' });
  for (let tick = 0; tick < 6 * 30; tick++) step();
  expect(sim.signal).toMatchObject({ pedestrian: 'red', eastWest: 'red', northSouth: 'green', crossing: 1 });
  for (let tick = 0; tick < 6 * 30; tick++) {
    const cars = step();
    const laneStride = cars.length / paths.length;
    for (let lane = 2; lane < 4; lane++) {
      const slot = lane * laneStride;
      expect(cars[slot + 3]).toBe(1);
      expect(paths[lane].distanceAt(cars[slot], cars[slot + 1]) + VEHICLE_LENGTH / 2)
        .toBeCloseTo(SHIBUYA_VEHICLE_LANES[lane].stop, 3);
    }
  }

  sim.updateSettings({ walkingSpeed: 1.35 });
  let passed = false, crossTrafficEntered = false;
  for (let tick = 0; tick < 1000 && !crossTrafficEntered; tick++) {
    const cars = step(0.1), laneStride = cars.length / paths.length;
    for (let i = 0; i < laneStride; i += stride) {
      if (cars[i + 3] && Math.hypot(cars[i] - x, cars[i + 1] - z) < 1) passed = true;
    }
    const slot = 2 * laneStride;
    if (cars[slot + 3] && paths[2].distanceAt(cars[slot], cars[slot + 1]) > SHIBUYA_VEHICLE_LANES[2].entry!) {
      crossTrafficEntered = true;
    }
  }
  expect({ passed, crossTrafficEntered }).toEqual({ passed: true, crossTrafficEntered: true });
}, 15000);

it('opens east–west on schedule while a slow late entrant returns along the Shibuya diagonal', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1, seed: 137, walkingSpeed: 0, avoidanceStrength: 0 });
  const a = sim.agents, diagonal = shibuya.scramble!.crosswalks[4];
  const dx = diagonal.to.x - diagonal.from.x, dz = diagonal.to.z - diagonal.from.z, length = Math.hypot(dx, dz);
  // Six metres along the marked corridor is still on the northwest sidewalk.
  a.current.x[0] = diagonal.from.x + 6 * dx / length;
  a.current.z[0] = diagonal.from.z + 6 * dz / length;
  a.current.vx[0] = a.current.vz[0] = 0;
  const target = shibuya.portals!.findIndex(portal => portal.id === 'forecourt-building');
  a.targetId[0] = target; a.targetX[0] = shibuya.targets[target].x; a.targetZ[0] = shibuya.targets[target].z;
  expect(onSidewalk(sim)).toBe(true);

  const step = observeTraffic(sim);
  let entered = false, greenWithCrosser = false, returned = false;
  for (let tick = 0; tick < 70 * 30 && !returned; tick++) {
    if (tick === 32 * 30) sim.updateSettings({ walkingSpeed: 0.7 });
    // The person slows mid-crossing, so the ordinary four seconds of all-red run out.
    if (tick === 37 * 30 - 1) sim.updateSettings({ walkingSpeed: 0.075 });
    step();
    const sidewalk = onSidewalk(sim);
    if (!entered && !sidewalk) {
      expect(sim.time).toBeGreaterThan(32);
      expect(sim.time).toBeLessThan(37);
      expect(sim.signal!.pedestrian).toBe('green');
      entered = true;
    }
    if (tick === 51 * 30 - 1) {
      expect(sim.signal).toMatchObject({ pedestrian: 'red', eastWest: 'green', northSouth: 'red', crossing: 1 });
      expect(sim.signal!.remaining).toBeCloseTo(44);
      expect(sidewalk).toBe(false);
      greenWithCrosser = true;
    }
    if (entered && sidewalk && !returned) {
      expect(Math.hypot(a.current.x[0] - diagonal.from.x, a.current.z[0] - diagonal.from.z)).toBeLessThan(10);
      returned = true;
    }
  }
  expect({ entered, greenWithCrosser, returned }).toEqual({ entered: true, greenWithCrosser: true, returned: true });
}, 15000);
