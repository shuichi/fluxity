import { shibuya } from '../src/scenarios/shibuya';
import { Simulation } from '../src/simulation/Simulation';
import { DEFAULT_CONFIG } from '../src/types';

/** Two body-spaced platoons on the north marking, or the same walkers heading east. */
export function crossingScene(oneWay = false, seed = 42): Simulation {
  const sim = new Simulation({ ...DEFAULT_CONFIG, seed, count: 60, crowdPreset: 'none',
    crossingCoordination: 'individual', signalMode: 'pedestrian' }, undefined, {
    ...shibuya, portals: undefined, vehicleLanes: undefined, forecourtRouting: false,
    sidewalkRecoveryByDefault: false, scramble: { ...shibuya.scramble!, detourSurface: undefined },
  });
  const a = sim.agents, flow = sim['crosswalkFlow']!, mark = sim.scenario.scramble!.crosswalks[3];
  const length = Math.hypot(mark.to.x - mark.from.x, mark.to.z - mark.from.z);
  const ux = (mark.to.x - mark.from.x) / length, uz = (mark.to.z - mark.from.z) / length;
  for (let id = 0; id < a.count; id++) {
    const sign = oneWay || id % 2 === 0 ? 1 : -1;
    const rank = oneWay ? id : Math.floor(id / 2), row = Math.floor(rank / 6);
    const along = length / 2 - sign * (4.4 + 0.82 * row);
    const side = (rank % 6 - 2.5) * 0.86 + (row % 2) * 0.13;
    const x = mark.from.x + ux * along + uz * side, z = mark.from.z + uz * along - ux * side;
    a.current.x[id] = x; a.current.z[id] = z;
    a.current.vx[id] = sign * ux * a.preferredSpeed[id]; a.current.vz[id] = sign * uz * a.preferredSpeed[id];
    a.current.heading[id] = Math.atan2(sign * ux, sign * uz);
    const target = sign > 0 ? 2 : 1;
    a.targetId[id] = target; a.targetX[id] = shibuya.targets[target].x; a.targetZ[id] = shibuya.targets[target].z;
    if (!sim.navigation.isFree(x, z, a.radius[id]) || !flow.guide(id, a.generation[id], x, z, target,
      a.radius[id] + 0.015, { x: 0, z: 0 }, -1, 0, sign * 4)) throw new Error('Invalid north crossing start for ' + id);
  }
  sim.grid.rebuild(a.current.x, a.current.z, a.count);
  return sim;
}
