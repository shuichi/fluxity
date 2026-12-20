import { Random } from '../math/random';
import { crossingLength, CROSSING_BODY_CLEARANCE } from './ScrambleGeometry';
import { FIXED_DT } from '../types';
import type { Point2, Scenario } from '../types';
import type { AgentData } from './AgentData';
import { CrossingTraffic } from './CrossingTraffic';
import { CrossingDetours } from './CrossingDetours';
import { CrossingWaypoints } from './CrossingWaypoints';
import type { Direction, Navigation } from './Navigation';
import type { VehicleTraffic } from './VehicleTraffic';

type Marking = NonNullable<Scenario['scramble']>['crosswalks'][number];
interface Track {
  offset: number; start: number; end: number; startPoint: Point2; endPoint: Point2;
  forwardCost: number; reverseCost: number; forwardUsers: number; reverseUsers: number;
}
interface GroupTrack { center: number; members: number }
interface Exit extends Point2 { remainingDistance: number; reviewIn: number }
interface Crossing {
  markIndex: number; from: Point2; ux: number; uz: number; length: number; width: number; tracks: Track[];
  forward: number; reverse: number;
  detours?: CrossingDetours;
  forwardGroups: Map<number, GroupTrack>; reverseGroups: Map<number, GroupTrack>;
}
const NORMAL_APPROACH = 12;
export const FRONT_ROW_DEPTH = 1.6;
// Clear the landing with a few strides along the destination sidewalk.
const EXIT_DISTANCE = 2.4;
const EXIT_DIRECTIONS = [-60, -30, 0, 30, 60].map(degrees => ({
  forward: Math.cos(degrees * Math.PI / 180), side: Math.sin(degrees * Math.PI / 180),
}));
const NO_CROSSING = -32768;
const ENTRY_SAMPLES = [-1.5, 1.5, 4.5, 7.5] as const;

function groupCenter(tracks: Track[], offset: number): number {
  const first = tracks[0].offset, last = tracks[tracks.length - 1].offset;
  const margin = Math.min(1.26, (last - first) / 2); // Four companions at 0.84 m spacing.
  return Math.max(first + margin, Math.min(last - margin, offset));
}

function nearestTrack(tracks: Track[], offset: number): Track {
  return tracks.reduce((best, t) => Math.abs(t.offset - offset) < Math.abs(best.offset - offset) ? t : best);
}

/** Individual crossing tracks overlay the trip flow field from the approach to the far curb. */
export class CrosswalkFlow {
  private readonly crossings: Crossing[];
  private readonly midlines: Int16Array;
  private readonly nearby: Uint8Array;
  private readonly routes: Int16Array[];
  private readonly maxSteps: number;
  private readonly approachDistance: number;
  private readonly active: Int16Array;
  private readonly selected: Track[];
  private readonly exits: (Exit | undefined)[];
  private readonly curb = { x: 0, z: 0, distance: 0 };
  private readonly groups: Int32Array;
  private readonly traffic?: CrossingTraffic;
  /** Counts committed entries whose track changed because of measured traffic. */
  densityDiversions = 0;

  constructor(private readonly nav: Navigation, count: number, private readonly seed: number,
    private readonly densityGuidance = false, private readonly enhanced = densityGuidance, vehicles?: VehicleTraffic,
    private readonly waypoints = new CrossingWaypoints()) {
    this.midlines = new Int16Array(nav.walkable.length);
    this.nearby = new Uint8Array(nav.walkable.length);
    this.crossings = nav.scenario.scramble!.crosswalks.map((mark, i) => this.buildCrossing(mark, i)).filter(c => c !== undefined);
    this.approachDistance = enhanced ? 18 : NORMAL_APPROACH;
    this.maxSteps = Math.ceil((this.approachDistance + Math.max(0, ...this.crossings.map(c => c.length)) / 2) * 1.5 / nav.cellSize);
    this.routes = nav.fields.map(() => new Int16Array(nav.walkable.length));
    this.active = new Int16Array(count);
    this.selected = new Array(count);
    this.exits = new Array(count);
    this.groups = new Int32Array(count).fill(-1);
    if (enhanced && this.crossings.length) {
      const ends = this.crossings.flatMap(c => [c.from, { x: c.from.x + c.ux * c.length, z: c.from.z + c.uz * c.length }]);
      const margin = this.approachDistance + Math.max(...this.crossings.map(c => c.width / 2));
      this.traffic = new CrossingTraffic({
        minX: Math.min(...ends.map(p => p.x)) - margin, maxX: Math.max(...ends.map(p => p.x)) + margin,
        minZ: Math.min(...ends.map(p => p.z)) - margin, maxZ: Math.max(...ends.map(p => p.z)) + margin,
      });
      if (nav.urban && nav.scenario.scramble!.detourSurface?.length) for (const crossing of this.crossings) {
        const mark = nav.scenario.scramble!.crosswalks[crossing.markIndex];
        crossing.detours = new CrossingDetours(nav, this.traffic,
          mark.from, mark.to, mark.width, seed, count, this.waypoints.update, vehicles);
      }
    }
    const { minX, minZ } = nav.scenario.bounds;
    for (let i = 0; i < this.crossings.length; i++) {
      const c = this.crossings[i];
      const halfWidth = c.width / 2;
      for (let cell = 0; cell < nav.walkable.length; cell++) {
        if (!nav.walkable[cell]) continue;
        const dx = minX + (cell % nav.columns + 0.5) * nav.cellSize - c.from.x;
        const dz = minZ + (Math.floor(cell / nav.columns) + 0.5) * nav.cellSize - c.from.z;
        const along = dx * c.ux + dz * c.uz, across = Math.abs(dx * c.uz - dz * c.ux);
        if (along < -this.approachDistance || along > c.length + this.approachDistance || across > halfWidth + this.approachDistance) continue;
        this.nearby[cell] = 1;
        if (Math.abs(along - c.length / 2) <= nav.cellSize && across <= halfWidth) this.midlines[cell] = i + 1;
      }
    }
  }

  private buildCrossing(mark: Marking, markIndex: number): Crossing | undefined {
    const { from, to, width } = mark, length = crossingLength(mark);
    if (!length) return;
    const ux = (to.x - from.x) / length, uz = (to.z - from.z) / length;
    const tracks: Track[] = [], span = Math.max(0, width - 2 * (CROSSING_BODY_CLEARANCE + 0.12));
    const count = Math.max(1, Math.ceil(span / 0.55) + 1);
    for (let k = 0; k < count; k++) {
      const offset = count === 1 ? 0 : span * (k / (count - 1) - 0.5);
      const x = from.x + uz * offset, z = from.z - ux * offset;
      // At skewed curbs, different parts of the same marking land at different distances.
      const landing = (sign: number): number => {
        for (let a = length / 2; a >= 0 && a <= length; a += sign * 0.4) {
          const px = x + a * ux, pz = z + a * uz;
          if (this.nav.scramble!.isSidewalk(px, pz, CROSSING_BODY_CLEARANCE)) return a;
        }
        return NaN;
      };
      const start = landing(-1), end = landing(1);
      if (start < end && this.nav.lineOfSight(x + start * ux, z + start * uz, x + end * ux, z + end * uz, CROSSING_BODY_CLEARANCE)) {
        tracks.push({ offset, start, end,
          startPoint: { x: x + start * ux, z: z + start * uz }, endPoint: { x: x + end * ux, z: z + end * uz },
          forwardCost: 0, reverseCost: 0, forwardUsers: 0, reverseUsers: 0 });
      }
    }
    if (tracks.length) return { markIndex, from, ux, uz, length, width, tracks, forward: 0, reverse: 0,
      forwardGroups: new Map(), reverseGroups: new Map() };
  }

  /** Sample local density alone, without adding a directional counterflow cost. */
  densityAt(x: number, z: number): number | undefined {
    return this.traffic?.cost(x, z, 0, 0);
  }

  /** Refresh entry costs from the previous tick's read-only motion state, before choosing tracks. */
  updateTraffic(agents: AgentData, dt: number): void {
    const traffic = this.traffic;
    if (!traffic || !traffic.update(agents, dt) || !this.densityGuidance) return;
    for (const c of this.crossings) {
      for (const track of c.tracks) {
        const x = c.from.x + c.uz * track.offset, z = c.from.z - c.ux * track.offset;
        const distance = track.end - track.start;
        let forward = 0, reverse = 0;
        // Look just behind the mouth and into the crossing. Closest samples matter most.
        for (const advance of ENTRY_SAMPLES) {
          const offset = Math.min(advance, distance / 2), weight = advance > 3 ? 0.15 : 0.35;
          const a = track.start + offset, b = track.end - offset;
          forward += weight * traffic.cost(x + a * c.ux, z + a * c.uz, c.ux, c.uz);
          reverse += weight * traffic.cost(x + b * c.ux, z + b * c.uz, -c.ux, -c.uz);
        }
        track.forwardCost = forward; track.reverseCost = reverse;
      }
    }
  }

  /** Signed 1-based crossing number; zero off a track. */
  activeCrossing(id: number): number {
    const route = this.active[id];
    return route ? Math.sign(route) * (this.crossings[Math.abs(route) - 1].markIndex + 1) : 0;
  }

  /** Signed trip axis, independent of a turn onto a footprint or a neighbouring stripe.
   * Do not steer the approach queue or a walker already on the far sidewalk. */
  progressAxis(id: number, x: number, z: number, radius: number, out: Direction): Direction | undefined {
    const route = this.active[id];
    if (!route || !this.nav.urban?.occupiesCrossing(x, z, radius)) return;
    const c = this.crossings[Math.abs(route) - 1];
    out.x = Math.sign(route) * c.ux; out.z = Math.sign(route) * c.uz;
    return out;
  }

  /** Decide once at the warning, measuring curb-to-curb progress along the trip axis. */
  runningLanding(id: number, x: number, z: number, target: number): Point2 | undefined {
    let route = this.active[id], track = this.selected[id];
    if (!route) {
      // A walker may have entered the paint on the trip field before acquiring a track.
      // Identify the stripe underfoot and compare its two banks on that same field.
      const costs = this.nav.fields[target].costs;
      let nearest = Infinity;
      for (const [index, c] of this.crossings.entries()) {
        const dx = x - c.from.x, dz = z - c.from.z;
        const along = dx * c.ux + dz * c.uz, offset = dx * c.uz - dz * c.ux;
        if (along < 0 || along > c.length || Math.abs(offset) > c.width / 2 || Math.abs(offset) >= nearest) continue;
        const candidate = nearestTrack(c.tracks, offset);
        const { startPoint, endPoint } = candidate;
        const difference = costs[this.nav.cellAt(startPoint.x, startPoint.z)] - costs[this.nav.cellAt(endPoint.x, endPoint.z)];
        if (!difference) continue;
        route = Math.sign(difference) * (index + 1);
        track = candidate;
        nearest = Math.abs(offset);
      }
    }
    if (!route) return;
    const c = this.crossings[Math.abs(route) - 1];
    const along = (x - c.from.x) * c.ux + (z - c.from.z) * c.uz;
    const travelled = route > 0 ? along - track.start : track.end - along;
    // Positions are stored in Float32. Include the boundary after rounding to map coordinates.
    if (travelled + 1e-5 < 0.2 * (track.end - track.start)) return;
    return c.detours?.plannedLanding(id) ?? (route > 0 ? track.endPoint : track.startPoint);
  }

  /** Metres along the marking's fixed lateral axis, independent of the trip direction. */
  trackOffset(id: number): number | undefined { return this.active[id] ? this.selected[id].offset : undefined; }

  usesDetourSurface(id: number): boolean {
    const route = this.active[id];
    return !!route && !!this.crossings[Math.abs(route) - 1].detours?.usingOutsideRoute(id);
  }

  needsRoadReturn(id: number): boolean {
    const route = this.active[id];
    return !!route && !!this.crossings[Math.abs(route) - 1].detours?.needsReturn(id);
  }

  destinationLanding(id: number): Point2 | undefined {
    const route = this.active[id];
    if (!route) return;
    const crossing = this.crossings[Math.abs(route) - 1];
    return crossing.detours?.plannedLanding(id) ?? (route > 0 ? this.selected[id].endPoint : this.selected[id].startPoint);
  }

  usingRoadDetour(id: number): boolean { return this.usesDetourSurface(id) && !this.needsRoadReturn(id); }

  usingForwardMerge(id: number): boolean {
    const route = this.active[id];
    return !!route && !!this.crossings[Math.abs(route) - 1].detours?.usingForwardMerge(id);
  }

  returnFromBlockedDetour(id: number, x: number, z: number): void {
    const route = this.active[id];
    if (route) this.crossings[Math.abs(route) - 1].detours?.requestReturn(id, x, z);
  }

  crossingWaypoints(): Float32Array { return this.waypoints.read(); }

  /** The intended crossing before a walker joins the queue, including its travel direction. */
  plannedRoute(id: number, x: number, z: number, target: number): number {
    return this.active[id] || this.upcoming(this.nav.cellAt(x, z), target);
  }

  /** A green curb can still yield to an exiting car. At shared corners the
   * physical entrance matters even when the trip uses the adjacent marking. */
  entryHeld(mask: number, x: number, z: number, radius: number, route = 0): boolean {
    if (!mask) return false;
    if (route && (mask & 1 << this.crossings[Math.abs(route) - 1].markIndex)) return true;
    for (const c of this.crossings) {
      if (!(mask & 1 << c.markIndex)) continue;
      const dx = x - c.from.x, dz = z - c.from.z, along = dx * c.ux + dz * c.uz;
      if (along >= -radius && along <= c.length + radius && Math.abs(dx * c.uz - dz * c.ux) <= c.width / 2 + radius) return true;
    }
    return false;
  }

  entrance(route: number): Point2 {
    const c = this.crossings[Math.abs(route) - 1], mark = this.nav.scenario.scramble!.crosswalks[c.markIndex];
    return route > 0 ? mark.from : mark.to;
  }

  /** The authored marking extends into the square. The front row stands at the actual curb along its width. */
  nearestLanding(route: number, x: number, z: number, outgoingSide = false): Point2 {
    const tracks = this.crossings[Math.abs(route) - 1].tracks;
    // Tracks run from negative to positive offset. If only the opposite half is
    // walkable, the end nearest the requested half is still a usable landing.
    let nearest = route > 0 ? tracks[tracks.length - 1].startPoint : tracks[0].endPoint, best = Infinity;
    for (const track of tracks) {
      if (outgoingSide && route * track.offset < 0) continue;
      const point = route > 0 ? track.startPoint : track.endPoint;
      const distance = (point.x - x) ** 2 + (point.z - z) ** 2;
      if (distance < best) { nearest = point; best = distance; }
    }
    return nearest;
  }

  /** The departure point for a red waiting spot. Keep the arrival curb clear for walkers stepping ashore. */
  waitingLanding(route: number, x: number, z: number, curb: Point2): Point2 | undefined {
    const outgoing = this.nearestLanding(route, x, z, true);
    if (Math.hypot(x - curb.x, z - curb.z) < FRONT_ROW_DEPTH
      && Math.hypot(curb.x - outgoing.x, curb.z - outgoing.z) > FRONT_ROW_DEPTH) return;
    return outgoing;
  }

  /** An approach near a neighboring zebra can hit its curb well before reaching this mouth. */
  approachingMouth(route: number, x: number, z: number, curbDistance: number): boolean {
    const landing = this.nearestLanding(route, x, z);
    return Math.hypot(landing.x - x, landing.z - z) <= curbDistance + FRONT_ROW_DEPTH;
  }

  /** Follow the existing route to its first zebra midline. Cache both hits and misses by cell and destination. */
  private upcoming(startCell: number, target: number): number {
    if (!this.nearby[startCell]) return 0;
    const cache = this.routes[target], cached = cache[startCell];
    if (cached) return cached === NO_CROSSING ? 0 : cached;
    const field = this.nav.fields[target];
    let routeCell = startCell, signedCrossing = 0;
    for (let step = 0; step < this.maxSteps && this.nearby[routeCell]; step++) {
      const dx = Math.sign(field.x[routeCell]), dz = Math.sign(field.z[routeCell]);
      if (!dx && !dz) break;
      const crossingIndex = this.midlines[routeCell];
      if (crossingIndex) {
        const crossing = this.crossings[crossingIndex - 1];
        const forward = dx * crossing.ux + dz * crossing.uz;
        if (Math.abs(forward) > 0.35) { signedCrossing = crossingIndex * Math.sign(forward); break; }
      }
      routeCell += dx + dz * this.nav.columns;
    }
    cache[startCell] = signedCrossing || NO_CROSSING;
    return signedCrossing;
  }

  reset(id: number): void {
    this.exits[id] = undefined;
    const route = this.active[id];
    if (!route) return;
    const c = this.crossings[Math.abs(route) - 1];
    c.detours?.reset(id);
    if (route > 0) { c.forward--; this.selected[id].forwardUsers--; }
    else { c.reverse--; this.selected[id].reverseUsers--; }
    const key = this.groups[id];
    if (key >= 0) {
      const groups = route > 0 ? c.forwardGroups : c.reverseGroups;
      const group = groups.get(key)!;
      group.members--;
      if (group.members === 0) groups.delete(key);
      this.groups[id] = -1;
    }
    this.active[id] = 0;
  }

  /** On the road-to-sidewalk step, trade the old track for a short leg toward the trip destination. */
  finishCrossing(id: number, x: number, z: number, target: number, radius: number, crossedOnClearance = false,
    bypassLanding?: Point2): void {
    const route = this.active[id], crossing = route && this.crossings[Math.abs(route) - 1];
    const reachedFarBank = crossing && Math.sign(route) * ((x - crossing.from.x) * crossing.ux
      + (z - crossing.from.z) * crossing.uz - crossing.length / 2) > 0;
    const landing = bypassLanding ?? (crossing ? crossing.detours?.plannedLanding(id) : undefined);
    this.reset(id);
    const sidewalk = this.nav.urban?.sidewalks;
    if ((!reachedFarBank && !crossedOnClearance) || !sidewalk || !sidewalk.nearest(x, z, radius + 0.5, this.curb)) return;

    const goal = this.nav.scenario.targets[target];
    if (Math.hypot(goal.x - x, goal.z - z) <= EXIT_DISTANCE && sidewalk.lineInside(x, z, goal.x, goal.z, radius)) return;
    const next = this.upcoming(this.nav.cellAt(x, z), target);
    if (next && Math.abs(next) !== Math.abs(route)) {
      const entry = this.nearestLanding(next, x, z);
      if (Math.hypot(entry.x - x, entry.z - z) <= EXIT_DISTANCE && sidewalk.lineInside(x, z, entry.x, entry.z, radius)) return;
    }
    // Finish the chosen gap on this sidewalk. If avoidance deposited the runner far from the
    // bypass endpoint, leave this curb toward the trip instead of walking back across the queue.
    if (landing && (landing.x - x) * this.curb.x + (landing.z - z) * this.curb.z > 0
      && (!bypassLanding || Math.hypot(landing.x - x, landing.z - z) <= EXIT_DISTANCE)
      && sidewalk.lineInside(x, z, landing.x, landing.z, radius)) {
      this.exits[id] = { ...landing, remainingDistance: Math.hypot(landing.x - x, landing.z - z), reviewIn: 2 };
      return;
    }
    // From just inside the curb, compare body-clear steps inland on the actual trip's distance field.
    // The same point may lead left along the sidewalk for one destination and right for another.
    const field = this.nav.fields[target];
    let best = Infinity;
    for (const { forward, side } of EXIT_DIRECTIONS) {
      const ux = forward * this.curb.x + side * this.curb.z, uz = forward * this.curb.z - side * this.curb.x;
      const px = x + EXIT_DISTANCE * ux, pz = z + EXIT_DISTANCE * uz;
      if (!sidewalk.lineInside(x, z, px, pz, radius)) continue;
      const cost = field.costs[this.nav.cellAt(px, pz)] * this.nav.cellSize
        + (this.traffic?.cost(px, pz, ux, uz) ?? 0);
      if (cost < best) { best = cost; this.exits[id] = { x: px, z: pz, remainingDistance: EXIT_DISTANCE, reviewIn: 2 }; }
    }
  }

  guideExit(id: number, x: number, z: number, radius: number, out: Direction, dt = FIXED_DT): boolean {
    const exit = this.exits[id];
    if (!exit) return false;
    const dx = exit.x - x, dz = exit.z - z, distance = Math.hypot(dx, dz);
    exit.reviewIn -= dt;
    const stalled = exit.reviewIn <= 0 && exit.remainingDistance - distance < radius;
    if (distance <= radius + 0.2 || stalled || !this.nav.urban!.sidewalks.lineInside(x, z, exit.x, exit.z, radius)) {
      this.exits[id] = undefined;
      return false;
    }
    if (exit.reviewIn <= 0) { exit.remainingDistance = distance; exit.reviewIn = 2; }
    out.x = dx / distance; out.z = dz / distance;
    return true;
  }

  private canApproach(c: Crossing, track: Track, sign: number, x: number, z: number, radius: number): boolean {
    if (!this.nav.scramble!.isSidewalk(x, z, radius)) return true;
    const entry = sign > 0 ? track.start : track.end;
    const entryX = c.from.x + c.ux * entry + c.uz * track.offset;
    const entryZ = c.from.z + c.uz * entry - c.ux * track.offset;
    return Math.hypot(entryX - x, entryZ - z) <= this.approachDistance &&
      (!this.nav.urban || this.nav.urban.sidewalks.lineInside(x, z, entryX, entryZ, radius));
  }

  /** Walk to a visible part of the curb. A short approach and few people already committed
   * to that file make it quicker to enter; opposing streams prefer different sides. */
  private entryTrack(c: Crossing, seedTrack: Track, sign: number, share: number, x: number, z: number, radius: number) {
    const first = c.tracks[0].offset, last = c.tracks[c.tracks.length - 1].offset;
    const split = sign > 0 ? last - share * (last - first) : first + share * (last - first);
    let best: Track | undefined, withoutTraffic: Track | undefined, bestCost = Infinity, bestBase = Infinity;
    for (const candidate of c.tracks) {
      const curb = sign > 0 ? candidate.startPoint : candidate.endPoint;
      const distance = Math.hypot(curb.x - x, curb.z - z);
      if (distance > this.approachDistance) continue;
      const people = sign > 0 ? candidate.forwardUsers : candidate.reverseUsers;
      const wrongSide = Math.max(0, sign * (split - candidate.offset));
      const base = distance + 0.85 * people + 2.8 * wrongSide + 0.14 * Math.abs(candidate.offset - seedTrack.offset);
      const cost = base + 2 * (sign > 0 ? candidate.forwardCost : candidate.reverseCost);
      if (base >= bestBase && cost >= bestCost) continue;
      if (this.nav.urban && !this.nav.urban.sidewalks.lineInside(x, z, curb.x, curb.z, radius)) continue;
      if (base < bestBase) { bestBase = base; withoutTraffic = candidate; }
      if (cost < bestCost) { bestCost = cost; best = candidate; }
    }
    return best && { track: best, withoutTraffic: withoutTraffic! };
  }

  guide(id: number, generation: number, x: number, z: number, target: number, radius: number, out: Direction,
    groupKey = -1, groupOffset = 0, queuedRoute = 0, allowDetour = false, urgent = false): boolean {
    // People can be several places sideways from the track they chose before a long red.
    // Previous waiters get one new entrance choice at release, while people on the road keep theirs.
    if (this.enhanced && queuedRoute && allowDetour && this.active[id] === queuedRoute && this.nav.scramble!.isSidewalk(x, z, radius)) this.reset(id);
    const activeCrossing = this.active[id];
    const signedCrossing = activeCrossing || queuedRoute || this.plannedRoute(id, x, z, target);
    if (!signedCrossing) return false;
    const crossing = this.crossings[Math.abs(signedCrossing) - 1], sign = Math.sign(signedCrossing);
    if (!allowDetour && crossing.detours) {
      if (crossing.detours.usingOutsideRoute(id) && !this.nav.urban!.isWalkable(x, z, radius)) {
        crossing.detours.requestReturn(id, x, z);
      } else crossing.detours.reset(id);
    }
    const along = (x - crossing.from.x) * crossing.ux + (z - crossing.from.z) * crossing.uz;
    const positionAcross = (x - crossing.from.x) * crossing.uz - (z - crossing.from.z) * crossing.ux;
    // Keep the current trip direction when a different marking is still underfoot.
    if (!activeCrossing && (along < -radius || along > crossing.length + radius || Math.abs(positionAcross) > crossing.width / 2 + radius)
      && !this.nav.scramble!.isSidewalk(x, z, radius)) return false;
    if (sign * (along - crossing.length / 2) > 0 && this.nav.scramble!.isSidewalk(x, z, radius)) {
      // A track can also be requested from a stale queue while the person is already across.
      if (activeCrossing) this.reset(id);
      return false;
    }
    let track = this.selected[id];
    let center = 0, diverted = false;
    const groups = sign > 0 ? crossing.forwardGroups : crossing.reverseGroups;
    if (!activeCrossing) {
      const rng = new Random(this.seed ^ Math.imul((groupKey >= 0 ? groupKey : id) + 1, 0x9e3779b1)
        ^ Math.imul((groupKey >= 0 ? 0 : generation) + 1, 0x85ebca77) ^ Math.imul(Math.abs(signedCrossing), 0x27d4eb2d));
      // Opposing groups keep to their passing side in proportion to their size.
      // One-way traffic uses the full stripe. Established tracks stay in place.
      const opposing = sign > 0 ? crossing.reverse : crossing.forward;
      const share = 1 - opposing / (crossing.forward + crossing.reverse + 2);
      const position = rng.next() * share;
      const rank = sign > 0 ? 1 - position : position;
      const tracks = crossing.tracks;
      const seedTrack = tracks[Math.min(tracks.length - 1, Math.floor(rank * tracks.length))];
      const assigned = groupKey >= 0 ? groups.get(groupKey) : undefined;
      let withoutTraffic = seedTrack;
      track = seedTrack;
      if (this.enhanced && !assigned && this.nav.scramble!.isSidewalk(x, z, radius)) {
        const choice = this.entryTrack(crossing, seedTrack, sign, share, x, z, radius);
        if (!choice) return false;
        track = choice.track; withoutTraffic = choice.withoutTraffic;
      }
      diverted = track !== withoutTraffic;
      if (groupKey >= 0) {
        center = assigned?.center ?? groupCenter(tracks, track.offset);
        track = nearestTrack(tracks, center + sign * groupOffset);
        if (diverted) diverted = track !== nearestTrack(tracks, groupCenter(tracks, withoutTraffic.offset) + sign * groupOffset);
      }
      if (!this.canApproach(crossing, track, sign, x, z, radius)) return false;
    }
    const guided = allowDetour && (activeCrossing || this.nav.scramble!.isSidewalk(x, z, radius))
      && crossing.detours?.guide(id, generation, sign, along, positionAcross, track.offset,
        sign > 0 ? track.start : crossing.length - track.end,
        sign > 0 ? track.end : crossing.length - track.start, target, x, z, radius, groupKey >= 0, urgent, out);
    if (!guided && !this.aimAtTrack(crossing, track, sign, along, x, z, radius, !!activeCrossing, out)) return false;
    if (!activeCrossing) {
      this.selected[id] = track; this.active[id] = signedCrossing;
      if (signedCrossing > 0) { crossing.forward++; track.forwardUsers++; }
      else { crossing.reverse++; track.reverseUsers++; }
      if (groupKey >= 0) {
        const group = groups.get(groupKey);
        if (group) group.members++; else groups.set(groupKey, { center, members: 1 });
        this.groups[id] = groupKey;
      }
      if (diverted) this.densityDiversions++;
    }
    return true;
  }

  private aimAtTrack(crossing: Crossing, track: Track, sign: number, along: number, x: number, z: number,
    radius: number, active: boolean, out: Direction): boolean {
    const trackX = crossing.from.x + crossing.uz * track.offset, trackZ = crossing.from.z - crossing.ux * track.offset;
    // Merge gradually when arriving on a different track, maintaining forward progress.
    const lateralError = (x - trackX) * crossing.uz - (z - trackZ) * crossing.ux;
    const lookahead = Math.max(2.6, 1.6 * Math.abs(lateralError));
    let ahead = Math.max(track.start, Math.min(track.end, along + sign * lookahead));
    let aimX = trackX + crossing.ux * ahead, aimZ = trackZ + crossing.uz * ahead;
    // The aim point is inside the chosen zebra. Intersect the approach segment
    // with its length and usable width, and keep everything before that first
    // intersection on the sidewalk, including at corners shared by two zebras.
    const sidewalk = this.nav.urban?.sidewalks;
    let leavesSidewalkEarly = false;
    if (sidewalk && sidewalk.contains(x, z, radius)) {
      const across = lateralError + track.offset, usableHalfWidth = crossing.width / 2 - radius;
      let entryFraction = 0;
      if (along < 0) entryFraction = -along / (ahead - along);
      if (along > crossing.length) entryFraction = (crossing.length - along) / (ahead - along);
      if (Math.abs(across) > usableHalfWidth) entryFraction = Math.max(entryFraction, (Math.abs(across) - usableHalfWidth) / Math.abs(lateralError));
      if (entryFraction > 0) {
        const firstX = x + (aimX - x) * entryFraction, firstZ = z + (aimZ - z) * entryFraction;
        leavesSidewalkEarly = !sidewalk.lineInside(x, z, firstX, firstZ, radius);
      }
    }
    // A walker displaced by a neighbor can steer straight back to their own
    // track without admitting a new trip or sidewalk approach through the margin.
    if (leavesSidewalkEarly || !this.nav.lineOfSight(x, z, aimX, aimZ, radius, active)) {
      // Approaching from the side may require following the sidewalk up to the mouth first.
      ahead = sign > 0 ? track.start : track.end;
      if (sign * (ahead - along) < -2.6) return false;
      aimX = trackX + crossing.ux * ahead; aimZ = trackZ + crossing.uz * ahead;
      if ((leavesSidewalkEarly && !sidewalk!.lineInside(x, z, aimX, aimZ, radius)) || !this.nav.lineOfSight(x, z, aimX, aimZ, radius, active)) return false;
    }
    const distance = Math.hypot(aimX - x, aimZ - z);
    if (distance < 0.05) return false;
    out.x = (aimX - x) / distance; out.z = (aimZ - z) / distance;
    return true;
  }
}
