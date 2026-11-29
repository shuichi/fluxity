import { shibuya } from '../../scenarios/shibuya';
import { Simulation } from '../../simulation/Simulation';
import { DEFAULT_CONFIG } from '../../types';

export const sidewalkComparisonConfig = {
  ...DEFAULT_CONFIG, scenario: 'shibuya', signalMode: 'pedestrian',
  walkingSpeed: 1.35, avoidanceStrength: 1, crowdPreset: 'mixed', crowdModel: 'enhanced', densityGuidance: true,
} as const;

export function createOpposingRows(seed = 42) {
  const perDirection = 16, count = 2 * perDirection;
  const sim = new Simulation({ ...sidewalkComparisonConfig, count, seed }, undefined, shibuya);
  const a = sim.agents, portals = shibuya.portals!;
  const northExit = portals.findIndex(p => p.id === 'north-street-west');
  const eastExit = portals.findIndex(p => p.id === 'east-street-south');
  // Two four-abreast groups meet on the public sidewalk, far from their street exits.
  const midX = 12.24, midZ = -64;
  const angle = Math.atan2(-0.219, 0.976), ux = Math.sin(angle), uz = Math.cos(angle);
  for (let id = 0; id < count; id++) {
    const sign = id < perDirection ? 1 : -1, index = id % perDirection;
    const depth = -sign * (1.7 + Math.floor(index / 4) * 0.84), side = (index % 4 - 1.5) * 0.86;
    const x = midX + ux * depth + uz * side, z = midZ + uz * depth - ux * side;
    if (!sim.navigation.isSpawnable(x, z, a.radius[id] + 0.015)) throw new Error('Invalid north sidewalk starting position');
    a.current.x[id] = x; a.current.z[id] = z;
    a.current.vx[id] = ux * sign; a.current.vz[id] = uz * sign;
    a.current.heading[id] = Math.atan2(ux * sign, uz * sign);
    sim['portals']!.assignTarget(id, sign > 0 ? eastExit : northExit);
  }
  return { sim, midX, midZ, ux, uz, perDirection };
}

export function createPortalQueue(destination: 'forecourt-building' | 'east-street-south', seed = 42) {
  const target = shibuya.portals!.findIndex(portal => portal.id === destination);
  const portal = shibuya.portals![target], count = 40;
  const sim = new Simulation({ ...sidewalkComparisonConfig, count, seed }, undefined, {
    ...shibuya, spawnTargets: shibuya.spawnZones.map(() => target),
  });
  const a = sim.agents, length = Math.hypot(portal.end.x - portal.approach.x, portal.end.z - portal.approach.z);
  const ux = (portal.end.x - portal.approach.x) / length, uz = (portal.end.z - portal.approach.z) / length;
  // Keep the existing group beside the facade. At the narrower street exit,
  // form rows on the public sidewalk upstream of the passage mouth.
  const street = portal.kind === 'street';
  const origin = street ? portal.approach : portal.end;
  const maxDepth = street ? 30 : 8, minSide = street ? -1.9 : 0, maxSide = street ? 1.9 : 25;
  let placed = 0;
  for (let depth = 3; depth <= maxDepth && placed < count; depth += 0.95) {
    for (let side = minSide; side <= maxSide && placed < count; side += 0.95) {
      const x = origin.x - depth * ux + side * uz, z = origin.z - depth * uz - side * ux;
      if (!sim.navigation.isSpawnable(x, z, 0.37)) continue;
      if (street && !sim.navigation.urban!.sidewalks.lineInside(x, z, origin.x, origin.z, 0.37)) continue;
      a.current.x[placed] = x; a.current.z[placed] = z;
      a.current.vx[placed] = a.current.vz[placed] = 0;
      if (street) a.current.heading[placed] = Math.atan2(ux, uz);
      placed++;
    }
  }
  if (placed !== count) throw new Error(`Only ${placed} walkable starting places for ${destination}`);
  return { sim, target };
}
