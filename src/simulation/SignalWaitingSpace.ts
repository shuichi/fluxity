import type { Point2 } from '../types';
import type { AgentData } from './AgentData';
import type { CrosswalkFlow } from './CrosswalkFlow';
import type { Direction, Navigation } from './Navigation';
import type { SpatialGrid } from './SpatialGrid';

const RADIUS = 1.6;
const REVIEW_STEPS = 60;
const MAX_SHIFT = 7;
const directions = Array.from({ length: 24 }, (_, i) => ({
  x: Math.cos(i * Math.PI / 12), z: Math.sin(i * Math.PI / 12),
}));

interface Wait {
  route: number;
  origin: Point2;
  curbDistance: number;
  review: number;
  target?: Point2;
  distance: number;
}

/** Short walks to less crowded places on the same sidewalk during a single red. */
export class SignalWaitingSpace {
  readonly shiftedRoute: Int16Array;
  private readonly waits: (Wait | undefined)[];
  private readonly reservations: Uint16Array;

  constructor(private readonly agents: AgentData, private readonly grid: SpatialGrid, private readonly nav: Navigation,
    private readonly crossings: CrosswalkFlow, private readonly stageAtCurb: boolean) {
    this.shiftedRoute = new Int16Array(agents.count);
    this.waits = new Array(agents.count);
    this.reservations = new Uint16Array(grid.counts.length);
  }

  private release(wait: Wait): void {
    if (wait.target) this.reservations[this.grid.cellAt(wait.target.x, wait.target.z)]--;
    wait.target = undefined;
  }

  reset(id: number): void {
    const wait = this.waits[id];
    if (wait) this.release(wait);
    this.waits[id] = undefined;
    this.shiftedRoute[id] = 0;
  }

  /** Return to the chosen mouth on release until the crossing's own lane guide takes over. */
  approach(id: number, out: Direction): boolean {
    const wait = this.waits[id];
    if (!wait || !this.shiftedRoute[id]) return false;
    this.release(wait);
    const a = this.agents, x = a.current.x[id], z = a.current.z[id];
    const curb = this.crossings.nearestLanding(wait.route, x, z, this.stageAtCurb);
    const dx = curb.x - x, dz = curb.z - z, length = Math.hypot(dx, dz);
    if (length < 0.35 || !this.nav.urban!.sidewalks.lineInside(x, z, curb.x, curb.z, a.radius[id] + 0.015)) return false;
    out.x = dx / length; out.z = dz / length;
    return true;
  }

  /** Pass the signed waiting route while eligible, zero when the wait ends. */
  guide(id: number, route: number, step: number, out: Direction): boolean {
    let wait = this.waits[id];
    if (wait && wait.route !== route) { this.reset(id); wait = undefined; }
    if (!route) return false;
    const a = this.agents, x = a.current.x[id], z = a.current.z[id], radius = a.radius[id] + 0.015;
    if (!wait) {
      const curb = this.crossings.nearestLanding(route, x, z);
      wait = { route, origin: { x, z }, curbDistance: Math.hypot(x - curb.x, z - curb.z),
        review: step + id * 17 % REVIEW_STEPS, distance: 0 };
      this.waits[id] = wait;
    }
    if (!wait.target && step >= wait.review) {
      wait.review = step + REVIEW_STEPS;
      const target = this.choose(id, wait, x, z, radius);
      if (target) {
        this.shiftedRoute[id] = route;
        wait.target = target;
        wait.distance = Math.hypot(target.x - x, target.z - z);
        this.reservations[this.grid.cellAt(target.x, target.z)]++;
      }
    }
    if (!wait.target) return false;
    const dx = wait.target.x - x, dz = wait.target.z - z, length = Math.hypot(dx, dz);
    const reviewing = step >= wait.review;
    // If the gap fills or this walker cannot make progress, give up the reservation and pause.
    if (length < 0.35 || !this.nav.urban!.sidewalks.lineInside(x, z, wait.target.x, wait.target.z, radius)
      || (reviewing && (length > wait.distance - 0.2
        || this.neighbors(id, wait.target.x, wait.target.z, false) > this.neighbors(id, x, z, false) + 1))) {
      this.release(wait);
      wait.review = step + REVIEW_STEPS;
      return false;
    }
    if (reviewing) { wait.distance = length; wait.review = step + REVIEW_STEPS; }
    const scale = 1 / Math.max(0.8, length);
    out.x = dx * scale; out.z = dz * scale;
    return true;
  }

  private choose(id: number, wait: Wait, x: number, z: number, radius: number): Point2 | undefined {
    const here = this.neighbors(id, x, z, false);
    if (here < 9) return;
    const sidewalk = this.nav.urban!.sidewalks;
    const crowdLimit = here - Math.max(3, here * 0.25);
    let best = this.stageAtCurb ? Infinity : crowdLimit, choice: Point2 | undefined;
    for (const distance of [2, 4, 6]) for (let k = 0; k < directions.length; k += 2) {
      const dir = directions[(id * 7 + k) % directions.length];
      const px = x + distance * dir.x, pz = z + distance * dir.z;
      if (Math.hypot(px - wait.origin.x, pz - wait.origin.z) > MAX_SHIFT) continue;
      const cell = this.grid.cellAt(px, pz);
      const load = this.neighbors(id, px, pz, true) + 2 * this.reservations[cell] + 0.35 * distance;
      if (load >= crowdLimit || load >= best) continue;
      const curb = this.crossings.nearestLanding(wait.route, px, pz);
      const extra = Math.max(0, Math.hypot(curb.x - px, curb.z - pz) - wait.curbDistance);
      if (extra > 5) continue;
      const entrance = this.stageAtCurb ? this.crossings.waitingLanding(wait.route, px, pz, curb) : curb;
      if (!entrance) continue;
      // With several uncrowded places available, fill the width of the departure
      // curb before walking further back into the sidewalk.
      const score = load + (this.stageAtCurb ? 1.6 * Math.hypot(px - entrance.x, pz - entrance.z) : 0.5 * extra);
      if (score >= best || !sidewalk.lineInside(x, z, px, pz, radius)
        || !sidewalk.lineInside(px, pz, entrance.x, entrance.z, radius)) continue;
      choice = { x: px, z: pz }; best = score;
    }
    return choice;
  }

  /** People inside a local disk. An occupied destination has no available standing space. */
  private neighbors(id: number, x: number, z: number, requireVacancy: boolean): number {
    const a = this.agents, s = a.current, g = this.grid;
    const first = g.cellAt(x - RADIUS, z - RADIUS), last = g.cellAt(x + RADIUS, z + RADIUS);
    let count = 0;
    for (let row = Math.floor(first / g.columns); row <= Math.floor(last / g.columns); row++) {
      for (let col = first % g.columns; col <= last % g.columns; col++) {
        const cell = row * g.columns + col;
        for (let k = g.offsets[cell]; k < g.offsets[cell + 1]; k++) {
          const j = g.indices[k];
          if (j === id || a.opacity[j] < 0.05) continue;
          const d2 = (s.x[j] - x) ** 2 + (s.z[j] - z) ** 2;
          if (requireVacancy && d2 < (a.radius[id] + a.radius[j] + 0.05) ** 2) return Infinity;
          if (d2 <= RADIUS * RADIUS) count++;
        }
      }
    }
    return count;
  }
}
