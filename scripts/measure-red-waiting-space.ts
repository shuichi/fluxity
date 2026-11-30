import { createHash } from 'node:crypto';
import { Simulation } from '../src/simulation/Simulation';
import { SIGNAL_CYCLE_SECONDS, SIGNAL_TIMINGS } from '../src/simulation/TrafficSignal';
import { PolygonRegion } from '../src/simulation/UrbanGeometry';
import { DEFAULT_CONFIG, FIXED_DT } from '../src/types';

const settings = { ...DEFAULT_CONFIG, scenario: 'shibuya', count: 5000, seed: 42, signalMode: 'auto' } as const;
const stepAt = (seconds: number) => Math.round(seconds / FIXED_DT);
const round = (x: number) => Number(x.toFixed(3));
const beforeFirstRed = stepAt(SIGNAL_TIMINGS.pedestrian.green + SIGNAL_TIMINGS.pedestrian.warning) - 1;
const beforeSecondGreen = stepAt(SIGNAL_CYCLE_SECONDS) - 1;
const observations = [beforeFirstRed, stepAt(90), beforeSecondGreen, stepAt(230), stepAt(2 * SIGNAL_CYCLE_SECONDS) - 1];

function p90(sorted: number[]) {
  return sorted.length ? sorted[Math.ceil(0.9 * sorted.length) - 1] : 0;
}

function pedestrianStateHash(sim: Simulation) {
  const a = sim.agents;
  const hash = createHash('sha256');
  for (const values of [a.current.x, a.current.z, a.current.vx, a.current.vz, a.generation, a.targetId, sim['signalQueue']!.route]) {
    hash.update(Buffer.from(values.buffer, values.byteOffset, values.byteLength));
  }
  return hash.digest('hex');
}

/** Count nearby simulated bodies, including passers-by outside the measured queue. */
function densityAtPositions(x: Float32Array, z: Float32Array) {
  const grids = new Map<number, number[]>();
  const cell = (col: number, row: number) => row * 4096 + col;
  const cellFor = (id: number) => cell(Math.floor(x[id] / 2), Math.floor(z[id] / 2));
  for (let id = 0; id < x.length; id++) {
    const key = cellFor(id);
    const contents = grids.get(key) ?? [];
    contents.push(id);
    grids.set(key, contents);
  }
  const neighbors = (id: number) => {
    const cx = Math.floor(x[id] / 2), cz = Math.floor(z[id] / 2);
    let count = 0;
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      for (const j of grids.get(cell(cx + dx, cz + dz)) ?? []) {
        if (j !== id && (x[j] - x[id]) ** 2 + (z[j] - z[id]) ** 2 <= 4) count++;
      }
    }
    return count;
  };
  return (ids: number[]) => {
    const counts = ids.map(neighbors).sort((a, b) => a - b);
    const squares = new Map<number, number>();
    for (const id of ids) {
      const key = cellFor(id);
      squares.set(key, (squares.get(key) ?? 0) + 1);
    }
    const ranked = [...squares.values()].sort((a, b) => b - a);
    let cells = 0, covered = 0;
    while (covered < ids.length * 0.9) covered += ranked[cells++];
    return {
      people: ids.length, neighborsMean: round(counts.reduce((sum, n) => sum + n, 0) / (counts.length || 1)),
      neighborsP90: p90(counts), atLeast25Neighbors: counts.filter(n => n >= 25).length,
      densestCellsFor90Percent: cells, busiestCell: ranked[0] ?? 0,
    };
  };
}

function measure(sim: Simulation) {
  const a = sim.agents, queue = sim['signalQueue']!, flow = sim['crosswalkFlow']!, urban = sim.navigation.urban!;
  const banks = sim.scenario.urbanMap!.sidewalks.map(p => new PolygonRegion([p]));
  const bankAt = (x: number, z: number) => banks.findIndex(p => p.contains(x, z));
  const mark = sim.scenario.scramble!.crosswalks[1];
  const southernBanks = [2, -2].map(route => {
    const from = route > 0 ? mark.from : mark.to;
    const foot = flow.nearestLanding(route, from.x, from.z);
    const bank = bankAt(foot.x, foot.z);
    if (bank < 0) throw new Error('No sidewalk for the southern crossing');
    return { name: route > 0 ? 'southwest' : 'southeast', bank };
  });
  if (southernBanks[0].bank === southernBanks[1].bank) throw new Error('Southern banks coincide');
  const arrivedX = new Float32Array(a.count), arrivedZ = new Float32Array(a.count), arrivedStep = new Int32Array(a.count);
  const previousRoute = new Int16Array(a.count), lastLife = new Uint32Array(a.count), road = new Uint8Array(a.count);
  const greenEntrants = new Set<number>();
  const redEntryCounts = [0, 0];
  const greenQueue: { id: number; life: number; bank: number; far: number; entered: boolean; landed: boolean }[] = [];

  function snapshot() {
    const { x, z } = a.current;
    const distribution = densityAtPositions(x, z);
    const bankStats = southernBanks.map(({ name, bank }) => {
      const all: number[] = [], waiting: number[] = [], displacements: number[] = [];
      for (let id = 0; id < a.count; id++) {
        if (!banks[bank].contains(x[id], z[id], a.radius[id] + 0.015)) continue;
        all.push(id);
        if (!queue.route[id]) continue;
        waiting.push(id);
        if (sim.stepCount - arrivedStep[id] >= stepAt(5)) {
          displacements.push(Math.hypot(x[id] - arrivedX[id], z[id] - arrivedZ[id]));
        }
        if (sim.stepCount === beforeSecondGreen) {
          const farFoot = flow.nearestLanding(-queue.route[id], x[id], z[id]);
          const far = bankAt(farFoot.x, farFoot.z);
          if (far < 0 || far === bank) throw new Error('Invalid opposite sidewalk');
          greenQueue.push({ id, life: a.generation[id], bank, far, entered: false, landed: false });
        }
      }
      displacements.sort((u, v) => u - v);
      return {
        name, allOnSidewalk: distribution(all), waiting: distribution(waiting),
        waitingAtLeast5s: displacements.length, movedAtLeast1m: displacements.filter(d => d >= 1).length,
        displacementP90: round(p90(displacements)),
      };
    });
    return { step: sim.stepCount, seconds: round(sim.time), banks: bankStats };
  }

  const initialSha256 = pedestrianStateHash(sim);
  while (sim.stepCount < beforeFirstRed) sim.step();
  const preRedSha256 = pedestrianStateHash(sim);
  for (let i = 0; i < a.count; i++) {
    road[i] = Number(urban.occupiesCrossing(a.current.x[i], a.current.z[i], a.radius[i] + 0.015));
    arrivedX[i] = a.current.x[i]; arrivedZ[i] = a.current.z[i];
    arrivedStep[i] = sim.stepCount; previousRoute[i] = queue.route[i]; lastLife[i] = a.generation[i];
  }
  const snapshots = [snapshot()];
  while (sim.stepCount < observations[observations.length - 1]) {
    sim.step();
    const step = sim.stepCount, light = sim.signal!.pedestrian;
    greenEntrants.clear();
    for (let i = 0; i < a.count; i++) {
      const x = a.current.x[i], z = a.current.z[i], sameLife = lastLife[i] === a.generation[i];
      const radius = a.radius[i] + 0.015, onRoad = urban.occupiesCrossing(x, z, radius);
      // After the step swaps the buffers, "next" contains the positions before the step.
      if (sameLife && onRoad && !road[i] && urban.isSidewalk(a.next.x[i], a.next.z[i], radius)) {
        if (light === 'red') redEntryCounts[step <= beforeSecondGreen ? 0 : 1]++;
        if (light === 'green') greenEntrants.add(i);
      }
      if (!sameLife || previousRoute[i] !== queue.route[i]) {
        arrivedStep[i] = step; arrivedX[i] = x; arrivedZ[i] = z;
      }
      road[i] = Number(onRoad);
      previousRoute[i] = queue.route[i]; lastLife[i] = a.generation[i];
    }
    for (const p of greenQueue) {
      if (a.generation[p.id] !== p.life || p.landed) continue;
      if (greenEntrants.has(p.id)) p.entered = true;
      if (p.entered && !road[p.id] && banks[p.far].contains(a.current.x[p.id], a.current.z[p.id], a.radius[p.id] + 0.015)) {
        p.landed = true;
      }
    }
    if (observations.includes(step)) {
      const frame = snapshot();
      snapshots.push(frame);
      console.error('Snapshot', frame.seconds, JSON.stringify(frame.banks.map(b => b.waiting)));
    }
    if (step % 1800 === 0) console.error('Simulated', round(sim.time));
  }
  return {
    settings, initialSha256, preRedSha256, snapshots, sidewalkToRoadEntriesDuringRed: redEntryCounts,
    secondGreen: southernBanks.map(({ name, bank }) => {
      const q = greenQueue.filter(p => p.bank === bank);
      return {
        name, queued: q.length, enteredInGreen: q.filter(p => p.entered).length,
        reachedFarBankByNextGreen: q.filter(p => p.landed).length,
      };
    }),
  };
}
const simulation = new Simulation(settings);
if (process.argv.includes('--fixed-wait')) {
  // Reproduce the earlier policy on the same signal clock and geometry.
  Object.assign(simulation, { waitingSpace: undefined });
}
console.log(JSON.stringify(measure(simulation), null, 2));
