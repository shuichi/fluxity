import { FRONT_ROW_DEPTH } from '../src/simulation/CrosswalkFlow';
import { Simulation } from '../src/simulation/Simulation';
import { DEFAULT_CONFIG, FIXED_DT, UMBRELLA_RADIUS, type Point2 } from '../src/types';

// Hold the first red to isolate waiting positions from the preceding green.
const rain = process.argv.includes('--rain');
const seed = Number(process.argv.slice(2).find(value => value !== '--rain') ?? 42);
if (!Number.isInteger(seed)) throw new Error('Expected an integer seed and optional --rain');
const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1000, seed, signalMode: 'allRed', rain });
const agents = sim.agents, flow = sim['crosswalkFlow']!, queue = sim['signalQueue']!, urban = sim.navigation.urban!;
const seconds = (time: number) => Math.round(time / FIXED_DT);
let onRoad = 0;
while (sim.stepCount < seconds(60)) {
  sim.step();
  onRoad = Math.max(onRoad, sim.signal!.crossing);
}
const waiters = new Map<number, number>();
const distances: number[] = [];
let front = 0, tight = 0, arrival = 0, station = 0, stationNear = 0;
const used = new Set<Point2>();
for (let i = 0; i < agents.count; i++) {
  const route = queue.route[i];
  if (!route) continue;
  waiters.set(i, agents.generation[i]);
  const x = agents.current.x[i], z = agents.current.z[i];
  const curb = flow.nearestLanding(route, x, z), departure = flow.nearestLanding(route, x, z, true);
  const distance = Math.hypot(x - departure.x, z - departure.z);
  distances.push(distance);
  if (distance < FRONT_ROW_DEPTH) {
    front++;
    used.add(departure);
  }
  if (!flow.waitingLanding(route, x, z, curb)) arrival++;
  // Three departures from the Hachiko plaza, heading west, north or northwest.
  if (route === -2 || route === -3 || route === -5) {
    station++;
    if (distance <= 4) stationNear++;
  }
  for (let j = 0; j < i; j++) {
    if (!queue.route[j]) continue;
    const d = Math.hypot(x - agents.current.x[j], z - agents.current.z[j]);
    if (d < Math.max(agents.radius[i] + agents.radius[j], rain ? 2 * UMBRELLA_RADIUS : 0) - 0.02) tight++;
  }
}
distances.sort((a, b) => a - b);
const population = waiters.size;
sim.updateSettings({ signalMode: 'pedestrian' });
const entered: number[] = [];
for (let s = 1; s <= seconds(20); s++) {
  sim.step();
  for (const [id, generation] of waiters) {
    if (generation === agents.generation[id] && urban.occupiesCrossing(agents.current.x[id], agents.current.z[id], 0)) {
      waiters.delete(id);
    }
  }
  if (s % seconds(5) === 0) entered.push(population - waiters.size);
}
const percentile = (q: number) => Number(distances[Math.ceil(population * q) - 1].toFixed(2));
console.log(JSON.stringify({ rain, seed, onRoad, population, front, used: used.size, arrival, tight,
  median: percentile(0.5), p90: percentile(0.9), station, stationNear, entered }));
