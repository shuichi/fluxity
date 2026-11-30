import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { Simulation } from '../src/simulation/Simulation';
import { PolygonRegion } from '../src/simulation/UrbanGeometry';
import { DEFAULT_CONFIG, FIXED_DT } from '../src/types';

const settings = { ...DEFAULT_CONFIG, count: 5000, seed: 42, scenario: 'shibuya', signalMode: 'auto' } as const;
const directions = [-2, -5]; // South, SE→SW; diagonal, SE→NW.
const DEFAULT_OBSERVATION_LIMIT = 900;
const sec = (step: number) => Number((step * FIXED_DT).toFixed(3));

export function measureDetouring(sim: Simulation, observationLimit = DEFAULT_OBSERVATION_LIMIT) {
  const agents = sim.agents, flow = sim['crosswalkFlow']!, urban = sim.navigation.urban!, queue = sim['signalQueue']!;
  // The same observer also runs against the frozen pre-Detouring implementation.
  const hasForwardMerge = typeof flow.usingForwardMerge === 'function';
  const sidewalks = sim.scenario.urbanMap!.sidewalks.map(p => new PolygonRegion([p]));
  const bankAt = (x: number, z: number) => sidewalks.findIndex(p => p.contains(x, z));
  const stripes = sim.scenario.scramble!.crosswalks.map(mark => {
    const dx = mark.to.x - mark.from.x, dz = mark.to.z - mark.from.z, length = Math.hypot(dx, dz);
    return { ...mark, ux: dx / length, uz: dz / length, length };
  });
  function distanceToPaint(x: number, z: number) {
    let distance = Infinity;
    for (const m of stripes) {
      const dx = x - m.from.x, dz = z - m.from.z;
      const along = dx * m.ux + dz * m.uz, across = dx * m.uz - dz * m.ux;
      distance = Math.min(distance, Math.hypot(Math.max(0, -along, along - m.length), Math.max(0, Math.abs(across) - m.width / 2)));
    }
    return distance;
  }
  function observeWalker(id: number, life: number, route: number, x: number, z: number) {
    const opposite = flow.nearestLanding(-route, x, z);
    const from = bankAt(x, z), to = bankAt(opposite.x, opposite.z);
    if (from < 0 || to < 0 || from === to) throw Error('Indistinguishable or missing sidewalk for queued walker');
    return { id, life, route, to, entryBank: from, onRoad: false, entered: false, atFlashRoad: false, atFlashOtherTrack: false,
      under20: false, crossedAnyBank: false, reached: false, reachedByFlash: false, carriedOver: false, closedEntry: false,
      usedRoadRoute: false, furthestFromPaintOnRoadRoute: 0, forwardMerge: false, deepForwardMerge: false };
  }
  const people: ReturnType<typeof observeWalker>[] = [];
  function totals(route: number) {
    const q = people.filter(p => p.route === route);
    const n = (match: (p: typeof q[number]) => boolean) => q.filter(match).length;
    return { route, queued: q.length, enteredDuringGreen: n(p => p.entered),
      onRoadAtFlash: n(p => p.atFlashRoad), onRoadWithoutOriginalTrackAtFlash: n(p => p.atFlashOtherTrack),
      originalTrackUnder20AtFlash: n(p => p.under20), under20StillInSameQueue: end ? n(p => p.under20 && p.carriedOver) : null,
      reachedDesignatedBankByFlash: n(p => p.reachedByFlash), reachedDesignatedBank: n(p => p.reached),
      forwardMergeUsers: n(p => p.forwardMerge), forwardMergeUsersWhoReachedDesignatedBank: n(p => p.forwardMerge && p.reached),
      forwardMergeUsersOver3mFromAllStripes: n(p => p.deepForwardMerge),
      greenRoadRouteUsers: n(p => p.usedRoadRoute), greenRoadRouteUsersOver3mFromAllStripes: n(p => p.furthestFromPaintOnRoadRoute > 3),
      maxMetresOutsideAllStripesOnGreenRoadRoute: Number(Math.max(0, ...q.map(p => p.furthestFromPaintOnRoadRoute)).toFixed(2)),
      newEntrantsFromSidewalkDuringFlashingOrRed: n(p => p.closedEntry) };
  }
  const originalRoutes = queue.route.slice(), originalLives = agents.generation.slice();
  let release = 0, flash = 0, end = 0, clear = 0, cohortClear = 0;
  // The simulation starts green. Its first transition back to green releases the queue we follow.
  const light = () => sim.signal!.pedestrian;
  while (!end) {
    const before = light();
    originalRoutes.set(queue.route); originalLives.set(agents.generation);
    sim.step();
    const after = light(), step = sim.stepCount;
    if (step % 1800 === 0) console.error('Simulated', sec(step), 's;', after, 'on road', sim.signal!.crossing);
    if (before !== 'green' && after === 'green') {
      if (release) {
        end = step - 1;
        for (const p of people) {
          p.carriedOver = !p.crossedAnyBank && originalLives[p.id] === p.life && agents.next.z[p.id] >= 0 && originalRoutes[p.id] === p.route;
        }
        break;
      }
      release = step;
      for (let id = 0; id < agents.count; id++) {
        const route = originalRoutes[id], x = agents.next.x[id], z = agents.next.z[id];
        if (z >= 0 && directions.includes(route)) people.push(observeWalker(id, originalLives[id], route, x, z));
      }
      console.error('Second green', sec(release), 's; queued', directions.map(r => totals(r).queued));
    }
    if (!release) continue;
    if (before === 'green' && after !== 'green') {
      flash = step;
      console.error('Flashing', sec(flash), 's', JSON.stringify(directions.map(totals)));
    }
    for (const p of people) {
      const id = p.id;
      if (agents.generation[id] !== p.life) continue;
      const x = agents.current.x[id], z = agents.current.z[id], radius = agents.radius[id] + 0.015;
      const onRoad = urban.occupiesCrossing(x, z, radius);
      if (onRoad && !p.onRoad) {
        p.entryBank = bankAt(agents.next.x[id], agents.next.z[id]);
        if (after === 'green') p.entered = true;
        else if (urban.isSidewalk(agents.next.x[id], agents.next.z[id], radius)) p.closedEntry = true;
      }
      if (!onRoad && p.onRoad && urban.isSidewalk(x, z, radius)) {
        const bank = bankAt(x, z);
        if (p.entryBank >= 0 && bank >= 0 && bank !== p.entryBank) p.crossedAnyBank = true;
        if (!p.reached && bank === p.to) {
          p.reached = true;
          p.reachedByFlash = after === 'green';
        }
      }
      if (after === 'green' && onRoad) {
        if (flow.usingRoadDetour(id)) {
          p.usedRoadRoute = true;
          const distance = distanceToPaint(x, z);
          p.furthestFromPaintOnRoadRoute = Math.max(p.furthestFromPaintOnRoadRoute, distance);
          if (hasForwardMerge && flow.usingForwardMerge(id)) {
            p.forwardMerge = true;
            if (distance > 3) p.deepForwardMerge = true;
          }
        }
        if (sim.signal!.remaining! <= FIXED_DT + 1e-8) {
          p.atFlashRoad = true;
          p.atFlashOtherTrack = flow.activeCrossing(id) !== p.route;
          p.under20 = !p.atFlashOtherTrack && !flow.runningLanding(id, x, z, agents.targetId[id]);
        }
      }
      p.onRoad = onRoad;
    }
    if (flash && !cohortClear && !people.some(p => p.onRoad && agents.generation[p.id] === p.life)) {
      cohortClear = step;
      console.error('Observed directions clear', sec(step), 's', JSON.stringify(directions.map(totals)));
    }
    if (flash && !clear && sim.signal!.crossing === 0) {
      clear = step;
      console.error('Intersection clear', sec(clear), 's', JSON.stringify(directions.map(totals)));
    }
    if (cohortClear && step * FIXED_DT >= observationLimit) break;
  }
  // The next timed green can open before the observed walkers reach a sidewalk.
  return { settings, secondGreenSeconds: sec(release), flashingSeconds: sec(flash), observedDirectionsClearSeconds: cohortClear ? sec(cohortClear) : null,
    intersectionClearSeconds: clear ? sec(clear) : null, beforeThirdGreenSeconds: end ? sec(end) : null,
    ...(!end && { observationEndSeconds: sec(sim.stepCount), roadOccupantsAtObservationEnd: sim.signal!.crossing }),
    directions: directions.map(totals) };
}

/** Replay from the last red frame of the old release. The Current*.ts modules must share
 * every other import with the old simulation, including class identities used for steering. */
async function simulateFromMatchedQueue(tree: string): Promise<Simulation> {
  const moduleAt = (name: string) => import(pathToFileURL(resolve(tree, 'src/simulation', name + '.ts')).href);
  const { Simulation: Baseline } = await moduleAt('Simulation');
  const sim: Simulation = new Baseline(settings);
  while (sim.stepCount < 10917) sim.step();
  const flow = sim['crosswalkFlow']!, queue = sim['signalQueue']!.route;
  const queued = directions.map(route => queue.reduce((n, r, i) => n + Number(r === route && sim.agents.current.z[i] >= 0), 0));
  if (sim.signal!.pedestrian !== 'red' || sim.signal!.crossing || queued[0] !== 695 || queued[1] !== 170) {
    throw new Error('Expected the baseline queue immediately before the second pedestrian green');
  }
  const { Simulation: Current } = await moduleAt('CurrentSimulation');
  const { CrosswalkFlow } = await moduleAt('CurrentCrosswalkFlow');
  const { CrossingDetours } = await moduleAt('CurrentCrossingDetours');
  const { DoorwayClearance } = await moduleAt('CurrentDoorwayClearance');
  for (const crossing of flow['crossings']) {
    if (!crossing.detours || crossing.detours['routes'].some(Boolean)) throw new Error('Expected no active road routes');
    const mark = sim.scenario.scramble!.crosswalks[crossing.markIndex];
    crossing.detours = new CrossingDetours(sim.navigation, flow['traffic'], mark.from, mark.to, mark.width,
      settings.seed, sim.agents.count, flow['waypoints'].update, sim['vehicles']);
  }
  Object.setPrototypeOf(flow, CrosswalkFlow.prototype);
  Object.setPrototypeOf(sim['doorways']!, DoorwayClearance.prototype);
  Object.setPrototypeOf(sim, Current.prototype);
  return sim;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || !['--same-queue', '--until'].includes(args[0]))) {
    throw new Error('Usage: measure-detouring-comparison.ts [--same-queue <prepared-baseline-tree> | --until <seconds>]');
  }
  const limit = args[0] === '--until' ? Number(args[1]) : DEFAULT_OBSERVATION_LIMIT;
  if (!(limit > 0)) throw new Error('Observation limit must be positive');
  const sim = args[0] === '--same-queue' ? await simulateFromMatchedQueue(args[1]) : new Simulation(settings);
  console.log(JSON.stringify(measureDetouring(sim, limit), null, 2));
}
