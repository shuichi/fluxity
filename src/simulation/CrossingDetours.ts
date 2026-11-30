import { Random } from '../math/random';
import type { Point2 } from '../types';
import type { CrossingTraffic } from './CrossingTraffic';
import type { Navigation } from './Navigation';
import type { UrbanGeometry } from './UrbanGeometry';
import type { VehicleTraffic } from './VehicleTraffic';

interface Route {
  start: number; across: number;
  first: number; second: number; via: number;
  end: number; track: number;
  // For a displaced exit the second waypoint is the actual same-bank sidewalk landing.
  landing?: Point2;
  outside: boolean; returning: boolean;
}

const RETURN_STEPS = [[0.8, 0.45], [0.8, 0], [0.8, -0.45], [0.2, 0.8], [0.2, -0.8], [0, 0.8], [0, -0.8]] as const;

function interpolate(from: number, to: number, fraction: number): number {
  return from + (to - from) * fraction * fraction * (3 - 2 * fraction);
}

/** Ease into the chosen corridor. A middle detour curves back to the stripe,
 * while a displaced exit keeps this offset through the destination curb. */
function offsetAt(route: Route, progress: number): number {
  if (progress <= route.start) return route.across;
  if (progress < route.first) return interpolate(route.across, route.via, (progress - route.start) / (route.first - route.start));
  if (progress <= route.second || route.landing) return route.via;
  if (progress < route.end) return interpolate(route.via, route.track, (progress - route.second) / (route.end - route.second));
  return route.track;
}

/** Local routes across the scramble, in metres from the marking's entry end. */
export class CrossingDetours {
  private readonly geometry: UrbanGeometry;
  private readonly routes: (Route | undefined)[];
  private readonly reviewAt: Float32Array;
  // Revisit changed traffic even when a stationary queue pins the walker in place.
  private readonly reviewRevision: Uint32Array;
  private readonly reviewedUrgent: Uint8Array;
  private readonly length: number;
  private readonly ux: number;
  private readonly uz: number;

  constructor(private readonly nav: Navigation, private readonly traffic: CrossingTraffic,
    private readonly from: Point2, to: Point2, private readonly width: number,
    private readonly seed: number, count: number,
    private readonly onOutsideRoute: (id: number, waypoints?: Float32Array) => void,
    private readonly vehicles?: VehicleTraffic) {
    this.geometry = nav.urban!;
    this.length = Math.hypot(to.x - from.x, to.z - from.z);
    this.ux = (to.x - from.x) / this.length; this.uz = (to.z - from.z) / this.length;
    this.routes = new Array(count);
    this.reviewAt = new Float32Array(count);
    this.reviewRevision = new Uint32Array(count);
    this.reviewedUrgent = new Uint8Array(count);
  }

  reset(id: number): void {
    const route = this.routes[id];
    if (route?.outside && !route.returning) this.onOutsideRoute(id);
    this.routes[id] = undefined;
    this.reviewAt[id] = this.reviewRevision[id] = this.reviewedUrgent[id] = 0;
  }

  private waypoints(route: Route, sign: number): Float32Array {
    const first = this.point(sign, route.first, route.via);
    const second = route.landing ?? this.point(sign, route.second, route.via);
    return new Float32Array([first.x, first.z, second.x, second.z]);
  }

  plannedLanding(id: number): Point2 | undefined {
    const route = this.routes[id];
    return route?.returning ? undefined : route?.landing;
  }

  usingOutsideRoute(id: number): boolean { return this.routes[id]?.outside ?? false; }

  /** Remove the abandoned waypoints but retain road access until the
   * pedestrian's whole body is back inside the paint. */
  returnToPaint(id: number): void {
    const route = this.routes[id];
    if (!route?.outside || route.returning) return;
    route.returning = true;
    this.onOutsideRoute(id);
  }

  private guideReturn(id: number, route: Route, sign: number, across: number, x: number, z: number,
    radius: number, direction: Point2): boolean {
    if (this.geometry.isWalkable(x, z, radius)) {
      this.reset(id); return false;
    }
    const inward = Math.sign(route.track - across);
    // Step back toward the stripe, skirting a stopped bumper if it blocks the direct return.
    for (const [side, ahead] of RETURN_STEPS) {
      const dx = inward * side * this.uz + sign * ahead * this.ux;
      const dz = -inward * side * this.ux + sign * ahead * this.uz;
      if (!this.geometry.detourLine(x, z, x + dx, z + dz, radius)
        || this.vehicles?.blocksWalker(id, x, z, x + dx, z + dz)) continue;
      const length = Math.hypot(dx, dz);
      if (length > 0) { direction.x = dx / length; direction.z = dz / length; return true; }
    }
    direction.x = direction.z = 0;
    return true;
  }

  private cost(id: number, route: Route, sign: number, radius: number, roadPenalty = 0.12) {
    const samples = Math.ceil((route.end - route.start) / 1.6);
    const stride = (route.end - route.start) / samples;
    const usesRoad = Math.abs(route.via) > this.width / 2;
    let cost = 0, crowdDistance = 0, previousAcross = route.across;
    let along = sign > 0 ? route.start : this.length - route.start;
    let x = this.from.x + along * this.ux + previousAcross * this.uz;
    let z = this.from.z + along * this.uz - previousAcross * this.ux;
    for (let i = 1; i <= samples; i++) {
      const across = offsetAt(route, route.start + i * stride);
      along += sign * stride;
      const nx = this.from.x + along * this.ux + across * this.uz;
      const nz = this.from.z + along * this.uz - across * this.ux;
      const open = usesRoad
        ? this.geometry.detourLine(x, z, nx, nz, radius) && !this.vehicles?.blocksWalker(id, x, z, nx, nz)
        : this.geometry.lineWalkable(x, z, nx, nz, radius);
      if (!open) {
        return { cost: Infinity, crowdDistance: 0 };
      }
      const length = Math.hypot(nx - x, nz - z);
      const crowd = this.traffic.cost((x + nx) / 2, (z + nz) / 2, (nx - x) / length, (nz - z) / length);
      const outside = Math.abs((previousAcross + across) / 2) > this.width / 2;
      cost += length * (1 + 2 * crowd + (outside ? roadPenalty : 0));
      crowdDistance += length * crowd;
      previousAcross = across; x = nx; z = nz;
    }
    return { cost, crowdDistance };
  }

  private chooseMiddle(id: number, generation: number, sign: number, progress: number, across: number,
    track: number, radius: number, inGroup: boolean): Route | undefined {
    const random = new Random(this.seed ^ Math.imul(id + 1, 0x9e3779b1) ^ Math.imul(generation + 1, 0x85ebca77));
    if (random.next() >= 0.2) return;
    const route: Route = { start: progress, across, first: this.length * random.range(0.41, 0.45),
      second: this.length * random.range(0.55, 0.59), end: this.length * 0.80, track, via: track, outside: false, returning: false };
    const normal = this.cost(id, route, sign, radius);
    if (!Number.isFinite(normal.cost) || normal.crowdDistance < 0.10 * (route.end - route.start)) return;
    const inner = this.width / 2 - radius - 0.15;
    const outer = this.width / 2 + (3 - radius - 0.20) * random.range(0.55, 0.90);
    // Deeper bends can pass through the open interior when the stripe and its shoulders are full.
    const deep = outer + 5;
    const offsets = [-inner, 0, inner, -outer, outer, -deep, deep];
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

  private point(sign: number, progress: number, across: number): Point2 {
    const along = sign > 0 ? progress : this.length - progress;
    return { x: this.from.x + along * this.ux + across * this.uz,
      z: this.from.z + along * this.uz - across * this.ux };
  }

  /** Follow the offset to its first safe foothold on the same bank. Continue up
   * to 2.4 m on that sidewalk so the waypoint can sit behind the queue. */
  private landing(sign: number, curb: number, across: number, anchor: Point2, radius: number) {
    for (let progress = Math.max(this.length / 2, curb - 9); progress <= curb + 9; progress += 0.6) {
      const foot = this.point(sign, progress, across);
      if (!this.geometry.isSidewalk(foot.x, foot.z, radius)) continue;
      for (const depth of [2.4, 1.2, 0]) {
        const point = this.point(sign, progress + depth, across);
        if (this.geometry.sidewalks.lineInside(foot.x, foot.z, point.x, point.z, radius)
          && this.geometry.sidewalks.lineInside(anchor.x, anchor.z, point.x, point.z, radius)) {
          return { point, progress: progress + depth };
        }
      }
    }
  }

  private chooseLanding(id: number, sign: number, progress: number, across: number, track: number,
    curb: number, target: number, radius: number, inGroup: boolean, urgent: boolean): Route | undefined {
    const anchor = this.point(sign, curb, track), ux = sign * this.ux, uz = sign * this.uz;
    const exitCrowd = Math.max(this.traffic.cost(anchor.x - 1.2 * ux, anchor.z - 1.2 * uz, ux, uz),
      this.traffic.cost(anchor.x + 0.8 * ux, anchor.z + 0.8 * uz, ux, uz),
      this.traffic.cost(anchor.x + 2.8 * ux, anchor.z + 2.8 * uz, ux, uz));
    if (!urgent && exitCrowd < 0.45) return;
    const half = this.width / 2;
    const inner = half - radius - 0.15;
    // The seeded track also spreads departures laterally at an open curb.
    const spread = 0.8 * track / half;
    const near = half + 2.4, wide = half + 5.6;
    const offsets = [track, -inner, 0, inner, -near + spread, near + spread, -wide + spread, wide + spread];
    const field = this.nav.fields[target].costs;
    let normal = Infinity, best = Infinity;
    let choice: Route | undefined;
    for (const offset of offsets) {
      if (inGroup && Math.abs(offset - track) > 3) continue;
      const exit = this.landing(sign, curb, offset, anchor, radius);
      if (!exit || exit.progress < progress + 1) continue;
      const route: Route = { start: progress, across, first: progress + (exit.progress - progress) * 0.6,
        second: exit.progress, end: exit.progress, via: offset, track, landing: exit.point,
        outside: Math.abs(offset) > half, returning: false };
      // Under urgency the remaining trip distance rewards exits on the onward
      // side of the corner. Under congestion it favors rejoining the same trip.
      const onward = field[this.nav.cellAt(exit.point.x, exit.point.z)];
      if (!Number.isFinite(onward)) continue;
      const landingCrowd = this.traffic.cost(exit.point.x, exit.point.z, ux, uz);
      const score = this.cost(id, route, sign, radius, urgent ? 0 : 0.12).cost
        + onward * this.nav.cellSize + 2 * landingCrowd + (route.outside && !urgent ? 0.8 : 0);
      if (offset === track) normal = score;
      if (score < best) { best = score; choice = route; }
    }
    if (best < normal - (urgent ? 0.65 : 1.2)) return choice;
  }

  guide(id: number, generation: number, sign: number, along: number, across: number, track: number,
    curb: number, target: number, x: number, z: number, radius: number, inGroup: boolean, urgent: boolean, direction: Point2): boolean {
    const progress = sign > 0 ? along : this.length - along;
    let route = this.routes[id];
    if (!route) {
      if (progress < this.length * 0.12 || progress > curb - 0.4 || Math.abs(across) + radius > this.width / 2
        || this.geometry.isSidewalk(x, z, radius)) return false;
      if (progress < this.reviewAt[id] && this.traffic.revision < this.reviewRevision[id]
        && (!urgent || this.reviewedUrgent[id])) return false;
      this.reviewAt[id] = progress + 2.4;
      this.reviewRevision[id] = this.traffic.revision + 8;
      this.reviewedUrgent[id] = Number(urgent);
      route = this.chooseLanding(id, sign, progress, across, track, curb, target, radius, inGroup, urgent);
      if (!route && progress >= this.length * 0.17 && progress <= this.length * 0.36) {
        route = this.chooseMiddle(id, generation, sign, progress, across, track, radius, inGroup);
      }
      if (!route) return false;
      this.routes[id] = route;
      if (route.outside) this.onOutsideRoute(id, this.waypoints(route, sign));
    }
    if (progress >= route.end && !route.landing && this.geometry.isWalkable(x, z, radius)) {
      this.reset(id);
      return false;
    }
    const lookahead = 1.8;
    const aimProgress = route.landing ? Math.min(progress + lookahead, route.end) : progress + lookahead;
    const aimAcross = offsetAt(route, aimProgress), aimAlong = sign > 0 ? aimProgress : this.length - aimProgress;
    let aimX = this.from.x + aimAlong * this.ux + aimAcross * this.uz;
    let aimZ = this.from.z + aimAlong * this.uz - aimAcross * this.ux;
    if (route.outside && !route.returning && this.vehicles?.blocksWalker(id, x, z, aimX, aimZ)) this.returnToPaint(id);
    if (route.returning) return this.guideReturn(id, route, sign, across, x, z, radius, direction);
    if (!this.geometry.detourLine(x, z, aimX, aimZ, radius)) {
      // A neighbor may push the walker against the edge of the authorized surface.
      const inward = Math.sign(route.track - across);
      if (!inward || this.geometry.isWalkable(x, z, radius)) {
        this.reset(id); return false;
      }
      aimX = x + inward * this.uz; aimZ = z - inward * this.ux;
    }
    const distance = Math.hypot(aimX - x, aimZ - z);
    direction.x = distance ? (aimX - x) / distance : 0; direction.z = distance ? (aimZ - z) / distance : 0;
    return true;
  }
}
