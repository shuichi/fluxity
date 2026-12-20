import { WalkCycle, type Light } from './signal';
import { PedestrianTracker, type Detection, type Gate, type Track } from './tracking';

export interface MeasuredCycle {
  /** Video seconds at the two confirmed walk onsets. */
  start: number;
  end: number;
  raw: number[];
  counts: (number | undefined)[];
  confidence: number[];
}

export interface ObservationFrame {
  active: boolean;
  light: Light;
  tracks: Track[];
  counts: number[];
  elapsed: number;
  complete?: MeasuredCycle;
  lost: boolean;
}

/** One camera session. Running counts are diagnostic; only a complete,
 * uninterrupted interval can supply observations for fitting. */
export class Observation {
  private readonly cycle = new WalkCycle();
  private readonly tracker: PedestrianTracker;
  private readonly clearFrames = new Uint32Array(5);
  private lastTime?: number;
  private start = 0;
  private frames = 0;
  private lastRed?: number;
  private onsetDelay = 0;

  constructor(gates: Gate[]) {
    this.tracker = new PedestrianTracker(gates);
  }

  reset(): void {
    this.cycle.reset();
    this.lastTime = undefined;
    this.lastRed = undefined;
    this.frames = 0;
    this.tracker.reset();
    this.clearFrames.fill(0);
  }

  update(time: number, light: Light, detections: Detection[], visible: number[]): ObservationFrame {
    // Never bridge a seek or a gap beyond the tracker's occlusion window.
    const interrupted = !Number.isFinite(time) || (this.lastTime !== undefined &&
      (time < this.lastTime || time - this.lastTime > 1.05));
    const lost = interrupted && this.cycle.active;
    if (interrupted) this.reset();
    if (light === 'red') this.lastRed = time;
    const event = this.cycle.update(time, light);
    let complete: MeasuredCycle | undefined;
    if (event === 'complete') {
      const estimate = this.tracker.quality.estimate(this.tracker.counts, this.clearFrames,
        this.frames / (time - this.start), Math.max(this.onsetDelay, time - this.lastRed!));
      complete = { start: this.start, end: time, ...estimate };
    }
    if (event) {
      this.start = time;
      this.onsetDelay = this.lastRed === undefined ? 0 : time - this.lastRed;
      this.frames = 0;
      this.tracker.reset();
      this.clearFrames.fill(0);
    }
    const active = this.cycle.active;
    if (active && time !== this.lastTime) this.frames++;
    if (active && light === 'red' && time !== this.lastTime) {
      for (const index of new Set(visible)) this.clearFrames[index]++;
    }
    this.lastTime = Number.isFinite(time) ? time : undefined;
    const tracks = this.tracker.update(time, detections).filter(track => track.confirmed);
    const counts = this.tracker.counts.slice();
    if (!active) counts.fill(0);
    return { active, light, tracks, counts, elapsed: active ? time - this.start : 0, complete, lost: lost || event === 'lost' };
  }
}
