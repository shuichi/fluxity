import { Simulation } from '../src/simulation/Simulation';
import { PolygonRegion } from '../src/simulation/UrbanGeometry';
import { DEFAULT_CONFIG, FIXED_DT } from '../src/types';

const config = { ...DEFAULT_CONFIG, count: 5000, seed: 42, scenario: 'shibuya', signalMode: 'auto' } as const;
const sim = new Simulation(config);
const agents = sim.agents, geometry = sim.navigation.urban!;
const banks = sim.scenario.urbanMap!.sidewalks.map(polygon => new PolygonRegion([polygon]));
const bankAt = (x: number, z: number) => banks.findIndex(bank => bank.contains(x, z));
const northwestAnchor = sim.scenario.portals!.find(portal => portal.id === 'northwest-shop')!.approach;
const northwestBank = bankAt(northwestAnchor.x, northwestAnchor.z);
if (northwestBank < 0) throw new Error('Northwest shop approach has no sidewalk.');
const initial = { south: 0, assignedNorthwest: 0, onNorthwestSidewalk: 0, assignedNorthwestButSouth: 0 };
for (let id = 0; id < agents.count; id++) {
  const x = agents.current.x[id], z = agents.current.z[id];
  if (z >= 0) initial.south++;
  if (id % sim.scenario.spawnZones.length !== 0) continue;
  initial.assignedNorthwest++;
  if (banks[northwestBank].contains(x, z, agents.radius[id] + 0.015)) initial.onNorthwestSidewalk++;
  if (z >= 0) initial.assignedNorthwestButSouth++;
}

const queues = sim['signalQueue']!;
const previousRoutes = queues.route.slice(), lives = agents.generation.slice();
const onRoad = new Uint8Array(agents.count), entryBanks = new Int16Array(agents.count).fill(-1);
const lastCrossed = new Int32Array(agents.count).fill(-1);
const southCohortRoutes = queues.route.slice(), southCohortLives = lives.slice();
let cohortStep = 0, southCohortSize = 0;
const seconds = (step: number) => Number((step * FIXED_DT).toFixed(2));

function census(step: number, z: Float32Array, routes: Int16Array) {
  let south = 0, southQueue = 0, northQueue = 0, missedGreen = 0, cohortWithoutCrossing = 0;
  for (let id = 0; id < agents.count; id++) {
    const inSouth = z[id] >= 0;
    if (inSouth) south++;
    if (routes[id]) {
      if (inSouth) southQueue++;
      else northQueue++;
    }
    if (!southCohortRoutes[id] || lives[id] !== southCohortLives[id] || lastCrossed[id] > cohortStep) continue;
    cohortWithoutCrossing++;
    if (inSouth && routes[id] === southCohortRoutes[id]) missedGreen++;
  }
  return { seconds: seconds(step), south, southQueue, northQueue, previousGreenSouthQueue: southCohortSize,
    sameSouthQueueWithoutCrossing: cohortStep ? missedGreen : null,
    previousGreenCohortWithoutCrossing: cohortStep ? cohortWithoutCrossing : null };
}

const observationStep = Math.round(378 / FIXED_DT);
const greenStarts = [0];
let atObservation, beforeThirdGreen;
while (sim.stepCount < Math.round(900 / FIXED_DT) && (!atObservation || !beforeThirdGreen)) {
  const wasGreen = sim.signal!.pedestrian === 'green', previousZ = agents.current.z;
  previousRoutes.set(queues.route);
  sim.step();
  const step = sim.stepCount, signal = sim.signal!;
  if (!wasGreen && signal.pedestrian === 'green') {
    greenStarts.push(seconds(step));
    // The old motion buffer, lives and crossing histories still describe the last red step.
    if (greenStarts.length === 3) beforeThirdGreen = census(step - 1, previousZ, previousRoutes);
    cohortStep = step - 1;
    southCohortSize = 0;
    southCohortLives.set(lives);
    for (let id = 0; id < agents.count; id++) {
      southCohortRoutes[id] = previousZ[id] >= 0 ? previousRoutes[id] : 0;
      if (southCohortRoutes[id]) southCohortSize++;
    }
  }
  for (let id = 0; id < agents.count; id++) {
    const x = agents.current.x[id], z = agents.current.z[id], radius = agents.radius[id] + 0.015;
    if (lives[id] !== agents.generation[id]) {
      onRoad[id] = 0;
      lastCrossed[id] = entryBanks[id] = -1;
      lives[id] = agents.generation[id];
    }
    const occupying = geometry.occupiesCrossing(x, z, radius);
    if (occupying && !onRoad[id]) entryBanks[id] = bankAt(agents.next.x[id], agents.next.z[id]);
    if (!occupying && onRoad[id] && entryBanks[id] >= 0 && geometry.isSidewalk(x, z, radius)) {
      const bank = bankAt(x, z);
      if (bank >= 0 && bank !== entryBanks[id]) lastCrossed[id] = step;
    }
    onRoad[id] = Number(occupying);
  }
  if (step === observationStep) {
    atObservation = { ...census(step, agents.current.z, queues.route), completedTrips: sim.arrivals,
      pedestrian: signal.pedestrian, eastWest: signal.eastWest, northSouth: signal.northSouth };
    console.error('At 378 s:', JSON.stringify(atObservation));
  }
  if (step % Math.round(60 / FIXED_DT) === 0) {
    console.error(`Simulation ${seconds(step)} s: pedestrian ${signal.pedestrian}, crossing ${signal.crossing}`);
  }
}
console.log(JSON.stringify({ config, initial, greenStarts, atObservation, beforeThirdGreen: beforeThirdGreen ?? null,
  observedThroughSeconds: seconds(sim.stepCount) }, null, 2));
