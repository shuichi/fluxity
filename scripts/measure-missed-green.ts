import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Simulation } from '../src/simulation/Simulation';
import { SIGNAL_TIMINGS } from '../src/simulation/TrafficSignal';
import { PolygonRegion } from '../src/simulation/UrbanGeometry';
import { DEFAULT_CONFIG, FIXED_DT } from '../src/types';
import type { Point2 } from '../src/types';
import previous from '../docs/results/northwest-spawn-queues.json';

const config = { ...DEFAULT_CONFIG, count: 5000, seed: 42, scenario: 'shibuya', signalMode: 'auto' } as const;
const seconds = (steps: number) => Number((steps * FIXED_DT).toFixed(3));

function walker(id: number, life: number, route: number, x: number, z: number, initialDistance: number) {
  return {
    id, life, route, x, z, initialDistance, minGreenDistance: initialDistance, maximumGreenDisplacement: 0,
    greenEndX: x, greenEndZ: z, walkedInGreen: 0, ordinaryDoorStopTicks: 0, distanceAtGreenEnd: initialDistance,
    firstEntrySec: null as number | null,
    firstEntryPhase: '', firstActiveRoute: 0, centerEntered: false, centerEnteredDuringGreen: false,
    roadSteps: 0, entryBank: -1,
    episodes: 0, sameBankLandings: 0, lastSameBankSec: null as number | null, maxCenterDepthUpTo3m: 0,
    crossed: false, unknownLandings: 0, onRoad: false,
    occupiedAtFlash: false, activeAtFlash: 0, farBankEligibleAtFlash: false, clearanceAtFlash: 0, footprintAtThird: false,
    warningTarget: null as { x: number; z: number; bank: number; onEntryBank: boolean; trackDestination: number | null } | null,
    outcome: '',
  };
}
type Walker = ReturnType<typeof walker>;

/** A detour landing may not be a track endpoint. Only give an inferred track when the coordinates match. */
export function warningTarget(sim: Simulation, point: Point2, bank: number, entryBank: number) {
  const flow = sim['crosswalkFlow']!;
  let trackDestination: number | null = null;
  for (let i = 1; i <= sim.scenario.scramble!.crosswalks.length; i++) {
    for (const signed of [i, -i]) {
      const endpoint = flow.nearestLanding(-signed, point.x, point.z);
      if (Math.hypot(endpoint.x - point.x, endpoint.z - point.z) < 1e-8) trackDestination = signed;
    }
  }
  return { x: point.x, z: point.z, bank, onEntryBank: bank >= 0 && bank === entryBank, trackDestination };
}

/** Follow the second release to the last red step before the third release. No inputs to the model change. */
export function measure(sim: Simulation) {
  const a = sim.agents, urban = sim.navigation.urban!, flow = sim['crosswalkFlow']!, queue = sim['signalQueue']!;
  const banks = sim.scenario.urbanMap!.sidewalks.map(p => new PolygonRegion([p]));
  const boundary = { x: 0, z: 0, distance: 0 };
  const bankAt = (x: number, z: number) => banks.findIndex(b => b.contains(x, z));
  const toMouth = (route: number, x: number, z: number) => {
    const point = flow.nearestLanding(route, x, z);
    return Math.hypot(x - point.x, z - point.z);
  };
  // The simulation starts green with an empty queue. The next release is the measured one.
  const currentLight = () => sim.signal!.pedestrian;
  while (currentLight() === 'green') sim.step();
  // Observe the proposal after terrain clipping and the output of the existing neighbor clearance check.
  const doors = sim['doorways']!, limit = doors.limit, doorStopped = new Uint8Array(a.count);
  doors.limit = function(id, x, z, dt, result, sidewalkOnly, nearDispersal) {
    const allowed = limit.call(this, id, x, z, dt, result, sidewalkOnly, nearDispersal);
    if (!allowed && sidewalkOnly !== undefined && currentLight() === 'green') {
      const sx = a.current.x[id], sz = a.current.z[id];
      if (Math.hypot(x - sx, z - sz) > 0.1 * dt && Math.hypot(result.x - sx, result.z - sz) <= 0.1 * dt) doorStopped[id] = 1;
    }
    return allowed;
  };
  const oldRoutes = queue.route.slice(), oldLives = a.generation.slice();
  const people: Walker[] = [];
  let release = -1, flash = -1, red = -1;
  while (sim.time < 900) {
    const oldLight = currentLight();
    oldRoutes.set(queue.route);
    oldLives.set(a.generation);
    doorStopped.fill(0);
    sim.step();
    const step = sim.stepCount, light = currentLight();
    if (oldLight !== 'green' && light === 'green') {
      if (release >= 0) {
        doors.limit = limit;
        for (const p of people) {
          const id = p.id;
          p.footprintAtThird = p.onRoad;
          if (oldLives[id] !== p.life) p.outcome = 'replaced';
          else if (p.crossed) p.outcome = 'crossed';
          else if (a.next.z[id] >= 0 && oldRoutes[id] === p.route) p.outcome = 'missed';
          else p.outcome = 'elsewhere';
        }
        return { config, secondGreenSeconds: seconds(release), flashingSeconds: seconds(flash),
          redSeconds: seconds(red), beforeThirdSeconds: seconds(step - 1), people };
      }
      release = step;
      for (let id = 0; id < a.count; id++) {
        const x = a.next.x[id], z = a.next.z[id], route = oldRoutes[id];
        if (z < 0 || !route) continue;
        if (urban.occupiesCrossing(x, z, a.radius[id] + 0.015)) throw new Error('Initial waiter on the roadway');
        people.push(walker(id, oldLives[id], route, x, z, toMouth(route, x, z)));
      }
    }
    if (release < 0) continue;
    if (oldLight === 'green' && light === 'flashingGreen') flash = step;
    if (oldLight === 'flashingGreen' && light === 'red') red = step;
    for (const p of people) {
      const id = p.id;
      if (p.life !== a.generation[id]) continue;
      const x = a.current.x[id], z = a.current.z[id], radius = a.radius[id] + 0.015;
      const onRoad = urban.occupiesCrossing(x, z, radius);
      if (light === 'green') {
        const distance = toMouth(p.route, x, z);
        p.ordinaryDoorStopTicks += doorStopped[id];
        p.greenEndX = x; p.greenEndZ = z;
        p.minGreenDistance = Math.min(p.minGreenDistance, distance);
        p.distanceAtGreenEnd = distance;
        p.maximumGreenDisplacement = Math.max(p.maximumGreenDisplacement, Math.hypot(x - p.x, z - p.z));
        p.walkedInGreen += Math.hypot(x - a.next.x[id], z - a.next.z[id]);
        // Snapshot the last green frame, before the warning changes or clears the assigned track.
        if (onRoad && sim.signal!.remaining! <= FIXED_DT + 1e-8) {
          p.occupiedAtFlash = true;
          p.activeAtFlash = flow.activeCrossing(id);
          const destination = flow.runningLanding(id, x, z, a.targetId[id]);
          p.farBankEligibleAtFlash = !!destination;
          if (destination) {
            const entryBank = p.onRoad ? p.entryBank : bankAt(a.next.x[id], a.next.z[id]);
            p.warningTarget = warningTarget(sim, destination, bankAt(destination.x, destination.z), entryBank);
          }
        }
      }
      if (step === flash && p.occupiedAtFlash) p.clearanceAtFlash = sim['crossings']!.clearing[id];
      if (onRoad) {
        if (!p.onRoad) {
          p.episodes++;
          p.entryBank = bankAt(a.next.x[id], a.next.z[id]);
          if (p.firstEntrySec === null) {
            p.firstEntrySec = seconds(step - release);
            p.firstEntryPhase = light;
            p.firstActiveRoute = flow.activeCrossing(id);
          }
        }
        p.roadSteps++;
        if (!p.centerEntered && urban.occupiesCrossing(x, z, 0)) {
          p.centerEntered = true;
          p.centerEnteredDuringGreen = light === 'green';
        }
        // Shortest distance outside the entry bank, capped at 3 m. This also covers off-stripe detours.
        const bank = banks[p.entryBank];
        if (bank && p.maxCenterDepthUpTo3m < 3 && !bank.contains(x, z)) {
          const depth = bank.nearest(x, z, 3, boundary) ? boundary.distance : 3;
          p.maxCenterDepthUpTo3m = Math.max(p.maxCenterDepthUpTo3m, depth);
        }
      } else if (p.onRoad) {
        const endBank = urban.isSidewalk(x, z, radius) ? bankAt(x, z) : -1;
        if (endBank < 0 || p.entryBank < 0) p.unknownLandings++;
        else if (endBank === p.entryBank) {
          p.sameBankLandings++;
          p.lastSameBankSec = seconds(step - release);
        }
        else p.crossed = true;
      }
      p.onRoad = onRoad;
    }
    if (step % 1800 === 0) console.error('Observed through', seconds(step), 's');
  }
  doors.limit = limit;
  throw new Error('Third green not observed by 900 s');
}

function median(values: number[]): number | null {
  values.sort((a, b) => a - b);
  if (!values.length) return null;
  const middle = Math.floor(values.length / 2);
  return Number(((values[middle] + values[Math.floor((values.length - 1) / 2)]) / 2).toFixed(2));
}

function summarize(cohort: Walker[]) {
  const missed = cohort.filter(p => p.outcome === 'missed');
  const never = missed.filter(p => p.firstEntrySec === null);
  const entered = missed.filter(p => p.firstEntrySec !== null);
  const approach = (p: Walker) => p.initialDistance - p.minGreenDistance;
  const solidGreenSeconds = SIGNAL_TIMINGS.pedestrian.green;
  return {
    preGreenQueue: cohort.length, changedGeneration: cohort.filter(p => p.outcome === 'replaced').length,
    crossedBeforeObservationOrReplacement: cohort.filter(p => p.crossed).length,
    replacedWithoutObservedCrossing: cohort.filter(p => p.outcome === 'replaced' && !p.crossed).length,
    crossedSameGeneration: cohort.filter(p => p.outcome === 'crossed').length,
    noCrossingElsewhere: cohort.filter(p => p.outcome === 'elsewhere').length,
    missed: missed.length, neverEntered: never.length,
    neverEnteredApproachedLessThan1m: never.filter(p => approach(p) < 1).length,
    neverEnteredApproachedAtLeast1m: never.filter(p => approach(p) >= 1).length,
    neverEnteredMovedLessThan1mInAnyDirection: never.filter(p => p.maximumGreenDisplacement < 1).length,
    neverEnteredMedianApproachM: median(never.map(approach)),
    neverEnteredMedianStartDistanceM: median(never.map(p => p.initialDistance)),
    neverEnteredMedianClosestDistanceM: median(never.map(p => p.minGreenDistance)),
    neverEnteredMedianDoorStopSec: median(never.map(p => p.ordinaryDoorStopTicks * FIXED_DT)),
    neverEnteredWithAnyDoorStop: never.filter(p => p.ordinaryDoorStopTicks > 0).length,
    neverEnteredDoorStoppedAtLeast10s: never.filter(p => p.ordinaryDoorStopTicks * FIXED_DT >= 10).length,
    entered: entered.length, centerEntered: entered.filter(p => p.centerEntered).length,
    centerEnteredDuringGreen: entered.filter(p => p.centerEnteredDuringGreen).length,
    centerAtLeast1mFromEntryBank: entered.filter(p => p.maxCenterDepthUpTo3m >= 1).length,
    centerAtLeast3mFromEntryBank: entered.filter(p => p.maxCenterDepthUpTo3m >= 3).length,
    enteredDuringGreen: entered.filter(p => p.firstEntryPhase === 'green').length,
    enteredAndOnlyReturnedToSameBank: entered.filter(p =>
      p.episodes === p.sameBankLandings && !p.footprintAtThird).length,
    enteredMultipleTimes: entered.filter(p => p.episodes > 1).length,
    entrantsWithUnknownLanding: entered.filter(p => p.unknownLandings > 0).length,
    entrantsOnRoadAtThird: entered.filter(p => p.footprintAtThird).length,
    medianFirstEntrySec: median(entered.map(p => p.firstEntrySec!)),
    enteredInFinal6s: entered.filter(p => p.firstEntryPhase === 'green' && p.firstEntrySec! >= solidGreenSeconds - 6).length,
    onRoadAtWarning: entered.filter(p => p.occupiedAtFlash).length,
    assignedTrackButUnder20PercentAtWarning: entered.filter(p => p.activeAtFlash && !p.farBankEligibleAtFlash).length,
    lastReturnBeforeWarning: entered.filter(p => p.lastSameBankSec !== null && p.lastSameBankSec < solidGreenSeconds).length,
    eligibleForFarBankAtWarning: entered.filter(p => p.farBankEligibleAtFlash).length,
    nearestCurbModeAtWarning: entered.filter(p => p.occupiedAtFlash && p.clearanceAtFlash === 1).length,
    runToFarBankModeAtWarning: entered.filter(p => p.occupiedAtFlash && p.clearanceAtFlash === 2).length,
  };
}

export function report({ people, ...timing }: ReturnType<typeof measure>) {
  const all = summarize(people), reference = previous.after.beforeThirdGreen;
  if (all.preGreenQueue !== reference.previousGreenSouthQueue || all.missed !== reference.sameSouthQueueWithoutCrossing
    || Math.abs(timing.beforeThirdSeconds - reference.seconds) > 0.01) {
    throw new Error('Cohort differs from the previously measured second pedestrian green');
  }
  const starts = [0, 2, 5, 10];
  const byInitialDistance = starts.map((min, i) => {
    const max = starts[i + 1] ?? null;
    const band = people.filter(p => p.initialDistance >= min && (max === null || p.initialDistance < max));
    return { minInclusiveM: min, maxExclusiveM: max, preGreenQueue: band.length,
      enteredDuringGreen: band.filter(p => p.firstEntryPhase === 'green').length,
      missed: band.filter(p => p.outcome === 'missed').length };
  });
  const warningTargetsForMissedRunners = people.filter(p => p.outcome === 'missed' && p.warningTarget)
    .map(p => ({ id: p.id, life: p.life, queuedRoute: p.route, activeRouteAtWarning: p.activeAtFlash,
      firstEntrySec: p.firstEntrySec, greenEndX: p.greenEndX, greenEndZ: p.greenEndZ, ...p.warningTarget }));
  return { ...timing, all, byInitialDistance, warningTargetsForMissedRunners,
    byRoute: Array.from({ length: 5 }, (_, i) => i + 1).flatMap(i => [i, -i])
      .map(route => ({ route, ...summarize(people.filter(p => p.route === route)) })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const trace = measure(new Simulation(config));
  const raw = process.argv[2];
  if (raw) writeFileSync(raw, JSON.stringify(trace.people));
  console.log(JSON.stringify(report(trace), null, 2));
}
