import type { Point2, Scenario } from '../types';
import { ScrambleGeometry } from './ScrambleGeometry';
import { UrbanGeometry } from './UrbanGeometry';

export interface Direction { x: number; z: number }

// A short fan of possible sight lines around the bearing to the destination.
const FORK_PROBES = Array.from({ length: 11 }, (_, i) => {
  const angle = (i - 5) * Math.PI / 11;
  return { x: Math.sin(angle), z: Math.cos(angle) };
});

/** Indexed heap keeps Dijkstra construction O(cells log cells), with bounded memory. */
class MinHeap {
  private readonly heap: Int32Array;
  private readonly positions: Int32Array;
  private size = 0;
  constructor(private readonly distances: Float32Array) {
    this.heap = new Int32Array(distances.length);
    this.positions = new Int32Array(distances.length); this.positions.fill(-1);
  }
  get empty(): boolean { return this.size === 0; }
  update(cell: number): void {
    let position = this.positions[cell];
    if (position < 0) { position = this.size++; this.heap[position] = cell; }
    while (position > 0) {
      const parent = (position - 1) >> 1;
      const parentCell = this.heap[parent];
      if (this.distances[parentCell] <= this.distances[cell]) break;
      this.heap[position] = parentCell; this.positions[parentCell] = position; position = parent;
    }
    this.heap[position] = cell; this.positions[cell] = position;
  }
  pop(): number {
    const result = this.heap[0]; this.positions[result] = -1;
    const replacement = this.heap[--this.size];
    if (this.size === 0) return result;
    let position = 0;
    while (true) {
      let child = position * 2 + 1;
      if (child >= this.size) break;
      if (child + 1 < this.size && this.distances[this.heap[child + 1]] < this.distances[this.heap[child]]) child++;
      if (this.distances[replacement] <= this.distances[this.heap[child]]) break;
      this.heap[position] = this.heap[child]; this.positions[this.heap[position]] = position; position = child;
    }
    this.heap[position] = replacement; this.positions[replacement] = position;
    return result;
  }
}

export interface FlowField {
  readonly costs: Float32Array;
  readonly x: Float32Array;
  readonly z: Float32Array;
}

/** Shared integration fields, one per destination. Suitable for replacement by a WASM navigator. */
export class Navigation {
  readonly columns: number;
  readonly rows: number;
  readonly walkable: Uint8Array;
  readonly fields: FlowField[];
  readonly cellSize: number;
  readonly clearance: number;
  readonly scramble: ScrambleGeometry | UrbanGeometry | undefined;
  readonly urban: UrbanGeometry | undefined;
  readonly goals: Point2[] = [];
  readonly spawnCells: number[] = [];
  private readonly connections: Uint8Array | undefined;
  constructor(readonly scenario: Scenario) {
    this.urban = scenario.urbanMap ? new UrbanGeometry(scenario) : undefined;
    this.scramble = this.urban ?? (scenario.scramble ? new ScrambleGeometry(scenario) : undefined);
    this.cellSize = scenario.navigationCellSize ?? (this.urban ? 1 : 1.5);
    if (!Number.isFinite(this.cellSize) || this.cellSize < 0.25 || this.cellSize > 4) throw new Error('Invalid navigation cell size.');
    if (!scenario.targets.length || !scenario.spawnZones.length) throw new Error('A scenario requires destinations and spawn zones.');
    for (const index of [...(scenario.spawnTargets ?? []).flat(), ...(scenario.targetTransitions ?? [])]) {
      if (!Number.isInteger(index) || index < 0 || index >= scenario.targets.length) throw new Error('A scenario references an invalid destination.');
    }
    this.clearance = this.urban ? 0.34 : 0.58;
    const b = scenario.bounds;
    this.columns = Math.ceil((b.maxX - b.minX) / this.cellSize);
    this.rows = Math.ceil((b.maxZ - b.minZ) / this.cellSize);
    this.walkable = new Uint8Array(this.columns * this.rows);
    for (let z = 0; z < this.rows; z++) for (let x = 0; x < this.columns; x++) {
      this.walkable[z * this.columns + x] = this.isFree(b.minX + (x + 0.5) * this.cellSize, b.minZ + (z + 0.5) * this.cellSize, this.clearance) ? 1 : 0;
    }
    if (this.urban) {
      this.connections = new Uint8Array(this.walkable.length);
      this.connectUrbanCells();
    }
    this.fields = scenario.targets.map(target => this.buildField(target.x, target.z));
    // A real map can include disconnected courtyards. Keep the component shared by every destination.
    if (this.urban) for (let cell = 0; cell < this.walkable.length; cell++) {
      if (this.walkable[cell] && !this.fields.every(field => Number.isFinite(field.costs[cell]))) this.walkable[cell] = 0;
    }
    if (this.urban && this.goals.some(goal => !this.walkable[this.cellAt(goal.x, goal.z)])) {
      throw new Error('Map destinations are disconnected: check crossing widths and sidewalk connections.');
    }
    for (let cell = 0; cell < this.walkable.length; cell++) if (this.walkable[cell]) {
      const x = b.minX + (cell % this.columns + 0.5) * this.cellSize;
      const z = b.minZ + (Math.floor(cell / this.columns) + 0.5) * this.cellSize;
      if (!this.scramble || this.scramble.isSidewalk(x, z, 0.7)) this.spawnCells.push(cell);
    }
    if (!this.spawnCells.length) throw new Error('Map has no reachable sidewalk cells for spawning.');
  }
  isFree(x: number, z: number, radius = 0.3): boolean {
    const b = this.scenario.bounds;
    if (x < b.minX + radius || x > b.maxX - radius || z < b.minZ + radius || z > b.maxZ - radius) return false;
    if (this.scramble && !this.scramble.isWalkable(x, z, radius)) return false;
    for (const obstacle of this.scenario.obstacles) {
      if (Math.abs(x - obstacle.x) < obstacle.width * 0.5 + radius && Math.abs(z - obstacle.z) < obstacle.depth * 0.5 + radius) return false;
    }
    return true;
  }
  cellAt(x: number, z: number): number {
    const b = this.scenario.bounds;
    const cx = Math.max(0, Math.min(this.columns - 1, Math.floor((x - b.minX) / this.cellSize)));
    const cz = Math.max(0, Math.min(this.rows - 1, Math.floor((z - b.minZ) / this.cellSize)));
    return cz * this.columns + cx;
  }
  isReachable(x: number, z: number, target = 0): boolean {
    const cell = this.cellAt(x, z);
    return !!this.walkable[cell] && Number.isFinite(this.fields[target]?.costs[cell]);
  }
  isSpawnable(x: number, z: number, radius = 0.7): boolean {
    return this.isFree(x, z, radius) && (!this.scramble || this.scramble.isSidewalk(x, z, radius))
      && (!this.urban || this.isReachable(x, z));
  }
  /** A fork needs two competitive, forward paths separated by unwalkable ground.
   * Adjacent raster directions in an open space belong to the same path. Called
   * on staggered attention decisions, never during ordinary per-step routing.
   */
  alternativeAtFork(x: number, z: number, targetId: number, routeX: number, routeZ: number, out: Direction): boolean {
    const goal = this.goals[targetId];
    const goalX = goal.x - x, goalZ = goal.z - z;
    const distance = Math.hypot(goalX, goalZ), reach = 10;
    if (distance <= reach || !this.nearDecisionGeometry(x, z, reach)) return false;
    const fx = goalX / distance, fz = goalZ / distance;
    const field = this.fields[targetId], originCost = field.costs[this.cellAt(x, z)] * this.cellSize;
    if (!Number.isFinite(originCost)) return false;
    let best = Infinity, second = Infinity, bestX = 0, bestZ = 0, secondX = 0, secondZ = 0;
    let branchCost = Infinity, branchX = 0, branchZ = 0;
    const b = this.scenario.bounds;
    for (let i = 0; i <= FORK_PROBES.length; i++) {
      const probe = FORK_PROBES[i];
      if (probe) {
        const dx = fx * probe.z + fz * probe.x, dz = fz * probe.z - fx * probe.x;
        const px = x + reach * dx, pz = z + reach * dz;
        if (px >= b.minX && px <= b.maxX && pz >= b.minZ && pz <= b.maxZ
          && this.walkable[this.cellAt(px, pz)] && this.lineOfSight(x, z, px, pz)) {
          const cost = field.costs[this.cellAt(px, pz)] * this.cellSize;
          if (cost < originCost - 1 && cost < branchCost) {
            branchCost = cost; branchX = dx; branchZ = dz;
          }
          continue;
        }
      }
      if (branchCost < best) {
        second = best; secondX = bestX; secondZ = bestZ;
        best = branchCost; bestX = branchX; bestZ = branchZ;
      } else if (branchCost < second) {
        second = branchCost; secondX = branchX; secondZ = branchZ;
      }
      branchCost = Infinity;
    }
    // All probes have the same approach length. Compare remaining walking
    // distance in metres, including the grid's diagonal step cost.
    if (!Number.isFinite(second) || second - best > 3.5 || bestX * secondX + bestZ * secondZ > 0.85) return false;
    const firstIsRoute = routeX * bestX + routeZ * bestZ >= routeX * secondX + routeZ * secondZ;
    out.x = firstIsRoute ? secondX : bestX;
    out.z = firstIsRoute ? secondZ : bestZ;
    return true;
  }
  private nearDecisionGeometry(x: number, z: number, reach: number): boolean {
    if (this.scenario.scramble) {
      for (const { from, to } of this.scenario.scramble.crosswalks) {
        if ((x - from.x) ** 2 + (z - from.z) ** 2 <= (reach + 4) ** 2
          || (x - to.x) ** 2 + (z - to.z) ** 2 <= (reach + 4) ** 2) return true;
      }
      return false;
    }
    for (const obstacle of this.scenario.obstacles) {
      if (Math.abs(x - obstacle.x) <= obstacle.width / 2 + reach
        && Math.abs(z - obstacle.z) <= obstacle.depth / 2 + reach) return true;
    }
    return false;
  }
  private connectUrbanCells(): void {
    const b = this.scenario.bounds;
    for (let cell = 0; cell < this.walkable.length; cell++) {
      if (!this.walkable[cell]) continue;
      const cx = cell % this.columns, cz = Math.floor(cell / this.columns);
      const x = b.minX + (cx + 0.5) * this.cellSize, z = b.minZ + (cz + 0.5) * this.cellSize;
      for (let oz = -1; oz <= 1; oz++) for (let ox = -1; ox <= 1; ox++) {
        if (!ox && !oz) continue;
        const nx = cx + ox, nz = cz + oz;
        if (nx < 0 || nx >= this.columns || nz < 0 || nz >= this.rows || !this.walkable[nz * this.columns + nx]) continue;
        if (ox && oz && (!this.walkable[cz * this.columns + nx] || !this.walkable[nz * this.columns + cx])) continue;
        if (this.urban!.lineWalkable(x, z, x + ox * this.cellSize, z + oz * this.cellSize, this.clearance)) {
          const bit = (oz + 1) * 3 + ox + 1;
          this.connections![cell] |= 1 << (bit > 4 ? bit - 1 : bit);
        }
      }
    }
  }
  private connected(cell: number, ox: number, oz: number): boolean {
    if (!this.connections) return true;
    const bit = (oz + 1) * 3 + ox + 1;
    return !!(this.connections[cell] & (1 << (bit > 4 ? bit - 1 : bit)));
  }
  /** A cardinal edge of the same clearance-checked graph used by the trip fields. */
  cardinalNeighbor(cell: number, dx: number, dz: number): number {
    const x = cell % this.columns + dx, z = Math.floor(cell / this.columns) + dz;
    if (x < 0 || x >= this.columns || z < 0 || z >= this.rows) return -1;
    const next = z * this.columns + x;
    return this.walkable[next] && this.connected(cell, dx, dz) ? next : -1;
  }
  /** Slab test prevents steering straight through obstacles, including diagonally through corners. */
  lineOfSight(x: number, z: number, tx: number, tz: number, radius = this.clearance, crossingManeuver = false, roadAccess?: boolean): boolean {
    if (this.urban && crossingManeuver && (roadAccess || !this.urban.isWalkable(x, z, radius))) {
      if (!this.urban.crossingLine(x, z, tx, tz, radius, roadAccess)) return false;
    } else if (this.scramble && !this.scramble.lineWalkable(x, z, tx, tz, radius)) return false;
    const dx = tx - x, dz = tz - z;
    for (const obstacle of this.scenario.obstacles) {
      const minX = obstacle.x - obstacle.width * 0.5 - radius;
      const maxX = obstacle.x + obstacle.width * 0.5 + radius;
      const minZ = obstacle.z - obstacle.depth * 0.5 - radius;
      const maxZ = obstacle.z + obstacle.depth * 0.5 + radius;
      let enter = 0, leave = 1;
      if (Math.abs(dx) < 1e-8) { if (x < minX || x > maxX) continue; }
      else {
        const a = (minX - x) / dx, b = (maxX - x) / dx;
        enter = Math.max(enter, Math.min(a, b)); leave = Math.min(leave, Math.max(a, b));
      }
      if (Math.abs(dz) < 1e-8) { if (z < minZ || z > maxZ) continue; }
      else {
        const a = (minZ - z) / dz, b = (maxZ - z) / dz;
        enter = Math.max(enter, Math.min(a, b)); leave = Math.min(leave, Math.max(a, b));
      }
      if (leave >= enter && leave > 0 && enter < 1) return false;
    }
    return true;
  }
  direction(x: number, z: number, targetId: number, targetX: number, targetZ: number, result: Direction, radius = this.clearance): void {
    if (this.urban) {
      if (!this.urbanDirection(x, z, targetId, targetX, targetZ, result, radius)) result.x = result.z = 0;
      return;
    }
    let dx = targetX - x, dz = targetZ - z;
    if (!this.lineOfSight(x, z, targetX, targetZ)) {
      const field = this.fields[targetId];
      let cell = this.cellAt(x, z);
      if (!this.walkable[cell] || !Number.isFinite(field.costs[cell])) {
        let best = Infinity;
        const cx = cell % this.columns, cz = Math.floor(cell / this.columns);
        for (let oz = -2; oz <= 2; oz++) for (let ox = -2; ox <= 2; ox++) {
          const nx = cx + ox, nz = cz + oz;
          if (nx < 0 || nx >= this.columns || nz < 0 || nz >= this.rows) continue;
          const next = nz * this.columns + nx;
          const score = field.costs[next] + Math.hypot(ox, oz) * 2;
          if (this.walkable[next] && score < best) {
            if (this.scramble && !this.scramble.lineWalkable(x, z,
              this.scenario.bounds.minX + (nx + 0.5) * this.cellSize,
              this.scenario.bounds.minZ + (nz + 0.5) * this.cellSize, 0.2)) continue;
            cell = next; best = score;
          }
        }
        const cxWorld = this.scenario.bounds.minX + ((cell % this.columns) + 0.5) * this.cellSize;
        const czWorld = this.scenario.bounds.minZ + (Math.floor(cell / this.columns) + 0.5) * this.cellSize;
        dx = cxWorld - x; dz = czWorld - z;
      } else {
        dx = field.x[cell]; dz = field.z[cell];
      }
    }
    const length = Math.hypot(dx, dz);
    result.x = length > 1e-5 ? dx / length : 0;
    result.z = length > 1e-5 ? dz / length : 0;
  }
  /** Nearest ordinary routing cell visible from the road, including a bounded crossing maneuver. */
  nearestVisibleCell(x: number, z: number, radius: number, roadAccess?: boolean): number {
    const cell = this.cellAt(x, z);
    const cx = cell % this.columns, cz = Math.floor(cell / this.columns);
    let best = Infinity, chosen = -1;
    // Beyond a curved stripe the nearest connected routing cell can be several
    // grid columns away. Stop when no as-yet-unvisited ring can improve the distance.
    const maxRing = Math.max(cx, this.columns - 1 - cx, cz, this.rows - 1 - cz);
    const test = (nx: number, nz: number) => {
      if (nx < 0 || nx >= this.columns || nz < 0 || nz >= this.rows) return;
      const next = nz * this.columns + nx;
      if (!this.walkable[next]) return;
      const px = this.scenario.bounds.minX + (nx + 0.5) * this.cellSize;
      const pz = this.scenario.bounds.minZ + (nz + 0.5) * this.cellSize;
      const distance = (px - x) ** 2 + (pz - z) ** 2;
      if (distance < best && this.isFree(px, pz, radius) && this.lineOfSight(x, z, px, pz, radius, true, roadAccess)) {
        best = distance; chosen = next;
      }
    };
    test(cx, cz);
    for (let ring = 1; ring <= maxRing && best > ((ring - 0.5) * this.cellSize) ** 2; ring++) {
      for (let dx = -ring; dx <= ring; dx++) {
        test(cx + dx, cz - ring); test(cx + dx, cz + ring);
      }
      for (let dz = 1 - ring; dz < ring; dz++) {
        test(cx - ring, cz + dz); test(cx + ring, cz + dz);
      }
    }
    return chosen;
  }

  /** A nearby routing cell must be visible across the selected surface or from a passing margin. */
  private visibleTripCell(x: number, z: number, cell: number, field: FlowField, radius: number, fromMargin: boolean,
    surface = this.urban!.walkable): number {
    const cx = cell % this.columns, cz = Math.floor(cell / this.columns), bounds = this.scenario.bounds;
    const reach = fromMargin ? 2 : 1;
    let chosen = -1, best = Infinity;
    for (let oz = -reach; oz <= reach; oz++) for (let ox = -reach; ox <= reach; ox++) {
      const nx = cx + ox, nz = cz + oz;
      if (nx < 0 || nx >= this.columns || nz < 0 || nz >= this.rows) continue;
      const next = nz * this.columns + nx;
      if (!this.walkable[next] || !Number.isFinite(field.costs[next])) continue;
      const px = bounds.minX + (nx + 0.5) * this.cellSize, pz = bounds.minZ + (nz + 0.5) * this.cellSize;
      const score = field.costs[next] + Math.hypot(px - x, pz - z) * 0.1;
      if (score >= best) continue;
      const visible = fromMargin
        ? this.urban!.isWalkable(px, pz, radius) && this.lineOfSight(x, z, px, pz, radius, true)
        : surface.lineInside(x, z, px, pz, radius);
      if (visible) { chosen = next; best = score; }
    }
    return chosen;
  }
  /** Follow a same-bank trip around a curb where its ordinary route takes a shortcut over the zebra. */
  sidewalkDirection(x: number, z: number, targetId: number, targetX: number, targetZ: number, result: Direction, radius: number): boolean {
    return !!this.urban && this.urbanDirection(x, z, targetId, targetX, targetZ, result, radius, true);
  }
  /** Short flow-field lookahead avoids tracing a hundred-meter polygon ray for every agent. */
  private urbanDirection(x: number, z: number, targetId: number, targetX: number, targetZ: number, result: Direction,
    radius: number, sidewalkOnly = false): boolean {
    const surface = sidewalkOnly ? this.urban!.sidewalks : this.urban!.walkable;
    let dx = targetX - x, dz = targetZ - z;
    if (dx * dx + dz * dz > 100 || !surface.lineInside(x, z, targetX, targetZ, radius)) {
      const field = this.fields[targetId], bounds = this.scenario.bounds;
      const start = this.cellAt(x, z);
      let cell = this.visibleTripCell(x, z, start, field, radius, false, surface);
      if (cell < 0 && !sidewalkOnly && !this.urban!.isWalkable(x, z, radius)
        && (this.urban!.canPassOnCrossing(x, z, radius) || this.urban!.needsDetourClearance(x, z, radius))) {
        cell = this.visibleTripCell(x, z, start, field, radius, true);
        if (cell < 0) cell = this.nearestVisibleCell(x, z, radius);
      }
      if (cell < 0) return false;
      let px = bounds.minX + (cell % this.columns + 0.5) * this.cellSize;
      let pz = bounds.minZ + (Math.floor(cell / this.columns) + 0.5) * this.cellSize;
      for (let step = 0; step < 3; step++) {
        const ox = Math.sign(field.x[cell]), oz = Math.sign(field.z[cell]);
        if ((!ox && !oz) || !this.connected(cell, ox, oz)) break;
        const next = cell + oz * this.columns + ox;
        const nx = bounds.minX + (next % this.columns + 0.5) * this.cellSize;
        const nz = bounds.minZ + (Math.floor(next / this.columns) + 0.5) * this.cellSize;
        if (!this.walkable[next] || !surface.lineInside(x, z, nx, nz, radius)) break;
        cell = next; px = nx; pz = nz;
      }
      if (sidewalkOnly && field.costs[cell] >= field.costs[start]) return false;
      dx = px - x; dz = pz - z;
    }
    const length = Math.hypot(dx, dz);
    if (!(length > 1e-5)) return false;
    result.x = dx / length; result.z = dz / length;
    return true;
  }
  private buildField(targetX: number, targetZ: number): FlowField {
    const count = this.walkable.length;
    const costs = new Float32Array(count); costs.fill(Infinity);
    const x = new Float32Array(count), z = new Float32Array(count);
    let goal = this.cellAt(targetX, targetZ);
    if (!this.walkable[goal]) {
      let best = Infinity;
      for (let i = 0; i < count; i++) if (this.walkable[i]) {
        const dx = this.scenario.bounds.minX + ((i % this.columns) + 0.5) * this.cellSize - targetX;
        const dz = this.scenario.bounds.minZ + (Math.floor(i / this.columns) + 0.5) * this.cellSize - targetZ;
        const distance = dx * dx + dz * dz;
        if (distance < best) { best = distance; goal = i; }
      }
    }
    if (!this.walkable[goal]) throw new Error('Map has no walkable navigation cells.');
    this.goals.push({ x: this.scenario.bounds.minX + (goal % this.columns + 0.5) * this.cellSize,
      z: this.scenario.bounds.minZ + (Math.floor(goal / this.columns) + 0.5) * this.cellSize });
    const heap = new MinHeap(costs); costs[goal] = 0; heap.update(goal);
    while (!heap.empty) {
      const cell = heap.pop(), cx = cell % this.columns, cz = Math.floor(cell / this.columns);
      for (let oz = -1; oz <= 1; oz++) for (let ox = -1; ox <= 1; ox++) {
        if (ox === 0 && oz === 0) continue;
        const nx = cx + ox, nz = cz + oz;
        if (nx < 0 || nx >= this.columns || nz < 0 || nz >= this.rows) continue;
        const neighbor = nz * this.columns + nx;
        if (!this.walkable[neighbor] || !this.connected(cell, ox, oz)) continue;
        if (ox !== 0 && oz !== 0 && (!this.walkable[cz * this.columns + nx] || !this.walkable[nz * this.columns + cx])) continue;
        const distance = costs[cell] + (ox !== 0 && oz !== 0 ? Math.SQRT2 : 1);
        if (distance + 1e-4 < costs[neighbor]) { costs[neighbor] = distance; heap.update(neighbor); }
      }
    }
    for (let cell = 0; cell < count; cell++) {
      if (!this.walkable[cell] || !Number.isFinite(costs[cell])) continue;
      const cx = cell % this.columns, cz = Math.floor(cell / this.columns);
      let best = costs[cell];
      for (let oz = -1; oz <= 1; oz++) for (let ox = -1; ox <= 1; ox++) {
        const nx = cx + ox, nz = cz + oz;
        if (nx < 0 || nx >= this.columns || nz < 0 || nz >= this.rows) continue;
        const neighbor = nz * this.columns + nx;
        if (ox !== 0 && oz !== 0 && (!this.walkable[cz * this.columns + nx] || !this.walkable[nz * this.columns + cx])) continue;
        if ((ox || oz) && this.connected(cell, ox, oz) && costs[neighbor] < best) { best = costs[neighbor]; x[cell] = ox; z[cell] = oz; }
      }
      const length = Math.hypot(x[cell], z[cell]);
      if (length > 0) { x[cell] /= length; z[cell] /= length; }
    }
    return { costs, x, z };
  }
}
