import { parseArgs } from 'node:util';
import reference from '../docs/results/shibuya-street-survey.json' with { type: 'json' };
import { distributionGap, movement } from '../src/observation/comparison';
import { replaySurvey } from '../src/observation/replay';
import { DEFAULT_CONFIG } from '../src/types';

const { positionals, values } = parseArgs({ allowPositionals: true,
  options: { rain: { type: 'boolean' }, compare: { type: 'boolean' } } });
const seed = Number(positionals[0] ?? 42);
if (positionals.length > 1 || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
  throw new Error('Usage: node --import tsx scripts/measure-street-survey.ts [seed] [--rain] [--compare]');
}
const config = { ...DEFAULT_CONFIG, seed, rain: !!values.rain };
const { crossings, banks } = replaySurvey(config);
const all = movement({ route: 0, passages: crossings.flatMap(c => c.passages), distances: crossings.flatMap(c => c.distances) });
const metrics = crossings.map(c => ({ route: c.route, ...movement(c) }));
const delta = (sim: number | undefined, video: number) => sim === undefined ? null : sim - video;
const comparison = values.compare ? reference.video.map(video => ({
  cycle: video.cycle,
  simulationMinusVideo: metrics.map(sim => {
    const measured = video.crossings.find(c => c.route === sim.route)!;
    return { route: sim.route, speed: delta(sim.speed, measured.speed), lateral: delta(sim.lateral, measured.lateral),
      closest: delta(sim.closest, measured.closest), videoPairs: measured.pairs };
  }),
  waiting: banks.map(({ route, cells }) => ({
    route, gap: distributionGap(cells, video.banks.find(b => b.route === route)!.cells) ?? null,
  })),
})) : undefined;
console.log(JSON.stringify({ config, all, crossings: metrics, banks, comparison }, null, 2));
