import type { UrbanGeometry } from './UrbanGeometry';
import { FIXED_DT, UMBRELLA_RADIUS, type Scenario, type SimulationSettings } from '../types';
import type { AgentData } from './AgentData';
import type { Direction, Navigation } from './Navigation';
import type { EncounterState } from './EncounterState';
import type { SpatialGrid } from './SpatialGrid';
import { collisionTime, ReciprocalAvoidance } from './ReciprocalAvoidance';

const MAX_CANDIDATES = 96;
const FORWARD_SPEED = [1, 0.88, 0.88, 0.35] as const;
const SIDE_SPEED = [0, 0.64, -0.64, 0] as const;
const GAZE_LEAD_SECONDS = 0.12;
const MAX_SCAN_RINGS = 4;
// Visit the walker's own cell first when a longer horizon includes densely occupied distant cells.
const gridRings = Array.from({ length: (2 * MAX_SCAN_RINGS + 1) ** 2 }, (_, i) => ({
  x: i % (2 * MAX_SCAN_RINGS + 1) - MAX_SCAN_RINGS,
  z: Math.floor(i / (2 * MAX_SCAN_RINGS + 1)) - MAX_SCAN_RINGS,
})).sort((a, b) => Math.max(Math.abs(a.x), Math.abs(a.z)) - Math.max(Math.abs(b.x), Math.abs(b.z))
  || (a.x * a.x + a.z * a.z) - (b.x * b.x + b.z * b.z));

export interface Velocity { x: number; z: number }

function limitSpeed(vx: number, vz: number, limit: number, result: Velocity): void {
  const speed = Math.hypot(vx, vz);
  if (speed > limit && speed > 0) { vx *= limit / speed; vz *= limit / speed; }
  result.x = vx; result.z = vz;
}

/** Current crossing waypoints, in world coordinates. A missing waypoint uses NaN. */
export interface CrossingPriority {
  readonly clearing: Uint8Array;
  readonly roadAccess: Uint8Array;
  readonly blocked: Uint8Array;
  readonly waypointX: Float32Array;
  readonly waypointZ: Float32Array;
}

export interface AvoidanceContext {
  reciprocal?: boolean;
  /** Smoothed number of people per square metre around a Shibuya crosser. */
  crossingDensity?: number;
  /** Along the occupied marking, or along a planned road detour through it. */
  crossingBearing?: Direction;
  /** Toward the destination bank while a guarded crossing is in progress. */
  progressAxis?: Direction;
  /** A follower braking behind a leader still participates in reciprocal avoidance. */
  followingTrail?: boolean;
  holdingAtSignal?: boolean;
  queueNeighborsFirst?: boolean;
  /** This route may use the shared intersection road surface. */
  roadAccess?: boolean;
  speedLimit?: number;
  dt?: number;
  /** Neighbors committed to a stationary activity cannot share a course correction. */
  stationary?: Uint8Array;
  /** Anticipate a runner approaching at this speed even when this walker is slow. */
  anticipationSpeed?: number;
}

export interface LocalAvoidance {
  /** The most recent compute call chose to clear space for a walker leaving the road. */
  readonly yieldingAtCurb?: boolean;
  /** This pedestrian is passing someone at a zebra edge or returning from its margin. */
  readonly allowCrossingMargin?: boolean;
  /** The result already respects this tick's acceleration and speed discs. */
  readonly resolvedNextVelocity?: boolean;
  compute(id: number, agents: AgentData, grid: SpatialGrid, direction: Direction, settings: SimulationSettings,
    result: Velocity, speedScale?: number, sidewalkOnly?: boolean, context?: AvoidanceContext): void;
}

export class Steering implements LocalAvoidance {
  candidateChecks = 0;
  resolvedNextVelocity = false;
  private readonly reciprocal = new ReciprocalAvoidance();
  yieldingAtCurb = false;
  allowCrossingMargin = false;
  private readonly wallPush = { x: 0, z: 0 };
  constructor(private readonly scenario: Scenario, private readonly urban?: UrbanGeometry,
    private readonly doorwayCells?: Uint8Array, private readonly encounters?: EncounterState,
    private readonly navigation?: Navigation, private readonly crossing?: CrossingPriority) {}
  private readonly neighbors = new Int32Array(MAX_CANDIDATES);
  private readonly costs = new Float64Array(4);

  /** Compare future clearances only on encounter onset and when a held decision is due for review. */
  private chooseManeuver(id: number, agents: AgentData, count: number, dirX: number, dirZ: number,
    speed: number, sidewalkOnly: boolean, roadAccess: boolean, umbrellaWidth: number): void {
    const e = this.encounters!, s = agents.current, x = s.x[id], z = s.z[id], oldSide = e.passSide[id];
    const horizon = e.horizon[id];
    for (let option = 0; option < 4; option++) {
      const side = SIDE_SPEED[option], forward = FORWARD_SPEED[option];
      const vx = (dirX * forward + dirZ * side) * speed, vz = (dirZ * forward - dirX * side) * speed;
      // Deviating costs some progress. A little extra cost on the left resolves a symmetric encounter.
      let cost = option === 0 ? 0 : option === 3 ? e.brakingCost[id] : side > 0 ? 0.08 : 0.25;
      if (oldSide && Math.sign(side) !== oldSide) cost += 0.36;
      let risk = 0;
      for (let k = 0; k < count; k++) {
        const other = this.neighbors[k], dx = s.x[other] - x, dz = s.z[other] - z;
        // Someone following us cannot take the gap in front; nearby bodies still exert separation below.
        if (dx * dirX + dz * dirZ < -0.3) continue;
        const rvx = vx - s.vx[other], rvz = vz - s.vz[other], approach = dx * rvx + dz * rvz;
        if (approach <= 0) continue;
        const t = Math.min(horizon, approach / (rvx * rvx + rvz * rvz));
        const px = dx - rvx * t, pz = dz - rvz * t;
        const spacing = Math.max(agents.radius[id] + agents.radius[other], umbrellaWidth), clearance = spacing + 0.34;
        const separation2 = px * px + pz * pz;
        if (separation2 < clearance * clearance) {
          const separation = Math.sqrt(separation2);
          const proximity = (1 - separation / clearance) * (1.8 - 0.6 * t / horizon);
          // When both trials predict contact, walking into it at full speed is costlier than yielding.
          risk = Math.max(risk, proximity + Math.max(0, 1 - separation / spacing) * forward * 0.5);
        }
      }
      this.costs[option] = cost + risk;
    }
    // Sweep in order of preference. An unobstructed first choice needs just one geometry query.
    let chosen = 3;
    for (let attempt = 0; attempt < 4; attempt++) {
      let best = 0;
      for (let option = 1; option < 4; option++) if (this.costs[option] < this.costs[best]) best = option;
      const step = speed * 0.65, side = SIDE_SPEED[best], forward = FORWARD_SPEED[best];
      const tx = x + (dirX * forward + dirZ * side) * step, tz = z + (dirZ * forward - dirX * side) * step;
      if (!this.navigation || this.canStep(x, z, tx, tz, agents.radius[id] + 0.015, sidewalkOnly, side !== 0, roadAccess)) {
        chosen = best; break;
      }
      this.costs[best] = Infinity;
    }
    e.passSide[id] = Math.sign(SIDE_SPEED[chosen]);
    e.yielding[id] = chosen === 3 ? 1 : 0;
    e.reconsiderIn[id] = 0.42 + (horizon - 1.4) * 0.45;
  }

  private canStep(x: number, z: number, tx: number, tz: number, radius: number, sidewalkOnly: boolean, passing: boolean, roadAccess: boolean): boolean {
    const b = this.scenario.bounds;
    if (tx < b.minX + radius || tx > b.maxX - radius || tz < b.minZ + radius || tz > b.maxZ - radius) return false;
    if (this.urban) {
      if (sidewalkOnly) return this.urban.sidewalks.lineInside(x, z, tx, tz, radius);
      if (roadAccess) return this.urban.detourLine(x, z, tx, tz, radius);
      if (passing && this.urban.canPassOnCrossing(x, z, radius)) return this.urban.crossingLine(x, z, tx, tz, radius);
      return this.urban.lineWalkable(x, z, tx, tz, radius);
    }
    const nav = this.navigation!;
    return (!sidewalkOnly || !nav.scramble || nav.scramble.isSidewalk(tx, tz, radius))
      && nav.lineOfSight(x, z, tx, tz, radius);
  }

  compute(id: number, agents: AgentData, grid: SpatialGrid, direction: Direction, settings: SimulationSettings, result: Velocity, speedScale = 1, sidewalkOnly = false, context?: AvoidanceContext): void {
    this.resolvedNextVelocity = false;
    this.yieldingAtCurb = false;
    this.allowCrossingMargin = false;
    const state = agents.current;
    const x = state.x[id], z = state.z[id], dirX = direction.x, dirZ = direction.z;
    const preferredSpeed = agents.preferredSpeed[id] * speedScale;
    let pushX = 0, pushZ = 0, lateral = 0, brake = 0;
    const cell = grid.cells[id], cx = cell % grid.columns, cz = Math.floor(cell / grid.columns);
    let yieldX = 0, yieldZ = 0, yieldWeight = 0;
    const curb = sidewalkOnly ? this.crossing : undefined;
    const nearDoorway = this.doorwayCells?.[cell];
    const encounters = this.encounters;
    const holding = context?.holdingAtSignal;
    const avoidance = settings.avoidanceStrength;
    // Umbrellas expand interpersonal clearances only. During road clearance the
    // priority is to reach the sidewalk, even if neighboring canopies overlap.
    const umbrellaWidth = settings.rain && avoidance > 0 && !this.crossing?.clearing[id] ? 2 * UMBRELLA_RADIUS : 0;
    const brakingDistance = 1.8 + umbrellaWidth * 0.5;
    const mayChoose = !holding && !!encounters && !nearDoorway && avoidance > 0 && preferredSpeed > 0;
    const reciprocal = !holding && !!context?.reciprocal && avoidance > 0 && !sidewalkOnly && !nearDoorway
      && !this.crossing?.clearing[id] && !context.stationary?.[id] && (preferredSpeed > 0 || !!context.followingTrail);
    const marginScale = Math.min(1.5, avoidance);
    const padding = 0.09 * marginScale;
    const passingPadding = (0.10 * (1 - Math.min(1, context?.crossingDensity ?? 0))
      + (encounters?.closeMargin[id] ?? 0.02)) * marginScale;
    const waitingPadding = context?.queueNeighborsFirst ? 0.06 : 0;
    const personalPadding = holding ? waitingPadding : reciprocal ? 0.035 : 0.34;
    if (reciprocal) this.reciprocal.reset();
    const reconsider = mayChoose && encounters!.reconsiderIn[id] <= 0;
    const horizon = mayChoose ? encounters!.horizon[id] : 1.6;
    let nearContact = false, contactClosing = 0, contactSide = 0, shoulderTarget = 0;
    let gazeRisk = 0, gazeTarget = -1, nearestConflictTime = Infinity, neighborCount = 0;
    let passStep = 0, examined = 0;
    const range = reciprocal ? Math.min(MAX_SCAN_RINGS * grid.cellSize, Math.max(grid.cellSize,
      horizon * (Math.max(preferredSpeed, Math.hypot(state.vx[id], state.vz[id])) + (context.anticipationSpeed ?? 2.6)) + 0.7)) : grid.cellSize;
    const range2 = range * range, rings = Math.ceil(range / grid.cellSize);
    // A dense queue in an adjacent cell can use the whole search budget
    // before a waiting walker checks the body touching their shoulder.
    const nearCellsFirst = reciprocal || context?.queueNeighborsFirst;
    for (let oz = -rings; oz <= rings && examined < MAX_CANDIDATES; oz++) {
      for (let ox = -rings; ox <= rings && examined < MAX_CANDIDATES; ox++) {
        const offset = nearCellsFirst ? gridRings[(oz + rings) * (2 * rings + 1) + ox + rings] : undefined;
        const nx = cx + (offset?.x ?? ox), nz = cz + (offset?.z ?? oz);
        if (nx < 0 || nx >= grid.columns || nz < 0 || nz >= grid.rows) continue;
        const neighborCell = nz * grid.columns + nx;
        const start = grid.offsets[neighborCell], end = grid.offsets[neighborCell + 1], size = end - start;
        for (let n = 0; n < size && examined < MAX_CANDIDATES; n++) {
          // Rotate a crowded cell's traversal by ID, avoiding always favoring low IDs.
          const j = grid.indices[start + ((n + id) % size)];
          if (j === id) continue;
          examined++;
          let dx = state.x[j] - x, dz = state.z[j] - z;
          let distance2 = dx * dx + dz * dz;
          if (distance2 > range2) continue;
          if (reconsider) this.neighbors[neighborCount++] = j;
          if (distance2 < 1e-8) {
            const sign = id < j ? 1 : -1;
            dx = sign * 0.001; dz = sign * 0.0007; distance2 = dx * dx + dz * dz;
          }
          const distance = Math.sqrt(distance2), radius = agents.radius[id] + agents.radius[j];
          // Use the intended path even when a doorway or crossing queue has stopped moving.
          const clearingCurb = curb?.clearing[j] && Number.isFinite(curb.waypointX[j]);
          if (clearingCurb || (nearDoorway && agents.portalStage[j])) {
            const intentX = clearingCurb ? curb.waypointX[j] - state.x[j] : agents.preferredVX[j];
            const intentZ = clearingCurb ? curb.waypointZ[j] - state.z[j] : agents.preferredVZ[j];
            const length = Math.hypot(intentX, intentZ);
            if (length > 0.01) {
              const ux = intentX / length, uz = intentZ / length;
              const ahead = -dx * ux - dz * uz, side = -dx * uz + dz * ux;
              // If the first row has had no room to yield, involve another row
              // of the sidewalk queue and give them time to step farther back.
              const blocked = clearingCurb && curb.blocked[j];
              const space = radius + (blocked ? 1.1 : 0.43);
              if (ahead > 0 && ahead < (blocked ? grid.cellSize : 1.9) && Math.abs(side) < space) {
                const weight = (1 - ahead / (blocked ? 3.5 : 2.2)) * (1 - Math.abs(side) / space);
                // A real curb can cut across the intended path before the chosen landing.
                // Trace the crosser's approach from the road, including the passing
                // margin they may already occupy while the waiter stays on the sidewalk.
                if (weight > yieldWeight && (!clearingCurb || !this.navigation
                  || this.navigation.lineOfSight(state.x[j], state.z[j], x, z, Math.min(agents.radius[id], agents.radius[j]) + 0.015,
                    true, !!curb?.roadAccess[j]))) {
                  const sign = side >= 0 ? 1 : -1;
                  yieldX = uz * sign; yieldZ = -ux * sign; yieldWeight = weight;
                  this.yieldingAtCurb = !!clearingCurb;
                  if (clearingCurb) {
                    // Step diagonally back onto the sidewalk to open space at the lip of the curb.
                    const aside = blocked ? 0.55 : 0.8, back = blocked ? 0.85 : 0.6;
                    yieldX = aside * yieldX + back * ux;
                    yieldZ = aside * yieldZ + back * uz;
                  }
                }
              }
            }
          }
          // A close neighbor changes the desired velocity. Impact reactions still need body contact.
          const spacing = Math.max(radius, umbrellaWidth);
          const personalSpace = spacing + personalPadding;
          if (distance < personalSpace) {
            // Pedestrians on the public sidewalk yield to a walker committed to the narrow doorway.
            const stiffness = agents.portalStage[j] ? 8 : 3.6;
            const strength = Math.min(2.4, (personalSpace - distance) * stiffness);
            pushX -= dx / distance * strength; pushZ -= dz / distance * strength;
          }
          if (encounters) {
            // Use measured motion for impacts: intending to walk into a static queue is not an impact.
            if (distance < radius + 0.055) {
              nearContact = true;
              if (distance <= radius) {
                const closing = (dx * (state.vx[id] - state.vx[j]) + dz * (state.vz[id] - state.vz[j])) / distance;
                if (closing > contactClosing) {
                  contactClosing = closing;
                  const localX = dx * Math.cos(state.heading[id]) - dz * Math.sin(state.heading[id]);
                  contactSide = localX > 0 ? -1 : 1;
                }
              }
            }
          }
          if (holding) continue;
          const forward = dx * dirX + dz * dirZ;
          const across = dx * dirZ - dz * dirX;
          if (!reciprocal && forward > 0 && Math.abs(across) < spacing + 0.2 && forward < brakingDistance) {
            const otherForward = state.vx[j] * dirX + state.vz[j] * dirZ;
            const closing = preferredSpeed - otherForward;
            if (closing > 0.15) brake = Math.max(brake, (1 - forward / brakingDistance) * Math.min(0.85, closing * 0.5));
          }
          // Predict the closest approach to the walker at our current intended speed.
          const rvx = dirX * preferredSpeed - state.vx[j], rvz = dirZ * preferredSpeed - state.vz[j];
          if (reciprocal) {
            const vx = state.vx[id] - state.vx[j], vz = state.vz[id] - state.vz[j];
            const speed2 = vx * vx + vz * vz;
            let margin = padding;
            if (speed2 > 0.16 && context.crossingDensity !== undefined) {
              // Both measured and intended motion must pass beside the other body.
              // An intersecting course or a fixed obstacle keeps full protection.
              const cross = dx * vz - dz * vx, miss2 = cross * cross / speed2;
              const intended2 = rvx * rvx + rvz * rvz;
              const time = (dx * vx + dz * vz) / speed2;
              // Leave a little room for two approaching umbrellas before avoidance
              // is forced. The intended path predicts the need for a step, while
              // the measured approach keeps both walkers on their established side.
              if (umbrellaWidth && context.crossingBearing && forward > 0 && time > 0 && intended2 > 0.16
                && !context.stationary?.[j] && !this.crossing?.clearing[j]
                && state.vx[j] * state.vx[id] + state.vz[j] * state.vz[id] < -0.5) {
                const t = (dx * rvx + dz * rvz) / intended2;
                if (t > 0 && t < horizon) {
                  const gap = umbrellaWidth * 1.5 - Math.abs(dx * rvz - dz * rvx) / Math.sqrt(intended2);
                  const step = 0.9 * gap / Math.max(0.7, t);
                  // Take the strongest request only. Do not sum a crowd's corrections.
                  if (step > Math.abs(passStep)) passStep = (cross > 0 ? -1 : 1) * step;
                }
              }
              if (miss2 >= radius * radius && intended2 > 0.16
                && (dx * rvz - dz * rvx) ** 2 >= radius * radius * intended2
                && !context.stationary?.[j] && !this.crossing?.clearing[j]) {
                margin = passingPadding;
              }
              if (time >= 0 && time < 0.55 && miss2 < (radius + 0.20) ** 2 && forward > 0
                && state.vx[id] ** 2 + state.vz[id] ** 2 > 0.04) {
                // Bearing at closest approach distinguishes a shoulder pass from a follower.
                const side = (dx - vx * time) * Math.cos(state.heading[id]) - (dz - vz * time) * Math.sin(state.heading[id]);
                const turn = Math.min(1, (radius + 0.20 - Math.sqrt(miss2)) / 0.14) * Math.min(1, (0.55 - time) / 0.25);
                if (Math.abs(side) > radius * 0.65 && turn > Math.abs(shoulderTarget)) shoulderTarget = Math.sign(side) * turn;
              }
            }
            // Already overlapping canopies separate through the soft push above.
            // Demanding the entire umbrella gap in one tick can strand a dense crossing.
            const clearance = Math.max(radius + margin, Math.min(distance, spacing + margin));
            const entry = Math.min(collisionTime(dx, dz, rvx, rvz, clearance, horizon),
              collisionTime(dx, dz, vx, vz, clearance, horizon));
            // Keep the full umbrella span for anticipation and soft separation. In a
            // tight space reserve only part of the free gap for canopies in ORCA.
            const reserved = umbrellaWidth ? Math.min(clearance, radius + margin + 0.16 * Math.max(0, distance - radius)) : clearance;
            this.reciprocal.consider(j, distance, entry, horizon, reserved);
            if (forward > 0 && entry < horizon) {
              const urgency = 1 - entry / horizon;
              if (urgency > gazeRisk) { gazeRisk = urgency; gazeTarget = j; }
              nearestConflictTime = Math.min(nearestConflictTime, entry);
              lateral = Math.max(lateral, urgency);
            }
            continue;
          }
          const rv2 = rvx * rvx + rvz * rvz;
          if (forward > 0 && rv2 > 0.08) {
            const time = (dx * rvx + dz * rvz) / rv2;
            if (time > 0 && time < horizon) {
              const closestX = dx - rvx * time, closestZ = dz - rvz * time;
              const clearance = spacing + 0.35;
              const closest2 = closestX * closestX + closestZ * closestZ;
              if (closest2 < clearance * clearance) {
                const urgency = (1 - time / horizon) * (1 - Math.sqrt(closest2) / clearance);
                if (urgency > gazeRisk) { gazeRisk = urgency; gazeTarget = j; }
                nearestConflictTime = Math.min(nearestConflictTime, time);
                lateral = Math.max(lateral, urgency * 1.25);
                brake = Math.max(brake, urgency * 0.3);
              }
            }
          }
        }
      }
    }
    this.candidateChecks += examined;
    if (encounters) {
      encounters.shoulderTarget[id] = shoulderTarget;
      encounters.contact(id, nearContact, contactClosing, contactSide);
      encounters.gazeTarget[id] = gazeTarget;
      if (gazeTarget >= 0) encounters.gazeLife[id] = agents.generation[gazeTarget];
      if (mayChoose) {
        // Keep the decision for continuity, but release its speed penalty as soon as the conflict clears.
        const brakeAmount = Math.min(0.62, 0.22 + gazeRisk * 0.46);
        if (lateral > 0.075) {
          encounters.hold(id);
          if (reconsider) {
            const previous = encounters.passSide[id];
            this.chooseManeuver(id, agents, neighborCount, dirX, dirZ, preferredSpeed, sidewalkOnly, !!context?.roadAccess, umbrellaWidth);
            if (encounters.passSide[id] && encounters.passSide[id] !== previous && nearestConflictTime > 0.65) {
              encounters.gazeLead[id] = GAZE_LEAD_SECONDS;
            }
          }
        }
        const side = encounters.passSide[id];
        lateral = side * Math.max(lateral, gazeTarget >= 0 ? preferredSpeed * 0.30 : 0);
        if (nearestConflictTime > 0.65 && encounters.gazeLead[id] > 0) {
          lateral *= Math.max(0, 1 - encounters.gazeLead[id] / GAZE_LEAD_SECONDS);
        }
        if (gazeTarget >= 0 && encounters.yielding[id]) brake = Math.max(brake, brakeAmount);
        brake = Math.max(brake, Math.abs(encounters.lean[id]) * 0.3);
      }
    }
    const limit = preferredSpeed * 1.12;
    if (holding) {
      // A settled waiter only moves for nearby bodies, umbrellas, or a landing or doorway.
      const yieldSpeed = yieldWeight * preferredSpeed * 2;
      limitSpeed(pushX * avoidance + yieldX * yieldSpeed, pushZ * avoidance + yieldZ * yieldSpeed, limit, result);
      return;
    }
    if (reciprocal) {
      // Side commitment and gaze inform intent. The half-planes supply the avoidance correction.
      const looking = !encounters || encounters.gazeLead[id] <= 0 || nearestConflictTime <= 0.65;
      lateral = looking ? (encounters?.passSide[id] ?? 1) * gazeRisk * preferredSpeed * 0.08 : 0;
      if (looking && passStep) lateral += Math.max(-preferredSpeed * 0.5, Math.min(preferredSpeed * 0.5, passStep));
      // The solver can slow the walker within the reachable disc. Applying the legacy yield
      // penalty as well delays arrivals at the curb even when a forward velocity is feasible.
      brake = 0;
    }
    let desiredX = dirX * preferredSpeed * (1 - brake * Math.min(1, avoidance));
    let desiredZ = dirZ * preferredSpeed * (1 - brake * Math.min(1, avoidance));
    desiredX += (pushX + dirZ * lateral) * avoidance;
    desiredZ += (pushZ - dirX * lateral) * avoidance;
    desiredX += yieldX * yieldWeight * preferredSpeed * 2;
    desiredZ += yieldZ * yieldWeight * preferredSpeed * 2;
    // A persistent gentle lateral drift helps congested pedestrians escape symmetric locks.
    if (agents.stalledTime[id] > 2 && preferredSpeed > 0) {
      desiredX += dirZ * 0.3; desiredZ -= dirX * 0.3;
    }
    if (this.urban) {
      const passing = avoidance > 0 && ((reciprocal && gazeRisk > 0) || Math.abs(lateral) > 0.01 || Math.abs(pushX * dirZ - pushZ * dirX) > 0.04);
      this.allowCrossingMargin = this.urban.avoidance(x, z, agents.radius[id], this.wallPush, passing,
        sidewalkOnly, !!this.crossing?.clearing[id], !!context?.roadAccess);
      desiredX += this.wallPush.x; desiredZ += this.wallPush.z;
    }
    for (const obstacle of this.scenario.obstacles) {
      const halfX = obstacle.width * 0.5, halfZ = obstacle.depth * 0.5;
      const nearestX = Math.max(obstacle.x - halfX, Math.min(obstacle.x + halfX, x));
      const nearestZ = Math.max(obstacle.z - halfZ, Math.min(obstacle.z + halfZ, z));
      const dx = x - nearestX, dz = z - nearestZ, distance2 = dx * dx + dz * dz;
      const safe = agents.radius[id] + 0.75;
      if (distance2 > 1e-8 && distance2 < safe * safe) {
        const distance = Math.sqrt(distance2), weight = (safe - distance) * 1.8;
        desiredX += dx / distance * weight; desiredZ += dz / distance * weight;
      }
    }
    const b = this.scenario.bounds, margin = agents.radius[id] + 0.8;
    if (x < b.minX + margin) desiredX += (b.minX + margin - x) * 2;
    if (x > b.maxX - margin) desiredX -= (x - b.maxX + margin) * 2;
    if (z < b.minZ + margin) desiredZ += (b.minZ + margin - z) * 2;
    if (z > b.maxZ - margin) desiredZ -= (z - b.maxZ + margin) * 2;
    // Near a doorway or during green recovery, allow an initial step back
    // but stop reinforcing it. A planned retreat keeps its own direction.
    const axis = context?.progressAxis;
    if (axis && !reciprocal && dirX * axis.x + dirZ * axis.z > 0
      && state.vx[id] * axis.x + state.vz[id] * axis.z < 0) {
      const along = desiredX * axis.x + desiredZ * axis.z;
      if (along < 0) {
        const side = desiredX * axis.z - desiredZ * axis.x;
        desiredX = axis.z * side; desiredZ = -axis.x * side;
      }
    }
    limitSpeed(desiredX, desiredZ, limit, result);
    if (reciprocal) {
      this.reciprocal.solve(id, agents, result.x, result.z, context.speedLimit ?? limit, context.dt ?? FIXED_DT,
        horizon, context.stationary, encounters?.passSide[id] ?? 1, umbrellaWidth * 0.5, result,
        context.crossingBearing, context.progressAxis, preferredSpeed);
      // The pair may already be turning before the personal reaction window.
      // A more urgent conflict always takes precedence over this glance.
      const oncoming = this.reciprocal.oncomingTarget;
      if (encounters && gazeTarget < 0 && oncoming >= 0) {
        encounters.gazeTarget[id] = oncoming;
        encounters.gazeLife[id] = agents.generation[oncoming];
      }
      this.resolvedNextVelocity = true;
    }
  }
}
