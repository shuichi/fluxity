import { describe, expect, it } from 'vitest';
import { shibuya } from '../scenarios/shibuya';
import { PortalTripDemand } from '../simulation/PortalTripDemand';
import { Simulation } from '../simulation/Simulation';
import { PolygonRegion } from '../simulation/UrbanGeometry';
import { DEFAULT_CONFIG, type Point2 } from '../types';

const portals = shibuya.portals!;
const banks = shibuya.urbanMap!.sidewalks.map(p => new PolygonRegion([p]));
const bank = ({ x, z }: Point2) => banks.findIndex(p => p.contains(x, z));
const portalBanks = portals.map(p => bank(p.approach));
const neutral = DEFAULT_CONFIG.crossingWeights;

describe('Shibuya directional crossing demand', () => {
  it('changes the requested direction for initial and replacement trips on each crossing', () => {
    const original = new PortalTripDemand(shibuya, 42);
    for (const [i, { from, to }] of shibuya.scramble!.crosswalks.entries()) {
      for (const reverse of [0, 1]) {
        const start = bank(reverse ? to : from), end = bank(reverse ? from : to);
        const origin = portals.findIndex((p, j) => p.kind === 'door' && portalBanks[j] === start);
        const { x, z } = portals[origin].approach;
        const weights = neutral.slice();
        weights[2 * i + reverse] = 0;
        const muted = new PortalTripDemand(shibuya, 42, weights);
        weights[2 * i + reverse] = 5;
        const boosted = new PortalTripDemand(shibuya, 42, weights);
        const opposite = reverse ? from : to;
        for (let id = 0; id < 50; id++) {
          const { x, z } = opposite;
          expect(boosted.target(id, 0, x, z)).toBe(original.target(id, 0, x, z));
        }
        for (const generation of [0, 1]) {
          const count = (demand: PortalTripDemand) => {
            let total = 0;
            for (let id = 0; id < 500; id++) {
              const target = demand.target(id, generation, x, z, generation ? origin : -1);
              if (portalBanks[target] === end) total++;
            }
            return total;
          };
          const before = count(original);
          expect(before).toBeGreaterThan(0);
          expect(count(muted)).toBe(0);
          expect(count(boosted)).toBeGreaterThan(before);
        }
      }
    }
  });

  it('multiplies the west and south factors on trips from the northwest to Hachiko', () => {
    const selected = ['northwest-shop', 'forecourt-building', 'west-street-north']
      .map(id => portals.find(p => p.id === id)!);
    const scenario = { ...shibuya, portals: selected, portalTripMix: { through: 0, shopping: 1 } };
    const { x, z } = selected[2].approach;
    const draws = (west: number, south: number) => {
      const weights = neutral.slice();
      weights[0] = west;
      weights[2] = south;
      const demand = new PortalTripDemand(scenario, 42, weights);
      return Array.from({ length: 100 }, (_, id) => demand.target(id, 1, x, z, 2));
    };
    expect(draws(1, 1)).toContain(1);
    expect(draws(0.5, 2)).toEqual(draws(1, 1));
    expect(draws(1, 0)).not.toContain(1);
    expect(draws(0, 1)).not.toContain(1);
  });

  it('keeps valid through trips when every eligible destination has zero weight', () => {
    const scenario = { ...shibuya, portalTripMix: { through: 1, shopping: 0 } };
    const original = new PortalTripDemand(scenario, 42);
    const muted = new PortalTripDemand(scenario, 42, neutral.map(() => 0));
    const origin = portals.findIndex(p => p.id === 'west-street-north');
    const { x, z } = portals[origin].approach;
    for (let id = 0; id < 50; id++) {
      const target = muted.target(id, 1, x, z, origin);
      expect(target).toBe(original.target(id, 1, x, z, origin));
      expect(portals[target].edge).not.toBe('west');
    }
  });

  it('applies the settings to real targets without changing initial placement', () => {
    const config = { ...DEFAULT_CONFIG, count: 100 };
    const original = new Simulation({ ...config, crossingWeights: undefined }).agents;
    const standard = new Simulation(config).agents;
    const adjusted = new Simulation({ ...config, crossingWeights: neutral.map(() => 0) }).agents;
    expect(standard.targetId).toEqual(original.targetId);
    expect(adjusted.targetId).not.toEqual(original.targetId);
    expect(adjusted.current.x).toEqual(original.current.x);
    expect(adjusted.current.z).toEqual(original.current.z);
  });

  it('rejects missing or invalid directional weights', () => {
    for (const tail of [[], [-1], [6], [NaN]]) {
      expect(() => new PortalTripDemand(shibuya, 42, [...neutral.slice(1), ...tail])).toThrow(/demand/);
    }
  });
});
