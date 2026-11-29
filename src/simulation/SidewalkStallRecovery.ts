import { Random } from '../math/random';
import type { Point2 } from '../types';
import type { AgentData } from './AgentData';
import type { Navigation } from './Navigation';
import type { SpatialGrid } from './SpatialGrid';

const OBSERVATIONS = 31; // Both ends of a 30-second interval sampled every second.
const MAX_SPAN = 2;
const GROUP_RADIUS = 5;
const MIN_GROUP = 2;
const NO_PROGRESS_SECONDS = 6;

interface Refuge {
  centerX: number;
  centerZ: number;
  x: number;
  z: number;
  cell: number;
  bestDistance: number;
  lastProgress: number;
  everAssigned: boolean;
  via?: Point2[]; // Reverse order, with the next turn at the end.
}

/** Observe the same pedestrians over time, then give a stalled sidewalk group temporary walking directions. */
export class SidewalkStallRecovery {
  private readonly random: Random;
  private readonly historyX: Float32Array;
  private readonly historyZ: Float32Array;
  private readonly samples: Uint8Array;
  private readonly life: Uint32Array;
  private readonly refuges: (Refuge | undefined)[];
  private readonly stalled: Uint8Array;
  private readonly stalledByCell: Uint16Array;
  private readonly reservations: Uint16Array;
  readonly dispersalNeighborhood: Uint8Array;
  private readonly candidates: number[] = [];
  private readonly members: number[] = [];
  private nextReview = 0;
  private sample = 0;
  totalAssigned = 0;
  totalDetected = 0;
  onGroup?: (time: number, x: number, z: number, radius: number, ids: readonly number[]) => void;

  constructor(private readonly agents: AgentData, private readonly navigation: Navigation,
    private readonly grid: SpatialGrid, seed: number) {
    this.random = new Random(seed ^ 0x624a9d7f);
    this.historyX = new Float32Array(agents.count * OBSERVATIONS);
    this.historyZ = new Float32Array(this.historyX.length);
    this.samples = new Uint8Array(agents.count);
    this.life = new Uint32Array(agents.count);
    this.refuges = new Array(agents.count);
    this.stalled = new Uint8Array(agents.count);
    this.stalledByCell = new Uint16Array(grid.counts.length);
    this.reservations = new Uint16Array(grid.counts.length);
    this.dispersalNeighborhood = new Uint8Array(grid.counts.length);
  }

  cancel(id: number): void {
    this.samples[id] = 0;
    const order = this.refuges[id];
    if (order && order.cell >= 0) this.reservations[order.cell]--;
    this.refuges[id] = undefined;
  }

  isActive(id: number): boolean {
    const order = this.refuges[id];
    return !!order && order.cell >= 0 && this.life[id] === this.agents.generation[id] && !this.agents.portalStage[id];
  }

  /** After rebuilding the grid, include the cells immediately around walkers with a current refuge. */
  updateDispersalNeighborhood(): void {
    const g = this.grid, cells = this.dispersalNeighborhood;
    cells.fill(0);
    for (let id = 0; id < this.agents.count; id++) {
      if (!this.isActive(id)) continue;
      const cell = g.cells[id], row = Math.floor(cell / g.columns), column = cell % g.columns;
      const from = Math.max(0, column - 1), until = Math.min(g.columns, column + 2);
      for (let r = Math.max(0, row - 1); r <= Math.min(g.rows - 1, row + 1); r++) {
        cells.fill(1, r * g.columns + from, r * g.columns + until);
      }
    }
  }

  /** Keep the trip and its destination lane while overriding the desired heading only. */
  guide(id: number, direction: Point2): boolean {
    if (!this.isActive(id)) return false;
    const order = this.refuges[id]!, { x, z } = this.agents.current;
    let next = order.via?.at(-1) ?? order;
    if (next !== order && Math.hypot(next.x - x[id], next.z - z[id]) < 0.2) {
      const after = order.via!.at(-2) ?? order;
      if (this.navigation.urban!.sidewalks.lineInside(x[id], z[id], after.x, after.z, this.agents.radius[id] + 0.015)) {
        order.via!.pop(); next = after; order.bestDistance = Infinity;
      }
    }
    const dx = next.x - x[id], dz = next.z - z[id], distance = Math.hypot(dx, dz);
    if ((next === order && distance < 0.35) || (x[id] - order.centerX) ** 2 + (z[id] - order.centerZ) ** 2 > (GROUP_RADIUS + 1.5) ** 2) {
      this.cancel(id);
      return false;
    }
    if (distance === 0) { direction.x = direction.z = 0; return true; }
    direction.x = dx / distance; direction.z = dz / distance;
    return true;
  }

  update(time: number, eligible: (id: number) => boolean): void {
    if (time + 1e-6 < this.nextReview) return;
    this.nextReview = time + 1;
    const a = this.agents, s = a.current, offset = this.sample * a.count;
    this.candidates.length = 0;
    this.stalled.fill(0);
    this.stalledByCell.fill(0);
    for (let id = 0; id < a.count; id++) {
      if (a.generation[id] !== this.life[id]) {
        this.cancel(id); this.life[id] = a.generation[id];
      }
      if (a.portalStage[id] || a.preferredSpeed[id] <= 0 || !eligible(id)) {
        this.cancel(id); continue;
      }
      const order = this.refuges[id], x = s.x[id], z = s.z[id];
      if (order) {
        if (!this.navigation.urban!.isSidewalk(x, z, a.radius[id] + 0.015)) this.cancel(id);
        else this.reviewOrder(id, order, time);
        continue;
      }
      this.historyX[offset + id] = x; this.historyZ[offset + id] = z;
      if (this.samples[id] < OBSERVATIONS) this.samples[id]++;
      if (this.samples[id] < OBSERVATIONS || !this.confined(id, x, z)
        || !this.navigation.urban!.isSidewalk(x, z, a.radius[id] + 0.015)) continue;
      this.stalled[id] = 1;
      this.stalledByCell[this.grid.cells[id]]++;
      this.candidates.push(id);
    }
    this.sample = (this.sample + 1) % OBSERVATIONS;
    // Start near the middle of a concentration and consume each cohort only once per review.
    this.candidates.sort((a, b) => this.stalledByCell[this.grid.cells[b]] - this.stalledByCell[this.grid.cells[a]] || a - b);
    for (const id of this.candidates) if (this.stalled[id] === 1) this.formGroup(id, time);
  }

  private confined(id: number, x: number, z: number): boolean {
    let minX = x, maxX = x, minZ = z, maxZ = z;
    for (let offset = id; offset < this.historyX.length; offset += this.agents.count) {
      const px = this.historyX[offset], pz = this.historyZ[offset];
      minX = Math.min(minX, px); maxX = Math.max(maxX, px);
      minZ = Math.min(minZ, pz); maxZ = Math.max(maxZ, pz);
      if ((maxX - minX) ** 2 + (maxZ - minZ) ** 2 > MAX_SPAN ** 2) return false;
    }
    return true;
  }

  private formGroup(anchor: number, time: number): void {
    const g = this.grid, s = this.agents.current, cx = s.x[anchor], cz = s.z[anchor];
    const first = g.cellAt(cx - GROUP_RADIUS, cz - GROUP_RADIUS), last = g.cellAt(cx + GROUP_RADIUS, cz + GROUP_RADIUS);
    const members = this.members;
    members.length = 0;
    let hasAssignedNeighbor = false;
    for (let row = Math.floor(first / g.columns); row <= Math.floor(last / g.columns); row++) {
      for (let col = first % g.columns; col <= last % g.columns; col++) {
        const cell = row * g.columns + col;
        if (!this.stalledByCell[cell]) continue;
        for (let k = g.offsets[cell]; k < g.offsets[cell + 1]; k++) {
          const id = g.indices[k];
          if (!this.stalled[id] || (s.x[id] - cx) ** 2 + (s.z[id] - cz) ** 2 > GROUP_RADIUS ** 2
            || !this.navigation.urban!.sidewalks.lineInside(cx, cz, s.x[id], s.z[id])) continue;
          if (this.stalled[id] === 2) hasAssignedNeighbor = true;
          else members.push(id);
        }
      }
    }
    // A dense circle can consume someone's only stalled neighbor. Give that fringe walker a local
    // circle too, while keeping each individual's exit within reach and reporting each person once.
    if (members.length < MIN_GROUP && !hasAssignedNeighbor) return;
    for (const id of members) {
      this.stalled[id] = 2;
      const order: Refuge = { centerX: cx, centerZ: cz, x: 0, z: 0, cell: -1,
        lastProgress: time, bestDistance: Infinity, everAssigned: false };
      this.refuges[id] = order;
      this.chooseRefuge(id, order, time);
    }
    this.totalDetected += members.length;
    this.onGroup?.(time, cx, cz, GROUP_RADIUS, members);
  }

  private reviewOrder(id: number, order: Refuge, time: number): void {
    const { x, z } = this.agents.current;
    if ((x[id] - order.centerX) ** 2 + (z[id] - order.centerZ) ** 2 > (GROUP_RADIUS + 1.5) ** 2) {
      this.cancel(id); return;
    }
    if (order.cell >= 0) {
      const next = order.via?.at(-1) ?? order;
      const distance = Math.hypot(next.x - x[id], next.z - z[id]);
      if (distance + 0.45 < order.bestDistance) {
        order.bestDistance = distance; order.lastProgress = time;
      }
      if (!this.navigation.urban!.sidewalks.lineInside(x[id], z[id], next.x, next.z, this.agents.radius[id] + 0.015)) {
        this.reservations[order.cell]--; order.cell = -1;
        this.chooseRefuge(id, order, time); return;
      }
    }
    if (time - order.lastProgress + 1e-6 >= NO_PROGRESS_SECONDS) this.chooseRefuge(id, order, time);
  }

  /** Cast rays to points outside the original group. A fresh seeded angle and distance vary the destinations. */
  private chooseRefuge(id: number, order: Refuge, time: number): void {
    const a = this.agents, x = a.current.x[id], z = a.current.z[id], radius = a.radius[id] + 0.015;
    const g = this.grid, b = g.bounds, sidewalk = this.navigation.urban!.sidewalks;
    const fromCenterX = x - order.centerX, fromCenterZ = z - order.centerZ;
    const rotation = this.random.next() * Math.PI * 2, oldCell = order.cell;
    if (oldCell >= 0) this.reservations[oldCell]--;
    let bestCost = Infinity;
    order.cell = -1;
    order.via = undefined;
    for (let pass = 0; pass < 2 && order.cell < 0; pass++) {
      // Dense angular samples on a close ring also reach narrow strips along building facades.
      const rays = pass ? 128 : 40;
      for (let k = 0; k < rays; k++) {
        const angle = rotation + k * (2 * Math.PI / rays);
        const spread = GROUP_RADIUS + (pass ? 0.65 : 1.5 + 3 * this.random.next());
        const tx = order.centerX + Math.cos(angle) * spread, tz = order.centerZ + Math.sin(angle) * spread;
        if (tx < b.minX + radius || tx > b.maxX - radius || tz < b.minZ + radius || tz > b.maxZ - radius) continue;
        const dx = tx - x, dz = tz - z, distance = Math.hypot(dx, dz);
        // A tangent or outward route opens a lane. Going through the core is a last resort at a dead end.
        const inward = Math.max(0, -(dx * fromCenterX + dz * fromCenterZ) / distance);
        const cell = g.cellAt(tx, tz), start = g.cellAt(x + dx * 0.35, z + dz * 0.35);
        const cost = g.counts[cell] + 3 * this.stalledByCell[cell] + 2 * this.reservations[cell] + 0.22 * g.counts[start]
          + 3 * inward + 0.22 * distance + this.random.next() * 2 + (cell === oldCell ? 5 : 0);
        if (cost >= bestCost || !sidewalk.lineInside(x, z, tx, tz, radius)) continue;
        bestCost = cost; order.cell = cell; order.x = tx; order.z = tz; order.bestDistance = distance;
      }
    }
    if (order.cell < 0) this.findSidewalkTurns(id, order);
    if (order.cell >= 0) {
      this.reservations[order.cell]++;
      if (!order.everAssigned) { order.everAssigned = true; this.totalAssigned++; }
    }
    order.lastProgress = time;
  }

  /** A short curved alley may hide every point outside the circle. Search just the original
   * circle, checking each body-width step against the sidewalk and stopping at its first exit. */
  private findSidewalkTurns(id: number, order: Refuge): void {
    const nav = this.navigation, g = this.grid, b = g.bounds, a = this.agents, radius = a.radius[id] + 0.015;
    const x = a.current.x[id], z = a.current.z[id];
    const visited = new Set<number>();
    const steps = [{ x, z, cell: nav.cellAt(x, z), parent: -1 }];
    let exit = -1, best = Infinity;
    for (let k = 0; k < steps.length; k++) {
      const from = steps[k], col = from.cell % nav.columns, row = Math.floor(from.cell / nav.columns);
      if (k && (from.x - order.centerX) ** 2 + (from.z - order.centerZ) ** 2 >= (GROUP_RADIUS + 0.65) ** 2) {
        const cell = g.cellAt(from.x, from.z);
        const cost = g.counts[cell] + 3 * this.stalledByCell[cell] + 2 * this.reservations[cell] + this.random.next();
        if (cost < best) { best = cost; exit = k; }
        continue;
      }
      for (let r = Math.max(0, row - 1); r <= Math.min(row + 1, nav.rows - 1); r++) {
        for (let c = Math.max(0, col - 1); c <= Math.min(col + 1, nav.columns - 1); c++) {
          const cell = r * nav.columns + c;
          if (visited.has(cell)) continue;
          const tx = b.minX + (c + 0.5) * nav.cellSize, tz = b.minZ + (r + 0.5) * nav.cellSize;
          if (tx > b.maxX - radius || tz > b.maxZ - radius || tx < b.minX + radius || tz < b.minZ + radius
            || !nav.urban!.sidewalks.lineInside(from.x, from.z, tx, tz, radius)) continue;
          visited.add(cell);
          steps.push({ x: tx, z: tz, cell, parent: k });
        }
      }
    }
    if (exit < 0) return;
    const destination = steps[exit];
    order.x = destination.x; order.z = destination.z;
    order.cell = g.cellAt(destination.x, destination.z);
    const via: Point2[] = [];
    let next: Point2 = destination;
    for (let k = destination.parent; k > 0; k = steps[k].parent) {
      const previous = steps[steps[k].parent];
      if (!nav.urban!.sidewalks.lineInside(previous.x, previous.z, next.x, next.z, radius)) {
        next = steps[k]; via.push(next);
      }
    }
    order.via = via;
    next = via.at(-1) ?? destination;
    order.bestDistance = Math.hypot(next.x - x, next.z - z);
  }
}
