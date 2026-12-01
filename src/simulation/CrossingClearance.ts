import type { Point2 } from '../types';
import type { Direction, Navigation } from './Navigation';
import type { SpatialGrid } from './SpatialGrid';
import type { VehicleTraffic } from './VehicleTraffic';
import { CrossingExits } from './CrossingExits';

const PROGRESS_INTERVAL = 2;
const NEAREST_CURB = 1, RUN_TO_EXIT = 2, GREEN_RETURN = 3;

/** A temporary destination for one crossing. The person's underlying trip is kept intact. */
export class CrossingClearance {
  readonly clearing: Uint8Array;
  /** Keep access to the selected road surface until the whole body reaches a sidewalk. */
  readonly roadAccess: Uint8Array;
  readonly blocked: Uint8Array;
  readonly landingX: Float32Array;
  readonly landingZ: Float32Array;
  readonly waypointX: Float32Array;
  readonly waypointZ: Float32Array;
  private readonly reviewIn: Float32Array;
  private readonly previousDistance: Float32Array;
  private readonly fromMargin: Uint8Array;
  private readonly slowReviews: Uint8Array;
  private readonly rejectedSteps: Uint8Array;
  private readonly usingBypass: Uint8Array;
  private readonly exits: CrossingExits;
  private currentWalker = 0;
  private readonly candidate = { x: 0, z: 0 };
  private readonly approach = { x: 0, z: 0 };
  private readonly inland = { x: 0, z: 0 };

  constructor(private readonly navigation: Navigation, grid: SpatialGrid, count: number,
    vehicles?: VehicleTraffic, private readonly onWaypointChange?: (id: number, leg?: Float32Array) => void,
    private readonly allowRoadBypasses = false) {
    this.exits = new CrossingExits(navigation, grid, vehicles &&
      ((x, z, tx, tz) => vehicles.blocksWalker(this.currentWalker, x, z, tx, tz)));
    this.clearing = new Uint8Array(count);
    this.roadAccess = new Uint8Array(count);
    this.blocked = new Uint8Array(count);
    this.landingX = new Float32Array(count).fill(NaN);
    this.landingZ = new Float32Array(count).fill(NaN);
    this.waypointX = new Float32Array(count).fill(NaN);
    this.waypointZ = new Float32Array(count).fill(NaN);
    this.fromMargin = new Uint8Array(count);
    this.reviewIn = new Float32Array(count);
    this.previousDistance = new Float32Array(count);
    this.slowReviews = new Uint8Array(count);
    this.rejectedSteps = new Uint8Array(count);
    this.usingBypass = new Uint8Array(count);
  }

  reset(id: number): void {
    if (this.clearing[id]) this.onWaypointChange?.(id);
    this.clearing[id] = this.roadAccess[id] = 0;
    this.blocked[id] = this.fromMargin[id] = 0;
    this.slowReviews[id] = this.rejectedSteps[id] = this.usingBypass[id] = 0;
    this.landingX[id] = this.landingZ[id] = NaN;
    this.waypointX[id] = this.waypointZ[id] = NaN;
  }

  returningOnGreen(id: number): boolean { return this.clearing[id] === GREEN_RETURN; }

  runningToExit(id: number): boolean { return this.clearing[id] === RUN_TO_EXIT; }

  /** Call at far-bank arrival, before observeStep releases this pedestrian's temporary route. */
  bypassLanding(id: number): Point2 | undefined {
    if (!this.usingBypass[id] || !this.runningToExit(id)) return undefined;
    this.inland.x = this.landingX[id]; this.inland.z = this.landingZ[id];
    return this.inland;
  }

  observeStep(id: number, landed: boolean, vehicleRejected = false): void {
    if (!this.clearing[id]) return;
    if (landed) this.reset(id);
    else if (vehicleRejected && this.rejectedSteps[id] < 255) this.rejectedSteps[id]++;
  }

  /** Choose a side when the crossing first closes, then review progress toward it. */
  guide(id: number, x: number, z: number, radius: number, dt: number, pace: number, direction: Direction,
    roadRoute?: boolean, intendedLanding?: Point2, greenReturn = false): number {
    this.currentWalker = id;
    if (!this.clearing[id]) {
      this.clearing[id] = greenReturn ? GREEN_RETURN : intendedLanding ? RUN_TO_EXIT : NEAREST_CURB;
      this.roadAccess[id] = Number(roadRoute || !!this.navigation.urban?.needsDetourClearance(x, z, radius));
      this.reviewIn[id] = 0;
      if (intendedLanding) {
        this.landingX[id] = intendedLanding.x; this.landingZ[id] = intendedLanding.z;
      }
    }
    const roadAccess = !!this.roadAccess[id];
    let dx = this.waypointX[id] - x, dz = this.waypointZ[id] - z;
    let distance = Math.hypot(dx, dz);
    const atBend = distance < 0.6 && (this.waypointX[id] !== this.landingX[id] || this.waypointZ[id] !== this.landingZ[id]);
    // A line chosen from outside the markings may use the passing margin.
    // Once back inside, continue to the same bank along an ordinary crossing leg.
    const rejoined = !this.usingBypass[id] && this.fromMargin[id] && this.navigation.urban!.isWalkable(x, z, radius);
    // Local avoidance or a newly arrived vehicle can invalidate a bend before
    // the next progress review. Replan from the actual position immediately.
    const obstructed = roadAccess && Number.isFinite(distance)
      && !this.exits.visible(x, z, this.waypointX[id], this.waypointZ[id], radius, true);
    this.reviewIn[id] -= dt;
    if (this.reviewIn[id] <= 0 || atBend || rejoined || obstructed) {
      const previousX = this.waypointX[id], previousZ = this.waypointZ[id];
      const hasLanding = Number.isFinite(this.landingX[id]);
      const advance = (this.previousDistance[id] - distance) / PROGRESS_INTERVAL;
      const stalled = hasLanding && !intendedLanding && !atBend && !rejoined && !obstructed && pace > 0 && (!Number.isFinite(distance)
        || advance < Math.min(0.2, pace * 0.25));
      this.blocked[id] = Number(stalled);
      this.slowReviews[id] = stalled ? Math.min(2, this.slowReviews[id] + 1) : 0;
      const bypass = this.allowRoadBypasses && this.clearing[id] !== GREEN_RETURN && stalled
        && (this.rejectedSteps[id] >= 3 || this.slowReviews[id] >= 2)
        && this.exits.bypass(x, z, radius, this.landingX[id], this.landingZ[id], pace,
          Number.isFinite(advance) ? Math.max(0, advance) : 0, this.candidate, this.approach, previousX, previousZ);
      const retryLanding = stalled && (!this.usingBypass[id] || this.slowReviews[id] >= 2);
      this.rejectedSteps[id] = 0;
      if (bypass) {
        this.roadAccess[id] = this.usingBypass[id] = 1;
        this.slowReviews[id] = 0;
        this.landingX[id] = this.candidate.x; this.landingZ[id] = this.candidate.z;
        this.waypointX[id] = this.approach.x; this.waypointZ[id] = this.approach.z;
      } else if ((!hasLanding && this.exits.choose(x, z, radius, this.candidate, this.approach, undefined, roadAccess))
        || (retryLanding && this.exits.reselect(x, z, radius, this.landingX[id], this.landingZ[id], this.candidate, roadAccess))) {
        this.usingBypass[id] = 0;
        this.landingX[id] = this.candidate.x;
        this.landingZ[id] = this.candidate.z;
        this.waypointX[id] = hasLanding ? this.candidate.x : this.approach.x;
        this.waypointZ[id] = hasLanding ? this.candidate.z : this.approach.z;
      } else if (!hasLanding || intendedLanding || atBend || retryLanding || rejoined || obstructed || !Number.isFinite(distance)) {
        let found = hasLanding && this.exits.recoverLanding(x, z, radius, this.landingX[id], this.landingZ[id],
          this.candidate, this.approach, roadAccess);
        // A queue of cars can sever the stripe. Both walking models can finish
        // an ongoing crossing over the mapped road when no painted route reaches a curb.
        if (!found && !roadAccess && this.navigation.urban && this.navigation.scenario.scramble?.detourSurface?.length) {
          found = hasLanding
            ? this.exits.recoverLanding(x, z, radius, this.landingX[id], this.landingZ[id], this.candidate, this.approach, true)
            : this.exits.choose(x, z, radius, this.candidate, this.approach, undefined, true);
          if (found) this.roadAccess[id] = 1;
        }
        if (found) {
          if (this.candidate.x !== this.landingX[id] || this.candidate.z !== this.landingZ[id]) this.usingBypass[id] = 0;
          this.landingX[id] = this.candidate.x;
          this.landingZ[id] = this.candidate.z;
        }
        this.waypointX[id] = found ? this.approach.x : NaN;
        this.waypointZ[id] = found ? this.approach.z : NaN;
      }
      dx = this.waypointX[id] - x;
      dz = this.waypointZ[id] - z;
      if (Number.isFinite(dx + dz) && (this.waypointX[id] !== previousX || this.waypointZ[id] !== previousZ)) {
        // Show only the next checked leg. Connecting directly to the final curb
        // would draw a path through the island when the walker must go around it.
        this.onWaypointChange?.(id, new Float32Array([x, z, this.waypointX[id], this.waypointZ[id]]));
      } else if (!Number.isFinite(dx + dz)) {
        // A temporarily closed passage has no traversable leg. Mark the waiting
        // position while keeping the landing and retrying the route.
        this.onWaypointChange?.(id, new Float32Array([x, z, x, z]));
      }
      distance = Math.hypot(dx, dz);
      this.fromMargin[id] = Number(!!this.navigation.urban && !this.navigation.urban.isWalkable(x, z, radius));
      this.previousDistance[id] = distance;
      this.reviewIn[id] = PROGRESS_INTERVAL;
    }
    if (distance > 0) { direction.x = dx / distance; direction.z = dz / distance; }
    else { direction.x = 0; direction.z = 0; }
    // Preserve the walking-speed setting and acceleration limits for both paces.
    if (this.clearing[id] === GREEN_RETURN) return 1;
    if (this.clearing[id] === RUN_TO_EXIT && pace > 0) return Math.max(1, Math.min(2.1, 3.2 / pace));
    return pace > 0 ? Math.max(1, Math.min(1.25, 2.8 / pace)) : 1;
  }
}
