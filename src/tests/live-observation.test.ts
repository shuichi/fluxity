import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveObservation } from '../app/LiveObservation';
import type { FitInput, FitResult } from '../observation/fit';
import type { MeasuredCycle, ObservationFrame } from '../observation/Observation';
import { DEFAULT_CONFIG } from '../types';

const camera = vi.hoisted(() => ({
  stop: vi.fn(),
  sample: (_frame: ObservationFrame, _frozen: boolean) => {},
}));
vi.mock('../app/CameraSource', () => ({
  CameraSource: class {
    constructor(_player: HTMLElement, sample: typeof camera.sample) { camera.sample = sample; }
    start() {}
    stop = camera.stop;
  },
}));

class TrialWorker {
  static jobs: TrialWorker[] = [];
  input!: FitInput;
  onmessage!: (event: { data: FitResult }) => void;
  terminate = vi.fn();
  postMessage(input: FitInput) {
    this.input = structuredClone(input);
    TrialWorker.jobs.push(this);
  }
  finish(improved = true) {
    const weights = [...DEFAULT_CONFIG.crossingWeights];
    weights[8] = 0.5;
    this.onmessage({ data: { type: 'result', weights, baseline: [], predicted: this.input.observed.map(n => n ?? 0),
      baselineError: 4, bestError: improved ? 0 : 4 } });
  }
}

function setup() {
  vi.stubGlobal('Worker', TrialWorker);
  vi.stubGlobal('window', new EventTarget());
  const elements = new Map<string, EventTarget>();
  const root = { querySelector(key: string) {
    const element = Object.assign(new EventTarget(), { checked: true });
    elements.set(key, element);
    return element;
  } } as unknown as HTMLElement;
  let observed: MeasuredCycle['counts'] = [];
  let confidence: number[] = [];
  const accept = vi.fn((cycle: MeasuredCycle) => { observed = cycle.counts; confidence = cycle.confidence; });
  const fitted = vi.fn(), surveyed = vi.fn();
  const controller = new AbortController();
  const live = new LiveObservation(root, { hidden: true } as HTMLElement, {} as HTMLButtonElement,
    DEFAULT_CONFIG, controller.signal, () => ({ observed, confidence }), accept, fitted, surveyed);
  elements.get('#track-tab')!.dispatchEvent(new Event('click'));
  const emit = (end: number, diagonal?: number, score = 0.75) => {
    const counts = new Array(10).fill(undefined);
    counts[8] = diagonal;
    camera.sample({ active: true, light: 'green', elapsed: 0, lost: false, tracks: [], counts: new Array(10).fill(0),
      complete: { start: end - 140, end, counts, raw: counts.map(n => n ?? 0), survey: { crossings: [], banks: [] },
        confidence: counts.map(n => n === undefined ? 0 : score) } }, false);
  };
  return { live, emit, accept, fitted, surveyed, controller, jobs: TrialWorker.jobs };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  TrialWorker.jobs = [];
});

describe('live measurements and automatic fitting', () => {
  it('shows the latest motion survey independently of missing or queued counts', () => {
    const { emit, jobs, surveyed } = setup();
    emit(140);
    expect(surveyed).toHaveBeenCalledWith(expect.objectContaining({ end: 140 }));
    emit(280, 12);
    emit(420, 10);
    expect(surveyed).toHaveBeenLastCalledWith(expect.objectContaining({ end: 420 }));
    expect(jobs).toHaveLength(1);
  });

  it('displays uncertain counts without running low-confidence automatic trials', () => {
    const { emit, jobs, accept } = setup();
    emit(140, 35, 0.24);
    expect(accept).toHaveBeenCalledOnce();
    expect(jobs).toHaveLength(0);
    emit(280, 48, 0.65);
    expect(jobs[0].input.confidence[8]).toBe(0.65);
  });
  it('ignores unmeasured cycles, fits the latest queued cycle and applies only a strict improvement', () => {
    const { emit, jobs, accept, fitted } = setup();
    emit(140);
    expect(accept).not.toHaveBeenCalled();
    expect(jobs).toHaveLength(0);
    emit(280, 94);
    emit(420, 90);
    emit(560, 92);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].input.observed[8]).toBe(94);
    expect(accept).toHaveBeenCalledTimes(1);
    jobs[0].finish();
    expect(fitted.mock.calls[0][1][8]).toBe(0.5);
    expect(jobs).toHaveLength(2);
    expect(jobs[1].input.observed[8]).toBe(92);
    jobs[1].finish(false);
    expect(fitted).toHaveBeenLastCalledWith(expect.any(Array), undefined);
  });

  it('abandons stale trials and queued counts after a change or shutdown', () => {
    const { live, emit, jobs, fitted, controller } = setup();
    emit(140, 94);
    emit(280, 95);
    live.setConfig({ ...DEFAULT_CONFIG, signalMode: 'allRed' });
    expect(jobs[0].terminate).toHaveBeenCalledOnce();
    jobs[0].finish();
    emit(420, 96);
    expect(jobs).toHaveLength(1);
    live.setConfig(DEFAULT_CONFIG);
    emit(560, 97);
    live.edited();
    jobs[1].finish();
    emit(700, 98);
    controller.abort();
    expect(camera.stop).toHaveBeenCalledOnce();
    expect(jobs[2].terminate).toHaveBeenCalledOnce();
    jobs[2].finish();
    expect(fitted).not.toHaveBeenCalled();
  });
});
