import { SIGNAL_CYCLE_SECONDS } from '../simulation/TrafficSignal';
import type { SimulationConfig } from '../types';
import { depthGap, depthProfile, distributionGap, movement, occupancy } from '../observation/comparison';
import { SITES } from '../observation/ground';
import type { MeasuredCycle } from '../observation/Observation';
import { MOTION_SECONDS, type Survey, WAIT_SECONDS } from '../observation/Survey';
import type { SurveyMessage } from '../observation/SurveyWorker';
import { CROSSING_NAMES } from './crossingGuides';

const origins = [['SW', 'Hachikō'], ['NE', 'Hachikō'], ['North', 'NE'], ['North', 'Hachikō']];
const fmt = (n?: number) => n === undefined ? '—' : n.toFixed(2);

function paths(crossing: Survey['crossings'][number] | undefined, width: number) {
  if (!crossing?.passages.length) return '<span>No paths</span>';
  const lines = crossing.passages.map(p => {
    const points = p.path.map(([x, y]) => `${x.toFixed(2)},${(-y).toFixed(2)}`).join(' ');
    return `<polyline points="${points}" stroke="${p.direction > 0 ? '#007460' : '#bf5313'}"/>`;
  });
  return `<svg viewBox="-3.1 ${-(width / 2 + 0.1)} 6.2 ${width + 0.2}" role="img" aria-label="Measured paths">
    <rect x="-3" y="${-width / 2}" width="6" height="${width}" fill="#f0f3ef"/>
    <path d="M0 ${-width / 2}v${width}" stroke="#88998f" stroke-width=".04" stroke-dasharray=".2 .1"/>
    <g fill="none" stroke-width=".045" opacity=".83">${lines.join('')}</g></svg>`;
}

function grid(b?: Survey['banks'][number]) {
  if (!b?.frames) return '<span>—</span>';
  const { fractions, n } = occupancy(b.cells);
  if (!fractions) return '<span>No stops seen</span>';
  const all = depthProfile(b.depths), clear = depthProfile(b.clearDepths);
  return `<div class="survey-grid">${fractions.map((v, i) =>
    `<span title="${b.cells[i]} / ${n}" style="background:rgba(42,162,112,${Math.min(.65, v * 2)})">${Math.round(v * 100)}%</span>`).join('')}</div>
    <small>${n} samples · ${b.frames} frames</small>
    <p>Mean depth ${fmt(all.mean)} m<br>Clear ${fmt(clear.mean)} m · n=${clear.n}</p>`;
}

export function comparisonHTML(route: number, video?: Survey, sim?: Survey) {
  const site = SITES.find(s => s.route === route)!;
  const [a, b] = [video, sim].map(s => s?.crossings.find(c => c.route === route));
  const [left, right] = [a, b].map(c => c && movement(c));
  const close = a?.distances.filter(d => d < 0.4).length;
  const banks = origins[route - 2];
  const rows = ([
    ['segments', 'Paths'], ['speed', 'Forward m/s'], ['lateral', 'Lateral m/s'],
    ['pairs', 'Pairs ≤2 m'], ['closest', 'Closest m'],
    ['usable', 'Usable pairs'], ['passing', 'Pass lateral m/s'],
    ['sideSpeed', 'Local lateral m/s'], ['observedSeconds', 'Person-s'],
    ['turns', 'Reversals'], ['turnRate', 'Per 100 person-s'],
    ['passSeconds', 'Pass person-s'], ['passTurns', 'Pass reversals'], ['passTurnRate', 'Per 100 pass person-s'],
  ] as const).map(([key, title]) => {
    const [x, y] = [left, right].map(m => {
      if ((key === 'turns' && !m?.observedSeconds) || (key === 'passTurns' && !m?.passSeconds)) return;
      return m?.[key];
    });
    const show = (v?: number) => ['segments', 'pairs', 'usable', 'turns', 'passTurns'].includes(key) ? v ?? '—' : fmt(v);
    return `<tr><th>${title}</th><td>${show(x)}</td><td>${show(y)}</td><td>${x === undefined || y === undefined ? '—' : show(+(y - x).toFixed(2))}</td></tr>`;
  });
  const heat = banks.map((name, i) => {
    const id = i ? -route : route;
    if (id === 2) return '<p>SW curb outside frame</p>';
    const [v, s] = [video, sim].map(data => data?.banks.find(bank => bank.route === id));
    const gap = v && s && distributionGap(v.cells, s.cells);
    const depth = v && s && depthGap(v.depths, s.depths);
    const clear = v && s && depthGap(v.clearDepths, s.clearDepths);
    return `<p><b>${name}</b> · Distribution gap ${fmt(gap)}</p>
      <div class="survey-pair"><div>Video${grid(v)}</div><div>Sim${grid(s)}</div></div>
      <p>Depth gap ${fmt(depth)} m · Clear ${fmt(clear)} m</p>`;
  });
  return `<table><thead><tr><th>Motion</th><th>Video</th><th>Sim</th><th>Δ</th></tr></thead><tbody>${rows.join('')}</tbody></table>
    <p>Median speeds and estimated centre distances · Δ = Sim − Video. Paths can be fragments. Small samples and occlusion can bias results.</p>
    <p>Pass lateral uses short movements within 0.9 s of closest approach, with stable tracks on both sides.</p>
    <p>Local lateral is the median of short-window sideways speeds. Reversals count opposite sideways movements of at least 0.20 m/s over two half-seconds. Rates use only observable time. Pass reversals are within 0.9 s of a 0.40–2 m encounter.</p>
    ${left && left.passSeconds < 10 ? `<p>Less than 10 person-seconds of clear video ${left.observedSeconds < 10 ? 'overall and during passes' : 'during passes'}. A single reversal can change the rate substantially.</p>` : ''}
    ${left && left.usable < 5 ? '<p>Too few usable video pairs for a reliable comparison.</p>' : ''}
    ${close ? `<p>Check tracking · ${close} video pair(s) below 0.40 m. Foot positions may be inaccurate.</p>` : ''}
    <div class="survey-pair"><div>Video${paths(a, site.width)}</div><div>Sim${paths(b, site.width)}</div></div>
    <p><b style="color:#007460">${banks[0]} → ${banks[1]}</b> · <b style="color:#a84109">← reverse</b><br>6 m along the crossing × ${site.width} m wide · first ${MOTION_SECONDS} s</p>
    <b>Waiting positions</b><p>Facing the road, from curb to 6 m back in 2 m rows. Share of stationary samples in the final ${WAIT_SECONDS} s of red. Gap 0 = same, 1 = no overlap.</p>
    <p>Depth gap compares distributions in 0.5 m bins. Clear excludes likely hidden feet using video boxes or simulated bodies and umbrellas. Both are estimates.</p>${heat.join('')}`;
}

export class SurveyPanel {
  private job?: Worker;
  private video?: Survey;
  private sim?: Survey;
  private readonly button;
  private readonly select;
  private readonly output;
  private readonly status;
  private readonly interval;

  constructor(root: HTMLElement, private config: SimulationConfig, signal: AbortSignal) {
    root.innerHTML = `<summary>Paths, passing &amp; waiting</summary>
      <p>Track one full video cycle. Replay the first Auto cycle with the current settings. Switch off Auto fit to keep weights fixed.</p>
      <div class="flow-tools">
        <select aria-label="Survey crossing">${SITES.map(({ route }) =>
          `<option value="${route}">${CROSSING_NAMES[route - 1]}</option>`).join('')}</select>
        <button type="button">Replay simulation</button>
      </div>
      <p class="survey-interval"></p><p role="status"></p><div class="survey-output"></div>`;
    this.button = root.querySelector('button')!;
    this.select = root.querySelector('select')!;
    this.select.value = '5';
    this.interval = root.querySelector('.survey-interval')!;
    this.status = root.querySelector('[role=status]')!;
    this.output = root.querySelector('.survey-output')!;
    this.select.addEventListener('change', () => this.render(), { signal });
    this.button.addEventListener('click', () => this.job ? this.stop() : this.replay(), { signal });
    signal.addEventListener('abort', () => this.stop(), { once: true });
    this.setConfig(config);
    this.observe();
  }

  observe(cycle?: MeasuredCycle): void {
    this.video = cycle?.survey;
    this.interval.textContent = cycle ? `Video ${cycle.start.toFixed(1)}–${cycle.end.toFixed(1)} s` : 'No complete video cycle';
    this.render();
  }

  setConfig(config: SimulationConfig): void {
    this.config = config;
    this.stop();
    this.sim = undefined;
    this.button.disabled = config.signalMode !== 'auto';
    this.status.textContent = this.button.disabled ? 'Select Auto signals to replay.' : '';
    this.render();
  }

  stop(): void {
    if (!this.job) return;
    this.job.terminate();
    this.job = undefined;
    this.button.textContent = 'Replay simulation';
    this.status.textContent = 'Replay cancelled.';
  }

  private render(): void {
    this.output.innerHTML = comparisonHTML(Number(this.select.value), this.video, this.sim);
  }

  private replay(): void {
    const worker = this.job = new Worker(new URL('../observation/SurveyWorker.ts', import.meta.url), { type: 'module' });
    this.button.textContent = 'Cancel replay';
    this.status.textContent = 'Preparing simulation…';
    worker.onerror = () => {
      if (this.job !== worker) return;
      this.stop();
      this.status.textContent = 'Could not replay the cycle.';
    };
    worker.onmessage = ({ data }: MessageEvent<SurveyMessage>) => {
      if (this.job !== worker) return;
      if ('seconds' in data) {
        this.status.textContent = `Replay ${data.seconds} / ${SIGNAL_CYCLE_SECONDS} s`;
        return;
      }
      this.stop();
      if ('error' in data) { this.status.textContent = data.error; return; }
      this.sim = data.result;
      this.status.textContent = `Sim · seed ${this.config.seed} · ${this.config.count} people · ${this.config.rain ? 'rain' : 'dry'}`;
      this.render();
    };
    worker.postMessage(this.config);
  }
}
