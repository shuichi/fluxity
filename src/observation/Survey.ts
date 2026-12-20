import { bankPosition, BANKS } from './banks';
import { crossingPosition, ground, SITES, videoBank } from './ground';
import { median } from './comparison';

export const MOTION_SECONDS = 55;
export const WAIT_SECONDS = 15;

interface Sample { time: number; along: number; side: number }
interface Segment { route: number; points: Sample[]; confirmed: boolean }
interface Wait { route: number; time: number; side: number; depth: number }
interface Stop extends Wait { depthBin: number; blocked: boolean }
interface Position { id: number; x: number; z: number; confirmed?: boolean; blocked?: boolean }

export interface Passage {
  direction: number;
  speed: number;
  lateral: number;
  // Short, anonymous traces in metres. The originating slot/track ID is discarded.
  path: [number, number][];
}

export interface Survey {
  crossings: { route: number; passages: Passage[]; distances: number[]; passing: number[] }[];
  banks: { route: number; frames: number; cells: number[]; depths: number[]; clearDepths: number[] }[];
}

/** Estimate the slope over a short arc instead of differentiating noisy feet. */
function passage(points: Sample[]): Passage | undefined {
  const first = points[0], last = points[points.length - 1];
  if (points.length < 4 || last.time - first.time < 0.75) return;
  const direction = Math.sign(last.along - first.along);
  if (Math.abs(last.along - first.along) < 0.6) return;
  let mean = 0;
  for (const p of points) mean += p.time;
  mean /= points.length;
  let xx = 0, forward = 0, across = 0;
  for (const p of points) {
    const dt = p.time - mean;
    xx += dt * dt;
    forward += dt * p.along;
    across += dt * p.side;
  }
  const speed = forward * direction / xx, lateral = Math.abs(across / xx);
  if (speed < 0.4 || speed > 2.6 || lateral > speed) return;
  return { direction, speed, lateral, path: points.map(p => [p.along, p.side]) };
}

/** Both tracks must be seen at the same instants on opposite sides of an
 * encounter. Minimise centre distance on each common time segment. */
function closest(a: Sample[], b: Sample[]) {
  let i = 0, j = 0, count = 0;
  let first = 0, time = -Infinity, x = 0, y = 0, best = Infinity, start = 0, at = 0;
  function encounter() {
    return count >= 3 && first < -0.25 && x > 0.25 && at > start && at < time && best <= 2;
  }
  while (i < a.length && j < b.length) {
    const p = a[i], q = b[j];
    if (p.time < q.time) { i++; continue; }
    if (q.time < p.time) { j++; continue; }
    const nx = p.along - q.along, ny = p.side - q.side;
    if (p.time - time > 0.6) {
      if (encounter()) return { distance: best, at };
      first = nx; start = at = p.time; count = 0; best = Math.hypot(nx, ny);
    } else {
      const dx = nx - x, dy = ny - y;
      const fraction = Math.max(0, Math.min(1, -(x * dx + y * dy) / (dx * dx + dy * dy || 1)));
      const distance = Math.hypot(x + fraction * dx, y + fraction * dy);
      if (distance < best) { best = distance; at = time + fraction * (p.time - time); }
    }
    x = nx; y = ny; time = p.time; count++;
    i++; j++;
  }
  if (encounter()) return { distance: best, at };
}

/** Local |side speed| around an observed pass. Short chords retain a
 * sidestep and its return. Avoid differentiating adjacent noisy pixels. */
function passingSpeed(points: Sample[], at: number) {
  const window = points.filter(p => Math.abs(p.time - at) <= 0.9);
  if (window.length < 4 || window[0].time >= at || window.at(-1)!.time <= at) return;
  const speeds: number[] = [];
  for (let i = 0; i < window.length; i++) {
    const p = window[i], prev = window[i - 1], next = window[i + 1];
    if (prev && next) {
      // An isolated jump to another foot can dominate a short track.
      const u = (p.time - prev.time) / (next.time - prev.time);
      const dx = p.along - prev.along - u * (next.along - prev.along);
      const dy = p.side - prev.side - u * (next.side - prev.side);
      if (Math.hypot(dx, dy) > 0.45) return;
    }
    for (let j = 0; j < i; j++) {
      const dt = p.time - window[j].time;
      if (dt >= 0.45 && dt <= 0.9) speeds.push(Math.abs(p.side - window[j].side) / dt);
    }
  }
  return median(speeds);
}

function summarise(route: number, segments: Segment[]) {
  const passages: Passage[] = [], distances: number[] = [], passing: number[] = [];
  const groups: Sample[][][] = [[], []];
  for (const s of segments) {
    if (s.route !== route || !s.confirmed) continue;
    const result = passage(s.points);
    if (!result) continue;
    passages.push(result);
    groups[result.direction > 0 ? 0 : 1].push(s.points);
  }
  for (const a of groups[0]) for (const b of groups[1]) {
    if (b[0].time > a.at(-1)!.time || a[0].time > b.at(-1)!.time) continue;
    const event = closest(a, b);
    if (!event) continue;
    distances.push(event.distance);
    if (event.distance < 0.4) continue;
    const left = passingSpeed(a, event.at), right = passingSpeed(b, event.at);
    if (left !== undefined && right !== undefined) passing.push((left + right) / 2);
  }
  return { route, passages, distances, passing };
}

/** One walk-to-walk interval. Both sources use the same windows, motion
 * filters and histograms. No imputation from directional count estimates. */
export class StreetSurvey {
  private readonly active = new Map<number, Segment>();
  private readonly segments: Segment[] = [];
  private waiting = new Map<number, Wait[]>();
  private readonly red: { time: number; stops: Stop[] }[] = [];

  constructor(private readonly source: 'map' | 'video') {}

  walk(time: number, people: Position[]): void {
    if (time < 0 || time >= MOTION_SECONDS) return;
    for (const person of people) {
      const p = this.source === 'video' ? ground(person.x, person.z) : person;
      const local = crossingPosition(p.x, p.z, this.source);
      if (!local) continue;
      const { route, along, side } = local;
      let s = this.active.get(person.id);
      const last = s?.points.at(-1);
      if (last && time <= last.time) continue;
      if (!s || !last || route !== s.route || time - last.time > 0.6 ||
          Math.hypot(along - last.along, side - last.side) > 0.45 + 3 * (time - last.time)) {
        s = { route, points: [], confirmed: false };
        this.active.set(person.id, s);
        this.segments.push(s);
      }
      s.points.push({ time, along, side });
      s.confirmed = person.confirmed !== false;
    }
  }

  stop(time: number, people: Position[]): void {
    if (time <= (this.red.at(-1)?.time ?? -Infinity)) return;
    const next = new Map<number, Wait[]>(), stops: Stop[] = [];
    for (const { id, x, z, blocked = false } of people) {
      const p = this.source === 'video' ? videoBank(x, z) : bankPosition(x, z);
      if (!p) continue;
      const prior = this.waiting.get(id);
      const last = prior?.at(-1);
      const path = prior && last && last.route === p.route && time - last.time <= 0.65 ? prior : [];
      const now = { ...p, time };
      path.push(now);
      while (time - path[0].time > 1.25) path.shift();
      next.set(id, path);
      if (path.length >= 3 && time - path[0].time >= 0.8 &&
          path.every(q => Math.hypot(q.side - p.side, q.depth - p.depth) <= 0.5)) {
        const depthBin = Math.floor(median(path.map(q => q.depth))! * 2);
        stops.push({ ...now, depthBin, blocked });
      }
    }
    this.waiting = next;
    this.red.push({ time, stops });
    while (time - this.red[0].time >= WAIT_SECONDS) this.red.shift();
  }

  finish(): Survey {
    const crossings = SITES.map(site => summarise(site.route, this.segments));
    const banks = BANKS.map(({ route, width }) => {
      const cells = Array<number>(12).fill(0);
      const depths = Array<number>(12).fill(0), clearDepths = Array<number>(12).fill(0);
      for (const { stops } of this.red) for (const p of stops) if (p.route === route) {
        const col = Math.min(3, Math.floor((0.5 - p.side / width) * 4));
        cells[4 * Math.floor(p.depth / 2) + col]++;
        depths[p.depthBin]++;
        if (!p.blocked) clearDepths[p.depthBin]++;
      }
      return { route, frames: this.red.length, cells, depths, clearDepths };
    });
    return { crossings, banks };
  }
}
