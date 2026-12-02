import type { CrossingCoordination } from '../types';
import type { AgentData } from './AgentData';
import type { Direction, Navigation } from './Navigation';
import type { SpatialGrid } from './SpatialGrid';
import { CrossingTrails } from './CrossingTrails';
import type { VehicleTraffic } from './VehicleTraffic';

const LOOKAHEAD = 3;
const RANGE = 6;
const REVIEW_STEPS = 12;
const OFFSETS = [0, 0.85, -0.85, 1.5, -1.5];

/** Intent visible to other walkers on the next step, including a short-lived passage waypoint. */
class PassageState {
  readonly route: Int16Array;
  readonly road: Uint8Array;
  readonly dirX: Float32Array;
  readonly dirZ: Float32Array;
  readonly aimX: Float32Array;
  readonly aimZ: Float32Array;

  constructor(count: number) {
    this.route = new Int16Array(count); this.road = new Uint8Array(count);
    this.dirX = new Float32Array(count); this.dirZ = new Float32Array(count);
    this.aimX = new Float32Array(count).fill(NaN); this.aimZ = new Float32Array(count);
  }
}

/** Choose a walkable passage relative to this leg of the zebra or road detour.
 * The signed marking represents travel intent even when the measured speed is zero. */
export class CrossingPassages {
  private read: PassageState;
  private write: PassageState;
  private readonly costs = new Float64Array(OFFSETS.length);
  private readonly axes;
  private trails?: CrossingTrails;
  /** Bearing for lateral speed on this step, before the follower turns towards a footprint. */
  crossingBearing?: Direction;
  private readonly detourBearing: Direction = { x: 0, z: 0 };

  constructor(private readonly nav: Navigation, private readonly grid: SpatialGrid, private readonly agents: AgentData,
    private readonly vehicles?: VehicleTraffic) {
    this.read = new PassageState(agents.count); this.write = new PassageState(agents.count);
    this.axes = nav.scenario.scramble!.crosswalks.map(mark => {
      const dx = mark.to.x - mark.from.x, dz = mark.to.z - mark.from.z, length = Math.hypot(dx, dz);
      return { x: dx / length, z: dz / length, from: mark.from, length, half: mark.width / 2 };
    });
  }

  /** A whole step near the edge can move a body into or out of the painted strip. */
  touchesRoadMarking(x: number, z: number, radius: number): boolean {
    for (const axis of this.axes) {
      const dx = x - axis.from.x, dz = z - axis.from.z, along = dx * axis.x + dz * axis.z;
      const end = Math.max(0, -along, along - axis.length);
      const side = Math.max(0, Math.abs(dx * axis.z - dz * axis.x) - axis.half);
      if (end * end + side * side <= radius * radius) return this.nav.urban!.occupiesCrossing(x, z, radius);
    }
    return false;
  }

  beginStep(step: number, mode: CrossingCoordination): void {
    const last = this.write; this.write = this.read; this.read = last;
    // Only people actually guided on this green may publish to the next step.
    this.write.route.fill(0);
    if (mode === 'trail') {
      this.trails ??= new CrossingTrails(this.axes, this.nav, this.grid, this.agents, this.vehicles);
      this.trails.record(step, last.route, last.dirX, last.dirZ);
    }
  }

  reset(id: number): void { this.write.route[id] = 0; this.trails?.reset(id); }

  clear(): void { this.write.route.fill(0); this.trails = undefined; }

  guide(id: number, step: number, route: number, dir: Direction, road: boolean, mode: CrossingCoordination): number | undefined {
    const s = this.agents.current, x = s.x[id], z = s.z[id], radius = this.agents.radius[id] + 0.015;
    const urban = this.nav.urban!;
    this.crossingBearing = undefined;
    if (mode === 'individual' || !route || !urban.occupiesCrossing(x, z, radius)) return;
    let marking = 0;
    if (mode === 'trail') {
      marking = this.trails!.markingAt(x, z, radius, dir.x, dir.z);
      if (!marking) return;
    } else if (urban.isSidewalk(x + LOOKAHEAD * dir.x, z + LOOKAHEAD * dir.z)) return;

    const prior = this.read, next = this.write;
    next.route[id] = route; next.road[id] = Number(road); next.dirX[id] = dir.x; next.dirZ[id] = dir.z;
    if (marking) {
      if (road) {
        this.detourBearing.x = dir.x; this.detourBearing.z = dir.z;
        this.crossingBearing = this.detourBearing;
      } else this.crossingBearing = this.axes[Math.abs(marking) - 1];
      next.aimX[id] = NaN;
      return this.trails!.guide(id, step, marking, dir, road);
    }
    // A new route leg, e.g. a sharp turn into a merge, supersedes the old waypoint.
    const continuous = prior.route[id] === route && prior.road[id] === next.road[id]
      && prior.dirX[id] * dir.x + prior.dirZ[id] * dir.z > 0.9;
    next.aimX[id] = continuous ? prior.aimX[id] : NaN;
    next.aimZ[id] = prior.aimZ[id];
    if ((step + id) % REVIEW_STEPS === 0) this.choose(id, x, z, radius, route, dir, road, mode === 'follow');
    if (!Number.isFinite(next.aimX[id])) return;
    const dx = next.aimX[id] - x, dz = next.aimZ[id] - z, length = Math.hypot(dx, dz);
    if (length < 0.5 || dx * dir.x + dz * dir.z < length * 0.72) {
      next.aimX[id] = NaN;
      return;
    }
    dir.x = dx / length; dir.z = dz / length;
  }

  private choose(id: number, x: number, z: number, radius: number, route: number, dir: Direction, road: boolean, follow: boolean): void {
    const s = this.agents.current, prior = this.read, next = this.write, grid = this.grid;
    const previousSide = Number.isFinite(next.aimX[id])
      ? Math.sign((next.aimX[id] - x) * dir.z - (next.aimZ[id] - z) * dir.x) : 0;
    const first = grid.cellAt(x - RANGE, z - RANGE), last = grid.cellAt(x + RANGE, z + RANGE);
    this.costs.fill(0);
    let oncoming = false, leader = -1, leaderCost = Infinity;
    const speed = Math.max(0.4, this.agents.preferredSpeed[id]);
    for (let row = Math.floor(first / grid.columns); row <= Math.floor(last / grid.columns); row++) {
      for (let col = first % grid.columns; col <= last % grid.columns; col++) {
        const cell = row * grid.columns + col;
        for (let n = grid.offsets[cell]; n < grid.offsets[cell + 1]; n++) {
          const j = grid.indices[n], dx = s.x[j] - x, dz = s.z[j] - z;
          const ahead = dx * dir.x + dz * dir.z, across = dx * dir.z - dz * dir.x;
          if (ahead <= 0 || ahead > RANGE || Math.abs(across) > 3 || this.agents.portalStage[j]) continue;
          const same = prior.route[j] === route, opposed = prior.route[j] === -route;
          const forward = s.vx[j] * dir.x + s.vz[j] * dir.z;
          const sideways = s.vx[j] * dir.z - s.vz[j] * dir.x;
          if (follow && same && ahead >= 1 && ahead <= 4 && Math.abs(across) < 1.4 && forward > 0.35
            && prior.dirX[j] * dir.x + prior.dirZ[j] * dir.z > 0.82) {
            const cost = Math.abs(ahead - LOOKAHEAD) + 1.6 * Math.abs(across);
            if (cost < leaderCost) { leader = j; leaderCost = cost; }
          }
          // At head-on walking speed, two people meet roughly halfway between here and the oncoming front.
          const meetTime = Math.min(2, ahead / Math.max(0.15, speed - forward));
          const meetAhead = ahead + meetTime * forward;
          if (meetAhead < 0 || meetAhead > LOOKAHEAD + 0.9) continue;
          const predictedSide = across + Math.max(-0.7, Math.min(0.7, meetTime * sideways));
          const clearance = radius + this.agents.radius[j] + (opposed ? 0.42 : 0.2);
          if (opposed && Math.abs(predictedSide) < clearance + 0.35) oncoming = true;
          const portion = Math.min(1, meetAhead / LOOKAHEAD);
          const weight = (opposed ? 1.8 : 0.9) * (1 - 0.45 * portion);
          for (let k = 0; k < OFFSETS.length; k++) {
            const gap = Math.abs(predictedSide - portion * OFFSETS[k]);
            this.costs[k] += weight * Math.max(0, 1 - gap / clearance);
          }
        }
      }
    }

    // Follow the space the person ahead is passing through. Once the follower
    // reaches that spot, the new route points forward even if the leader turned sideways earlier.
    const shared = leader >= 0 && Number.isFinite(prior.aimX[leader]);
    if (!oncoming && !shared) return;
    let leaderOffset = 0;
    if (leader >= 0) {
      const dx = s.x[leader] - x, dz = s.z[leader] - z;
      leaderOffset = dx * dir.z - dz * dir.x;
      if (shared) {
        const tx = prior.aimX[leader] - s.x[leader], tz = prior.aimZ[leader] - s.z[leader];
        const leg = tx * dir.x + tz * dir.z;
        if (leg > 0.3) {
          const remaining = LOOKAHEAD - (dx * dir.x + dz * dir.z);
          leaderOffset += Math.max(0, Math.min(1, remaining / leg)) * (tx * dir.z - tz * dir.x);
        }
      }
    }

    const axis = this.axes[Math.abs(route) - 1];
    let best = Infinity;
    next.aimX[id] = NaN;
    for (let k = 0; k < OFFSETS.length; k++) {
      const offset = OFFSETS[k], side = Math.sign(offset);
      const followCost = leader >= 0 ? 0.48 * Math.min(2, Math.abs(offset - leaderOffset)) : 0;
      const cost = this.costs[k] + 0.15 * Math.abs(offset) + followCost
        + (side < 0 ? 0.10 : 0) + (previousSide && side !== previousSide ? 0.18 : 0);
      if (cost >= best) continue;
      if (offset === 0) { best = cost; continue; }
      const tx = x + LOOKAHEAD * dir.x + offset * dir.z, tz = z + LOOKAHEAD * dir.z - offset * dir.x;
      if ((!road && Math.abs((tx - axis.from.x) * axis.z - (tz - axis.from.z) * axis.x) + radius > axis.half)
        || this.nav.urban!.isSidewalk(tx, tz) || !this.nav.lineOfSight(x, z, tx, tz, radius, true, road)
        || this.vehicles?.blocksWalker(id, x, z, tx, tz)) continue;
      best = cost; next.aimX[id] = tx; next.aimZ[id] = tz;
    }
  }
}
