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
  // The second waypoint of a forward merge is on the originally assigned track.
  merge?: boolean;
  outside: boolean; returning: boolean;
}

function interpolate(from: number, to: number, fraction: number): number {
  return from + (to - from) * fraction * fraction * (3 - 2 * fraction);
}

/** Ease into the chosen corridor. A middle detour curves back to the stripe,
 * while a displaced exit keeps this offset through the destination curb. */
function offsetAt(route: Route, progress: number): number {
  if (progress <= route.start) return route.across;
  if (route.merge) {
    if (progress < route.first) return route.across + (route.via - route.across) * (progress - route.start) / (route.first - route.start);
    return route.via + (route.track - route.via) * Math.min(1, (progress - route.first) / (route.end - route.first));
  }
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
  private readonly lastProgress: Float32Array;
  private readonly progressReview: Uint32Array;
  private readonly mergeReview: Uint32Array;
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
    this.lastProgress = new Float32Array(count);
    this.progressReview = new Uint32Array(count);
    this.mergeReview = new Uint32Array(count);
  }

  reset(id: number): void {
    const route = this.routes[id];
    if (route?.outside) this.onOutsideRoute(id);
    this.routes[id] = undefined;
    this.reviewAt[id] = this.reviewRevision[id] = this.reviewedUrgent[id] = 0;
    this.progressReview[id] = this.mergeReview[id] = 0;
  }

  private waypoints(route: Route, sign: number): Float32Array {
    const first = this.point(sign, route.first, route.via);
    const second = route.landing ?? this.point(sign, route.second, route.merge ? route.track : route.via);
    return new Float32Array([first.x, first.z, second.x, second.z]);
  }

  plannedLanding(id: number): Point2 | undefined {
    const route = this.routes[id];
    return route?.returning ? undefined : route?.landing;
  }

  usingOutsideRoute(id: number): boolean { return this.routes[id]?.outside ?? false; }
  usingForwardMerge(id: number): boolean { return !!this.routes[id]?.merge && !this.routes[id]?.returning; }

  /** Mark the safe stopping point until clearance supplies the next route leg. */
  requestReturn(id: number, x: number, z: number): void {
    const route = this.routes[id];
    if (!route?.outside || route.returning) return;
    route.returning = true;
    this.onOutsideRoute(id, new Float32Array([x, z, x, z]));
  }

  needsReturn(id: number): boolean { return !!this.routes[id]?.returning; }

  private cost(id: number, route: Route, sign: number, radius: number, roadPenalty = 0.12, crowdWeight = 2) {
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
      cost += length * (1 + crowdWeight * crowd + (outside ? roadPenalty : 0));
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

  /** Compare two straight, swept legs from the actual body to a point ahead
   * on its signed lane. Both the crossing distance and the traffic sampled
   * along each leg count, so a longer bend must save time in the crowd. */
  private chooseMerge(id: number, sign: number, progress: number, across: number, track: number,
    entry: number, curb: number, radius: number, displaced: boolean): Route | undefined {
    const end = Math.min(curb - 0.6, Math.max(entry + 0.40 * (curb - entry),
      progress + Math.max(11, 1.5 * Math.abs(across - track))));
    if (end < progress + 3) return;
    const start = this.point(sign, progress, across), finish = this.point(sign, end, track);
    const first = (progress + end) / 2, straight = (across + track) / 2;
    const half = this.width / 2, shoulder = half + 3.5, deep = half + 10;
    let best = Infinity, bestVia = straight;
    for (const via of [straight, -shoulder, shoulder, -deep, deep]) {
      const bend = this.point(sign, first, via);
      // A bend around a queue must stay in the junction, away from other banks.
      if (!this.geometry.occupiesCrossing(bend.x, bend.z, radius)) continue;
      const outward = this.mergeLegCost(id, start, bend, radius);
      if (!Number.isFinite(outward)) continue;
      const cost = outward + this.mergeLegCost(id, bend, finish, radius);
      if (cost + (via === straight ? 0 : 1) < best) {
        best = cost; bestVia = via;
      }
    }
    if (!Number.isFinite(best) || (!displaced && bestVia === straight)) return;
    return { start: progress, across, first, via: bestVia, second: end, end, track,
      outside: true, returning: false, merge: true };
  }

  private mergeLegCost(id: number, start: Point2, end: Point2, radius: number): number {
    if (!this.geometry.detourLine(start.x, start.z, end.x, end.z, radius)
      || this.vehicles?.blocksWalker(id, start.x, start.z, end.x, end.z)) return Infinity;
    const dx = end.x - start.x, dz = end.z - start.z, distance = Math.hypot(dx, dz);
    const samples = Math.ceil(distance / 1.6);
    let cost = distance;
    for (let i = 0; i < samples; i++) {
      const t = (i + 0.5) / samples, x = start.x + t * dx, z = start.z + t * dz;
      if (this.geometry.isSidewalk(x, z, radius)) return Infinity;
      cost += 2 * distance / samples * this.traffic.cost(x, z, dx / distance, dz / distance);
    }
    return cost;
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

  /** From the near edge of a queue, compare walking via the assigned file with
   * continuing along the adjacent asphalt to a reachable point on the same bank.
   * Only here do we value the onward walk. Late lane changes stay local. */
  private chooseDeparture(id: number, generation: number, sign: number, progress: number, across: number,
    track: number, entry: number, curb: number, target: number, radius: number): Route | undefined {
    const half = this.width / 2;
    if (Math.abs(across) < half - 2.5 || Math.abs(across) > half + 4 || Math.abs(progress - entry) > 4
      || this.vehicles?.protectedCrossings()) return;
    // Evaluate once at the mouth, after any remaining vehicles have cleared.
    this.reviewRevision[id] = this.traffic.revision + 1;
    const anchor = this.point(sign, curb, track), field = this.nav.fields[target].costs;
    const random = new Random(this.seed ^ 0x43555242 ^ Math.imul(id + 1, 0x9e3779b1) ^ Math.imul(generation + 1, 0x85ebca77));
    const penalty = random.range(0.04, 0.24), crowdWeight = random.range(1.2, 2.4);
    const side = Math.sign(across);
    let best = Infinity, choice: Route | undefined;
    for (const offset of [track, side * (half + random.range(0.65, 1.65)), side * (half + random.range(2, 3.5))]) {
      const outside = offset !== track;
      const exit = this.landing(sign, curb, offset, anchor, radius);
      if (!exit || exit.progress <= progress + 1) continue;
      const onward = field[this.nav.cellAt(exit.point.x, exit.point.z)] * this.nav.cellSize;
      if (!Number.isFinite(onward)) continue;
      const start = outside ? progress : entry;
      const route: Route = { start, across: outside ? across : track, first: start + (exit.progress - start) * 0.35,
        second: exit.progress, end: exit.progress, via: offset, track, landing: exit.point, outside, returning: false };
      const approach = outside ? 0 : Math.hypot(entry - progress, track - across);
      const score = approach + this.cost(id, route, sign, radius, penalty, crowdWeight).cost + 0.5 * onward;
      if (!outside) best = score - 1;
      else if (score < best) { best = score; choice = route; }
    }
    return choice;
  }

  private chooseLanding(id: number, sign: number, progress: number, across: number, track: number,
    curb: number, target: number, radius: number, inGroup: boolean, urgent: boolean): Route | undefined {
    const anchor = this.point(sign, curb, track), ux = sign * this.ux, uz = sign * this.uz;
    const exitCrowd = Math.max(this.traffic.cost(anchor.x - 1.2 * ux, anchor.z - 1.2 * uz, ux, uz),
      this.traffic.cost(anchor.x + 0.8 * ux, anchor.z + 0.8 * uz, ux, uz),
      this.traffic.cost(anchor.x + 2.8 * ux, anchor.z + 2.8 * uz, ux, uz));
    if (exitCrowd < 0.45) return;
    const half = this.width / 2;
    const inner = half - radius - 0.15;
    const spread = 0.8 * track / half;
    const near = half + 2.4, wide = half + 5.6;
    const bodyWidth = 2 * radius;
    const offsets = new Set([track, across, across - bodyWidth, across + bodyWidth,
      -inner, 0, inner, -near + spread, near + spread, -wide + spread, wide + spread]);
    const destinationCosts = this.nav.fields[target].costs;
    let normal = Infinity, best = Infinity;
    let choice: Route | undefined;
    for (const offset of offsets) {
      if (inGroup && Math.abs(offset - track) > 3) continue;
      const exit = this.landing(sign, curb, offset, anchor, radius);
      if (!exit || exit.progress < progress + 1) continue;
      // The trip continues on the sidewalk. Any exit with a route to the destination qualifies.
      if (!Number.isFinite(destinationCosts[this.nav.cellAt(exit.point.x, exit.point.z)])) continue;
      const route: Route = { start: progress, across, first: progress + (exit.progress - progress) * 0.6,
        second: exit.progress, end: exit.progress, via: offset, track, landing: exit.point,
        outside: Math.abs(offset) > half, returning: false };
      const landingCrowd = this.traffic.cost(exit.point.x, exit.point.z, ux, uz);
      const extraSideways = Math.max(0, Math.abs(offset - across) - bodyWidth);
      const score = this.cost(id, route, sign, radius, urgent ? 0 : 0.12).cost
        + 2 * landingCrowd + (route.outside && !urgent ? 0.8 : 0) + extraSideways;
      if (offset === track) normal = score;
      if (score < best) { best = score; choice = route; }
    }
    if (best < normal - (urgent ? 0.65 : 1.2)) return choice;
  }

  guide(id: number, generation: number, sign: number, along: number, across: number, track: number,
    entry: number, curb: number, target: number, x: number, z: number, radius: number, inGroup: boolean, urgent: boolean, direction: Point2): boolean {
    const progress = sign > 0 ? along : this.length - along;
    let route = this.routes[id];
    const revision = this.traffic.revision;
    if (!route && this.geometry.isSidewalk(x, z, radius)) {
      if (inGroup || this.reviewRevision[id]) return false;
      route = this.chooseDeparture(id, generation, sign, progress, across, track, entry, curb, target, radius);
      if (!route) return false;
      this.routes[id] = route;
      this.onOutsideRoute(id, this.waypoints(route, sign));
    }
    let stalled = false;
    if (revision >= this.progressReview[id]) {
      stalled = this.progressReview[id] !== 0 && progress - this.lastProgress[id] < 0.55;
      this.lastProgress[id] = progress;
      this.progressReview[id] = revision + 6;
    }
    const displaced = Math.abs(across) + radius > this.width / 2;
    // A within-stripe plan cannot give someone pushed into another zebra access
    // to the intervening road. Keep a planned road bend while it is progressing.
    if ((!route?.outside || (route.merge && !route.returning && stalled))
      && (displaced || stalled) && revision >= this.mergeReview[id] && progress < curb - 3) {
      this.mergeReview[id] = revision + 4;
      const ahead = this.point(sign, progress + 2, across);
      const density = Math.max(this.traffic.cost(x, z, 0, 0), this.traffic.cost(ahead.x, ahead.z, 0, 0));
      if (density >= 0.55 && this.geometry.occupiesCrossing(x, z, radius)) {
        const merge = this.chooseMerge(id, sign, progress, across, track, entry, curb, radius, displaced);
        if (merge) {
          this.routes[id] = route = merge;
          this.progressReview[id] = revision + 6;
          this.lastProgress[id] = progress;
          this.onOutsideRoute(id, this.waypoints(route, sign));
        }
      }
    }
    if (!route) {
      if (progress < this.length * 0.12 || progress > curb - 0.4 || Math.abs(across) + radius > this.width / 2) return false;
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
    if (progress >= route.end && !route.landing && (!route.merge || Math.abs(across - track) < 0.65)
      && this.geometry.isWalkable(x, z, radius)) {
      this.reset(id);
      return false;
    }
    const lookahead = 1.8;
    const aimProgress = route.landing ? Math.min(progress + lookahead, route.end) : progress + lookahead;
    const aimAcross = offsetAt(route, aimProgress), aimAlong = sign > 0 ? aimProgress : this.length - aimProgress;
    const aimX = this.from.x + aimAlong * this.ux + aimAcross * this.uz;
    const aimZ = this.from.z + aimAlong * this.uz - aimAcross * this.ux;
    if (route.outside && !route.returning && this.vehicles?.blocksWalker(id, x, z, aimX, aimZ)) this.requestReturn(id, x, z);
    if (route.returning) return false;
    if (!this.geometry.detourLine(x, z, aimX, aimZ, radius)) {
      // Hand a blocked, off-stripe trip to the road search. The shortest
      // safe first leg may temporarily lead away from the painted stripe.
      if (route.outside) this.requestReturn(id, x, z);
      else this.reset(id);
      return false;
    }
    const distance = Math.hypot(aimX - x, aimZ - z);
    direction.x = distance ? (aimX - x) / distance : 0; direction.z = distance ? (aimZ - z) / distance : 0;
    return true;
  }
}
