import { createHash } from 'node:crypto';
import { Simulation } from '../src/simulation/Simulation';
import { PolygonRegion } from '../src/simulation/UrbanGeometry';
import { DEFAULT_CONFIG, FIXED_DT, MAX_AGENTS } from '../src/types';

const [people = '5000', duration = '405'] = process.argv.slice(2);
const count = Number(people), seconds = Number(duration);
if (!Number.isInteger(count) || count < 1 || count > MAX_AGENTS || !Number.isInteger(seconds) || seconds < 1) {
  throw new Error('Usage: node --import tsx scripts/measure-crossing-recovery.ts [population] [seconds]');
}
const config = { ...DEFAULT_CONFIG, count, seed: 42, scenario: 'shibuya' as const, signalMode: 'auto' as const };
const sim = new Simulation(config);
const a = sim.agents, nav = sim.navigation, urban = nav.urban!, signal = sim.signal!;
const queue = sim['signalQueue']!, flow = sim['crosswalkFlow']!;
const banks = sim.scenario.urbanMap!.sidewalks.map(p => new PolygonRegion([p]));
const bankAt = (x: number, z: number) => banks.findIndex(bank => bank.contains(x, z));
const rounds = (t: number) => Number(t.toFixed(2));
const initial = createHash('sha256');
for (const array of [a.current.x, a.current.z, a.current.heading, a.radius, a.appearance, a.targetId, a.targetX, a.targetZ]) {
  initial.update(Buffer.from(array.buffer, array.byteOffset, array.byteLength));
}
type Landing = { id: number; life: number; target: number; route: number; step: number; cost: number; x: number; z: number };
const hz = Math.round(1 / FIXED_DT);
const followSteps = [5 * hz, 10 * hz];
const recent: Landing[][] = Array.from({ length: followSteps[1] + 1 }, () => []);
const onRoad = new Uint8Array(count), entryBank = new Int16Array(count).fill(-1);
const entryRoute = new Int16Array(count), lives = a.generation.slice();
const lastWait = new Int32Array(count).fill(-1), lastWaitRoute = new Int16Array(count);
const queueRoute = (id: number) => Math.abs(queue.route[id]);
// A landed person's body can fit on a curved curb while the center of their
// raster cell falls off the walkable network. Sample the closest connected
// center within 2 m in that case. A missing cost is reported separately.
function cost(target: number, x: number, z: number): number {
  const field = nav.fields[target], cell = nav.cellAt(x, z);
  if (Number.isFinite(field.costs[cell])) return field.costs[cell] * nav.cellSize;
  const { minX, minZ } = sim.scenario.bounds;
  const cx = cell % nav.columns, cz = Math.floor(cell / nav.columns);
  let bestDistance = 2, bestCost = NaN;
  const span = Math.ceil(bestDistance / nav.cellSize);
  for (let row = Math.max(0, cz - span); row <= Math.min(nav.rows - 1, cz + span); row++) {
    for (let col = Math.max(0, cx - span); col <= Math.min(nav.columns - 1, cx + span); col++) {
      const value = field.costs[row * nav.columns + col];
      if (!Number.isFinite(value)) continue;
      const px = minX + (col + 0.5) * nav.cellSize, pz = minZ + (row + 0.5) * nav.cellSize;
      const distance = Math.hypot(px - x, pz - z);
      if (distance <= bestDistance && urban.lineWalkable(x, z, px, pz, 0)) {
        bestCost = value * nav.cellSize; bestDistance = distance;
      }
    }
  }
  return bestCost;
}
const arrive = () => ({ landings: 0, tripCompleted: 0, nextSignal: 0, closerBy2m: 0, other: 0, unavailableCost: 0, displacement: [] as number[] });
const outcomes = followSteps.map(arrive);
const closures: { closedAt: number; onRoad: number; clearAt: number | null }[] = [];
const greenStarts = [0], snapshots = [];
let roadCount = 0, flashingEntries = 0, redEntries = 0, vehicleGreenWithWalkers = 0, counterDisagreements = 0;
let incompleteLanding = 0, sameBankReturn = 0, unidentifiedBank = 0, fullCrossings = 0;
let previousSignal = signal.pedestrian;
for (let step = 1; step <= seconds * hz; step++) {
  sim.step();
  const green = signal.pedestrian === 'green';
  if (green && previousSignal !== 'green') greenStarts.push(rounds(sim.time));
  if (!green && previousSignal === 'green') closures.push({ closedAt: rounds(sim.time), onRoad: roadCount, clearAt: null });
  previousSignal = signal.pedestrian;
  const current = recent[step % recent.length];
  current.length = 0;
  roadCount = 0;
  for (let id = 0; id < count; id++) {
    const x = a.current.x[id], z = a.current.z[id], radius = a.radius[id] + 0.015;
    const crossing = urban.occupiesCrossing(x, z, radius);
    const newLife = a.generation[id] !== lives[id];
    if (newLife) { lastWait[id] = -1; entryBank[id] = -1; }
    if (queueRoute(id)) { lastWait[id] = step; lastWaitRoute[id] = queueRoute(id); }
    if (crossing) {
      roadCount++;
      if (!onRoad[id] || newLife) {
        if (!green && signal.pedestrian === 'red') redEntries++;
        if (signal.pedestrian === 'flashingGreen') flashingEntries++;
        // After step() swaps the motion buffers, next holds the previous position.
        entryBank[id] = newLife ? -1 : bankAt(a.next.x[id], a.next.z[id]);
        entryRoute[id] = Math.abs(flow.activeCrossing(id));
      }
    } else if (onRoad[id]) {
      if (newLife || !urban.isSidewalk(x, z, radius)) incompleteLanding++;
      else {
        const bank = bankAt(x, z);
        if (entryBank[id] < 0 || bank < 0) unidentifiedBank++;
        else if (bank === entryBank[id]) sameBankReturn++;
        else {
          fullCrossings++;
          const target = a.targetId[id];
          current.push({ id, life: a.generation[id], target, route: entryRoute[id], step, cost: cost(target, x, z), x, z });
        }
      }
    }
    lives[id] = a.generation[id];
    onRoad[id] = Number(crossing);
  }
  if (roadCount !== signal.crossing) counterDisagreements++;
  if (roadCount && (signal.eastWest === 'green' || signal.northSouth === 'green')) vehicleGreenWithWalkers++;
  const closure = closures.at(-1);
  if (!green && closure && closure.clearAt === null && roadCount === 0) closure.clearAt = rounds(sim.time);
  for (const [index, window] of followSteps.entries()) {
    if (step < window) continue;
    const totals = outcomes[index];
    for (const landing of recent[(step - window) % recent.length]) {
      const { id, target } = landing;
      totals.landings++;
      if (a.generation[id] !== landing.life) { totals.tripCompleted++; continue; }
      const x = a.current.x[id], z = a.current.z[id];
      totals.displacement.push(Math.hypot(x - landing.x, z - landing.z));
      if (landing.route && lastWait[id] > landing.step && lastWaitRoute[id] !== landing.route) totals.nextSignal++;
      else {
        const reduction = landing.cost - cost(target, x, z);
        if (!Number.isFinite(reduction) || a.targetId[id] !== target) totals.unavailableCost++;
        else if (reduction >= 2) totals.closerBy2m++;
        else totals.other++;
      }
    }
  }
  if (step % (60 * hz) === 0 || step === 378 * hz || step === seconds * hz) {
    let north = 0, southHeld = 0, northHeld = 0;
    for (let id = 0; id < count; id++) {
      if (a.current.z[id] < 0) { north++; if (queue.route[id]) northHeld++; }
      else if (queue.route[id]) southHeld++;
    }
    const sample = { time: rounds(sim.time), pedestrian: signal.pedestrian, eastWest: signal.eastWest,
      northSouth: signal.northSouth, remaining: signal.remaining === null ? null : rounds(signal.remaining), crossing: roadCount, waiting: signal.waiting,
      south: count - north, north, southHeld, northHeld, completedTrips: sim.arrivals };
    snapshots.push(sample);
    console.error(JSON.stringify(sample));
  }
}
const followUp = outcomes.map((o, i) => {
  const { displacement, ...categories } = o;
  displacement.sort((a, b) => a - b);
  const n = displacement.length;
  return { seconds: followSteps[i] * FIXED_DT, ...categories,
    medianDisplacementSameTripM: n ? rounds((displacement[Math.floor((n - 1) / 2)] + displacement[n >> 1]) / 2) : null };
});
console.log(JSON.stringify({ config, seconds, initialHash: initial.digest('hex'), greenStarts, closures, flashingEntries,
  redEntries, vehicleGreenWithWalkers, counterDisagreements, incompleteLanding, sameBankReturn, unidentifiedBank,
  fullCrossings, followUp, snapshots }, null, 2));
