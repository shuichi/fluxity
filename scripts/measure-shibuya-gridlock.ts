// node --import tsx scripts/measure-shibuya-gridlock.ts [seconds=5180] [seed=42] [count=1000] [model=enhanced]
import { Simulation } from '../src/simulation/Simulation';
import { SIGNAL_CYCLE_SECONDS } from '../src/simulation/TrafficSignal';
import { VehiclePath } from '../src/simulation/VehiclePath';
import { DEFAULT_CONFIG, FIXED_DT, MAX_AGENTS, VEHICLE_LENGTH, VEHICLE_SNAPSHOT_STRIDE } from '../src/types';

const seconds = Number(process.argv[2] ?? 5180);
const seed = Number(process.argv[3] ?? 42);
const count = Number(process.argv[4] ?? 1000);
const crowdModel = process.argv[5] ?? DEFAULT_CONFIG.crowdModel;
if (process.argv.length > 6 || !Number.isSafeInteger(seconds) || seconds < 1
  || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff
  || !Number.isInteger(count) || count < 1 || count > MAX_AGENTS
  || (crowdModel !== 'enhanced' && crowdModel !== 'baseline')) {
  throw new Error('Expected seconds, seed, agent count and walking model (enhanced or baseline).');
}
const config = { ...DEFAULT_CONFIG, scenario: 'shibuya', signalMode: 'auto', count, seed, crowdModel } as const;
const sim = new Simulation(config);
const { agents, scenario } = sim;
const urban = sim.navigation.urban!;
const hz = Math.round(1 / FIXED_DT);
const roadSince = new Int32Array(count).fill(-1);
const lives = agents.generation.slice();
const lanes = scenario.vehicleLanes!.map(lane => {
  const direction = lane.axis === 'eastWest' ? (lane.end.x > lane.start.x ? 'east' : 'west')
    : (lane.end.z > lane.start.z ? 'south' : 'north');
  return { direction, path: new VehiclePath(lane), clear: lane.clear, passed: 0 };
});
// The snapshot contains one equal-sized group of persistent slots per lane in scenario order.
const slotsPerLane = sim.vehicleCapacity / lanes.length;
const cars = new Float32Array(sim.vehicleCapacity * VEHICLE_SNAPSHOT_STRIDE);
const clearedLife = new Float32Array(sim.vehicleCapacity);
let tripsAtStart = 0, intervalStart = 0, sidewalkLandings = 0;
console.log(JSON.stringify({ config, seconds, cycleSeconds: SIGNAL_CYCLE_SECONDS, sampleSeconds: 1 }));

for (let t = 1; t <= seconds; t++) {
  for (let tick = 0; tick < hz; tick++) sim.step();
  let onRoad = 0, onRoadAtLeastOneCycle = 0;
  for (let id = 0; id < count; id++) {
    if (lives[id] !== agents.generation[id]) {
      lives[id] = agents.generation[id];
      roadSince[id] = -1;
    }
    const x = agents.current.x[id], z = agents.current.z[id], radius = agents.radius[id] + 0.015;
    if (urban.occupiesCrossing(x, z, radius)) {
      onRoad++;
      if (roadSince[id] < 0) roadSince[id] = t;
      if (t - roadSince[id] >= SIGNAL_CYCLE_SECONDS) onRoadAtLeastOneCycle++;
    } else if (roadSince[id] >= 0) {
      // Includes a return to the departure bank when the crossing closes.
      if (urban.isSidewalk(x, z, radius)) sidewalkLandings++;
      roadSince[id] = -1;
    }
  }
  sim.writeVehicleSnapshot(cars);
  for (let slot = 0; slot < sim.vehicleCapacity; slot++) {
    const offset = slot * VEHICLE_SNAPSHOT_STRIDE, life = cars[offset + 3];
    if (!life || clearedLife[slot] === life) continue;
    const lane = lanes[Math.floor(slot / slotsPerLane)];
    if (lane.path.distanceAt(cars[offset], cars[offset + 1]) - VEHICLE_LENGTH / 2 >= lane.clear) {
      lane.passed++;
      clearedLife[slot] = life;
    }
  }
  if (t % SIGNAL_CYCLE_SECONDS === 0 || t === seconds) {
    const vehiclesCleared = Object.fromEntries(lanes.map(lane => [lane.direction, lane.passed]));
    console.log(JSON.stringify({ fromSecond: intervalStart, toSecond: t, completedTrips: sim.arrivals - tripsAtStart,
      sidewalkLandings, onRoad, onRoadAtLeastOneCycle, vehiclesCleared }));
    intervalStart = t;
    tripsAtStart = sim.arrivals;
    sidewalkLandings = 0;
    for (const lane of lanes) lane.passed = 0;
  }
}
