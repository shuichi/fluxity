import { parseArgs } from 'node:util';
import { Simulation } from '../src/simulation/Simulation';
import { SIGNAL_CYCLE_SECONDS } from '../src/simulation/TrafficSignal';
import { PolygonRegion } from '../src/simulation/UrbanGeometry';
import { DEFAULT_CONFIG, FIXED_DT } from '../src/types';

// Follow the same lives through clearance, without manual signal changes.
const { positionals, values } = parseArgs({ allowPositionals: true,
  options: { rain: { type: 'boolean' }, details: { type: 'boolean' }, second: { type: 'boolean' } } });
const seed = Number(positionals[0] ?? DEFAULT_CONFIG.seed);
if (positionals.length > 1 || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw Error('Invalid seed');
const sim = new Simulation({ ...DEFAULT_CONFIG, seed, rain: !!values.rain });
const a = sim.agents, flow = sim['crosswalkFlow']!, urban = sim.navigation.urban!;
const banks = sim.scenario.urbanMap!.sidewalks.map(p => new PolygonRegion([p]));
const marks = sim.scenario.scramble!.crosswalks;
const entrySeconds = 15, endSeconds = 60;
const start = values.second ? SIGNAL_CYCLE_SECONDS : 0;
const elapsed = () => sim.time - start;
const round = (x: number) => Number(x.toFixed(3));

function entrant(id: number, route: number) {
  const { from, to } = marks[Math.abs(route) - 1];
  const len = Math.sign(route) * Math.hypot(to.x - from.x, to.z - from.z);
  const bankAt = (r: number) => {
    const point = flow.nearestLanding(r, a.current.x[id], a.current.z[id]);
    const index = banks.findIndex(b => b.contains(point.x, point.z));
    if (index < 0) throw Error('No bank at landing');
    return index;
  };
  return { id, life: a.generation[id], route, origin: bankAt(route), bank: bankAt(-route),
    ux: (to.x - from.x) / len, uz: (to.z - from.z) / len,
    entry: round(elapsed()), landing: 0, otherBank: false, landedGreen: false, backGreen: false, backAfterGreen: false,
    peak: -Infinity, peakTime: 0, maxLoss: 0, lossStart: 0, lossEnd: 0, reverse: 0, opposed: 0, slow: 0, longestSlow: 0 };
}
type Person = ReturnType<typeof entrant>;
const people = new Map<number, Person>();

// The grid and a.next refer to positions just before the accepted step.
function opposed(p: Person) {
  const g = sim.grid, s = a.next, x = s.x[p.id], z = s.z[p.id];
  const lo = g.cellAt(x - 1.5, z - 1.5), hi = g.cellAt(x + 1.5, z + 1.5);
  for (let row = Math.floor(lo / g.columns); row <= Math.floor(hi / g.columns); row++) {
    for (let col = lo % g.columns; col <= hi % g.columns; col++) {
      const cell = row * g.columns + col;
      for (let k = g.offsets[cell]; k < g.offsets[cell + 1]; k++) {
        const j = g.indices[k];
        if (flow.activeCrossing(j) !== -p.route) continue;
        const dx = s.x[j] - x, dz = s.z[j] - z;
        if (dx * p.ux + dz * p.uz > 0 && dx * dx + dz * dz <= 1.5 ** 2) return true;
      }
    }
  }
  return false;
}

while (sim.stepCount < Math.round(start / FIXED_DT)) sim.step();
while (sim.stepCount < Math.round((start + endSeconds) / FIXED_DT)) {
  sim.step();
  const green = sim.signal!.pedestrian === 'green';
  for (let id = 0; id < a.count; id++) {
    const x = a.current.x[id], z = a.current.z[id], route = flow.activeCrossing(id);
    let p = people.get(id);
    if (!p) {
      if (!route || sim.stepCount > Math.round((start + entrySeconds) / FIXED_DT) || !urban.occupiesCrossing(x, z, 0)) continue;
      p = entrant(id, route);
      people.set(id, p);
    }
    if (p.landing || p.otherBank || p.life !== a.generation[id]) continue;
    if (urban.isSidewalk(x, z, a.radius[id] + 0.015)) {
      if (Number.isFinite(p.peak)) {
        if (banks[p.bank].contains(x, z)) {
          p.landing = round(elapsed());
          p.landedGreen = green;
        } else if (!banks[p.origin].contains(x, z)) p.otherBank = true;
        else if (green) p.backGreen = true;
        else p.backAfterGreen = true;
      }
      p.peak = -Infinity;
      p.slow = 0;
      continue;
    }
    if (!green) continue;
    const along = x * p.ux + z * p.uz;
    if (along > p.peak) { p.peak = along; p.peakTime = round(elapsed()); }
    if (p.peak - along > p.maxLoss) {
      p.maxLoss = p.peak - along; p.lossStart = p.peakTime; p.lossEnd = round(elapsed());
    }
    const dx = x - a.next.x[id], dz = z - a.next.z[id], back = -dx * p.ux - dz * p.uz;
    if (back > 0) {
      p.reverse += back;
      if (opposed(p)) p.opposed += back;
    }
    p.slow = !sim.activities?.stationary[id] && Math.hypot(dx, dz) < 0.2 * FIXED_DT ? p.slow + 1 : 0;
    p.longestSlow = Math.max(p.longestSlow, p.slow);
  }
}

function summary(group: Person[]) {
  const count = (test: (p: Person) => boolean) => group.filter(test).length;
  return { entered: group.length, landedGreen: count(p => p.landedGreen), landed: count(p => !!p.landing),
    otherBank: count(p => p.otherBank), backGreen: count(p => p.backGreen), backAfterGreen: count(p => p.backAfterGreen),
    lossHalfMetre: count(p => p.maxLoss >= 0.5), maxLoss: round(Math.max(0, ...group.map(p => p.maxLoss))),
    slowTwoSeconds: count(p => p.longestSlow * FIXED_DT >= 2),
    reverseMetres: round(group.reduce((sum, p) => sum + p.reverse, 0)),
    opposedReverseMetres: round(group.reduce((sum, p) => sum + p.opposed, 0)) };
}
const cohort = [...people.values()];
console.log(JSON.stringify({ seed, rain: !!values.rain, start, entrySeconds, endSeconds, total: summary(cohort),
  crossings: marks.map((_, i) => ({ crossing: i + 1, ...summary(cohort.filter(p => Math.abs(p.route) === i + 1)) })),
  people: values.details ? cohort.map(p => ({ id: p.id, life: p.life, route: p.route, entry: p.entry, landing: p.landing || null,
    otherBank: p.otherBank, backGreen: p.backGreen, backAfterGreen: p.backAfterGreen, maxLoss: round(p.maxLoss),
    lossStart: p.lossStart, lossEnd: p.lossEnd, reverse: round(p.reverse), opposed: round(p.opposed),
    longestSlowSeconds: round(p.longestSlow * FIXED_DT) })) : undefined }, null, 2));
