import { describe, expect, it } from 'vitest';
import { comparisonHTML } from '../app/SurveyPanel';
import { BANKS } from '../observation/banks';
import { depthGap, depthProfile, distributionGap, median, movement, record } from '../observation/comparison';
import { FNN_CAMERA, ground, SITES } from '../observation/ground';
import { StreetSurvey } from '../observation/Survey';
import { coveredFoot, hiddenFoot } from '../observation/visibility';
import { Observation } from '../observation/Observation';
import { replaySurvey } from '../observation/replay';
import { DEFAULT_CONFIG } from '../types';

const site = SITES[3];
function walker(id: number, along: number, side: number) {
  return { id, x: site.map.x + site.ux * along + site.uz * side, z: site.map.z + site.uz * along - site.ux * side };
}

describe('motion in a shared ground plane', () => {
  it('intersects the optical axis at the target and recovers independent road markings', () => {
    expect(ground(480, 270)).toEqual({ x: FNN_CAMERA.x, z: FNN_CAMERA.z });
    const p = ground(416 * 960 / 873, 188 * 540 / 491);
    expect(Math.hypot(p.x - 15.07, p.z + 4.54)).toBeLessThan(2);
  });

  it('measures an interior closest approach between frames, once per pair, in metres', () => {
    const s = new StreetSurvey('map');
    for (let i = 0; i < 8; i++) {
      const a = (i - 3.5) / 4;
      s.walk(i / 4, [walker(1, a, 0.6), walker(2, -a, -0.6), walker(3, a, 4)]);
    }
    const cross = s.finish().crossings[3];
    expect(cross.passages).toHaveLength(3);
    expect(cross.passages[0].path).toHaveLength(8);
    expect(cross.distances).toHaveLength(1);
    expect(cross.distances[0]).toBeCloseTo(1.2);
    expect(movement(cross).speed).toBeCloseTo(1);
    expect(movement(cross).lateral).toBeCloseTo(0);
    expect(movement(cross).usable).toBe(1);
    expect(movement(cross).passing).toBeCloseTo(0);
  });

  it('retains a sidestep and return centred on an encounter and rejects a single jumped foot', () => {
    for (const jump of [0, 0.7]) {
      const survey = new StreetSurvey('map');
      for (let i = 0; i <= 16; i++) {
        const t = (i - 8) / 4;
        const side = 0.85 - 0.25 * Math.abs(t);
        survey.walk(i / 4, [walker(1, t, side + (i === 9 ? jump : 0)), walker(2, -t, -side)]);
      }
      const result = survey.finish(), c = movement(result.crossings[3]);
      expect(c.pairs).toBe(1);
      if (jump) {
        expect(c.usable).toBe(0);
        expect(c.passing).toBeUndefined();
      } else {
        expect(c.lateral).toBeCloseTo(0);
        expect(c.passing).toBeGreaterThan(0.15);
        expect(c.passing).toBeLessThanOrEqual(0.251);
        expect(JSON.stringify(record(result))).not.toContain('path');
      }
    }
  });

  it('flags very short video distances without removing or clamping them', () => {
    const survey = new StreetSurvey('map');
    for (let i = 0; i < 8; i++) {
      const a = (i - 3.5) / 4;
      survey.walk(i / 4, [walker(1, a, 0.1), walker(2, -a, -0.1)]);
    }
    const result = survey.finish();
    expect(movement(result.crossings[3]).closest).toBeCloseTo(0.2);
    expect(result.crossings[3].passing).toEqual([]);
    expect(movement(result.crossings[3]).passTurnRate).toBeUndefined();
    expect(comparisonHTML(5, result)).toContain('below 0.40 m');
    expect(comparisonHTML(5, undefined, result)).not.toContain('below 0.40 m');
  });

  it.each([4, 8])('counts one sustained reversal even when two walkers pass together at %i Hz', fps => {
    const s = new StreetSurvey('map');
    for (let i = 0; i <= fps * 4; i++) {
      const t = i / fps - 2;
      s.walk(i / fps, [walker(1, t, 0.6 - 0.5 * Math.abs(t)), walker(2, -t, -0.5), walker(3, -t, -1.1)]);
    }
    const result = s.finish(), c = movement(result.crossings[3]);
    expect(c.pairs).toBe(2);
    expect(c.turns).toBe(1);
    expect(c.observedSeconds).toBe(3 * 2.75);
    expect(c.turnRate).toBeCloseTo(100 / c.observedSeconds);
    expect(c.passTurns).toBe(1);
    expect(c.passSeconds).toBeLessThanOrEqual(c.observedSeconds);
    expect(c.passTurnRate).toBeCloseTo(100 / c.passSeconds);
    expect(comparisonHTML(5, result, result)).toContain('Pass reversals');
  });

  it('distinguishes no measurable windows from a clear straight crossing', () => {
    for (const mode of ['short', 'gap', 'spike', 'straight']) {
      const s = new StreetSurvey('map');
      for (let i = 0; i <= (mode === 'short' ? 5 : 8); i++) {
        if (mode === 'gap' && i === 4) continue;
        s.walk(i / 4, [walker(1, i / 4 - 1, mode === 'spike' && i === 4 ? 0.5 : 0)]);
      }
      const c = movement(s.finish().crossings[3]);
      expect(c.segments).toBe(1);
      expect(c.turns).toBe(0);
      expect(c.observedSeconds).toBe(mode === 'straight' ? 0.75 : 0);
      expect(c.turnRate).toBe(mode === 'straight' ? 0 : undefined);
      expect(c.passTurnRate).toBeUndefined();
      if (mode === 'straight') expect(c.sideSpeed).toBeCloseTo(0);
      else expect(c.sideSpeed).toBeUndefined();
      const row = comparisonHTML(5, s.finish(), s.finish());
      expect(row).toContain(mode === 'straight' ? 'Reversals</th><td>0</td><td>0</td><td>0</td>' :
        'Reversals</th><td>—</td><td>—</td><td>—</td>');
      expect(row).toContain('Pass reversals</th><td>—</td>');
      expect(row).toContain('overall and during passes');
    }
  });

  it('does not bridge a gap, count tentative fragments, or match walkers at different times', () => {
    const s = new StreetSurvey('map');
    for (let i = 0; i < 10; i++) {
      const x = i / 4 - 1;
      s.walk(i / 4, [walker(1, x, 0), { ...walker(2, -x, 1), confirmed: false },
        walker(3, x, 1), ...(i < 3 || i > 6 ? [walker(4, -x, 0.5)] : [])]);
    }
    for (let i = 0; i < 10; i++) s.walk(10 + i / 4, [walker(5, 1 - i / 4, 0)]);
    const c = s.finish().crossings[3];
    expect(c.passages).toHaveLength(3);
    expect(c.distances).toEqual([]);
    expect(median([])).toBeUndefined();
  });

  it('records stationary samples only in the last 15 seconds of red, with a shared cell orientation', () => {
    const s = new StreetSurvey('map');
    const { x, z, nx, nz } = BANKS[1];
    const point = (id: number, d: number) => ({ id, x: x + nx * d - nz * 0.5, z: z + nz * d + nx * 0.5 });
    for (let i = 0; i < 44; i++) s.stop(i / 2, [point(1, i < 10 ? 1 : 5), point(2, i % 4 + 1)]);
    const b = s.finish().banks[1];
    expect(b.frames).toBe(30);
    expect(b.cells).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 30, 0, 0]);
    expect(distributionGap([0, 1], [2, 2])).toBe(0.5);
    expect(distributionGap([0, 0], [2, 2])).toBeUndefined();
    expect(comparisonHTML(3, s.finish(), s.finish())).toContain('Distribution gap 0.00');
    expect(comparisonHTML(2)).toContain('SW curb outside frame');
  });

  it('reports metres between depth distributions even if their means match', () => {
    expect(depthGap([0, 2, 0], [0, 1, 0])).toBe(0);
    expect(depthGap([0, 2, 0], [1, 0, 1])).toBe(0.5);
    expect(depthGap([0, 0, 2], [3, 0, 0])).toBe(1);
    expect(depthProfile([1, 0, 1])).toEqual({ n: 2, mean: 0.75 });
    expect(depthGap([0, 0], [1, 0])).toBeUndefined();
  });

  it('keeps the full depth sample and a separate visibility check, with a median across a stop', () => {
    const { x, z, nx, nz } = BANKS[1];
    const s = new StreetSurvey('map');
    for (const [i, d] of [1.89, 1.91, 2.1, 1.85].entries()) {
      s.stop(i / 2, [{ id: 7, x: x + nx * d, z: z + nz * d, blocked: i === 2 }]);
    }
    const b = s.finish().banks[1];
    expect(b.depths[3]).toBe(2);
    expect(b.clearDepths[3]).toBe(1);
    expect(comparisonHTML(3, s.finish(), s.finish())).toContain('Depth gap 0.00 m');
  });

  it('distinguishes a foreground box, a body and an umbrella on the ray to a foot', () => {
    const box = { x: 10, y: 5, width: 10, height: 25, score: 0.9 };
    expect(coveredFoot(box, [box, { ...box, y: 2 }])).toBe(false);
    expect(coveredFoot(box, [box, { ...box, y: 8 }])).toBe(true);
    const { x, z, yaw, elevation } = FNN_CAMERA;
    const person = { x, z, height: 1.65, radius: 0.25 };
    const at = (height: number) => ({ ...person,
      x: x + height * Math.sin(yaw) / Math.tan(elevation), z: z + height * Math.cos(yaw) / Math.tan(elevation) });
    expect(hiddenFoot(person, [person, at(-1)], true)).toBe(false);
    expect(hiddenFoot(person, [person, at(1)], false)).toBe(true);
    expect(hiddenFoot(person, [person, at(1.9)], false)).toBe(false);
    expect(hiddenFoot(person, [person, at(1.9)], true)).toBe(true);
  });

  it.each([2, 3, 4, 8])('drops incomplete cycles and captures stops at %i fps', fps => {
    const camera = new Observation([]);
    for (let i = 0; i < 30; i++) camera.update(i / 4, i < 8 ? 'red' : 'green', [], []);
    expect(camera.canSampleCurb(7.5)).toBe(false);
    expect(camera.update(20, 'red', [], []).lost).toBe(true);
    expect(camera.canSampleCurb(90)).toBe(false);
    const box = { x: 518, y: 135, width: 14, height: 30, score: 0.7 };
    const reports = [];
    for (let i = 0; i <= 284 * fps; i++) {
      const t = i / fps;
      const light = t < 3 || (t - 3) % 140 > 45 ? 'red' : 'green';
      const waiting = camera.canSampleCurb(21 + t) ? (t < 143 ? [box] : []) : undefined;
      const frame = camera.update(21 + t, light, [], [], waiting);
      if (frame.complete) reports.push(frame.complete.survey);
    }
    expect(reports).toHaveLength(2);
    expect(reports[0].banks[0].frames).toBeGreaterThanOrEqual(29);
    expect(reports[0].banks.some(b => b.cells.some(n => n > 0))).toBe(true);
    expect(reports[1].banks.every(b => b.cells.every(n => n === 0))).toBe(true);
  });

  it('replays a fixed first cycle and requires automatic signals', () => {
    const config = { ...DEFAULT_CONFIG, count: 5 };
    expect(() => replaySurvey({ ...config, signalMode: 'allRed' })).toThrow();
    const sim = replaySurvey(config);
    expect(sim.banks[0].frames).toBe(30);
    expect(sim.crossings.map(c => c.route)).toEqual([2, 3, 4, 5]);
  });
});
