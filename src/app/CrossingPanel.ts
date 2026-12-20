import { DEFAULT_CONFIG, FIXED_DT, type CrossingCounts, type SimulationConfig } from '../types';
import { CROSSING_NAMES } from './crossingGuides';
import { compareCounts, fitWeight, MIN_FIT_CONFIDENCE } from '../observation/fit';
import type { MeasuredCycle } from '../observation/Observation';
import { LiveObservation } from './LiveObservation';
import { SurveyPanel } from './SurveyPanel';
import { SIGNAL_CYCLE_SECONDS } from '../simulation/TrafficSignal';

// Sidewalks in layout.crosswalks order. Each pair follows the marking from → to, then to → from.
const banks = [['NW', 'SW'], ['SW', 'Hachikō'], ['NE', 'Hachikō'], ['North', 'NE'], ['North', 'Hachikō']];
const directions = banks.flatMap(([a, b], i) => [[a, b], [b, a]].map(([from, to]) => ({
  crossing: CROSSING_NAMES[i], from, to,
})));

export function countingInterval(counts: CrossingCounts | undefined, step: number, last: boolean, prediction?: number[]) {
  if (prediction) {
    return { cycle: 1, start: 0, end: Math.round(SIGNAL_CYCLE_SECONDS / FIXED_DT),
      simulated: prediction, complete: true, fitted: true };
  }
  if (!counts?.cycle) return undefined;
  if (last && counts.previous) {
    return { cycle: counts.cycle - 1, start: counts.previous.startStep, end: counts.startStep,
      simulated: counts.previous.counts, complete: true };
  }
  return { cycle: counts.cycle, start: counts.startStep, end: step, simulated: counts.current, complete: false };
}

export function observationConfidence(observed: (number | undefined)[], measurement?: MeasuredCycle,
  edited: ReadonlySet<number> = new Set()) {
  return observed.map((n, i) => n === undefined ? 0 : measurement && !edited.has(i) ? measurement.confidence[i] : 1);
}

export function crossingCSV(interval: NonNullable<ReturnType<typeof countingInterval>>, observed: (number | undefined)[],
  config: SimulationConfig, measurement?: MeasuredCycle, edited: ReadonlySet<number> = new Set()) {
  const { cycle, start, end, complete, simulated } = interval;
  const { seed, count, crossingWeights = DEFAULT_CONFIG.crossingWeights } = config;
  const { differences } = compareCounts(simulated, observed);
  const confidence = observationConfidence(observed, measurement, edited);
  const data = directions.map(({ crossing, from, to }, i) =>
    [seed, count, cycle, interval.fitted ? 'fit' : complete ? 'complete' : 'partial', start, end,
      crossing, from, to, simulated[i], observed[i], differences[i], crossingWeights[i],
      measurement && !edited.has(i) ? 'video' : 'manual', measurement?.start, measurement?.end,
      measurement?.counts[i] === undefined ? undefined : measurement.raw[i], measurement?.counts[i],
      confidence[i], fitWeight(observed[i], confidence[i])].join(','));
  data.unshift('seed,population,cycle,interval,start_step,end_step,crossing,from,to,simulated,observed,delta,applied_weight,source,video_start_s,video_end_s,tracked,estimated,confidence,fit_weight');
  return data.join('\r\n');
}

function setText(element: Element, value: string): void {
  if (element.textContent !== value) element.textContent = value;
}

/** Observations stay separate from simulated counts and survive a replay. */
export class CrossingPanel {
  private readonly live: LiveObservation;
  private readonly survey: SurveyPanel;
  private measurement?: MeasuredCycle;
  private readonly edited = new Set<number>();
  private prediction?: number[];
  private counts?: CrossingCounts;
  private step = 0;
  private readonly rows;
  private readonly cycle;
  private readonly period;
  private readonly error;
  private readonly download;
  private readonly player;
  private readonly videoButton;
  private config: SimulationConfig;

  constructor(private readonly form: HTMLFormElement, config: SimulationConfig, signal: AbortSignal,
    onApply: (weights: number[]) => void) {
    this.config = config;
    form.innerHTML = `
      <div class="flow-heading"><h2>Crossing flows</h2><a target="_blank" rel="noopener noreferrer" href="https://www.youtube.com/watch?v=dfVK7ld38Ys">FNN on YouTube ↗</a></div>
      <div class="flow-tools">
        <button type="button" id="flow-video" aria-pressed="false" aria-controls="reference-frame">Show video</button>
        <label><input id="flow-lines" type="checkbox" checked> Count lines</label>
      </div>
      <div id="live-observation"></div>
      <details id="street-survey"></details>
      <p id="flow-help">Count once per line from green to green. Arrows mark the first direction. West is out of frame. Blank = unmeasured.</p>
      <p>Observed includes estimated misses in crowds. Below each estimate are tracked passages and confidence. Fit skips scores below ${MIN_FIT_CONFIDENCE * 100}%. Editing a row gives it full weight.</p>
      <div class="flow-period">
        <select aria-label="Counting interval"><option>Current cycle</option><option disabled>Last full cycle</option><option disabled>Fit result</option></select>
        <strong id="flow-cycle"></strong>
      </div>
      <table aria-label="Midpoint passages in people per direction">
        <thead><tr><th scope="col">Direction</th><th scope="col">Sim</th><th scope="col">Observed</th><th scope="col" title="Simulated minus observed">Δ</th><th scope="col">Weight</th></tr></thead>
        <tbody>${directions.map(({ crossing, from, to }, i) => {
          const name = `${crossing} ${from} to ${to}`;
          return `<tr>
            <th scope="row">${i % 2 ? '' : `<b>${crossing}</b>`}<span>${from} → ${to}</span></th>
            <td class="flow-count"></td>
            <td><input type="number" aria-label="Observed ${name}" aria-describedby="quality-${i}" placeholder="—" min="0" step="1" inputmode="numeric"><small class="flow-quality" id="quality-${i}"></small></td>
            <td class="flow-delta"></td>
            <td><input type="number" aria-label="Weight ${name}" required min="0" max="5" step="0.1" inputmode="decimal"></td>
          </tr>`;
        }).join('')}</tbody>
      </table>
      <div class="flow-result"><span id="flow-error"></span><button type="button" id="flow-csv">Save CSV</button></div>
      <p>Δ = Sim − Observed. Weights (0–5×) change trip choices. Applying restarts with the same seed and keeps your counts. <strong id="flow-pending" hidden>Weights not yet applied.</strong></p>
      <div class="flow-actions">
        <button type="button" id="flow-clear">Clear observed</button>
        <button type="button" id="flow-defaults">Set all to 1×</button>
        <button type="submit" class="simulation-control primary-button">Apply &amp; restart</button>
      </div>`;
    this.rows = [...form.querySelectorAll('tbody tr')].map(row => {
      const [observed, weight] = row.querySelectorAll('input');
      return { observed, weight, sim: row.querySelector('.flow-count')!, delta: row.querySelector('.flow-delta')!,
        quality: row.querySelector<HTMLElement>('.flow-quality')! };
    });
    this.period = form.querySelector<HTMLSelectElement>('.flow-period select')!;
    this.survey = new SurveyPanel(form.querySelector('#street-survey')!, config, signal);
    this.cycle = form.querySelector('#flow-cycle')!;
    this.error = form.querySelector('#flow-error')!;
    this.download = form.querySelector<HTMLButtonElement>('#flow-csv')!;
    this.videoButton = form.querySelector<HTMLButtonElement>('#flow-video')!;
    const workspace = form.closest('.workspace')!;
    this.player = workspace.querySelector<HTMLElement>('#reference-frame')!;
    this.live = new LiveObservation(form.querySelector('#live-observation')!, this.player, this.videoButton, config, signal,
      () => {
        const observed = this.observed;
        return { observed, confidence: observationConfidence(observed, this.measurement, this.edited) };
      }, cycle => {
        this.measurement = cycle;
        this.edited.clear();
        this.rows.forEach(({ observed }, i) => { observed.value = String(cycle.counts[i] ?? ''); });
        this.prediction = undefined;
        this.period.selectedIndex = this.counts?.previous ? 1 : 0;
        this.render();
      }, (predicted, weights) => {
        if (weights) onApply(weights);
        this.prediction = predicted;
        this.period.selectedIndex = 2;
        this.render();
      }, cycle => this.survey.observe(cycle));
    this.videoButton.addEventListener('click', () => this.showVideo(this.player.hidden), { signal });
    form.querySelector<HTMLInputElement>('#flow-lines')!.addEventListener('change', event => {
      workspace.querySelector('#crossing-guides')!.toggleAttribute('hidden', !(event.target as HTMLInputElement).checked);
    }, { signal });
    form.addEventListener('input', event => {
      const changed = this.rows.findIndex(row => row.observed === event.target);
      if (changed !== -1) {
        this.edited.add(changed);
        this.prediction = undefined;
        this.live.edited();
      }
      if (this.rows.some(row => row.weight === event.target)) this.live.cancelFit();
      this.checkWeights();
      this.render();
    }, { signal });
    form.querySelector('#flow-clear')!.addEventListener('click', () => {
      for (const row of this.rows) row.observed.value = '';
      this.measurement = undefined;
      this.survey.observe();
      this.edited.clear();
      this.prediction = undefined;
      this.live.edited();
      this.render();
    }, { signal });
    form.querySelector('#flow-defaults')!.addEventListener('click', () => {
      this.live.cancelFit();
      this.fillWeights(DEFAULT_CONFIG.crossingWeights);
    }, { signal });
    // Finishing a tally with Enter must not discard the cycle being compared.
    form.addEventListener('keydown', event => {
      if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault();
    }, { signal });
    form.addEventListener('submit', event => {
      event.preventDefault();
      onApply(this.rows.map(row => row.weight.valueAsNumber));
    }, { signal });
    this.download.addEventListener('click', () => this.saveCSV(), { signal });
    this.fillWeights(config.crossingWeights ?? DEFAULT_CONFIG.crossingWeights);
  }

  private showVideo(show: boolean): void {
    this.player.hidden = !show;
    this.videoButton.setAttribute('aria-pressed', String(show));
    this.videoButton.textContent = show ? 'Hide video' : 'Show video';
    this.player.replaceChildren();
    if (show) {
      const player = document.createElement('iframe');
      player.title = 'FNN Shibuya Scramble live camera on YouTube';
      player.src = 'https://www.youtube-nocookie.com/embed/dfVK7ld38Ys';
      player.allowFullscreen = true;
      this.player.append(player);
    }
  }

  setVisible(visible: boolean): void {
    this.form.hidden = !visible;
    if (!visible) { this.live.stop(); this.survey.stop(); }
    if (!visible && !this.player.hidden) this.showVideo(false);
    if (visible) this.render();
  }

  private fillWeights(values: number[]): void {
    this.rows.forEach((row, i) => { row.weight.value = String(values[i]); });
    this.checkWeights();
  }

  private checkWeights(): void {
    const applied = this.config.crossingWeights ?? DEFAULT_CONFIG.crossingWeights;
    this.form.querySelector<HTMLElement>('#flow-pending')!.hidden = this.rows.every(({ weight }, i) => weight.valueAsNumber === applied[i]);
  }

  setConfig(config: SimulationConfig): void {
    const changed = config.crossingWeights !== this.config.crossingWeights;
    if (this.live.setConfig(config)) {
      this.survey.setConfig(config);
      if (this.prediction) {
        this.prediction = undefined;
        this.render();
      }
    }
    this.config = config;
    if (changed) this.fillWeights(config.crossingWeights ?? DEFAULT_CONFIG.crossingWeights);
  }

  setCounts(counts: CrossingCounts | undefined, step: number): void {
    const unchanged = counts?.cycle === this.counts?.cycle && this.period.selectedIndex !== 0;
    this.counts = counts;
    this.step = step;
    if (!this.form.hidden && !unchanged) this.render();
  }

  private get observed(): (number | undefined)[] {
    return this.rows.map(({ observed }) => observed.validity.valid && observed.value !== '' ? observed.valueAsNumber : undefined);
  }

  private get interval() {
    return countingInterval(this.counts, this.step, this.period.selectedIndex === 1,
      this.period.selectedIndex === 2 ? this.prediction : undefined);
  }

  private render(): void {
    const counts = this.counts;
    this.period.options[1].disabled = !counts?.previous;
    this.period.options[2].disabled = !this.prediction;
    if (this.period.selectedOptions[0]?.disabled) this.period.selectedIndex = 0;
    const interval = this.interval;
    const simulated = interval?.simulated;
    setText(this.cycle, !interval ? 'Waiting for green'
      : `#${interval.cycle} · ${Math.floor((interval.end - interval.start) * FIXED_DT)} s · ${interval.complete ? 'complete' : 'partial'}`);
    const { differences, mean, samples } = compareCounts(simulated, this.observed);
    this.rows.forEach((row, i) => {
      setText(row.sim, simulated ? String(simulated[i]) : '—');
      const delta = differences[i];
      setText(row.delta, delta === undefined ? '—' : `${delta > 0 ? '+' : ''}${delta}`);
      const video = this.measurement;
      const manual = this.edited.has(i);
      const score = video?.confidence[i] ?? 0;
      const eligible = video && !manual && video.counts[i] !== undefined;
      setText(row.quality, eligible ? `${video.raw[i]} · ${Math.round(score * 100)}%`
        : manual && row.observed.value ? 'Manual' : '');
      row.quality.classList.toggle('held', !!eligible && score < MIN_FIT_CONFIDENCE);
    });
    setText(this.error, mean === undefined ? 'No matched counts' : `Mean |Δ|  ${mean.toFixed(1)} · ${samples}/10 directions`);
    this.download.disabled = !simulated;
  }

  private saveCSV(): void {
    const interval = this.interval;
    if (!interval) return;
    const link = document.createElement('a');
    link.download = `shibuya-${this.config.seed}-cycle-${interval.cycle}.csv`;
    link.href = URL.createObjectURL(new Blob(['\uFEFF', crossingCSV(interval, this.observed, this.config, this.measurement, this.edited)], { type: 'text/csv;charset=utf-8' }));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
}
