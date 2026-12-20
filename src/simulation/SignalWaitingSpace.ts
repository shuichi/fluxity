import { UMBRELLA_RADIUS, type Point2 } from '../types';
import type { AgentData } from './AgentData';
import { FRONT_ROW_DEPTH, type CrosswalkFlow } from './CrosswalkFlow';
import type { Direction, Navigation } from './Navigation';
import type { SpatialGrid } from './SpatialGrid';

const RADIUS = 1.6;
const REVIEW_STEPS = 60;
const MAX_SHIFT = 7;
const FRONT_STEPS = [0.8];
const GAP_STEPS = [1.2, 2];
const DISPERSAL_STEPS = [2, 4, 6];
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
  guide(id: number, route: number, step: number, out: Direction, rain: boolean): boolean {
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
      const target = this.choose(id, wait, x, z, radius, this.stageAtCurb && rain ? 2 * UMBRELLA_RADIUS : 0);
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
        || this.neighbors(id, wait.target.x, wait.target.z) > this.neighbors(id, x, z) + 1))) {
      this.release(wait);
      wait.review = step + REVIEW_STEPS;
      return false;
    }
    if (reviewing) { wait.distance = length; wait.review = step + REVIEW_STEPS; }
    const scale = 1 / Math.max(0.8, length);
    out.x = dx * scale; out.z = dz * scale;
    return true;
  }

  private choose(id: number, wait: Wait, x: number, z: number, radius: number, umbrella: number): Point2 | undefined {
    const here = this.neighbors(id, x, z);
    const closingGap = here < 9;
    let maxDepartureDistance = Infinity;
    let steps = DISPERSAL_STEPS;
    if (closingGap) {
      // Keep stable front rows and distant overflow places. Near the curb allow
      // one stride of lateral give to clear the arriving side of the same zebra.
      if (!this.stageAtCurb || here < 2) return;
      const curb = this.crossings.nearestLanding(wait.route, x, z);
      // A walker near the corner of a wide crossing can still be several
      // metres sideways from the departure half. Measure the queue's depth
      // against the whole mouth, then prefer gaps toward the departure side.
      if (Math.hypot(x - curb.x, z - curb.z) > 4) return;
      const landing = this.crossings.waitingLanding(wait.route, x, z, curb);
      const departure = landing ?? this.crossings.nearestLanding(wait.route, x, z, true);
      const distanceHere = Math.hypot(x - departure.x, z - departure.z);
      // At the back of the front row, one short step can fill a vacancy.
      // Keep the longer lateral options when clearing the arriving side.
      if (landing && distanceHere < 1) return;
      steps = landing && distanceHere < FRONT_ROW_DEPTH ? FRONT_STEPS : GAP_STEPS;
      maxDepartureDistance = distanceHere + (landing ? -0.6 : 0.6);
    }
    const sidewalk = this.nav.urban!.sidewalks;
    const crowdLimit = closingGap ? here + 2 : here - Math.max(3, here * 0.25);
    let best = this.stageAtCurb ? Infinity : crowdLimit, choice: Point2 | undefined;
    for (const distance of steps) for (let k = 0; k < directions.length; k += 2) {
      const dir = directions[(id * 7 + k) % directions.length];
      const px = x + distance * dir.x, pz = z + distance * dir.z;
      if (Math.hypot(px - wait.origin.x, pz - wait.origin.z) > MAX_SHIFT) continue;
      const cell = this.grid.cellAt(px, pz);
      const load = this.neighbors(id, px, pz, umbrella, closingGap) + 2 * this.reservations[cell] + 0.35 * distance;
      if (load >= crowdLimit || load >= best) continue;
      const curb = this.crossings.nearestLanding(wait.route, px, pz);
      const extra = Math.max(0, Math.hypot(curb.x - px, curb.z - pz) - wait.curbDistance);
      if (extra > 5) continue;
      const entrance = this.stageAtCurb ? this.crossings.waitingLanding(wait.route, px, pz, curb) : curb;
      if (!entrance) continue;
      // With several uncrowded places available, fill the width of the departure
      // curb before walking further back into the sidewalk.
      const gap = Math.hypot(px - entrance.x, pz - entrance.z);
      if (gap > maxDepartureDistance) continue;
      const score = load + (this.stageAtCurb ? 1.6 * gap : 0.5 * extra);
      if (score >= best || !sidewalk.lineInside(x, z, px, pz, radius)
        || !sidewalk.lineInside(px, pz, entrance.x, entrance.z, radius)) continue;
      choice = { x: px, z: pz }; best = score;
    }
    return choice;
  }

  /** Omit umbrella width to count people only. Pass zero for a dry vacancy check. */
  private neighbors(id: number, x: number, z: number, umbrella?: number, sweep = false): number {
    const a = this.agents, s = a.current, g = this.grid;
    const dx = sweep ? s.x[id] - x : 0, dz = sweep ? s.z[id] - z : 0;
    const first = g.cellAt(x + Math.min(0, dx) - RADIUS, z + Math.min(0, dz) - RADIUS);
    const last = g.cellAt(x + Math.max(0, dx) + RADIUS, z + Math.max(0, dz) + RADIUS);
    let count = 0;
    for (let row = Math.floor(first / g.columns); row <= Math.floor(last / g.columns); row++) {
      for (let col = first % g.columns; col <= last % g.columns; col++) {
        const cell = row * g.columns + col;
        for (let k = g.offsets[cell]; k < g.offsets[cell + 1]; k++) {
          const j = g.indices[k];
          if (j === id || a.opacity[j] < 0.05) continue;
          const rx = s.x[j] - x, rz = s.z[j] - z;
          const r2 = rx * rx + rz * rz;
          if (umbrella !== undefined) {
            const width = Math.max(a.radius[id] + a.radius[j], umbrella) + 0.05;
            if (r2 < width * width) return Infinity;
            // Short steps may close a gap, but must not cut through a row.
            if (sweep) {
              const t = (rx * dx + rz * dz) / (dx * dx + dz * dz);
              if (t > 0 && t < 1 && (rx - t * dx) ** 2 + (rz - t * dz) ** 2 < width * width) return Infinity;
            }
          }
          if (r2 <= RADIUS * RADIUS) count++;
        }
      }
    }
    return count;
  }
}
