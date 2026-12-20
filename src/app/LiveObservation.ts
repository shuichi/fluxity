import type { SimulationConfig } from '../types';
import { fitWeight, type FitInput, type FitOutput } from '../observation/fit';
import type { MeasuredCycle, ObservationFrame } from '../observation/Observation';
import { CameraSource } from './CameraSource';

/** Pair one measured green-to-green interval with separate deterministic trial runs. */
export class LiveObservation {
  private source?: CameraSource;
  private job?: Worker;
  private queued?: MeasuredCycle;
  private readonly track;
  private readonly file;
  private readonly status;
  private readonly running;
  private readonly measurement;
  private readonly automatic;
  private readonly fit;
  private readonly progress;

  constructor(root: HTMLElement, private readonly player: HTMLElement, private readonly videoButton: HTMLButtonElement,
    private config: SimulationConfig, signal: AbortSignal,
    private readonly getObserved: () => Pick<FitInput, 'observed' | 'confidence'>,
    private readonly setObserved: (cycle: MeasuredCycle) => void,
    private readonly fitted: (predicted: number[], improvedWeights?: number[]) => void,
    private readonly surveyed: (cycle: MeasuredCycle) => void) {
    root.innerHTML = `
      <div class="flow-tools">
        <a target="_blank" rel="noopener" href="${import.meta.env.BASE_URL}fnn-camera.html">Open FNN tab ↗</a>
        <button type="button" id="track-tab">Track tab</button>
        <button type="button" id="track-file">Video file</button>
        <input type="file" accept="video/*" hidden>
      </div>
      <p>Play the FNN tab, then share that tab. Use the full camera frame. Detection stays on this device.</p>
      <div id="track-status"></div><div id="track-counts"></div>
      <div id="track-cycle" role="status"></div>
      <div class="flow-tools">
        <label><input type="checkbox" checked id="auto-fit"> Auto fit after each cycle</label>
        <button type="button" id="fit-now">Fit now</button>
      </div>
      <div id="fit-progress" role="status"></div>`;
    this.track = root.querySelector<HTMLButtonElement>('#track-tab')!;
    this.file = root.querySelector<HTMLButtonElement>('#track-file')!;
    this.status = root.querySelector('#track-status')!;
    this.running = root.querySelector('#track-counts')!;
    this.measurement = root.querySelector('#track-cycle')!;
    this.automatic = root.querySelector<HTMLInputElement>('#auto-fit')!;
    this.fit = root.querySelector<HTMLButtonElement>('#fit-now')!;
    this.progress = root.querySelector('#fit-progress')!;
    const input = root.querySelector<HTMLInputElement>('input[type=file]')!;
    this.track.addEventListener('click', () => {
      if (this.source) this.stop();
      else this.start();
    }, { signal });
    this.file.addEventListener('click', () => input.click(), { signal });
    input.addEventListener('change', () => {
      if (input.files?.[0]) this.start(input.files[0]);
      input.value = '';
    }, { signal });
    this.fit.addEventListener('click', () => {
      if (this.job) this.cancelFit();
      else this.startFit();
    }, { signal });
    this.automatic.addEventListener('change', () => {
      if (!this.automatic.checked) this.cancelFit();
    }, { signal });
    signal.addEventListener('abort', () => this.stop(), { once: true });
    window.addEventListener('pagehide', () => this.stop(), { signal });
    this.setConfig(config);
  }

  setConfig(config: SimulationConfig): boolean {
    const changed = (Object.keys(config) as (keyof SimulationConfig)[]).some(key => config[key] !== this.config[key]);
    if (changed) this.cancelFit();
    this.config = config;
    this.automatic.disabled = this.fit.disabled = config.signalMode !== 'auto';
    if (this.fit.disabled) this.progress.textContent = 'Use Auto traffic signals to fit a full cycle.';
    else if (changed) this.progress.textContent = '';
    return changed;
  }

  private start(file?: File): void {
    if (this.source) return;
    if (!this.player.hidden) this.videoButton.click();
    this.track.textContent = 'Stop tracking';
    this.videoButton.disabled = this.file.disabled = true;
    this.status.textContent = file ? 'Loading detector · file at ½ speed…' : 'Select the FNN tab · loading detector…';
    this.source = new CameraSource(this.player, (sample, frozen) => this.update(sample, frozen), message => {
      this.source = undefined;
      this.endCapture(message);
    });
    void this.source.start(file);
  }

  private update(sample: ObservationFrame, frozen: boolean): void {
    const { active, light, tracks, counts, elapsed, complete } = sample;
    const state = frozen ? 'Frozen · cycle discarded' : sample.lost ? 'Gap · cycle discarded'
      : active ? `Counting · ${Math.floor(elapsed)} s` : 'Waiting for red → green';
    this.status.textContent = `${state} · ${light} · ${tracks.length} tracks`;
    this.running.textContent = active ? ['South', 'East', 'North', 'Diagonal'].map((name, i) =>
      `${name} ${counts[2 * i + 2]}/${counts[2 * i + 3]}`).join(' · ') : '';
    if (!complete) return;
    this.surveyed(complete);
    if (complete.counts.every(n => n === undefined)) {
      this.measurement.textContent = 'No reliable directions in last cycle. Prior values retained. Check framing.';
      return;
    }
    if (this.job) this.queued = complete;
    else this.accept(complete);
  }

  private accept(cycle: MeasuredCycle): void {
    const matched = cycle.counts.filter((n, i) => fitWeight(n, cycle.confidence[i])).length;
    this.measurement.textContent = `Video · ${(cycle.end - cycle.start).toFixed(1)} s · ${matched}/10 directions eligible for fit.`;
    this.setObserved(cycle);
    if (this.automatic.checked && !this.automatic.disabled) this.startFit();
  }

  edited(): void {
    this.measurement.textContent = '';
    this.cancelFit();
    if (!this.fit.disabled) this.progress.textContent = '';
  }

  private startFit(): void {
    const { observed, confidence } = this.getObserved();
    if (observed.every(n => n === undefined)) {
      this.progress.textContent = 'Wait for a full cycle or enter observed counts.';
      return;
    }
    if (!observed.some((n, i) => fitWeight(n, confidence[i]))) {
      this.progress.textContent = 'Fit skipped · low confidence. Verify and enter counts manually.';
      return;
    }
    const worker = this.job = new Worker(new URL('../observation/FitWorker.ts', import.meta.url), { type: 'module' });
    this.fit.textContent = 'Cancel fit';
    this.progress.textContent = 'Preparing same-seed trials…';
    worker.onerror = () => {
      if (worker !== this.job) return;
      this.cancelFit();
      this.progress.textContent = 'Could not run the fitting worker.';
    };
    worker.onmessage = ({ data }: MessageEvent<FitOutput>) => {
      if (worker !== this.job) return;
      if (data.type === 'progress') {
        this.progress.textContent = `Trial ${data.trial}/${data.trials} · ${Math.floor(100 * data.step / data.totalSteps)}%`
          + (data.bestError === undefined ? '' : ` · best weighted mean |Δ| ${data.bestError.toFixed(2)}`);
        return;
      }
      const next = this.queued;
      this.cancelFit();
      if (data.type === 'error') { this.progress.textContent = data.message; return; }
      const improved = data.bestError < data.baselineError;
      this.fitted(data.predicted, improved ? data.weights : undefined);
      this.progress.textContent = `First cycle · weighted mean |Δ| ${data.baselineError.toFixed(2)} → ${data.bestError.toFixed(2)} · `
        + (improved ? 'applied' : 'kept weights');
      if (next) this.accept(next);
    };
    worker.postMessage({ observed, confidence, config: this.config } satisfies FitInput);
  }

  cancelFit(): void {
    if (!this.job) return;
    this.job.terminate();
    this.job = this.queued = undefined;
    this.fit.textContent = 'Fit now';
    this.progress.textContent = 'Fit cancelled.';
  }

  private endCapture(message: string): void {
    this.status.textContent = message;
    this.running.textContent = '';
    this.videoButton.disabled = this.file.disabled = false;
    this.track.textContent = 'Track tab';
  }

  stop(): void {
    this.cancelFit();
    if (!this.source) return;
    this.source.stop();
    this.source = undefined;
    this.endCapture('Tracking stopped.');
  }
}
