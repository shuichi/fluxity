import type { PedestrianPortal, Scenario } from '../types';
import { Random } from '../math/random';
import { PolygonRegion } from './UrbanGeometry';

type TripPurpose = 'through' | 'shopping' | 'outbound';

/** Shibuya's sidewalk pairs have a unique route with the fewest crossings.
 * Follow that sequence for demand only. The walker still uses the navigation field. */
function tripFactors(bankCount: number, links: number[][], weights: readonly number[]): number[][] {
  if (weights.length !== links.length * 2) throw new Error('Expected two demand weights per crossing.');
  const outgoing = Array.from({ length: bankCount }, (): { to: number; weight: number }[] => []);
  for (const [i, [a, b]] of links.entries()) {
    for (const [from, to, weight] of [[a, b, weights[2 * i]], [b, a, weights[2 * i + 1]]]) {
      if (!Number.isFinite(weight) || weight < 0 || weight > 5) throw new Error('Crossing demand must be between 0 and 5.');
      outgoing[from].push({ to, weight });
    }
  }
  return outgoing.map((_, start) => {
    const factors: number[] = [];
    factors[start] = 1;
    const queue = [start];
    for (const bank of queue) {
      for (const { to, weight } of outgoing[bank]) {
        if (factors[to] !== undefined) continue;
        factors[to] = factors[bank] * weight;
        queue.push(to);
      }
    }
    return factors;
  });
}

/** Demand is sampled per person and trip, independently of the number of candidate doors and lane retries. */
export class PortalTripDemand {
  private readonly streets: number[] = [];
  private readonly doors: number[] = [];
  private readonly portals: PedestrianPortal[];
  private readonly mix: NonNullable<Scenario['portalTripMix']>;
  private readonly banks: PolygonRegion[];
  private readonly portalBanks: number[];
  private readonly preferredDestination: number[] = [];
  private readonly factors?: number[][];

  constructor(scenario: Scenario, private readonly seed: number, crossingWeights?: readonly number[]) {
    const { portals, portalTripMix: mix } = scenario;
    if (!portals || !mix) throw new Error('Trip demand requires portals and a trip mix.');
    this.portals = portals;
    this.mix = mix;
    if (mix.through < 0 || mix.shopping < 0 || !(mix.through + mix.shopping <= 1)) {
      throw new Error('Invalid pedestrian trip shares.');
    }
    portals.forEach((p, index) => {
      (p.kind === 'street' ? this.streets : this.doors).push(index);
    });
    if (!this.streets.length || !this.doors.length) throw new Error('Mixed street and shopping trips require both types of portal.');
    this.banks = scenario.urbanMap?.sidewalks.map(p => new PolygonRegion([p])) ?? [];
    const links = scenario.scramble?.crosswalks.map(({ from, to }) => {
      const a = this.bank(from.x, from.z), b = this.bank(to.x, to.z);
      if (a < 0 || b < 0 || a === b) throw new Error('A crossing must join two distinct sidewalks.');
      return [a, b];
    }) ?? [];
    if (mix.preferredCrossing) {
      const { markIndex, weight } = mix.preferredCrossing;
      if (!links[markIndex] || !Number.isFinite(weight) || weight <= 0) throw new Error('Invalid preferred crossing.');
      const [a, b] = links[markIndex];
      this.preferredDestination[a] = b;
      this.preferredDestination[b] = a;
    }
    if (crossingWeights) this.factors = tripFactors(this.banks.length, links, crossingWeights);
    this.portalBanks = portals.map(({ approach }) => this.bank(approach.x, approach.z));
  }

  private bank(x: number, z: number): number { return this.banks.findIndex(p => p.contains(x, z)); }

  private tripSeed(id: number, generation: number): number {
    return this.seed ^ Math.imul(id + 1, 0x85ebca6b) ^ Math.imul(generation + 1, 0xc2b2ae35);
  }

  purpose(id: number, generation: number): TripPurpose {
    const sample = new Random(this.tripSeed(id, generation)).next();
    if (sample < this.mix.through) return 'through';
    return sample < this.mix.through + this.mix.shopping ? 'shopping' : 'outbound';
  }

  preferredOrigin(purpose: TripPurpose): PedestrianPortal['kind'] {
    // One street end cannot represent a trip between two edges. Use an interior origin for it.
    return purpose === 'outbound' || (purpose === 'through' && this.streets.length === 1) ? 'door' : 'street';
  }

  target(id: number, generation: number, x: number, z: number, origin = -1): number {
    const purpose = this.purpose(id, generation);
    let candidates = purpose === 'shopping' ? this.doors : this.streets;
    if (candidates.length === 1 && candidates[0] === origin) {
      // Even when only the substitute origin was available, never send someone back through their own mouth.
      candidates = purpose === 'shopping' ? this.streets : this.doors;
    }
    const originEdge = this.portals[origin]?.edge;
    const useOtherEdge = originEdge && candidates === this.streets && this.streets.some(i => this.portals[i].edge !== originEdge);
    // Initial walkers start anywhere along a sidewalk. Later trips originate at a known portal.
    const from = origin < 0 ? this.bank(x, z) : this.portalBanks[origin];
    const preferred = this.mix.preferredCrossing;
    const factors = this.factors?.[from];
    const weights: number[] = [];
    let total = 0, adjusted = 0;
    for (const index of candidates) {
      const portal = this.portals[index];
      const distance = Math.hypot(portal.approach.x - x, portal.approach.z - z);
      // Prefer nearer shops and substantial cross-map trips. Width is a proxy for relative demand.
      const distanceWeight = portal.kind === 'door' ? 1 / (1 + distance / 80) : 0.3 + distance / (50 + distance);
      const multiplier = preferred && this.portalBanks[index] === this.preferredDestination[from] ? preferred.weight : 1;
      const weight = index === origin || (useOtherEdge && portal.edge === originEdge) ? 0
        : portal.width * distanceWeight * multiplier;
      weights.push(weight);
      total += weight;
      adjusted += weight * (factors?.[this.portalBanks[index]] ?? 1);
    }
    // Some through trips must change sidewalks. If every eligible trip is weighted
    // zero, keep the original draw rather than strand an agent at its entrance.
    const quantile = new Random(this.tripSeed(id, generation) ^ 0x27d4eb2f).next();
    let draw = (adjusted || total) * quantile;
    for (let i = 0; i < candidates.length; i++) {
      const weight = adjusted ? weights[i] * (factors?.[this.portalBanks[candidates[i]]] ?? 1) : weights[i];
      if (draw < weight) return candidates[i];
      draw -= weight;
    }
    throw new Error('No distinct pedestrian destination is available.');
  }
}
