import { Random } from '../math/random';
import type { Point2 } from '../types';
import type { CrossingTraffic } from './CrossingTraffic';
import type { UrbanGeometry } from './UrbanGeometry';
import type { VehicleTraffic } from './VehicleTraffic';

interface Route {
  start: number; across: number;
  first: number; second: number; via: number;
  end: number; track: number;
  outside: boolean; returning: boolean;
}

const RETURN_STEPS = [[0.8, 0.45], [0.8, 0], [0.8, -0.45], [0.2, 0.8], [0.2, -0.8], [0, 0.8], [0, -0.8]] as const;

function interpolate(from: number, to: number, fraction: number): number {
  return from + (to - from) * fraction * fraction * (3 - 2 * fraction);
}

/** Two waypoints at the same lateral offset keep the middle of a detour open.
 * Ease into their band and back to the assigned track on the far approach. */
function offsetAt(route: Route, progress: number): number {
  if (progress <= route.start) return route.across;
  if (progress < route.first) return interpolate(route.across, route.via, (progress - route.start) / (route.first - route.start));
  if (progress <= route.second) return route.via;
  if (progress < route.end) return interpolate(route.via, route.track, (progress - route.second) / (route.end - route.second));
  return route.track;
}

/** Local routing inside a marked crossing. Progress is in metres from the trip's entry end. */
export class CrossingDetours {
  private readonly routes: (Route | undefined)[];
  private readonly reviewAt: Float32Array;
  private readonly length: number;
  private readonly ux: number;
  private readonly uz: number;

  constructor(private readonly geometry: UrbanGeometry, private readonly traffic: CrossingTraffic,
    private readonly from: Point2, to: Point2, private readonly width: number, private readonly extra: number,
    private readonly seed: number, count: number, private readonly markIndex: number,
    private readonly onOutsideRoute: (id: number, waypoints?: Float32Array) => void,
    private readonly vehicles?: VehicleTraffic) {
    this.length = Math.hypot(to.x - from.x, to.z - from.z);
    this.ux = (to.x - from.x) / this.length; this.uz = (to.z - from.z) / this.length;
    this.routes = new Array(count);
    this.reviewAt = new Float32Array(count);
  }

  reset(id: number): void {
    const route = this.routes[id];
    if (route?.outside && !route.returning) this.onOutsideRoute(id);
    this.routes[id] = undefined; this.reviewAt[id] = 0;
  }

  private waypoints(route: Route, sign: number, radius: number): Float32Array {
    const pair = new Float32Array(4);
    for (const [i, progress] of [route.first, route.second].entries()) {
      const along = sign > 0 ? progress : this.length - progress;
      const across = this.lateral(route, progress, radius);
      pair[2 * i] = this.from.x + along * this.ux + across * this.uz;
      pair[2 * i + 1] = this.from.z + along * this.uz - across * this.ux;
    }
    return pair;
  }

  usingOutsideRoute(id: number): boolean { return this.routes[id]?.outside ?? false; }

  /** Remove the abandoned pair from the overlay but retain the assigned
   * crossing's surface until the whole body is back inside the paint. */
  returnToPaint(id: number): void {
    const route = this.routes[id];
    if (!route?.outside || route.returning) return;
    route.returning = true;
    this.onOutsideRoute(id);
  }

  private guideReturn(id: number, route: Route, sign: number, across: number, x: number, z: number,
    radius: number, direction: Point2): boolean {
    if (this.geometry.isWalkable(x, z, radius)) {
      this.reset(id); this.reviewAt[id] = Infinity; return false;
    }
    const inward = Math.sign(route.track - across);
    // Step back toward the stripe, skirting a stopped bumper if it blocks the direct return.
    for (const [side, ahead] of RETURN_STEPS) {
      const dx = inward * side * this.uz + sign * ahead * this.ux;
      const dz = -inward * side * this.ux + sign * ahead * this.uz;
      if (!this.geometry.detourLine(this.markIndex, x, z, x + dx, z + dz, radius)
        || this.vehicles?.blocksWalker(id, x, z, x + dx, z + dz)) continue;
      const length = Math.hypot(dx, dz);
      if (length > 0) { direction.x = dx / length; direction.z = dz / length; return true; }
    }
    direction.x = direction.z = 0;
    return true;
  }

  private lateral(route: Route, progress: number, radius: number): number {
    const offset = offsetAt(route, progress);
    if (Math.abs(route.via) <= this.width / 2) return offset;
    const limit = this.geometry.detourOffsetLimit(this.markIndex, progress / this.length, radius);
    return Math.min(limit, Math.max(-limit, offset));
  }

  private cost(id: number, route: Route, sign: number, radius: number) {
    const samples = Math.ceil((route.end - route.start) / 1.6);
    const stride = (route.end - route.start) / samples;
    let cost = 0, crowdDistance = 0, previousAcross = route.across;
    let along = sign > 0 ? route.start : this.length - route.start;
    let x = this.from.x + along * this.ux + previousAcross * this.uz;
    let z = this.from.z + along * this.uz - previousAcross * this.ux;
    for (let i = 1; i <= samples; i++) {
      const across = this.lateral(route, route.start + i * stride, radius);
      along += sign * stride;
      const nx = this.from.x + along * this.ux + across * this.uz;
      const nz = this.from.z + along * this.uz - across * this.ux;
      if (!this.geometry.detourLine(this.markIndex, x, z, nx, nz, radius) ||
        (Math.abs(route.via) > this.width / 2 && this.vehicles?.blocksWalker(id, x, z, nx, nz))) {
        return { cost: Infinity, crowdDistance: 0 };
      }
      const length = Math.hypot(nx - x, nz - z);
      const crowd = this.traffic.cost((x + nx) / 2, (z + nz) / 2, (nx - x) / length, (nz - z) / length);
      const outside = Math.abs((previousAcross + across) / 2) > this.width / 2;
      cost += length * (1 + 2 * crowd + (outside ? 0.12 : 0));
      crowdDistance += length * crowd;
      previousAcross = across; x = nx; z = nz;
    }
    return { cost, crowdDistance };
  }

  private choose(id: number, generation: number, sign: number, progress: number, across: number,
    track: number, radius: number, inGroup: boolean): Route | undefined {
    const random = new Random(this.seed ^ Math.imul(id + 1, 0x9e3779b1) ^ Math.imul(generation + 1, 0x85ebca77));
    if (random.next() >= 0.2) { this.reviewAt[id] = Infinity; return; }
    this.reviewAt[id] = progress + 2.4;
    const route: Route = { start: progress, across, first: this.length * random.range(0.41, 0.45),
      second: this.length * random.range(0.55, 0.59), end: this.length * 0.80, track, via: track, outside: false, returning: false };
    const normal = this.cost(id, route, sign, radius);
    if (!Number.isFinite(normal.cost) || normal.crowdDistance < 0.10 * (route.end - route.start)) return;
    const inner = this.width / 2 - radius - 0.15;
    const outer = this.width / 2 + Math.max(0, this.extra - radius - 0.20) * random.range(0.55, 0.90);
    const offsets = [-inner, 0, inner, -outer, outer];
    let bestInner = normal.cost, innerOffset = track, bestOuter = Infinity, outerOffset = track;
    for (const offset of offsets) {
      // Keep companions within a few strides of their original position in the party.
      if (inGroup && Math.abs(offset - track) > 3) continue;
      route.via = offset;
      const { cost } = this.cost(id, route, sign, radius);
      if (Math.abs(offset) > this.width / 2) {
        if (cost < bestOuter) { bestOuter = cost; outerOffset = offset; }
      } else if (cost < bestInner) { bestInner = cost; innerOffset = offset; }
    }
    if (bestOuter < bestInner - Math.max(0.65, 0.025 * bestInner)) {
      route.via = outerOffset; route.outside = true;
    } else if (bestInner < normal.cost - Math.max(0.65, 0.025 * normal.cost)) {
      route.via = innerOffset;
    } else return;
    return route;
  }

  guide(id: number, generation: number, sign: number, along: number, across: number, track: number,
    x: number, z: number, radius: number, inGroup: boolean, direction: Point2): boolean {
    const progress = sign > 0 ? along : this.length - along;
    let route = this.routes[id];
    if (!route) {
      if (progress < Math.max(this.reviewAt[id], this.length * 0.17) || progress > this.length * 0.36 ||
        Math.abs(across) + radius > this.width / 2 || this.geometry.isSidewalk(x, z, radius)) return false;
      this.routes[id] = route = this.choose(id, generation, sign, progress, across, track, radius, inGroup);
      if (!route) return false;
      if (route.outside) this.onOutsideRoute(id, this.waypoints(route, sign, radius));
    }
    if (progress >= route.end && this.geometry.isWalkable(x, z, radius)) {
      this.reset(id);
      return false;
    }
    const lookahead = 1.8;
    const aimAcross = this.lateral(route, progress + lookahead, radius), aimAlong = along + sign * lookahead;
    let aimX = this.from.x + aimAlong * this.ux + aimAcross * this.uz;
    let aimZ = this.from.z + aimAlong * this.uz - aimAcross * this.ux;
    if (route.outside && !route.returning && this.vehicles?.blocksWalker(id, x, z, aimX, aimZ)) this.returnToPaint(id);
    if (route.returning) return this.guideReturn(id, route, sign, across, x, z, radius, direction);
    if (!this.geometry.detourLine(this.markIndex, x, z, aimX, aimZ, radius)) {
      // A neighbor can displace someone beside the taper. Finish the detour
      // when already safely back on the paint; otherwise turn inward to reach it.
      const inward = Math.sign(route.track - across);
      if (!inward || this.geometry.isWalkable(x, z, radius)) {
        this.reset(id); this.reviewAt[id] = Infinity; return false;
      }
      aimX = x + inward * this.uz; aimZ = z - inward * this.ux;
    }
    const distance = Math.hypot(aimX - x, aimZ - z);
    direction.x = (aimX - x) / distance; direction.z = (aimZ - z) / distance;
    return true;
  }
}
