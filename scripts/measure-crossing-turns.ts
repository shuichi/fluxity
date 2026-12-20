import { parseArgs } from 'node:util';
import { Simulation } from '../src/simulation/Simulation';
import { DEFAULT_CONFIG, FIXED_DT } from '../src/types';
import { StreetSurvey, MOTION_SECONDS } from '../src/observation/Survey';
import { record } from '../src/observation/comparison';

const { positionals, values } = parseArgs({ allowPositionals: true, options: { rain: { type: 'boolean' } } });
const seed = Number(positionals[0] ?? DEFAULT_CONFIG.seed);
if (positionals.length > 1 || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
  throw new Error('Usage: node --import tsx scripts/measure-crossing-turns.ts [seed] [--rain]');
}

const rain = !!values.rain;
const sim = new Simulation({ ...DEFAULT_CONFIG, seed, rain });
const agents = sim.agents, survey = new StreetSurvey('map');
type Sample = { x: number; z: number; forward: number; lateral: number; change: boolean; rapid: boolean };
function totals() {
  return { frames: 0, changes: 0, rapid: 0, travel: 0, stalls: 0 };
}
function count(m: ReturnType<typeof totals>, point: Sample) {
  m.frames++;
  m.travel += Math.abs(point.lateral) * FIXED_DT;
  if (Math.hypot(point.forward, point.lateral) < 0.2) m.stalls++;
  if (point.change) m.changes++;
  if (point.rapid) m.rapid++;
}

const marks = sim.scenario.scramble!.crosswalks.map(({ from, to, width }, i) => {
  const d = Math.hypot(to.x - from.x, to.z - from.z);
  return { route: i + 1, x: (from.x + to.x) / 2, z: (from.z + to.z) / 2,
    ux: (to.x - from.x) / d, uz: (to.z - from.z) / d, half: width / 2,
    points: [] as Sample[], all: totals(), opposed: totals() };
});

// A separate 30 Hz diagnostic catches abrupt changes too short to resolve
// from the camera. Crossing occupancy is geometric, including West.
const seen = new Int8Array(agents.count), last = new Int32Array(agents.count);
const previous = new Int8Array(agents.count), life = new Uint32Array(agents.count);
while (sim.stepCount * FIXED_DT < MOTION_SECONDS) {
  const s = agents.current, positions = [];
  for (const m of marks) m.points.length = 0;
  for (let i = 0; i < agents.count; i++) {
    if (agents.opacity[i] < 0.5) { seen[i] = 0; continue; }
    const x = s.x[i], z = s.z[i];
    if (sim.stepCount % 8 === 0) positions.push({ id: agents.generation[i] * agents.count + i, x, z });
    let route = 0;
    for (const m of marks) {
      const dx = x - m.x, dz = z - m.z;
      if (Math.abs(dx * m.ux + dz * m.uz) > 3 || Math.abs(dx * m.uz - dz * m.ux) > m.half) continue;
      route = m.route;
      if (route !== seen[i] || life[i] !== agents.generation[i]) previous[i] = 0;
      const v = s.vx[i] * m.uz - s.vz[i] * m.ux;
      const gap = (sim.stepCount - last[i]) * FIXED_DT;
      const change = Math.abs(v) >= 0.2 && previous[i] === -Math.sign(v) && gap <= 1;
      m.points.push({ x, z, forward: s.vx[i] * m.ux + s.vz[i] * m.uz, lateral: v, change, rapid: change && gap <= 0.5 });
      if (Math.abs(v) >= 0.2) {
        previous[i] = Math.sign(v);
        last[i] = sim.stepCount;
      }
      break;
    }
    seen[i] = route;
    life[i] = agents.generation[i];
  }
  // Count the walker once even with several opposing neighbours.
  for (const m of marks) for (const p of m.points) {
    count(m.all, p);
    if (Math.abs(p.forward) >= 0.2 && m.points.some(q => {
      if (Math.abs(q.forward) < 0.2 || q.forward * p.forward >= 0) return false;
      const d2 = (q.x - p.x) ** 2 + (q.z - p.z) ** 2;
      return d2 >= 0.4 ** 2 && d2 <= 2 ** 2;
    })) count(m.opposed, p);
  }
  if (sim.stepCount % 8 === 0) survey.walk(sim.stepCount * FIXED_DT, positions);
  sim.step();
}

const raw = marks.map(({ route, all, opposed }) => ({ route, ...all, opposed }));
console.log(JSON.stringify({ seed, rain, raw, crossings: record(survey.finish()).crossings }, null, 2));
