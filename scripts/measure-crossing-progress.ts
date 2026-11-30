import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Simulation } from '../src/simulation/Simulation';
import { SIGNAL_TIMINGS } from '../src/simulation/TrafficSignal';
import { FIXED_DT } from '../src/types';
import reference from '../docs/results/south-missed-green.json';

type Original = {
  id: number; life: number; route: number; firstEntrySec: number | null; firstEntryPhase: string; firstActiveRoute: number;
  crossed: boolean; outcome: string; occupiedAtFlash: boolean; activeAtFlash: number; farBankEligibleAtFlash: boolean;
  greenEndX: number; greenEndZ: number;
};
const greenDuration = SIGNAL_TIMINGS.pedestrian.green;
const ticks = Math.round(greenDuration / FIXED_DT), slowSpeed = 0.2;
const releaseStep = Math.round(reference.secondGreenSeconds / FIXED_DT);
const routes = [-1, 2, -2, -3, -5];
const round = (v: number, digits = 3) => Number(v.toFixed(digits));

function quantiles(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return [0.25, 0.5, 0.75].map(p => {
    const position = p * (sorted.length - 1), lower = Math.floor(position);
    return round(sorted[lower] + (sorted[Math.ceil(position)] - sorted[lower]) * (position - lower));
  });
}

function capture(p: Original, sim: Simulation) {
  const a = sim.agents, grade = p.outcome === 'missed' && p.occupiedAtFlash && !!p.activeAtFlash && !p.farBankEligibleAtFlash;
  const mark = sim.scenario.scramble!.crosswalks[Math.abs(p.route) - 1];
  const length = Math.hypot(mark.to.x - mark.from.x, mark.to.z - mark.from.z);
  const sign = Math.sign(p.route), ux = sign * (mark.to.x - mark.from.x) / length, uz = sign * (mark.to.z - mark.from.z) / length;
  const x = new Float32Array(ticks + 1), z = new Float32Array(ticks + 1), road = new Uint8Array(ticks + 1);
  x[0] = a.current.x[p.id]; z[0] = a.current.z[p.id];
  return { p, grade, ux, uz, x, z, road, mark, pace: a.preferredSpeed[p.id], first: 0, lastEntry: 0, last: 0, episodes: 0,
    trackStart: NaN, trackEnd: NaN, firstTrackStart: NaN, firstTrackEnd: NaN, firstMouthDistance: NaN, reached20OnActive: false };
}
type History = ReturnType<typeof capture>;

/** Distances and velocities share the same signed axis as runningLanding(). Budget and position bins use the final chosen lane. */
function analyse(h: History, stripeMask: (x: number, z: number) => number, slowCells?: Map<string, number>) {
  const { p, x, z, ux, uz, road, first, last } = h;
  if (!first) throw new Error(`No green roadway entry for recorded entrant ${p.id}`);
  const axis = (i: number) => (x[i] - h.mark.from.x) * ux + (z[i] - h.mark.from.z) * uz;
  const origin = p.route > 0 ? h.trackStart : -h.trackEnd;
  const span = h.trackEnd - h.trackStart, threshold = 0.2 * span, firstSec = (first - 1) * FIXED_DT;
  const progress = (i: number) => axis(i) - origin;
  const available = greenDuration - firstSec, freeTimeTo20 = Math.max(0, threshold - progress(first)) / h.pace;
  const lastAvailable = greenDuration - (h.lastEntry - 1) * FIXED_DT;
  const freeTimeLastEntry = Math.max(0, threshold - progress(h.lastEntry)) / h.pace;
  let roadSteps = 0, slow = 0, stopped = 0, backwards = 0, run = 0, maxRun = 0, path = 0, axial = 0;
  let peakM = -Infinity, peakAt = 0, lateral = 0;
  const bandSteps = [0, 0, 0, 0, 0], slowBandSteps = [0, 0, 0, 0, 0];
  const ownMask = 1 << (Math.abs(p.route) - 1);
  // Mutually exclusive footprints, ordered own only, own and another, other only, outside all.
  const stripeGroup = (mask: number) => mask === ownMask ? 0 : mask & ownMask ? 1 : mask ? 2 : 3;
  const slowStripeSteps = [0, 0, 0, 0], roadStripeSteps = [0, 0, 0, 0];
  const samples: number[][] = [];
  for (let i = first; i <= last; i++) {
    const pos = progress(i), onRoad = road[i] !== 0;
    if (onRoad && pos > peakM) { peakM = pos; peakAt = i; }
    if (h.grade && (i === first || (i - 1) % 30 === 0 || i === last)) {
      samples.push([round((i - 1) * FIXED_DT), round(x[i]), round(z[i]), road[i], round(pos),
        round((axis(i) - axis(i - 1)) / FIXED_DT)]);
    }
    if (!road[i - 1]) { run = 0; continue; }
    roadSteps++;
    const dx = x[i] - x[i - 1], dz = z[i] - z[i - 1], forward = dx * ux + dz * uz, moved = Math.hypot(dx, dz);
    const frac = progress(i - 1) / span;
    const band = frac < 0 ? 0 : frac < 0.05 ? 1 : frac < 0.1 ? 2 : frac < 0.2 ? 3 : 4;
    bandSteps[band]++;
    const stripe = stripeGroup(stripeMask(x[i - 1], z[i - 1]));
    roadStripeSteps[stripe]++;
    path += moved; axial += forward; lateral += Math.abs(dx * uz - dz * ux);
    if (moved < slowSpeed * FIXED_DT) stopped++;
    if (forward < 0) backwards++;
    if (forward < slowSpeed * FIXED_DT) {
      slow++; slowBandSteps[band]++; slowStripeSteps[stripe]++; maxRun = Math.max(maxRun, ++run);
      if (slowCells) {
        const cell = `${Math.floor(x[i - 1])},${Math.floor(z[i - 1])}`;
        slowCells.set(cell, (slowCells.get(cell) ?? 0) + 1);
      }
    }
    else run = 0;
  }
  const first5 = first + Math.round(5 / FIXED_DT);
  const first10 = first + Math.round(10 / FIXED_DT);
  const entryOrigin = p.route > 0 ? h.firstTrackStart : -h.firstTrackEnd;
  return { id: p.id, life: p.life, route: p.route, grade: h.grade, preferredSpeed: h.pace, firstSec, available,
    episodes: h.episodes, lastEntrySec: (h.lastEntry - 1) * FIXED_DT, roadSec: roadSteps * FIXED_DT,
    gapSec: (last - first - roadSteps) * FIXED_DT, span, threshold, firstM: progress(first),
    firstActualLaneM: Number.isFinite(entryOrigin) ? axis(first) - entryOrigin : null, lastEntryM: progress(h.lastEntry),
    freeTimeTo20, freeTimeLastEntry, budgetEnough: available >= freeTimeTo20, lastBudgetEnough: lastAvailable >= freeTimeLastEntry,
    endM: progress(last), endFrac: progress(last) / span, peakM, peakFrac: peakM / span, reached20OnActive: h.reached20OnActive,
    peakAtSec: (peakAt - 1) * FIXED_DT, lostAfterPeakM: peakM - progress(last),
    roadPathM: path, roadNetAxisM: axial, roadAbsLateralM: lateral,
    meanRoadForwardMps: roadSteps ? axial / (roadSteps * FIXED_DT) : null,
    early5m: first5 <= last ? axis(first5) - axis(first) : null, early10m: first10 <= last ? axis(first10) - axis(first) : null,
    firstMouthDistance: h.firstMouthDistance, firstX: x[first], firstZ: z[first],
    firstStripeMask: stripeMask(x[first], z[first]), finalStripeMask: stripeMask(x[last], z[last]),
    slow, stopped, backwards, longestSlowSec: maxRun * FIXED_DT, roadSteps, bandSteps, slowBandSteps, slowStripeSteps, roadStripeSteps, samples };
}
type Person = ReturnType<typeof analyse>;
function entryLocation(people: Person[]) {
  return { people: people.length, distanceToAssignedMouthMetresQ: quantiles(people.map(p => p.firstMouthDistance)),
    over3mFromMouth: people.filter(p => p.firstMouthDistance > 3).length };
}
function summary(people: Person[]) {
  if (!people.length) return { people: 0 };
  const values = (select: (p: Person) => number | null) => people.map(select).filter((v): v is number => v !== null);
  const q = (select: (p: Person) => number | null) => quantiles(values(select));
  const sum = (select: (p: Person) => number) => people.reduce((total, p) => total + select(p), 0);
  const count = (select: (p: Person) => boolean) => people.filter(select).length;
  const roadTicks = sum(p => p.roadSteps);
  const maskCounts = (key: 'firstStripeMask' | 'finalStripeMask') => Object.fromEntries(
    [...new Set(people.map(p => p[key]))].sort((a, b) => a - b).map(mask => [mask, count(p => p[key] === mask)]));
  return { people: people.length, entrySecondsQ: q(p => p.firstSec), before10s: count(p => p.firstSec < 10),
    firstHalfGreen: count(p => p.firstSec < greenDuration / 2), final6s: count(p => p.firstSec >= greenDuration - 6),
    availableSecondsQ: q(p => p.available), roadSecondsQ: q(p => p.roadSec), sidewalkGapSecondsQ: q(p => p.gapSec),
    multipleEntries: count(p => p.episodes > 1), lastEntrySecondsQ: q(p => p.lastEntrySec),
    preferredMpsQ: q(p => p.preferredSpeed), thresholdMetresQ: q(p => p.threshold), entryMetresQ: q(p => p.firstM),
    endMetresQ: q(p => p.endM), endPercentQ: q(p => 100 * p.endFrac), peakMetresQ: q(p => p.peakM),
    peakPercentQ: q(p => 100 * p.peakFrac), backedOffFromPeakMetresQ: q(p => p.lostAfterPeakM),
    ever20OnActiveLane: count(p => p.reached20OnActive), ever20OnFinalLaneAxis: count(p => p.peakFrac >= 0.2),
    insufficientFreeTimeAtFirstEntry: count(p => !p.budgetEnough), insufficientFreeTimeAtLastEntry: count(p => !p.lastBudgetEnough),
    neededFreeTimeSecondsQ: q(p => p.freeTimeTo20),
    first5sNetMetresQ: q(p => p.early5m), first10sNetMetresQ: q(p => p.early10m),
    roadPathMetresQ: q(p => p.roadPathM), roadNetForwardMetresQ: q(p => p.roadNetAxisM),
    roadAbsoluteLateralMetresQ: q(p => p.roadAbsLateralM), meanRoadForwardMpsQ: q(p => p.meanRoadForwardMps),
    longestSlowRunSecondsQ: q(p => p.longestSlowSec), totalRoadPersonSeconds: round(roadTicks * FIXED_DT),
    slowForwardPersonSeconds: round(sum(p => p.slow) * FIXED_DT), absoluteSlowPersonSeconds: round(sum(p => p.stopped) * FIXED_DT),
    backwardPersonSeconds: round(sum(p => p.backwards) * FIXED_DT),
    bandPersonSeconds: [0, 1, 2, 3, 4].map(i => round(sum(p => p.bandSteps[i]) * FIXED_DT)),
    slowForwardBandPersonSeconds: [0, 1, 2, 3, 4].map(i => round(sum(p => p.slowBandSteps[i]) * FIXED_DT)),
    entryLocation: entryLocation(people), entryStripeMasks: maskCounts('firstStripeMask'), finalStripeMasks: maskCounts('finalStripeMask'),
    stripePersonSeconds: [0, 1, 2, 3].map(i => round(sum(p => p.roadStripeSteps[i]) * FIXED_DT)),
    slowForwardStripePersonSeconds: [0, 1, 2, 3].map(i => round(sum(p => p.slowStripeSteps[i]) * FIXED_DT)) };
}

export function runFromQueue(sim: Simulation, priorPath: string, tracePath?: string, reportPath?: string) {
  const raw = JSON.parse(readFileSync(priorPath, 'utf8')) as Original[] | { people: Original[] };
  const prior = Array.isArray(raw) ? raw : raw.people;
  const selected = prior.filter(p => (p.outcome === 'missed' && p.occupiedAtFlash && p.activeAtFlash && !p.farBankEligibleAtFlash)
    || (p.crossed && p.firstEntryPhase === 'green' && p.firstActiveRoute === p.route));
  const a = sim.agents, urban = sim.navigation.urban!, flow = sim['crosswalkFlow']!;
  if (sim.stepCount !== releaseStep - 1) throw new Error('Expected the red tick before the second pedestrian green');
  const histories = selected.map(p => {
    if (a.generation[p.id] !== p.life || sim['signalQueue']!.route[p.id] !== p.route || a.current.z[p.id] < 0) {
      throw new Error(`Original queue mismatch for ${p.id}`);
    }
    return capture(p, sim);
  });
  for (let i = 1; i <= ticks; i++) {
    sim.step();
    if (sim.signal!.pedestrian !== 'green') throw new Error('Unexpected phase during observed green');
    for (const h of histories) {
      const id = h.p.id;
      if (a.generation[id] !== h.p.life) continue;
      const x = a.current.x[id], z = a.current.z[id];
      h.x[i] = x; h.z[i] = z; h.last = i;
      h.road[i] = Number(urban.occupiesCrossing(x, z, a.radius[id] + 0.015));
      const route = flow.activeCrossing(id);
      if (h.road[i] && !h.road[i - 1]) {
        if (!h.first) {
          h.first = i;
          const nearest = flow.nearestLanding(h.p.route, x, z);
          h.firstMouthDistance = Math.hypot(nearest.x - x, nearest.z - z);
        }
        h.lastEntry = i; h.episodes++;
      }
      if (route === h.p.route && h.road[i]) {
        const t = flow['selected'][id], along = ((x - h.mark.from.x) * h.ux + (z - h.mark.from.z) * h.uz) * Math.sign(route);
        const dist = route > 0 ? along - t.start : t.end - along;
        if (dist + 1e-5 >= 0.2 * (t.end - t.start)) h.reached20OnActive = true;
        if (i === h.first) { h.firstTrackStart = t.start; h.firstTrackEnd = t.end; }
        h.trackStart = t.start; h.trackEnd = t.end;
      }
      if (i === ticks && h.grade && (route !== h.p.activeAtFlash || !h.road[i]
        || x !== h.p.greenEndX || z !== h.p.greenEndZ || flow.runningLanding(id, x, z, a.targetId[id]))) {
        throw new Error(`Warning state mismatch for ${id}`);
      }
    }
  }
  const stripes = sim.scenario.scramble!.crosswalks.map(mark => {
    const dx = mark.to.x - mark.from.x, dz = mark.to.z - mark.from.z, length = Math.hypot(dx, dz);
    return { mark, length, ux: dx / length, uz: dz / length };
  });
  const stripeMask = (x: number, z: number) => stripes.reduce((mask, { mark, ux, uz, length }, index) => {
    const dx = x - mark.from.x, dz = z - mark.from.z, along = dx * ux + dz * uz;
    return along >= 0 && along <= length && Math.abs(dx * uz - dz * ux) <= mark.width / 2 ? mask | (1 << index) : mask;
  }, 0);
  const mapCells = new Map<number, Map<string, number>>();
  if (tracePath) for (const route of [-2, -5]) mapCells.set(route, new Map());
  const people = histories.map(h => {
    if (Math.abs((h.first - 1) * FIXED_DT - h.p.firstEntrySec!) > 0.00051) throw new Error(`Entry mismatch for ${h.p.id}`);
    return analyse(h, stripeMask, h.grade ? mapCells.get(h.p.route) : undefined);
  });
  const cohort = people.filter(p => p.grade), controls = people.filter(p => !p.grade);
  if (cohort.length !== reference.all.assignedTrackButUnder20PercentAtWarning) throw new Error('Under-20% cohort differs');
  const byRoute = routes.map(route => {
    const fail = cohort.filter(p => p.route === route), pass = controls.filter(p => p.route === route);
    const entryBins = [0, 10, 20, 30];
    const firstFiveByEntryTime = entryBins.map((from, i) => {
      const to = entryBins[i + 1] ?? greenDuration, group = (walkers: Person[]) =>
        walkers.filter(p => p.firstSec >= from && p.firstSec < to && p.early5m !== null);
      return { from, to, under20Count: group(fail).length, crossedCount: group(pass).length,
        under20NetMetresQ: quantiles(group(fail).map(p => p.early5m!)), crossedNetMetresQ: quantiles(group(pass).map(p => p.early5m!)) };
    });
    return { route, ...summary(fail), successfulEntryLocation: entryLocation(pass), firstFiveByEntryTime };
  });
  const report = { config: reference.config, secondGreenSeconds: reference.secondGreenSeconds, flashSeconds: reference.flashingSeconds,
    sampleHz: 1 / FIXED_DT, slowForwardBelowMps: slowSpeed, bandPercentUpperBounds: [0, 5, 10, 20, null],
    stripeGroups: ['assignedOnly', 'assignedAndOther', 'otherOnly', 'noMarking'],
    quantiles: [0.25, 0.5, 0.75], all: summary(cohort), byRoute };
  if (tracePath) writeFileSync(tracePath, JSON.stringify({ sampleFields: ['greenSec', 'x', 'z', 'onRoad', 'progressM', 'forwardMps'],
    slowForwardMap: { cellSizeM: 1, stepSeconds: FIXED_DT, countsByRouteAndCellXZ:
      Object.fromEntries([...mapCells].map(([route, cells]) => [route, Object.fromEntries(cells)])) },
    people: cohort, controls: controls.map(({ id, life, route, firstSec, early5m, early10m }) => ({ id, life, route, firstSec, early5m, early10m })) }));
  const json = JSON.stringify(report, null, 2) + '\n';
  if (reportPath) writeFileSync(reportPath, json);
  else process.stdout.write(json);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Pass the person JSON from measure-missed-green.ts, then optionally a path for trajectory samples.');
  const sim = new Simulation(reference.config as ConstructorParameters<typeof Simulation>[0]);
  while (sim.stepCount < releaseStep - 1) sim.step();
  runFromQueue(sim, process.argv[2], process.argv[3]);
}
