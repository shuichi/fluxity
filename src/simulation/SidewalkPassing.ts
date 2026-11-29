import type { AgentData } from './AgentData';
import type { Direction, Navigation } from './Navigation';
import type { SpatialGrid } from './SpatialGrid';

const LOOKAHEAD = 3.5;
const SHORT_STEP = 1.6;
const NEARBY = 5;
const REVIEW_STEPS = 15;
const MAX_NEIGHBORS = 96;
const SAME_SIDE_BONUS = 0.08;
const paths = [0, 25, -25, 50, -50, 77, -77].map(degrees => ({
  forward: Math.cos(degrees * Math.PI / 180),
  side: Math.sin(degrees * Math.PI / 180),
}));

/** Seven local directions around the current route to the walker's assigned destination. */
export class SidewalkPassing {
  private readonly aimX: Float32Array;
  private readonly aimZ: Float32Array;
  private readonly congestion = new Float64Array(paths.length);
  private readonly shortCongestion = new Float64Array(paths.length);

  constructor(private readonly navigation: Navigation, private readonly grid: SpatialGrid, private readonly agents: AgentData) {
    this.aimX = new Float32Array(agents.count).fill(NaN);
    this.aimZ = new Float32Array(agents.count);
  }

  reset(id: number): void { this.aimX[id] = NaN; }

  guide(id: number, step: number, route: Direction): void {
    const a = this.agents, x = a.current.x[id], z = a.current.z[id], radius = a.radius[id] + 0.015;
    if ((step + id) % REVIEW_STEPS === 0) {
      const previousSide = Number.isFinite(this.aimX[id])
        ? Math.sign((this.aimX[id] - x) * route.z - (this.aimZ[id] - z) * route.x) : 0;
      this.reset(id);
      if (a.portalStage[id] || Math.hypot(route.x, route.z) < 0.8
        || Math.hypot(a.targetX[id] - x, a.targetZ[id] - z) < 3
        || !this.navigation.urban!.isSidewalk(x, z, radius)) return;
      if (this.mapCongestion(id, x, z, route)) this.choosePath(id, x, z, route, radius, previousSide);
    }
    if (!Number.isFinite(this.aimX[id])) return;
    const dx = this.aimX[id] - x, dz = this.aimZ[id] - z, length = Math.hypot(dx, dz);
    if (length < 0.15 || length > LOOKAHEAD + 0.6 || dx * route.x + dz * route.z < 0
      || !this.navigation.urban!.isSidewalk(x, z, radius)) {
      this.reset(id);
      return;
    }
    route.x = dx / length; route.z = dz / length;
  }

  private mapCongestion(id: number, x: number, z: number, route: Direction): boolean {
    const g = this.grid, s = this.agents.current;
    const first = g.cellAt(x - NEARBY, z - NEARBY), last = g.cellAt(x + NEARBY, z + NEARBY);
    const halfPace = Math.max(0.1, this.agents.preferredSpeed[id] * 0.5);
    this.congestion.fill(0);
    this.shortCongestion.fill(0);
    let examined = 0;
    for (let row = Math.floor(first / g.columns); row <= Math.floor(last / g.columns); row++) {
      for (let col = first % g.columns; col <= last % g.columns; col++) {
        const cell = row * g.columns + col;
        for (let n = g.offsets[cell]; n < g.offsets[cell + 1]; n++) {
          const j = g.indices[n];
          if (j === id) continue;
          if (++examined > MAX_NEIGHBORS) return false;
          const dx = s.x[j] - x, dz = s.z[j] - z, ahead = dx * route.x + dz * route.z;
          if (dx * dx + dz * dz > NEARBY ** 2 || ahead < -0.6) continue;
          // A moving lane can be followed. Slower and opposing streams obstruct the route.
          const flow = s.vx[j] * route.x + s.vz[j] * route.z;
          const weight = Math.max(0, Math.min(2, 1 - flow / halfPace));
          if (weight === 0 || this.agents.opacity[j] < 0.05
            || !this.navigation.lineOfSight(x, z, s.x[j], s.z[j], 0)) continue;
          const px = dx + s.vx[j] * 0.4, pz = dz + s.vz[j] * 0.4;
          for (let k = 0; k < paths.length; k++) {
            const path = paths[k], ux = route.x * path.forward + route.z * path.side, uz = route.z * path.forward - route.x * path.side;
            const along = px * ux + pz * uz, side = Math.abs(px * uz - pz * ux);
            if (along < 0 || along > LOOKAHEAD || side >= 0.95) continue;
            const load = weight * (1 - along / (LOOKAHEAD + 1)) * (1 - side / 0.95);
            this.congestion[k] += load;
            if (along <= SHORT_STEP) this.shortCongestion[k] += load;
          }
        }
      }
    }
    return this.congestion[0] > 0;
  }

  private choosePath(id: number, x: number, z: number, route: Direction, radius: number, previousSide: number): void {
    const sidewalk = this.navigation.urban!.sidewalks;
    let best = -Infinity;
    for (let k = 0; k < paths.length; k++) {
      const path = paths[k], ux = route.x * path.forward + route.z * path.side, uz = route.z * path.forward - route.x * path.side;
      let distance = LOOKAHEAD;
      if (!sidewalk.lineInside(x, z, x + ux * distance, z + uz * distance, radius)) {
        distance = SHORT_STEP;
        if (!sidewalk.lineInside(x, z, x + ux * distance, z + uz * distance, radius)) continue;
      }
      // Project the walkable segment onto the planned route, including any forecourt detour.
      const interest = distance * path.forward / LOOKAHEAD;
      const congestion = distance === SHORT_STEP ? this.shortCongestion[k] : this.congestion[k];
      // Start close decisions on a common passing side. Prefer holding a side once chosen.
      const preference = (path.side < 0 ? -0.12 : 0) + (Math.sign(path.side) === previousSide ? SAME_SIDE_BONUS : 0);
      const score = interest - 1.2 * congestion + preference;
      if (score <= best) continue;
      best = score;
      // Straight ahead follows the live route between reviews. A sidestep holds its waypoint.
      this.aimX[id] = k === 0 ? NaN : x + ux * distance;
      this.aimZ[id] = z + uz * distance;
    }
  }
}
