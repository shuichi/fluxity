import { Random } from '../math/random';
import type { Point2 } from '../types';
import type { AgentData } from './AgentData';
import type { Direction, Navigation } from './Navigation';
import type { SpatialGrid } from './SpatialGrid';
import type { VehicleTraffic } from './VehicleTraffic';

const SAMPLE_STEPS = 5;
const SAMPLES = 18; // Last three seconds of accepted positions at 30 Hz.
const RANGE = 3;
const STRIDE = 0.6;
const MIN_ALIGNMENT = 0.65;

export interface MarkingAxis {
  from: Point2;
  x: number;
  z: number;
  length: number;
  half: number;
}

/** A short polyline for each person, built from the common, accepted motion buffer. */
export class CrossingTrails {
  leader: Int32Array;
  private previousLeader: Int32Array;
  private readonly marking: Int16Array;
  private readonly count: Uint8Array;
  private readonly lastProgress: Int32Array;
  private readonly x: Float32Array;
  private readonly z: Float32Array;
  private readonly distance: Float64Array;
  private dirX!: Float32Array;
  private dirZ!: Float32Array;
  private slot = 0;
  private readonly target = { x: 0, z: 0 };

  constructor(private readonly axes: MarkingAxis[], private readonly nav: Navigation, private readonly grid: SpatialGrid,
    private readonly agents: AgentData, private readonly seed: number, private readonly vehicles?: VehicleTraffic) {
    const n = agents.count;
    this.leader = new Int32Array(n).fill(-1); this.previousLeader = this.leader.slice();
    this.marking = new Int16Array(n); this.count = new Uint8Array(n); this.lastProgress = new Int32Array(n);
    this.x = new Float32Array(n * SAMPLES); this.z = new Float32Array(n * SAMPLES);
    this.distance = new Float64Array(n * SAMPLES);
  }

  reset(id: number): void {
    this.marking[id] = 0; this.count[id] = 0; this.leader[id] = -1; this.previousLeader[id] = -1;
  }

  /** Signed physical marking under the whole body, including a detour through another assigned crossing. */
  markingAt(x: number, z: number, radius: number, dirX: number, dirZ: number): number {
    for (let m = 0; m < this.axes.length; m++) {
      const a = this.axes[m], dx = x - a.from.x, dz = z - a.from.z, along = dx * a.x + dz * a.z;
      const alignment = dirX * a.x + dirZ * a.z;
      if (Math.abs(alignment) >= 0.55 && along >= radius && along <= a.length - radius
        && Math.abs(dx * a.z - dz * a.x) + radius <= a.half) return Math.sign(alignment) * (m + 1);
    }
    return 0;
  }

  private touching(id: number): boolean {
    const s = this.agents.current, grid = this.grid, cell = grid.cells[id];
    const row = Math.floor(cell / grid.columns), col = cell % grid.columns;
    for (let r = Math.max(0, row - 1); r <= Math.min(grid.rows - 1, row + 1); r++) {
      for (let c = Math.max(0, col - 1); c <= Math.min(grid.columns - 1, col + 1); c++) {
        const k = r * grid.columns + c;
        for (let i = grid.offsets[k]; i < grid.offsets[k + 1]; i++) {
          const j = grid.indices[i];
          if (j === id || this.agents.portalStage[j]) continue;
          const dx = s.x[id] - s.x[j], dz = s.z[id] - s.z[j], radius = this.agents.radius[id] + this.agents.radius[j];
          if (dx * dx + dz * dz < radius * radius) return true;
        }
      }
    }
    return false;
  }

  record(step: number, route: Int16Array, dirX: Float32Array, dirZ: Float32Array): void {
    this.dirX = dirX; this.dirZ = dirZ;
    const old = this.previousLeader; this.previousLeader = this.leader; this.leader = old; this.leader.fill(-1);
    const s = this.agents.current, sample = step % SAMPLE_STEPS === 0;
    const previous = this.slot;
    if (sample) this.slot = (this.slot + 1) % SAMPLES;
    for (let id = 0; id < this.agents.count; id++) {
      const mark = route[id] && this.markingAt(s.x[id], s.z[id], this.agents.radius[id] + 0.015, dirX[id], dirZ[id]);
      if (mark !== this.marking[id]) this.count[id] = 0;
      this.marking[id] = mark;
      if (!mark) continue;
      const forward = s.vx[id] * dirX[id] + s.vz[id] * dirZ[id];
      if (forward > 0.2) this.lastProgress[id] = step;
      if (forward < -0.05 || step - this.lastProgress[id] > 12 || this.touching(id)) {
        this.count[id] = 0;
        continue;
      }
      if (!sample) continue;
      const base = id * SAMPLES, last = base + previous, dest = base + this.slot;
      this.x[dest] = s.x[id]; this.z[dest] = s.z[id];
      this.distance[dest] = this.count[id] ? this.distance[last] + Math.hypot(s.x[id] - this.x[last], s.z[id] - this.z[last]) : 0;
      this.count[id] = Math.min(SAMPLES, this.count[id] + 1);
    }
  }

  /** Join the nearest segment and advance a stride along its polyline, stopping short of the leader. */
  private targetOnTrail(id: number, j: number, dir: Direction, minAlignment = MIN_ALIGNMENT): number {
    const s = this.agents.current, dx = s.x[j] - s.x[id], dz = s.z[j] - s.z[id];
    const mark = this.marking[id], axis = this.axes[Math.abs(mark) - 1];
    const ahead = dx * dir.x + dz * dir.z;
    // A strict ordering along the physical crossing also rules out cycles of followers.
    if (Math.sign(mark) * (dx * axis.x + dz * axis.z) <= 0.2
      || this.dirX[j] * dir.x + this.dirZ[j] * dir.z < 0.75 || ahead < 0.25 || ahead > RANGE || Math.abs(dx * dir.z - dz * dir.x) > 1.3
      || this.marking[id] !== this.marking[j] || this.count[j] < 2) return Infinity;
    const base = j * SAMPLES, first = (this.slot + SAMPLES + 1 - this.count[j]) % SAMPLES;
    let nearest = Infinity, at = 0, nearestSegment = first;
    for (let slot = first; slot !== this.slot; slot = (slot + 1) % SAMPLES) {
      const p = base + slot, q = base + (slot + 1) % SAMPLES;
      const tx = this.x[q] - this.x[p], tz = this.z[q] - this.z[p], len2 = tx * tx + tz * tz;
      if (len2 < 1e-5 || tx * dir.x + tz * dir.z < 0.55 * Math.sqrt(len2)) continue;
      const px = s.x[id] - this.x[p], pz = s.z[id] - this.z[p];
      const t = Math.max(0, Math.min(1, (px * tx + pz * tz) / len2));
      const gap2 = (px - t * tx) ** 2 + (pz - t * tz) ** 2;
      if (gap2 < nearest) {
        nearest = gap2; at = this.distance[p] + t * (this.distance[q] - this.distance[p]); nearestSegment = slot;
      }
    }
    if (nearest > 0.65 ** 2) return Infinity;
    const gap = this.agents.radius[id] + this.agents.radius[j] + 0.14;
    const latest = base + this.slot;
    const head = this.distance[latest] + Math.hypot(s.x[j] - this.x[latest], s.z[j] - this.z[latest]);
    const aim = Math.min(at + STRIDE, head - gap, this.distance[latest]);
    if (aim <= at + 0.04) {
      // Keep the headway of an attached walker when their leader slows.
      if (this.previousLeader[id] !== j) return Infinity;
      this.target.x = s.x[id]; this.target.z = s.z[id];
      return nearest + 0.08 * ahead;
    }
    let slot = nearestSegment;
    while (slot !== this.slot) {
      const p = base + slot;
      slot = (slot + 1) % SAMPLES;
      const q = base + slot, length = this.distance[q] - this.distance[p];
      if (length <= 0 || this.distance[q] < aim) continue;
      const t = (aim - this.distance[p]) / length;
      this.target.x = this.x[p] + t * (this.x[q] - this.x[p]); this.target.z = this.z[p] + t * (this.z[q] - this.z[p]);
      const tx = this.target.x - s.x[id], tz = this.target.z - s.z[id], len = Math.hypot(tx, tz);
      if (len < 0.05 || tx * dir.x + tz * dir.z < len * minAlignment) return Infinity;
      return nearest + 0.08 * ahead;
    }
    return Infinity;
  }

  guide(id: number, step: number, marking: number, dir: Direction, road: boolean): number | undefined {
    const a = this.agents, s = a.current, x = s.x[id], z = s.z[id], radius = a.radius[id] + 0.015;
    if (marking !== this.marking[id]) return;
    let best = this.previousLeader[id];
    if (best < 0 || !Number.isFinite(this.targetOnTrail(id, best, dir))) {
      if ((step + id) % SAMPLE_STEPS !== 0) return;
      // Some walkers join only a nearly straight trail. Once attached they can follow its bends.
      const random = new Random(this.seed ^ 0x54524c53 ^ Math.imul(id + 1, 0x9e3779b1) ^ Math.imul(a.generation[id] + 1, 0x85ebca77));
      const joinAlignment = random.range(MIN_ALIGNMENT, 0.99);
      const grid = this.grid, first = grid.cellAt(x - RANGE, z - RANGE), last = grid.cellAt(x + RANGE, z + RANGE);
      let cost = Infinity;
      best = -1;
      for (let r = Math.floor(first / grid.columns); r <= Math.floor(last / grid.columns); r++) {
        for (let c = first % grid.columns; c <= last % grid.columns; c++) {
          const cell = r * grid.columns + c;
          for (let i = grid.offsets[cell]; i < grid.offsets[cell + 1]; i++) {
            const j = grid.indices[i], candidate = this.targetOnTrail(id, j, dir, joinAlignment);
            if (candidate < cost) { best = j; cost = candidate; }
          }
        }
      }
      if (best < 0) return;
      this.targetOnTrail(id, best, dir);
    }
    const tx = this.target.x, tz = this.target.z;
    if (this.markingAt(tx, tz, radius, dir.x, dir.z) !== this.marking[id]
      || !this.nav.lineOfSight(x, z, tx, tz, radius, true, road) || this.vehicles?.blocksWalker(id, x, z, tx, tz)) return;
    const dx = tx - x, dz = tz - z, length = Math.hypot(dx, dz);
    const gap = Math.hypot(s.x[best] - x, s.z[best] - z) - radius - a.radius[best] - 0.14;
    const leaderSpeed = Math.max(0, s.vx[best] * dir.x + s.vz[best] * dir.z);
    this.leader[id] = best;
    if (length > 0) { dir.x = dx / length; dir.z = dz / length; }
    return Math.max(0, leaderSpeed + gap / 0.7);
  }
}
