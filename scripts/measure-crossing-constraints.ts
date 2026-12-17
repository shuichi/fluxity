import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { EncounterState } from '../src/simulation/EncounterState';
import { PEDESTRIAN_ACCELERATION } from '../src/simulation/ReciprocalAvoidance';
import { Simulation } from '../src/simulation/Simulation';
import { Steering } from '../src/simulation/Steering';
import { DEFAULT_CONFIG, FIXED_DT } from '../src/types';
import type { Point2 } from '../src/types';
import type { AgentData } from '../src/simulation/AgentData';
import type { measure } from './measure-missed-green';
import reference from '../docs/results/south-missed-green.json';

type Walker = ReturnType<typeof measure>['people'][number];
const config = { ...DEFAULT_CONFIG, count: 5000, seed: 42, scenario: 'shibuya', signalMode: 'auto' } as const;
const stride = 6, slow = 0.2, gain = 0.025;
const noPeople = 'all', allPeople = 'control';
type NeighborMask = number | typeof noPeople | typeof allPeople;
const signedRoutes = Array.from({ length: 11 }, (_, i) => i - 5);
const variants: NeighborMask[] = [allPeople, noPeople, ...signedRoutes];
const round = (n: number) => Number(n.toFixed(5));
const along = (x: number, z: number, axis: Point2) => x * axis.x + z * axis.z;

// Normalize the ordinary steering target and the reciprocal solver's next velocity to the same 1-tick output.
function integrated(current: Point2, request: Point2, resolved: boolean, limit: number, axis: Point2) {
  let { x, z } = request;
  if (!resolved) {
    const dx = x - current.x, dz = z - current.z;
    const blend = Math.min(FIXED_DT / 0.3, PEDESTRIAN_ACCELERATION * FIXED_DT / (Math.hypot(dx, dz) || 1));
    x = current.x + dx * blend; z = current.z + dz * blend;
  }
  return along(x, z, axis) * Math.min(1, limit / (Math.hypot(x, z) || 1));
}

function counter() {
  return { ticks: 0, reciprocal: 0, ordinary: 0, noSteering: 0, slow: 0, slowReciprocal: 0, slowNearDoor: 0,
    slowIntentBelowThreshold: 0, slowWithTrackGuide: 0, slowWithTrackGuideAndLowIntent: 0,
    slowWhileDetouring: 0, slowWhileClearing: 0, slowStationaryActivity: 0,
    slowGuide: { activeTrackAimTested: 0, rejectedForwardAim: 0, usedEntryCurb: 0, entryCurbAimBackward: 0, guideDeclined: 0,
      declinedBeforeCurbTest: 0, rejectedFromOrdinaryWalkableSurface: 0, alternateRoadGeometryPassed: 0, alternateRoadAndVehicleTestPassed: 0 },
    slowFailedAimWalkers: new Set<number>(),
    geometryReduced: 0, doorwayReduced: 0, vehicleBlocked: 0, slowVehicleVeto: 0,
    sumIntentSlow: 0, sumPriorVelocitySlow: 0, sumUnconstrainedSlow: 0, sumFullSteeringSlow: 0,
    sumPreGeometrySlow: 0, sumPostGeometrySlow: 0, sumPostDoorSlow: 0, sumActualSlow: 0,
    // One removal at a time. Effects can overlap and can also be negative.
    omission: Object.fromEntries([noPeople, ...signedRoutes].map(r => [r, { gains: 0, losses: 0, sum: 0, overcomeSlow: 0 }])),
  };
}
type Counts = ReturnType<typeof counter>;

function finish(counts: Counts) {
  const mean = (sum: number) => counts.slow ? round(sum / counts.slow) : null;
  const { sumIntentSlow, sumPriorVelocitySlow, sumUnconstrainedSlow, sumFullSteeringSlow, sumPreGeometrySlow,
    sumPostGeometrySlow, sumPostDoorSlow, sumActualSlow, omission, slowFailedAimWalkers, ...totals } = counts;
  return { ...totals, slowFailedAimWalkers: slowFailedAimWalkers.size, meanSlowForwardMps: { intent: mean(sumIntentSlow), previous: mean(sumPriorVelocitySlow),
    steeringWithoutNeighbors: mean(sumUnconstrainedSlow), actualSteering: mean(sumFullSteeringSlow),
    beforeTerrain: mean(sumPreGeometrySlow), afterTerrain: mean(sumPostGeometrySlow), afterDoors: mean(sumPostDoorSlow),
    final: mean(sumActualSlow) },
    oneStepRemoval: Object.fromEntries(Object.entries(omission).map(([route, { gains, losses, sum, overcomeSlow }]) =>
      [route, { gains, losses, meanSignedGainMps: mean(sum), steeringReachesSlowThreshold: overcomeSlow }])) };
}

function readCohort(path: string) {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Walker[] | { people: Walker[] };
  const people = Array.isArray(raw) ? raw : raw.people;
  const selected = people.filter(p => p.outcome === 'missed' && p.occupiedAtFlash && p.activeAtFlash && !p.farBankEligibleAtFlash);
  if (selected.length !== 451 || new Set(selected.map(p => p.id)).size !== 451) throw Error('Expected the 451 walkers who missed 20%.');
  return selected;
}

function encounterCopy(target: EncounterState, source: EncounterState, id: number) {
  for (const key of ['passSide', 'gazeTarget', 'gazeLife', 'lean', 'shoulderTarget', 'shoulderTurn', 'closeMargin', 'horizon', 'brakingCost', 'reconsiderIn',
    'gazeLead', 'yielding', 'holdFor', 'contactLatch'] as const) target[key][id] = source[key][id];
}

interface Sample {
  id: number; route: number; axis: Point2; prior: number; intent: number; noSteering: boolean; trackGuided: boolean;
  projections: Map<NeighborMask, number>; nearDoor: boolean; clearing: boolean; detouring: boolean; activity: boolean;
  testedAim: boolean; rejectedAim: boolean; usedCurb: boolean; curbAimBackward: boolean; declinedBeforeCurb: boolean;
  ordinaryWalkable: boolean; roadPermits: boolean; noCar: boolean;
  reciprocal: boolean; beforeTerrain: number; afterTerrain: number; afterDoor: number; car: boolean;
}

function add(counts: Counts, s: Sample, actual: number) {
  counts.ticks++;
  if (s.noSteering) counts.noSteering++;
  else if (s.reciprocal) counts.reciprocal++;
  else counts.ordinary++;
  if (s.car) counts.vehicleBlocked++;
  if (actual >= slow) return;
  counts.slow++;
  if (s.testedAim) counts.slowGuide.activeTrackAimTested++;
  if (s.rejectedAim) {
    counts.slowGuide.rejectedForwardAim++;
    counts.slowFailedAimWalkers.add(s.id);
    if (s.usedCurb) counts.slowGuide.usedEntryCurb++;
    if (s.curbAimBackward) counts.slowGuide.entryCurbAimBackward++;
    if (!s.trackGuided) counts.slowGuide.guideDeclined++;
    if (s.declinedBeforeCurb) counts.slowGuide.declinedBeforeCurbTest++;
    if (s.ordinaryWalkable) counts.slowGuide.rejectedFromOrdinaryWalkableSurface++;
    if (s.roadPermits) counts.slowGuide.alternateRoadGeometryPassed++;
    if (s.roadPermits && s.noCar) counts.slowGuide.alternateRoadAndVehicleTestPassed++;
  }
  if (s.reciprocal) counts.slowReciprocal++;
  if (s.nearDoor) counts.slowNearDoor++;
  if (s.clearing) counts.slowWhileClearing++;
  if (s.detouring) counts.slowWhileDetouring++;
  if (s.activity) counts.slowStationaryActivity++;
  if (s.intent < slow) counts.slowIntentBelowThreshold++;
  if (s.trackGuided) {
    counts.slowWithTrackGuide++;
    if (s.intent < slow) counts.slowWithTrackGuideAndLowIntent++;
  }
  if (s.beforeTerrain - s.afterTerrain >= gain) counts.geometryReduced++;
  if (s.afterTerrain - s.afterDoor >= gain) counts.doorwayReduced++;
  if (s.car) counts.slowVehicleVeto++;
  const full = s.projections.get(allPeople) ?? s.beforeTerrain;
  counts.sumIntentSlow += s.intent;
  counts.sumPriorVelocitySlow += s.prior;
  counts.sumUnconstrainedSlow += s.projections.get(noPeople) ?? full;
  counts.sumFullSteeringSlow += full;
  counts.sumPreGeometrySlow += s.beforeTerrain;
  counts.sumPostGeometrySlow += s.afterTerrain;
  counts.sumPostDoorSlow += s.afterDoor;
  counts.sumActualSlow += actual;
  for (const [variant, forward] of s.projections) {
    if (variant === allPeople) continue;
    const improvement = forward - full, result = counts.omission[variant];
    result.sum += improvement;
    if (improvement >= gain) result.gains++;
    if (improvement <= -gain) result.losses++;
    if (full < slow && forward >= slow) result.overcomeSlow++;
  }
}

export function observe(sim: Simulation, rawPath: string) {
  const people = readCohort(rawPath), a = sim.agents, flow = sim['crosswalkFlow']!, nav = sim.navigation;
  const doors = sim['doorways']!, cars = sim['vehicles']!, geometry = nav.urban!;
  const axes = new Map<number, Point2>();
  for (const p of people) {
    const mark = sim.scenario.scramble!.crosswalks[Math.abs(p.route)-1];
    const dx = mark.to.x - mark.from.x, dz = mark.to.z - mark.from.z;
    const unit = Math.sign(p.route) / Math.hypot(dx, dz);
    axes.set(p.route, {x: dx * unit, z: dz * unit});
  }
  const routeCounts = new Map(Array.from(axes.keys(), r => [r, counter()]));
  const all = counter();
  const corners = new Map<string, Counts>();
  const stripes = sim.scenario.scramble!.crosswalks.map(c => {
    const dx = c.to.x - c.from.x, dz = c.to.z - c.from.z, length = Math.hypot(dx, dz);
    return {x: c.from.x, z: c.from.z, ux: dx/length, uz: dz/length, half: c.width/2, length};
  });
  function onStripe(id: number, x: number, z: number) {
    const m = stripes[id - 1], dx = x - m.x, dz = z - m.z;
    const along = dx * m.ux + dz * m.uz;
    return along >= 0 && along <= m.length && Math.abs(dx * m.uz - dz * m.ux) <= m.half;
  }
  const masked = new Map(variants.map(v => [v, new Float32Array(a.count)]));
  const shadowEncounter = new EncounterState(a.count, config.seed);
  const shadow = new Steering(sim.scenario, geometry, doors.cells, shadowEncounter, nav, sim['crossings']);
  const shadowAgents: AgentData = Object.create(a);
  const samples = new Map<number, Sample>();
  const result = {x: 0, z: 0};
  const guide = flow.guide, lineOfSight = nav.lineOfSight, compute = sim.avoidance.compute, constrain = geometry.constrain, doorLimit = doors.limit, carBlocks = cars.blocksPedestrian;
  let move: Sample | undefined;
  const greenLength = Math.round((reference.flashingSeconds - reference.secondGreenSeconds) / FIXED_DT);
  let maxControlError = 0, maxPositionError = 0, ticks = 0, zeroed = 0, maxStageError = 0;
  let controlX = 0, controlZ = 0;
  type Sight = {x: number; z: number; passed: boolean};
  let seen: Sight[] | undefined;
  function recordGuide(...args: Parameters<typeof guide>) {
    const [id, , x, z, , radius] = args, sample = samples.get(id);
    const active = sample && flow.activeCrossing(id) === sample.route;
    const sights = active ? [] as Sight[] : undefined;
    seen = sights;
    const guided = guide.apply(flow, args);
    seen = undefined;
    if (sample) sample.trackGuided = guided;
    if (!sample || !sights?.length) return guided;
    // A detour may guide without testing the ordinary track. Recognize that track's
    // actual first aim by its coordinates; never treat a detour probe as a failed aim.
    const c = flow['crossings'][Math.abs(sample.route) - 1], track = flow['selected'][id];
    const sign = Math.sign(sample.route);
    const tx = c.from.x + c.uz * track.offset, tz = c.from.z - c.ux * track.offset;
    const alongTrack = (x - c.from.x) * c.ux + (z - c.from.z) * c.uz;
    const lateral = (x - tx) * c.uz - (z - tz) * c.ux;
    const ahead = Math.max(track.start, Math.min(track.end, alongTrack + sign * Math.max(2.6, 1.6 * Math.abs(lateral))));
    const first = sights[0], last = sights[sights.length-1];
    if (Math.hypot(tx + c.ux * ahead - first.x, tz + c.uz * ahead - first.z) > 1e-7) return guided;
    sample.testedAim = true;
    if (first.passed) return guided;
    sample.rejectedAim = true;
    const entry = sign > 0 ? track.startPoint : track.endPoint;
    const testedEntry = sights.length > 1 && Math.hypot(entry.x - last.x, entry.z - last.z) < 1e-7;
    sample.usedCurb = guided && testedEntry && last.passed;
    sample.curbAimBackward = sample.usedCurb && along(args[6].x,args[6].z,sample.axis) < 0;
    sample.declinedBeforeCurb = !guided && !testedEntry;
    if (guided && !sample.usedCurb) throw Error('Unrecognized fallback from rejected track aim');
    sample.ordinaryWalkable = geometry.isWalkable(x,z,radius);
    sample.roadPermits = lineOfSight.call(nav,x,z,first.x,first.z,radius,true,true);
    sample.noCar = !carBlocks.call(cars,x,z,first.x,first.z,a.scale[id]);
    return guided;
  }
  const firstGreen = Math.round(reference.secondGreenSeconds / FIXED_DT);
  while (sim.stepCount < firstGreen - 1) sim.step();
  try {
    flow.guide = recordGuide;
    nav.lineOfSight = function(...args) {
      const passed = lineOfSight.apply(this,args);
      if (seen && args[5] && args[6] === undefined) seen.push({x:args[2],z:args[3],passed});
      return passed;
    };
    sim.avoidance.compute = function(id, agents, grid, direction, settings, velocity, speedScale, sidewalkOnly, context) {
      move = samples.get(id);
      const s = move;
      if (s && sim.signal!.pedestrian === 'green') {
        const live = a.current, current = {x: live.vx[id], z: live.vz[id]};
        s.noSteering = false; s.intent = along(a.preferredVX[id], a.preferredVZ[id], s.axis);
        s.detouring = flow.usingRoadDetour(id); s.clearing = !!sim['crossings']!.clearing[id];
        s.activity = !!sim.activities?.stationary[id];
        for (const variant of variants) {
          const x = masked.get(variant)!, saved = x[id];
          x[id] = live.x[id];
          shadowAgents.current = {...live, x};
          encounterCopy(shadowEncounter, sim.encounters, id);
          shadow.compute(id, shadowAgents, grid, direction, settings, result, speedScale, sidewalkOnly, context);
          if (variant === allPeople) {controlX = result.x; controlZ = result.z;}
          s.projections.set(variant, integrated(current, result, shadow.resolvedNextVelocity, sim['encounterContext'].speedLimit, s.axis));
          x[id] = saved;
        }
      }
      compute.call(this, id, agents, grid, direction, settings, velocity, speedScale, sidewalkOnly, context);
      if (s && sim.signal!.pedestrian === 'green') {
        s.reciprocal = !!this.resolvedNextVelocity;
        const actual = integrated({x:a.current.vx[id],z:a.current.vz[id]}, velocity, s.reciprocal, sim['encounterContext'].speedLimit, s.axis);
        maxControlError = Math.max(maxControlError, Math.hypot(controlX - velocity.x, controlZ - velocity.z),
          Math.abs(actual - s.projections.get(allPeople)!));
      }
    };
    geometry.constrain = function(...args) {
      constrain.apply(this, args);
      if (!move || args[6] !== sim['projected'] || args[0] !== a.current.x[move.id] || args[1] !== a.current.z[move.id]) return;
      const [x, z, tx, tz, , , end] = args;
      move.beforeTerrain = along(tx-x, tz-z, move.axis)/FIXED_DT;
      move.afterTerrain = along(end.x-x, end.z-z, move.axis)/FIXED_DT;
    };
    doors.limit = function(...args) {
      const permit = doorLimit.apply(this, args);
      if (move && args[0] === move.id && args[5] !== undefined) {
        move.afterDoor = along(args[4].x-a.current.x[move.id], args[4].z-a.current.z[move.id], move.axis)/FIXED_DT;
      }
      return permit;
    };
    cars.blocksPedestrian = function(...args) {
      const blocked = carBlocks.apply(this, args);
      if (blocked && move && args[0] === a.current.x[move.id] && args[1] === a.current.z[move.id]) move.car = true;
      return blocked;
    };
    while (true) {
      const step = sim.stepCount + 1;
      move = undefined; samples.clear();
      if ((step - firstGreen) % stride === 0) {
        const live = a.current;
        // Freeze planned signed routes along with the positions at tick start. Other agents keep their
        // original grid slots even when hidden, so they cannot change the normal 96-candidate scan budget.
        for (let j = 0; j < a.count; j++) {
          const route = flow.plannedRoute(j, live.x[j], live.z[j], a.targetId[j]);
          for (const variant of variants) masked.get(variant)![j] = variant === noPeople || variant === route ? 1e6 : live.x[j];
        }
        for (const p of people) {
          const id = p.id, axis = axes.get(p.route)!;
          if (a.generation[id] !== p.life) throw Error('Cohort changed generation before flash');
          if (!geometry.occupiesCrossing(live.x[id], live.z[id], a.radius[id] + 0.015)) continue;
          samples.set(id, {id, route: p.route, axis, prior: along(live.vx[id], live.vz[id], axis), intent: 0, noSteering: true, trackGuided: false,
            projections: new Map(), nearDoor: !!doors.cells[sim.grid.cellAt(live.x[id], live.z[id])],
            clearing: false, detouring: false, activity: false, testedAim: false, rejectedAim: false,
            usedCurb: false, curbAimBackward: false, declinedBeforeCurb: false, ordinaryWalkable: false, roadPermits: false, noCar: false,
            reciprocal: false, beforeTerrain: NaN, afterTerrain: NaN, afterDoor: NaN, car: false });
        }
      }
      sim.step();
      if (sim.signal!.pedestrian !== 'green') break;
      if (step >= firstGreen) ticks++;
      for (const s of samples.values()) {
        const actual = along(a.current.x[s.id]-a.next.x[s.id], a.current.z[s.id]-a.next.z[s.id], s.axis)/FIXED_DT;
        if (s.noSteering) {s.beforeTerrain = s.afterTerrain = s.afterDoor = actual; zeroed++;}
        if (![s.beforeTerrain,s.afterTerrain,s.afterDoor].every(Number.isFinite)) throw Error('Incomplete motion stage trace.');
        maxStageError = Math.max(maxStageError, Math.abs(actual - (s.car ? 0 : s.afterDoor)));
        add(all, s, actual); add(routeCounts.get(s.route)!, s, actual);
        if (s.route === -2 || s.route === -5) {
          const x = a.next.x[s.id], z = a.next.z[s.id];
          const south = onStripe(2,x,z), diagonal = onStripe(5,x,z);
          const area = south ? (diagonal ? 'both' : 'south') : (diagonal ? 'diagonal' : 'neither');
          const key = s.route + '/' + area;
          let local = corners.get(key);
          if (!local) { local = counter(); corners.set(key,local); }
          add(local,s,actual);
        }
      }
      // Verify the replay from the recorded cohort, including every original Float32 coordinate.
      if (ticks === greenLength) {
        for (const p of people) maxPositionError = Math.max(maxPositionError, Math.hypot(a.current.x[p.id]-p.greenEndX, a.current.z[p.id]-p.greenEndZ));
      }
    }
  } finally {
    flow.guide = guide;
    nav.lineOfSight = lineOfSight;
    sim.avoidance.compute = compute;
    geometry.constrain = constrain;
    doors.limit = doorLimit;
    cars.blocksPedestrian = carBlocks;
  }
  if (ticks !== greenLength || maxPositionError > 0 || maxControlError > 1e-8 || maxStageError > 0.001) {
    throw Error('Frozen steering control or simulation replay differs: ' + JSON.stringify({ticks,maxControlError,maxPositionError,maxStageError}));
  }
  const data = { config, cohort: people.length, greenSteps: ticks, sampleStrideSteps: stride, slowForwardMps: slow,
    oneTickImprovementMps: gain, maxFullControlErrorMps: maxControlError, maxAcceptedStageErrorMps: maxStageError, maxGreenEndPositionErrorM: maxPositionError,
    samplesWithoutSteering: zeroed, all: finish(all),
    byPaint: [...corners].sort(([k],[l])=>k.localeCompare(l)).map(([key,v]) => {
      const full = finish(v);
      const peerCounts = Object.fromEntries(['all','-2','2','-5','5','-3','3','0']
        .map(r => [r, full.oneStepRemoval[r].gains]));
      return {routeAndStripe:key, ticks:v.ticks, slow:v.slow, slowIntentBelowThreshold:v.slowIntentBelowThreshold,
        slowGuide: full.slowGuide, slowFailedAimWalkers: full.slowFailedAimWalkers,
        meanSlowForwardMps:full.meanSlowForwardMps, gainingStepsByOmittedRoute:peerCounts};
    }),
    byRoute: [...routeCounts].sort((a,b) => a[0]-b[0]).map(([route,group]) => ({route, people: people.filter(p => p.route===route).length,...finish(group)}))};
  console.log(JSON.stringify(data, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw Error('Provide the person JSON written by measure-missed-green.ts.');
  observe(new Simulation(config), process.argv[2]);
}
