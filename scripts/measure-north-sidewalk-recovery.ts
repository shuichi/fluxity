// node --import tsx scripts/measure-north-sidewalk-recovery.ts off off.json [seconds]
// node --import tsx scripts/measure-north-sidewalk-recovery.ts on on.json [seconds] off.json [diagnostics.json]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { Simulation } from '../src/simulation/Simulation';
import { DEFAULT_CONFIG, FIXED_DT } from '../src/types';

const [mode, outputPath, duration = '330', referencePath, diagnosticsPath] = process.argv.slice(2);
const seconds = Number(duration);
assert((mode === 'on' || mode === 'off') && outputPath && Number.isInteger(seconds) && seconds >= 90);
assert(mode === 'off' || referencePath, 'The enabled run needs the disabled run as its reference.');
const reference = referencePath ? JSON.parse(readFileSync(referencePath, 'utf8')) : undefined;
const config = { ...DEFAULT_CONFIG, count: 5000, seed: 42, scenario: 'shibuya' as const };
const sim = new Simulation(config);
// Exercise the normal default in the enabled condition.
if (mode === 'off') sim.setSidewalkStallRecovery(false);
const a = sim.agents;
const hz = Math.round(1 / FIXED_DT);
const initial = createHash('sha256');
for (const array of [a.id, a.generation, a.current.x, a.current.z, a.current.vx, a.current.vz,
  a.current.heading, a.scale, a.speedFactor, a.appearance, a.targetId, a.targetX, a.targetZ]) {
  initial.update(Buffer.from(array.buffer, array.byteOffset, array.byteLength));
}
const initialHash = initial.digest('hex');
if (reference) assert.equal(initialHash, reference.initialHash, 'Initial population or routes changed.');

// From the north crossing to the two northern street portals, including both sidewalks.
const bounds = { minX: -10, maxX: 50, minZ: -125, maxZ: -25 };
function north(x: number, z: number) {
  return x >= bounds.minX && x <= bounds.maxX && z >= bounds.minZ && z <= bounds.maxZ
    && sim.navigation.urban!.isSidewalk(x, z);
}
const history = Array.from({ length: 301 }, () => ({ x: new Float32Array(a.count), z: new Float32Array(a.count) }));
const life = a.generation.slice(), born = new Int32Array(a.count);
function confined(id: number, second: number, window: number) {
  if (second - born[id] < window) return false;
  let minX = a.current.x[id], maxX = minX, minZ = a.current.z[id], maxZ = minZ;
  for (let t = second - 1; t >= second - window; t--) {
    const p = history[t % history.length];
    minX = Math.min(minX, p.x[id]); maxX = Math.max(maxX, p.x[id]);
    minZ = Math.min(minZ, p.z[id]); maxZ = Math.max(maxZ, p.z[id]);
    if ((maxX - minX) ** 2 + (maxZ - minZ) ** 2 > 4) return false;
  }
  return true;
}

type Circle = { x: number; z: number; radius: number };
type Cohort = Circle & { t: number; ids: number[]; lives: number[]; escaped: Set<number> };
function contains(circle: Circle, id: number) {
  return (a.current.x[id] - circle.x) ** 2 + (a.current.z[id] - circle.z) ** 2 <= circle.radius ** 2;
}
function cohort(t: number, circle: Circle, ids: readonly number[]): Cohort {
  return { t, ...circle, ids: [...ids], lives: Array.from(ids, id => a.generation[id]), escaped: new Set() };
}
function densest(candidates: number[]) {
  let best = 0, result: Circle | undefined;
  for (const id of candidates) {
    const circle = { x: a.current.x[id], z: a.current.z[id], radius: 5 };
    let members = 0;
    for (const other of candidates) if (contains(circle, other)) members++;
    if (members > best) { best = members; result = circle; }
  }
  return result;
}
type FollowUp = { members: number; outside: number; everOutside: number };
function track(c: Cohort) {
  let outside = 0;
  c.ids.forEach((id, i) => {
    if (a.generation[id] !== c.lives[i] || !contains(c, id)) {
      outside++; c.escaped.add(id);
    }
  });
  return { members: c.ids.length, outside, everOutside: c.escaped.size };
}
const interventionGroups: Cohort[] = [];
const followUps = new Map<number, FollowUp & { groups: number }>();
let groupCount = 0, groupMemberships = 0;
const controller = sim.sidewalkRecovery;
if (mode === 'on') {
  assert(controller, 'Default Shibuya recovery must be available.');
  controller.onGroup = (time, x, z, radius, ids) => {
    if (!north(x, z)) return;
    groupCount++; groupMemberships += ids.length;
    interventionGroups.push(cohort(Math.ceil(time - 1e-6), { x, z, radius }, ids));
  };
}
const fixedCircles: Circle[] = [];
const fixedCohorts: Cohort[] = [];
let earlyGroup: Cohort | undefined;
let earlyHash: string | undefined;
const earlyFollowUps: { second: number; counts: FollowUp }[] = [];
const circleFollowUps: { circle: number; second: number; counts: FollowUp }[] = [];
const snapshots: { second: number; northPopulation: number; northStalled: Record<string, number>;
  cityStalled: Record<string, number>; circleStalled30: number[]; entries: number; exits: number }[] = [];
for (let second = 0; second <= seconds; second++) {
  if (second > 0) for (let tick = 0; tick < hz; tick++) sim.step();
  const p = history[second % history.length];
  p.x.set(a.current.x); p.z.set(a.current.z);
  for (let id = 0; id < a.count; id++) if (life[id] !== a.generation[id]) {
    life[id] = a.generation[id]; born[id] = second;
  }
  for (let i = interventionGroups.length - 1; i >= 0; i--) {
    const c = interventionGroups[i], elapsed = second - c.t, count = track(c);
    if (elapsed === 30 || elapsed === 60) {
      const sum = followUps.get(elapsed) ?? { members: 0, outside: 0, everOutside: 0, groups: 0 };
      sum.groups++; sum.members += count.members; sum.outside += count.outside; sum.everOutside += count.everOutside;
      followUps.set(elapsed, sum);
    }
    if (elapsed >= 60) interventionGroups.splice(i, 1);
  }
  if (second >= 30 && (second % 30 === 0 || second === seconds)) {
    const northStalled: Record<string, number> = {}, cityStalled: Record<string, number> = {};
    const northern: number[] = [];
    for (let id = 0; id < a.count; id++) if (north(a.current.x[id], a.current.z[id])) northern.push(id);
    const inNorth = new Set(northern), northStalled30: number[] = [];
    for (const w of [30, 60, 300]) {
      if (second < w) continue;
      northStalled[w] = cityStalled[w] = 0;
      for (let id = 0; id < a.count; id++) if (confined(id, second, w)) {
        cityStalled[w]++;
        if (inNorth.has(id)) { northStalled[w]++; if (w === 30) northStalled30.push(id); }
      }
    }
    if (second === 30) {
      // Compare identical people just as the first 30 s observation window closes.
      const circle = reference ? reference.earlyGroup?.circle : densest(northStalled30);
      if (circle) {
        earlyGroup = cohort(second, circle, northStalled30.filter(id => contains(circle, id)));
        earlyHash = createHash('sha256').update(JSON.stringify([earlyGroup.ids, earlyGroup.lives])).digest('hex');
        if (reference) assert.equal(earlyHash, reference.earlyGroup.hash, 'The 30 s cohort differs between conditions.');
      }
    }
    // Fix a hotspot, then repeat outside its 10 m neighborhood to sample a second location.
    if (second === 60) {
      if (referencePath) {
        const baseline = JSON.parse(readFileSync(referencePath, 'utf8'));
        assert(baseline.seconds >= second, 'Run the disabled condition to 60 s before comparing its circles.');
        fixedCircles.push(...baseline.fixedCircles);
      }
      else {
        const first = densest(northStalled30);
        if (first) {
          fixedCircles.push(first);
          const secondCircle = densest(northStalled30.filter(id => !contains({ ...first, radius: 10 }, id)));
          if (secondCircle) fixedCircles.push(secondCircle);
        }
      }
      for (const circle of fixedCircles) fixedCohorts.push(cohort(second, circle, northStalled30.filter(id => contains(circle, id))));
    }
    const entries = sim.scenario.portals!.reduce((n, portal, i) => n + (portal.kind === 'door' ? sim.completedPortalTrips(i) : 0), 0);
    const snapshot = { second, northPopulation: northern.length, northStalled, cityStalled,
      circleStalled30: fixedCircles.map(c => northStalled30.filter(id => contains(c, id)).length),
      entries, exits: sim.arrivals - entries };
    snapshots.push(snapshot);
    console.error(mode, JSON.stringify(snapshot));
  }
  fixedCohorts.forEach((c, i) => {
    const elapsed = second - c.t;
    if (elapsed > 0 && elapsed <= 60) {
      const counts = track(c);
      if (elapsed === 30 || elapsed === 60) circleFollowUps.push({ circle: i, second, counts });
    }
  });
  if (earlyGroup && second > 30 && (second <= 90 || diagnosticsPath)) {
    const counts = track(earlyGroup);
    if (second === 60 || second === 90) earlyFollowUps.push({ second, counts });
  }
  if (diagnosticsPath && second === seconds) {
    const remaining = [];
    for (let id = 0; id < a.count; id++) {
      const x = a.current.x[id], z = a.current.z[id];
      if (!north(x, z) || !confined(id, second, 300)) continue;
      remaining.push({ id, life: a.generation[id], x, z, circle: fixedCircles.findIndex(c => contains(c, id)),
        target: sim.scenario.portals![a.targetId[id]].id, portalStage: a.portalStage[id],
        bodyOnSidewalk: sim.navigation.urban!.isSidewalk(x, z, a.radius[id] + 0.015),
        intentionalStop: !!sim.activities?.stationary[id], recoveryActive: !!controller?.isActive(id) });
    }
    writeFileSync(diagnosticsPath, JSON.stringify({ second, remaining, earlyGroup: earlyGroup && track(earlyGroup) }, null, 2) + '\n');
  }
  if (second % 30 === 0 || second === seconds) writeFileSync(outputPath, JSON.stringify({
    mode, config, initialHash, hz, seconds: second, northSidewalkBounds: bounds, snapshots, fixedCircles, circleFollowUps,
    earlyGroup: earlyGroup && { circle: { x: earlyGroup.x, z: earlyGroup.z, radius: earlyGroup.radius },
      members: earlyGroup.ids.length, hash: earlyHash, followUps: earlyFollowUps },
    interventions: { groupCount, groupMemberships, followUps: Object.fromEntries(followUps),
      cityDetected: controller?.totalDetected, cityAssigned: controller?.totalAssigned },
  }, null, 2) + '\n');
}
