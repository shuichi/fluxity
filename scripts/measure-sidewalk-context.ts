// Run the same script and fixtures in each revision: node --import tsx scripts/measure-sidewalk-context.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Simulation } from '../src/simulation/Simulation';
import { FIXED_DT } from '../src/types';
import { createOpposingRows, createPortalQueue, sidewalkComparisonConfig } from '../src/tests/fixtures/sidewalk-encounters';

const lateralThreshold = 0.20; // metres, below one adult shoulder width
const encounterSeconds = 30, arrivalSeconds = 60, streetFollowupSeconds = 120;
const round = (value: number) => Number(value.toFixed(3));

function median(samples: number[]): number | null {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const i = Math.floor(sorted.length / 2);
  return round(sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2);
}

function initialHash(sim: Simulation): string {
  const a = sim.agents, p = a.current;
  const hash = createHash('sha256');
  for (const field of [p.x, p.z, p.vx, p.vz, p.heading, a.radius, a.preferredSpeed, a.appearance,
    a.generation, a.targetId, a.targetX, a.targetZ, a.portalStage]) {
    hash.update(Buffer.from(field.buffer, field.byteOffset, field.byteLength));
  }
  return hash.digest('hex');
}

function stepOnGreen(sim: Simulation): void {
  sim.step();
  assert.equal(sim.signal?.pedestrian, 'green');
  assert.equal(sim.signal.eastWest, 'red');
  assert.equal(sim.signal.northSouth, 'red');
}

function measureRows(seed: number) {
  const { sim, midX, midZ, ux, uz, perDirection } = createOpposingRows(seed);
  const a = sim.agents, hash = initialHash(sim), destinations = a.targetId.slice();
  const tracks = Array.from({ length: a.count }, (_, id) => ({
    origin: (a.current.x[id] - midX) * uz - (a.current.z[id] - midZ) * ux,
    direction: 0, extreme: 0, reversals: 0, initialShiftGap: NaN, nearestGap: Infinity, closeSteps: 0, passedAt: 0,
  }));
  for (let step = 1; step <= Math.round(encounterSeconds / FIXED_DT); step++) {
    stepOnGreen(sim);
    for (const [id, track] of tracks.entries()) {
      if (track.passedAt) continue;
      assert.equal(a.generation[id], 0);
      assert.equal(a.targetId[id], destinations[id]);
      const x = a.current.x[id], z = a.current.z[id], sign = id < perDirection ? 1 : -1;
      const forward = sign * ((x - midX) * ux + (z - midZ) * uz);
      const lateral = (x - midX) * uz - (z - midZ) * ux - track.origin;
      let gap = Infinity;
      for (let peer = sign > 0 ? perDirection : 0; peer < (sign > 0 ? a.count : perDirection); peer++) {
        gap = Math.min(gap, Math.hypot(x - a.current.x[peer], z - a.current.z[peer]) - a.radius[id] - a.radius[peer]);
      }
      track.nearestGap = Math.min(track.nearestGap, gap);
      if (gap < 0.20) track.closeSteps++;
      if (!track.direction) {
        if (Math.abs(lateral) >= lateralThreshold) {
          track.direction = Math.sign(lateral);
          track.extreme = lateral;
          if (forward < 0) track.initialShiftGap = gap;
        }
      } else if ((lateral - track.extreme) * track.direction >= 0) {
        track.extreme = lateral;
      } else if (Math.abs(lateral - track.extreme) >= lateralThreshold) {
        // Record an actual return excursion, ignoring tiny changes in velocity sign.
        track.reversals++;
        track.direction *= -1;
        track.extreme = lateral;
      }
      if (forward > 3) track.passedAt = step * FIXED_DT;
    }
    if (tracks.every(track => track.passedAt)) break;
  }
  const times = tracks.map(t => t.passedAt).filter(t => t > 0);
  const shiftGaps = tracks.map(t => t.initialShiftGap).filter(Number.isFinite);
  return { people: a.count, initialHash: hash, passed: times.length, medianPassSeconds: median(times),
    allPassedSeconds: times.length === a.count ? round(Math.max(...times)) : null,
    shiftedBeforeMidpoint: shiftGaps.length, medianGapAtFirstShiftM: median(shiftGaps),
    minOpposingBodyGapM: round(Math.min(...tracks.map(t => t.nearestGap))),
    medianMinimumOpposingGapM: median(tracks.map(t => t.nearestGap)),
    opposingGapBelow20cmPersonSeconds: round(tracks.reduce((sum, t) => sum + t.closeSteps, 0) * FIXED_DT),
    lateralReversals: tracks.reduce((sum, t) => sum + t.reversals, 0),
    peopleWithRepeatedReversals: tracks.filter(t => t.reversals >= 2).length };
}

function measureArrivals(destination: Parameters<typeof createPortalQueue>[0], seed: number) {
  const { sim, target } = createPortalQueue(destination, seed);
  const a = sim.agents, hash = initialHash(sim), times: number[] = [], done = new Uint8Array(a.count);
  assert.ok(a.targetId.every(id => id === target));
  const limit = destination === 'east-street-south' ? streetFollowupSeconds : arrivalSeconds;
  for (let step = 1; step <= Math.round(limit / FIXED_DT); step++) {
    stepOnGreen(sim);
    for (let id = 0; id < a.count; id++) {
      if (done[id]) continue;
      if (!a.generation[id]) {
        assert.equal(a.targetId[id], target);
        continue;
      }
      // Generation changes only after the initial trip reaches its passage end.
      done[id] = 1;
      times.push(step * FIXED_DT);
    }
    if (times.length === a.count) break;
  }
  const timeToFraction = (fraction: number) => {
    const time = times[Math.ceil(a.count * fraction) - 1];
    return time === undefined ? null : round(time);
  };
  return { people: a.count, initialHash: hash, destination: sim.scenario.portals![target].id,
    enteredBy15s: times.filter(t => t <= 15).length, enteredBy30s: times.filter(t => t <= 30).length,
    enteredBy60s: times.filter(t => t <= arrivalSeconds).length, timeTo50PercentS: timeToFraction(0.5),
    timeTo90PercentS: timeToFraction(0.9), allArrivedSeconds: timeToFraction(1) };
}

const source = readFileSync(new URL('../src/simulation/SidewalkPassing.ts', import.meta.url), 'utf8');
const { signalMode, crowdPreset, crowdModel, densityGuidance, walkingSpeed, avoidanceStrength } = sidewalkComparisonConfig;
console.log(JSON.stringify({
  sidewalkPassingSha256: createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex'),
  signalMode, crowdPreset, crowdModel, densityGuidance, walkingSpeed, avoidanceStrength,
  stepSeconds: FIXED_DT, encounterSeconds, arrivalSeconds, streetFollowupSeconds,
  lateralExcursionThresholdM: lateralThreshold,
  samples: [42, 137, 2026, 73, 311, 1429].map(seed => ({ seed, opposingRows: measureRows(seed),
    storefront: measureArrivals('forecourt-building', seed), streetExit: measureArrivals('east-street-south', seed) })),
}, null, 2));
