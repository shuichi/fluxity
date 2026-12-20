import type { AgentData } from './AgentData';
import type { Direction } from './Navigation';
import type { Velocity } from './Steering';

const MAX_PLANES = 12;
const EPS = 1e-8;
// Allow a little more lateral travel between approaching umbrellas.
const LATERAL_STEP_SECONDS = 1;
// Opposed walkers share a planning interval. Individual attention spans
// otherwise put the same encounter on a braking cap for one and a tangent
// for the other, just as they start to choose a side.
const ONCOMING_SECONDS = 2.25;
export const PEDESTRIAN_ACCELERATION = 3.8;

/** First entry of a relative velocity into the finite-horizon velocity obstacle of two discs. */
export function collisionTime(px: number, pz: number, vx: number, vz: number, radius: number, horizon: number): number {
  const separation = px * px + pz * pz - radius * radius;
  if (separation <= 0) return 0;
  const approach = px * vx + pz * vz, speed2 = vx * vx + vz * vz;
  if (approach <= 0 || speed2 < EPS) return Infinity;
  const discriminant = approach * approach - speed2 * separation;
  if (discriminant < 0) return Infinity;
  const entry = separation / (approach + Math.sqrt(discriminant));
  return entry <= horizon ? entry : Infinity;
}

/** Project a target onto both the speed disc and the one-step acceleration disc. */
function reachableVelocity(tx: number, tz: number, vx: number, vz: number, speed: number, delta: number, out: Velocity): void {
  const magnitude = Math.hypot(tx, tz), speedScale = magnitude > speed ? speed / magnitude : 1;
  let x = tx * speedScale, z = tz * speedScale;
  if ((x - vx) ** 2 + (z - vz) ** 2 > delta * delta + EPS) {
    const distance = Math.hypot(tx - vx, tz - vz);
    const accelerationScale = distance > delta ? delta / distance : 1;
    x = vx + (tx - vx) * accelerationScale; z = vz + (tz - vz) * accelerationScale;
    if (x * x + z * z > speed * speed + EPS) {
      // Both individual projections missed the lens. Its closest point is a circle intersection.
      const centers = Math.hypot(vx, vz), ux = vx / centers, uz = vz / centers;
      const along = (speed * speed + centers * centers - delta * delta) / (2 * centers);
      const across = Math.sqrt(Math.max(0, speed * speed - along * along)) * (tz * ux < tx * uz ? -1 : 1);
      x = ux * along - uz * across; z = uz * along + ux * across;
    }
  }
  out.x = x; out.z = z;
}

/** Scratch space reused for one pedestrian at a time in the worker. */
export class ReciprocalAvoidance {
  private count = 0;
  /** Closest oncoming walker requiring a correction, for an early glance. */
  oncomingTarget = -1;
  private readonly ids = new Int32Array(MAX_PLANES);
  private readonly radii = new Float64Array(MAX_PLANES);
  private readonly ranks = new Float64Array(MAX_PLANES);
  private readonly nx = new Float64Array(MAX_PLANES + 1);
  private readonly nz = new Float64Array(MAX_PLANES + 1);
  private readonly offsets = new Float64Array(MAX_PLANES + 1);
  private readonly preferred: Velocity = { x: 0, z: 0 };

  reset(): void { this.count = 0; }

  /** Earliest predicted contacts take precedence, followed by the nearest other bodies. */
  consider(id: number, distance: number, entry: number, horizon: number, radius: number): void {
    const rank = Number.isFinite(entry) ? entry + distance * 0.0001 : horizon + 1 + distance;
    let at = this.count;
    if (at === MAX_PLANES) {
      if (rank >= this.ranks[at - 1]) return;
      at--;
    } else this.count++;
    while (at > 0 && rank < this.ranks[at - 1]) {
      this.ranks[at] = this.ranks[at - 1]; this.ids[at] = this.ids[at - 1]; this.radii[at] = this.radii[at - 1]; at--;
    }
    this.ranks[at] = rank; this.ids[at] = id; this.radii[at] = radius;
  }

  private makePlanes(id: number, agents: AgentData, horizon: number, dt: number,
    stationary: Uint8Array | undefined, passSide: number, steppingAside: boolean): void {
    const state = agents.current, vx = state.vx[id], vz = state.vz[id];
    this.oncomingTarget = -1;
    let nearest2 = Infinity;
    for (let i = 0; i < this.count; i++) {
      const j = this.ids[i], fixed = !!stationary?.[j];
      const px = state.x[j] - state.x[id], pz = state.z[j] - state.z[id];
      const rx = vx - state.vx[j], rz = vz - state.vz[j];
      const distance2 = px * px + pz * pz, radius = steppingAside ? agents.radius[id] + agents.radius[j] + 0.035 : this.radii[i];
      const overlapping = distance2 <= radius * radius;
      const oncoming = !fixed && vx * state.vx[j] + vz * state.vz[j] < -0.5 && px * rx + pz * rz > 0;
      const invTime = 1 / (overlapping ? dt : oncoming ? ONCOMING_SECONDS : horizon);
      const wx = rx - px * invTime, wz = rz - pz * invTime;
      const w2 = wx * wx + wz * wz, dot = wx * px + wz * pz;
      let nx: number, nz: number, correction: number;
      if (overlapping || (dot < 0 && dot * dot > radius * radius * w2)) {
        // The nearest boundary of the truncated cone is on its circular cap.
        const w = Math.sqrt(w2);
        if (w > EPS) { nx = wx / w; nz = wz / w; }
        else if (distance2 > EPS) { const d = Math.sqrt(distance2); nx = -px / d; nz = -pz / d; }
        else { nx = id < j ? 1 : -1; nz = 0; }
        correction = radius * invTime - w;
      } else {
        // The two straight legs are tangent to the cap. A centered encounter uses the held passing side.
        const cross = px * wz - pz * wx;
        const side = Math.abs(cross) < EPS ? (passSide < 0 ? 1 : -1) : Math.sign(cross);
        const leg = Math.sqrt(Math.max(0, distance2 - radius * radius));
        nx = (-px * radius - side * pz * leg) / distance2;
        nz = (-pz * radius + side * px * leg) / distance2;
        correction = -(nx * rx + nz * rz);
      }
      this.nx[i] = nx; this.nz[i] = nz;
      this.offsets[i] = nx * vx + nz * vz + (fixed ? 1 : 0.5) * correction;
      if (oncoming && correction > EPS && distance2 < nearest2) {
        this.oncomingTarget = j;
        nearest2 = distance2;
      }
    }
  }

  /** Project onto one active boundary, clipped by both discs and every earlier half-plane. */
  private projectBoundary(i: number, vx: number, vz: number, speed: number, delta: number, slack: number, out: Velocity): boolean {
    const nx = this.nx[i], nz = this.nz[i], offset = this.offsets[i] - slack;
    // Points on the line are offset * normal + t * tangent, with tangent = (-nz, nx).
    const speedSpan2 = speed * speed - offset * offset;
    const normalGap = offset - nx * vx - nz * vz;
    const deltaSpan2 = delta * delta - normalGap * normalGap;
    if (Math.min(speedSpan2, deltaSpan2) < -EPS) return false;
    const speedSpan = Math.sqrt(Math.max(0, speedSpan2)), deltaSpan = Math.sqrt(Math.max(0, deltaSpan2));
    const center = -nz * vx + nx * vz;
    let lower = Math.max(-speedSpan, center - deltaSpan), upper = Math.min(speedSpan, center + deltaSpan);
    for (let j = 0; j < i; j++) {
      const slope = -this.nx[j] * nz + this.nz[j] * nx;
      const gap = this.offsets[j] - slack - offset * (this.nx[j] * nx + this.nz[j] * nz);
      if (Math.abs(slope) < EPS) { if (gap > EPS) return false; }
      else if (slope > 0) lower = Math.max(lower, gap / slope);
      else upper = Math.min(upper, gap / slope);
    }
    if (lower > upper + EPS) return false;
    const t = Math.max(lower, Math.min(upper, -nz * this.preferred.x + nx * this.preferred.z));
    out.x = offset * nx - t * nz; out.z = offset * nz + t * nx;
    return true;
  }

  private project(vx: number, vz: number, speed: number, delta: number, slack: number, out: Velocity): boolean {
    out.x = this.preferred.x; out.z = this.preferred.z;
    for (let i = 0; i < this.count; i++) {
      if (this.nx[i] * out.x + this.nz[i] * out.z < this.offsets[i] - slack - EPS
        && !this.projectBoundary(i, vx, vz, speed, delta, slack, out)) return false;
    }
    return true;
  }

  /** A slow pair can already be facing each other at arm's length. At that
   * point their measured velocities no longer identify them as opposing.
   * Keep the side already opening, with a common local tie-break head-on. */
  private passingSide(id: number, agents: AgentData, axis: Direction): number {
    const s = agents.current;
    if (s.vx[id] * axis.x + s.vz[id] * axis.z >= 0.45) return 0;
    const drift = s.vx[id] * axis.z - s.vz[id] * axis.x;
    let nearest = 1.8, side = 0;
    for (let i = 0; i < this.count; i++) {
      const j = this.ids[i], dx = s.x[j] - s.x[id], dz = s.z[j] - s.z[id];
      const ahead = dx * axis.x + dz * axis.z, across = dx * axis.z - dz * axis.x;
      if (ahead <= 0 || ahead >= nearest || Math.abs(across) >= agents.radius[id] + agents.radius[j] + 0.12
        || s.vx[j] * axis.x + s.vz[j] * axis.z >= 0.2) continue;
      nearest = ahead;
      if (Math.abs(drift) > 0.18) return Math.sign(drift);
      side = across > 0.08 ? -1 : 1;
    }
    return side;
  }

  solve(id: number, agents: AgentData, desiredX: number, desiredZ: number, speedLimit: number, dt: number,
    horizon: number, stationary: Uint8Array | undefined, passSide: number, umbrellaRadius: number,
    out: Velocity, crossingBearing?: Direction, axis?: Direction, pace = speedLimit): void {
    const vx = agents.current.vx[id], vz = agents.current.vz[id], delta = PEDESTRIAN_ACCELERATION * dt;
    const speed = Math.max(speedLimit, Math.hypot(vx, vz) - delta);
    // Recover promptly between the more frequent corrections for wide umbrellas.
    // The speed and acceleration discs still apply to every step.
    const blend = Math.min(1, dt / (umbrellaRadius > 0 ? 0.2 : 0.3));
    const side = axis && pace > 0 ? this.passingSide(id, agents, axis) : 0;
    if (axis && side) {
      // Plan one short diagonal step. Reserve body width, and let the
      // neighbouring walkers constrain which part of that step is possible.
      const forward = Math.min(0.65, pace), lateral = side * Math.min(0.45, pace);
      desiredX = axis.x * forward + axis.z * lateral;
      desiredZ = axis.z * forward - axis.x * lateral;
      horizon = 0.85;
      crossingBearing = undefined;
    }
    // When a new gap opens on the opposite side, finish the current
    // lateral step before turning. Only change the preference: a collision
    // constraint can still demand an immediate change of direction.
    if (axis && crossingBearing) {
      const drift = vx * axis.z - vz * axis.x;
      const lateral = desiredX * axis.z - desiredZ * axis.x;
      if (Math.abs(drift) > 0.02 && drift * lateral < 0) {
        const correction = 0.5 * drift - lateral;
        desiredX += axis.z * correction; desiredZ -= axis.x * correction;
      }
    }
    reachableVelocity(vx + (desiredX - vx) * blend, vz + (desiredZ - vz) * blend, vx, vz, speed, delta, this.preferred);
    this.makePlanes(id, agents, horizon, dt, stationary, passSide, !!side);
    if (this.project(vx, vz, speed, delta, 0, out)) {
      if (crossingBearing) {
        const sideX = crossingBearing.z, sideZ = -crossingBearing.x;
        const actualSide = vx * sideX + vz * sideZ;
        const acceptedSide = out.x * sideX + out.z * sideZ;
        // Return gradually if already moving sideways; leave acceleration for forward progress.
        const step = Math.max(agents.radius[id], umbrellaRadius * 1.25);
        const limit = Math.max(step / LATERAL_STEP_SECONDS, Math.abs(actualSide) - delta * 0.5);
        if (Math.abs(acceptedSide) > limit + EPS) {
          const i = this.count, sign = Math.sign(acceptedSide);
          this.nx[i] = -sign * sideX; this.nz[i] = -sign * sideZ; this.offsets[i] = -limit;
          // A blocked or unreachable line leaves the previously accepted ORCA velocity in out.
          this.projectBoundary(i, vx, vz, speed, delta, 0, out);
        }
      }
    } else {
      this.relax(vx, vz, speed, delta, out);
    }
    if (axis && out.x * axis.x + out.z * axis.z < 0) {
      // Do not take on the velocity of an opposing stream. Recover from any
      // existing reverse motion within the acceleration and speed discs.
      // DoorwayClearance still checks the actual step against every body.
      const across = out.x * axis.z - out.z * axis.x;
      reachableVelocity(across * axis.z, -across * axis.x, vx, vz, speed, delta, out);
    }
  }

  private relax(vx: number, vz: number, speed: number, delta: number, out: Velocity): void {
    // A dense queue or late detection can make the half-planes incompatible with limited acceleration.
    // Find the least common relaxation to within 1/256 of the initial maximum velocity violation.
    let lower = 0, upper = 0;
    for (let i = 0; i < this.count; i++) {
      upper = Math.max(upper, this.offsets[i] - this.nx[i] * this.preferred.x - this.nz[i] * this.preferred.z);
    }
    let bestX = this.preferred.x, bestZ = this.preferred.z;
    for (let attempt = 0; attempt < 8; attempt++) {
      const middle = (lower + upper) * 0.5;
      if (this.project(vx, vz, speed, delta, middle, out)) {
        bestX = out.x; bestZ = out.z; upper = middle;
      } else lower = middle;
    }
    out.x = bestX; out.z = bestZ;
  }
}
