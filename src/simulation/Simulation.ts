import { DEFAULT_CONFIG, FIXED_DT, MAX_AGENTS, PASSING_STRIDE_REDUCTION, SNAPSHOT_STRIDE } from '../types';
import type { Point2, Scenario, SignalState, SimulationConfig, SimulationSettings } from '../types';
import { Random } from '../math/random';
import { getScenario } from '../scenarios';
import { AgentData, MAX_PERSON_SCALE } from './AgentData';
import { Navigation, type Direction } from './Navigation';
import { SpatialGrid } from './SpatialGrid';
import { PortalFlow } from './PortalFlow';
import { PortalTripDemand } from './PortalTripDemand';
import { DoorwayClearance, doorwayRadius } from './DoorwayClearance';
import { DoorwayCourtesy } from './DoorwayCourtesy';
import { DoorwayHeadway } from './DoorwayHeadway';
import { PortalDeadlockRecovery } from './PortalDeadlockRecovery';
import { Steering } from './Steering';
import { PEDESTRIAN_ACCELERATION } from './ReciprocalAvoidance';
import type { LocalAvoidance } from './Steering';
import { parseSignalMode, TrafficSignal } from './TrafficSignal';
import { PedestrianAttention } from './PedestrianAttention';
import { EncounterState } from './EncounterState';
import { SidewalkPassing } from './SidewalkPassing';
import { SidewalkStallRecovery } from './SidewalkStallRecovery';
import { CrossingClearance } from './CrossingClearance';
import { CrossingWaypoints } from './CrossingWaypoints';
import { CrossingTraffic } from './CrossingTraffic';
import { CrossingPassages } from './CrossingPassages';
import { CrosswalkFlow } from './CrosswalkFlow';
import { ForecourtFlow } from './ForecourtFlow';
import { ForecourtQueue } from './ForecourtQueue';
import { SignalQueue } from './SignalQueue';
import { SignalWaitingSpace } from './SignalWaitingSpace';
import { ShibuyaActivities } from './ShibuyaActivities';
import { VehicleTraffic } from './VehicleTraffic';
import { sidewalkSpawnPlaces } from './SidewalkSpawn';

const TAU = Math.PI * 2;
const VEHICLES_STOPPED = { eastWest: 'red', northSouth: 'red' } as const;
const RADIUS_AT_UNIT_SCALE = 0.25;
const CURB_NEIGHBOR_REACH = 2 * RADIUS_AT_UNIT_SCALE * MAX_PERSON_SCALE;
const CURB_APPROACH_MARGIN = 0.3;
const PALETTE = [
  [0.20, 0.35, 0.34], [0.79, 0.43, 0.30], [0.88, 0.76, 0.55], [0.33, 0.43, 0.55],
  [0.71, 0.72, 0.61], [0.35, 0.29, 0.29], [0.87, 0.85, 0.76], [0.55, 0.63, 0.48],
  [0.71, 0.57, 0.56], [0.28, 0.31, 0.38], [0.74, 0.59, 0.35], [0.48, 0.50, 0.66],
];
function finite(value: number, fallback: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}
export interface SimulationStatistics { meanSpeed: number; congestion: number }

/** The CPU-only simulation boundary can be hosted in any worker or replaced by WASM. */
export class Simulation {
  readonly agents: AgentData;
  readonly scenario: Scenario;
  readonly navigation: Navigation;
  readonly grid: SpatialGrid;
  readonly settings: SimulationSettings;
  readonly random: Random;
  readonly stats: SimulationStatistics = { meanSpeed: 0, congestion: 0 };
  readonly avoidance: LocalAvoidance;
  readonly attention: PedestrianAttention;
  readonly encounters: EncounterState;
  readonly activities?: ShibuyaActivities;
  private readonly enhancedCrossing: boolean;
  private readonly progressAxis = { x: 0, z: 0 };
  private readonly encounterContext = {
    reciprocal: false, followingTrail: false, roadAccess: false, speedLimit: 0, dt: FIXED_DT,
    crossingDensity: undefined as number | undefined,
    progressAxis: undefined as Direction | undefined,
    stationary: undefined as Uint8Array | undefined, crossingBearing: undefined as Direction | undefined,
  };
  private readonly traffic: TrafficSignal | undefined;
  private readonly vehicles?: VehicleTraffic;
  private heldCrossings = 0;
  private readonly crossings?: CrossingClearance;
  private readonly crosswalkFlow?: CrosswalkFlow;
  private readonly crossingPassages?: CrossingPassages;
  /** Shibuya-wide observations. Routing samples its own local grids. */
  readonly influence?: CrossingTraffic;
  readonly forecourt?: ForecourtFlow;
  private readonly forecourtQueue?: ForecourtQueue;
  private readonly signalQueue?: SignalQueue;
  private readonly waitingSpace?: SignalWaitingSpace;
  private readonly holdingContext = { holdingAtSignal: true, queueNeighborsFirst: false };
  private readonly queueContext = { queueNeighborsFirst: true };
  private readonly portals: PortalFlow | undefined;
  private readonly tripDemand?: PortalTripDemand;
  private readonly doorways?: DoorwayClearance;
  private readonly courtesy?: DoorwayCourtesy;
  private readonly headway?: DoorwayHeadway;
  private readonly sidewalkPassing?: SidewalkPassing;
  private readonly recoveryByTarget: (PortalDeadlockRecovery | undefined)[] = [];
  private recoveryMode: 'sidewalk' | 'portal' | 'off';
  private readonly recoverySeed: number;
  private readonly intentionalWait: Uint8Array;
  private stallRecovery?: SidewalkStallRecovery;
  private recoveryPortalId?: string;
  stepCount = 0;
  time = 0;
  arrivals = 0;
  private readonly direction = { x: 0, z: 0 };
  private readonly velocity = { x: 0, z: 0 };
  private readonly projected = { x: 0, z: 0 };

  get signal(): SignalState | undefined { return this.traffic?.state; }

  private readonly waypoints = new CrossingWaypoints();

  crossingWaypoints(): Float32Array { return this.waypoints.read(); }
  get vehicleCapacity(): number { return this.vehicles?.capacity ?? 0; }
  get sidewalkRecovery(): SidewalkStallRecovery | undefined { return this.stallRecovery; }
  isPortalDeadlockActive(target: number): boolean { return this.recoveryByTarget[target]?.active ?? false; }
  completedPortalTrips(target: number): number { return this.portals?.completedTrips[target] ?? 0; }
  /** @deprecated Use isPortalDeadlockActive to inspect a specific destination. */
  get shopDeadlockActive(): boolean { return this.recoveryByTarget.some(recovery => recovery?.active); }

  constructor(config: SimulationConfig, avoidance?: LocalAvoidance, scenario?: Scenario) {
    const count = Math.floor(finite(config.count, DEFAULT_CONFIG.count, 1, MAX_AGENTS));
    this.agents = new AgentData(count); this.scenario = scenario ?? getScenario(config.scenario);
    const mappedShibuya = this.scenario.roadMarkings === 'shibuya' && this.scenario.id === 'shibuya';
    this.enhancedCrossing = mappedShibuya && config.crowdModel === 'enhanced';
    this.holdingContext.queueNeighborsFirst = this.enhancedCrossing;
    this.recoveryMode = this.scenario.sidewalkRecoveryByDefault ? 'sidewalk'
      : this.scenario.portalRecoveryByDefault !== false ? 'portal' : 'off';
    this.recoverySeed = config.seed;
    this.intentionalWait = new Uint8Array(count);
    this.random = new Random(config.seed); this.navigation = new Navigation(this.scenario);
    this.grid = new SpatialGrid(this.scenario.bounds, count);
    if (this.scenario.id === 'shibuya') this.influence = new CrossingTraffic(this.scenario.bounds);
    if (this.navigation.urban) this.sidewalkPassing = new SidewalkPassing(this.navigation, this.grid, this.agents);
    this.attention = new PedestrianAttention(config.seed, this.agents, this.navigation, this.grid);
    this.encounters = new EncounterState(count, config.seed);
    this.settings = { simulationSpeed: 1, walkingSpeed: 1.35, avoidanceStrength: 1, signalMode: 'auto',
      crossingCoordination: DEFAULT_CONFIG.crossingCoordination, rain: DEFAULT_CONFIG.rain };
    this.traffic = this.navigation.scramble ? new TrafficSignal(parseSignalMode(config.signalMode)) : undefined;
    if (this.scenario.vehicleLanes?.length) this.vehicles = new VehicleTraffic(config.seed, this.agents, this.scenario.vehicleLanes, this.scenario.scramble?.crosswalks);
    if (this.traffic) this.crossings = new CrossingClearance(this.navigation, this.grid, count, this.vehicles,
      this.waypoints.update, this.enhancedCrossing);
    if (this.scenario.scramble?.crosswalks.length) {
      this.crosswalkFlow = new CrosswalkFlow(this.navigation, count, config.seed,
        this.enhancedCrossing && (config.densityGuidance ?? DEFAULT_CONFIG.densityGuidance), this.enhancedCrossing, this.vehicles, this.waypoints);
      if (this.enhancedCrossing && this.navigation.urban) {
        this.crossingPassages = new CrossingPassages(this.navigation, this.grid, this.agents, config.seed, this.vehicles);
      }
      this.signalQueue = new SignalQueue(this.agents, this.grid, this.navigation);
      if (mappedShibuya && this.navigation.urban) {
        this.waitingSpace = new SignalWaitingSpace(this.agents, this.grid, this.navigation, this.crosswalkFlow, this.enhancedCrossing);
      }
    }
    if (this.scenario.forecourtRouting && this.navigation.urban && this.crosswalkFlow) {
      this.forecourt = new ForecourtFlow(this.navigation, this.agents, config.seed);
      this.forecourtQueue = new ForecourtQueue(this.navigation, this.agents, this.crosswalkFlow, this.forecourt.traffic,
        config.seed, this.enhancedCrossing);
    }
    const doors = this.scenario.portals?.filter(portal => portal.kind === 'door') ?? [];
    if (doors.length || this.crossingPassages) this.doorways = new DoorwayClearance(doors, this.grid, this.agents, this.navigation);
    if (this.scenario.portals) {
      if (this.scenario.portalTripMix && !this.scenario.targetTransitions) {
        this.tripDemand = new PortalTripDemand(this.scenario, config.seed, mappedShibuya ? config.crossingWeights : undefined);
      }
      this.portals = new PortalFlow(this.scenario.portals, this.navigation, this.agents, this.random, this.doorways, this.tripDemand,
        this.vehicles && this.permitsPortalStep);
      if (this.navigation.urban) {
        this.courtesy = new DoorwayCourtesy(this.agents, this.navigation, this.grid, this.scenario.portals);
        this.headway = new DoorwayHeadway(this.agents, this.grid, this.navigation, this.scenario.portals);
      }
    }
    this.updateSettings(config);
    this.avoidance = avoidance ?? new Steering(this.scenario, this.navigation.urban, this.doorways?.cells, this.encounters, this.navigation, this.crossings);
    this.initialize();
    if (mappedShibuya && config.crowdPreset && config.crowdPreset !== 'none') {
      this.activities = new ShibuyaActivities(config.crowdPreset, config.seed, this.agents, this.navigation, this.grid);
      this.encounterContext.stationary = this.activities.stationary;
    }
  }
  updateSettings(settings: Partial<SimulationSettings>): void {
    if (settings.rain !== undefined) this.settings.rain = settings.rain;
    if (settings.crossingCoordination !== undefined && settings.crossingCoordination !== this.settings.crossingCoordination) {
      this.settings.crossingCoordination = settings.crossingCoordination;
      this.crossingPassages?.clear();
    }
    if (settings.simulationSpeed !== undefined) this.settings.simulationSpeed = finite(settings.simulationSpeed, 1, 0.1, 4);
    if (settings.walkingSpeed !== undefined) this.settings.walkingSpeed = finite(settings.walkingSpeed, 1.35, 0, 4);
    if (settings.avoidanceStrength !== undefined) this.settings.avoidanceStrength = finite(settings.avoidanceStrength, 1, 0, 3);
    if (settings.signalMode !== undefined) {
      const previous = this.signal?.pedestrian;
      this.settings.signalMode = parseSignalMode(settings.signalMode) ?? 'auto';
      this.traffic?.setMode(this.settings.signalMode, this.time);
      if (previous !== 'green' && this.signal?.pedestrian === 'green') {
        // A paused release publishes immediately, before another walking step.
        const mask = this.vehicles?.protectedCrossings() ?? 0, a = this.agents;
        this.signal.waiting = 0;
        if (mask && this.signalQueue && this.crosswalkFlow) for (let i = 0; i < a.count; i++) {
          const route = this.signalQueue.waitingRoute[i];
          const radius = a.radius[i] + 0.015;
          if (route && this.crosswalkFlow.entryHeld(mask, a.current.x[i], a.current.z[i], radius + CURB_APPROACH_MARGIN, route)) {
            this.signal.waiting++;
          }
        }
      }
    }
    for (let i = 0; i < this.agents.count; i++) this.agents.preferredSpeed[i] = this.agents.speedFactor[i] * this.settings.walkingSpeed;
    if (settings.walkingSpeed !== undefined || settings.avoidanceStrength !== undefined) this.configureRecovery();
  }

  /** Select group dispersal across the sidewalks, or disable meta-AI intervention. */
  setSidewalkStallRecovery(enabled: boolean): void {
    this.recoveryMode = enabled ? 'sidewalk' : 'off';
    this.configureRecovery();
  }

  /** Select the legacy portal controller for historical comparisons, or disable meta-AI intervention. */
  setPortalDeadlockRecovery(enabled: boolean, onlyPortalId?: string): void {
    this.recoveryMode = enabled ? 'portal' : 'off';
    this.recoveryPortalId = onlyPortalId;
    this.configureRecovery();
  }

  /** @deprecated Use setPortalDeadlockRecovery to select all portals or a single one. */
  setShopDeadlockRecovery(enabled: boolean): void { this.setPortalDeadlockRecovery(enabled); }

  private configureRecovery(): void {
    const portals = this.scenario.portals;
    const enabled = this.scenario.id === 'shibuya' && this.navigation.urban
      && this.settings.walkingSpeed > 0 && this.settings.avoidanceStrength > 0;
    if (enabled && this.recoveryMode === 'sidewalk') {
      this.stallRecovery ??= new SidewalkStallRecovery(this.agents, this.navigation, this.grid, this.recoverySeed);
    } else this.stallRecovery = undefined;
    if (!enabled || this.recoveryMode !== 'portal' || !this.portals || !portals) {
      this.recoveryByTarget.length = 0;
      return;
    }
    for (let target = 0; target < portals.length; target++) {
      if (this.recoveryPortalId === undefined || portals[target].id === this.recoveryPortalId) {
        this.recoveryByTarget[target] ??= new PortalDeadlockRecovery(this.agents, this.navigation, target, this.portals, this.grid);
      } else {
        this.recoveryByTarget[target] = undefined;
      }
    }
  }
  private readonly newPerson = (i: number): void => {
    const a = this.agents;
    this.crossingPassages?.reset(i);
    this.stallRecovery?.cancel(i);
    if (this.signalQueue) this.signalQueue.waitingRoute[i] = this.signalQueue.route[i] = 0;
    this.waitingSpace?.reset(i);
    this.forecourt?.reset(i);
    this.forecourtQueue?.reset(i);
    this.sidewalkPassing?.reset(i);
    a.scale[i] = this.random.range(0.89, MAX_PERSON_SCALE);
    a.radius[i] = a.scale[i] * RADIUS_AT_UNIT_SCALE; a.speedFactor[i] = this.random.range(0.8, 1.2);
    a.preferredSpeed[i] = a.speedFactor[i] * this.settings.walkingSpeed;
    a.appearance[i] = this.random.int(65535);
    const color = PALETTE[this.random.int(PALETTE.length)];
    a.tint.set(color, i * 3);
  };
  private initialize(): void {
    const a = this.agents, state = a.current, b = this.scenario.bounds;
    const heads = new Int32Array(this.grid.counts.length); heads.fill(-1);
    const next = new Int32Array(a.count); next.fill(-1);
    // If rejection sampling runs out of space, distribute overflow on the open
    // sidewalk. A doorway must start with enough room for the first person to pass.
    const doorways = this.scenario.initialDoorways
      ? new DoorwayClearance(this.scenario.initialDoorways, this.grid, a, this.navigation)
      : this.doorways;
    const openCells = doorways ? this.navigation.spawnCells.filter(cell => {
      const x = b.minX + (cell % this.navigation.columns + 0.5) * this.navigation.cellSize;
      const z = b.minZ + (Math.floor(cell / this.navigation.columns) + 0.5) * this.navigation.cellSize;
      return !doorways.cells[this.grid.cellAt(x, z)];
    }) : this.navigation.spawnCells;
    const fallbackCells = openCells.length ? openCells : this.navigation.spawnCells;
    const shoulderSpacing = 2 * doorwayRadius(MAX_PERSON_SCALE) + 0.02;
    const sidewalkPlaces = this.scenario.spawnZones.map((zone, index) => zone.sidewalkAnchor
      ? sidewalkSpawnPlaces(this.navigation, zone, zone.sidewalkAnchor,
        Math.ceil((a.count - index) / this.scenario.spawnZones.length), shoulderSpacing) : undefined);
    const cellsByZone = this.scenario.spawnZones.map(zone => fallbackCells.filter(cell => {
      const x = b.minX + (cell % this.navigation.columns + 0.5) * this.navigation.cellSize;
      const z = b.minZ + (Math.floor(cell / this.navigation.columns) + 0.5) * this.navigation.cellSize;
      return Math.abs(x - zone.x) <= zone.width / 2 && Math.abs(z - zone.z) <= zone.depth / 2;
    }));
    for (let i = 0; i < a.count; i++) {
      a.id[i] = i; this.newPerson(i);
      const zoneIndex = i % this.scenario.spawnZones.length, zone = this.scenario.spawnZones[zoneIndex];
      let x = 0, z = 0, cell = 0, placed = false;
      const places = sidewalkPlaces[zoneIndex];
      if (places) {
        const index = this.random.int(places.length), center = places[index];
        places[index] = places[places.length - 1];
        places.pop();
        // Even at a doorway, two neighbors can use their full offset without touching.
        const angle = this.random.range(0, TAU);
        const offset = Math.sqrt(this.random.next()) * (shoulderSpacing / 2 - doorwayRadius(a.scale[i]) - 0.001);
        x = center.x + Math.cos(angle) * offset; z = center.z + Math.sin(angle) * offset;
        if (!this.navigation.isSpawnable(x, z)) { x = center.x; z = center.z; }
        cell = this.grid.cellAt(x, z);
        placed = true;
      }
      // Deterministic rejection reduces initial overlap; fallback is bounded in dense scenarios.
      for (let attempt = 0; !placed && attempt < 100; attempt++) {
        x = this.random.range(zone.x - zone.width * 0.5, zone.x + zone.width * 0.5);
        z = this.random.range(zone.z - zone.depth * 0.5, zone.z + zone.depth * 0.5);
        x = Math.max(b.minX + 1, Math.min(b.maxX - 1, x)); z = Math.max(b.minZ + 1, Math.min(b.maxZ - 1, z));
        if (!this.navigation.isSpawnable(x, z, 0.7)) continue;
        cell = this.grid.cellAt(x, z);
        let close = false;
        const cx = cell % this.grid.columns, cz = Math.floor(cell / this.grid.columns);
        for (let oz = -1; oz <= 1 && !close; oz++) for (let ox = -1; ox <= 1 && !close; ox++) {
          const nx = cx + ox, nz = cz + oz;
          if (nx < 0 || nx >= this.grid.columns || nz < 0 || nz >= this.grid.rows) continue;
          const neighborCell = nz * this.grid.columns + nx;
          const nearDoor = doorways && (doorways.cells[cell] || doorways.cells[neighborCell]);
          if (!nearDoor && attempt > 90) continue;
          for (let j = heads[neighborCell]; j >= 0; j = next[j]) {
            const dx = state.x[j] - x, dz = state.z[j] - z;
            const separation = nearDoor ? doorwayRadius(a.scale[i]) + doorwayRadius(a.scale[j]) + 0.001
              : (a.radius[i] + a.radius[j]) * (attempt > 60 ? 0.65 : 1.1);
            if (dx * dx + dz * dz < separation * separation) { close = true; break; }
          }
        }
        if (!close) { placed = true; break; }
      }
      // A prevalidated finite list avoids unbounded searches on maps with empty courtyards.
      if (!placed) {
        const candidates = cellsByZone[zoneIndex].length ? cellsByZone[zoneIndex] : fallbackCells;
        const freeCell = candidates[this.random.int(candidates.length)];
        x = b.minX + ((freeCell % this.navigation.columns) + 0.5) * this.navigation.cellSize;
        z = b.minZ + (Math.floor(freeCell / this.navigation.columns) + 0.5) * this.navigation.cellSize;
        cell = this.grid.cellAt(x, z);
      }
      state.x[i] = x; state.z[i] = z; next[i] = heads[cell]; heads[cell] = i;
      const routes = this.scenario.spawnTargets?.[zoneIndex];
      const selected = Array.isArray(routes) ? routes[this.random.int(routes.length)] : routes;
      const target = selected ?? this.tripDemand?.target(i, 0, x, z) ?? this.random.int(this.scenario.targets.length);
      this.assignTarget(i, target);
      this.navigation.direction(x, z, a.targetId[i], a.targetX[i], a.targetZ[i], this.direction, a.radius[i] + 0.015);
      state.heading[i] = Math.atan2(this.direction.x, this.direction.z);
      state.vx[i] = this.direction.x * a.preferredSpeed[i] * 0.7;
      state.vz[i] = this.direction.z * a.preferredSpeed[i] * 0.7;
      state.phase[i] = this.random.range(0, TAU);
    }
    this.grid.rebuild(state.x, state.z, a.count);
  }
  private assignTarget(id: number, targetId: number): void {
    if (this.signalQueue) this.signalQueue.route[id] = this.signalQueue.previous[id] = 0;
    this.waitingSpace?.reset(id);
    this.forecourt?.reset(id);
    this.forecourtQueue?.reset(id);
    this.sidewalkPassing?.reset(id);
    this.crosswalkFlow?.reset(id);
    if (this.portals) { this.portals.assignTarget(id, targetId); return; }
    const a = this.agents, target = this.scenario.targets[targetId], b = this.scenario.bounds;
    a.targetId[id] = targetId;
    let x = target.x, z = target.z;
    // Spread arrivals across an edge instead of collapsing every flow into a point.
    for (let attempt = 0; attempt < 8; attempt++) {
      const spread = this.scenario.targetSpread ?? (this.scenario.id === 'plaza' ? 7 : 22);
      const alongX = Math.abs(target.z) > Math.abs(target.x);
      x = target.x + (this.navigation.urban || alongX ? this.random.range(-spread, spread) : this.random.range(-2, 2));
      z = target.z + (this.navigation.urban || !alongX ? this.random.range(-spread, spread) : this.random.range(-2, 2));
      x = Math.max(b.minX + 2, Math.min(b.maxX - 2, x)); z = Math.max(b.minZ + 2, Math.min(b.maxZ - 2, z));
      if (this.navigation.isFree(x, z, 1) && (!this.navigation.urban || this.navigation.isReachable(x, z, targetId))) break;
      x = target.x; z = target.z;
    }
    if (this.navigation.urban && (!this.navigation.isFree(x, z, this.navigation.clearance) || !this.navigation.isReachable(x, z, targetId))) {
      const goal = this.navigation.goals[targetId]; x = goal.x; z = goal.z;
    }
    a.targetX[id] = x; a.targetZ[id] = z;
  }
  private nextTarget(id: number): void {
    const previous = this.agents.targetId[id];
    if (this.scenario.targetTransitions) {
      this.assignTarget(id, this.scenario.targetTransitions[previous] ?? previous);
    } else if (this.scenario.id === 'shibuya') {
      this.assignTarget(id, previous ^ 3);
    } else if (this.scenario.id === 'corridor' || this.scenario.id === 'bottleneck' || this.scenario.id === 'crossing') {
      this.assignTarget(id, previous ^ 1);
    } else {
      let target = this.random.int(this.scenario.targets.length - 1);
      if (target >= previous) target++;
      this.assignTarget(id, target);
    }
    this.arrivals++;
  }
  isInPassage(id: number): boolean { return this.portals?.inPassage(id) ?? false; }
  isInPortalLane(id: number): boolean { return this.portals?.inLane(id) ?? false; }

  private permitsRoadEntry(x: number, z: number, radius: number): boolean {
    return !this.navigation.urban?.occupiesCrossing(x, z, radius) || (this.signal?.pedestrian === 'green'
      && !this.crosswalkFlow?.entryHeld(this.heldCrossings, x, z, radius));
  }

  private readonly permitsPortalStep = (id: number, x: number, z: number): boolean => {
    const a = this.agents, fromX = a.current.x[id], fromZ = a.current.z[id], radius = a.radius[id];
    x = Math.fround(x); z = Math.fround(z);
    if (this.vehicles!.blocksPedestrian(fromX, fromZ, x, z, a.scale[id])) return false;
    return this.permitsRoadEntry(x, z, radius + 0.015) || !!this.navigation.urban?.occupiesCrossing(fromX, fromZ, radius + 0.015);
  };

  private readonly permitsSpawn = (x: number, z: number): boolean => {
    x = Math.fround(x); z = Math.fround(z);
    const radius = MAX_PERSON_SCALE * RADIUS_AT_UNIT_SCALE;
    // Portal replacement creates a new person after car movement. Check the new
    // location with the largest possible radius before changing the slot's life.
    return !this.vehicles!.blocksPedestrian(x, z, x, z, MAX_PERSON_SCALE)
      && this.permitsRoadEntry(x, z, radius + 0.015);
  };

  private writeMotion(i: number, dt: number, x: number, z: number, holdingAtSignal = false): number {
    const a = this.agents, read = a.current, write = a.next;
    const vx = (x - read.x[i]) / dt, vz = (z - read.z[i]) / dt;
    const speed = Math.hypot(vx, vz);
    let heading = read.heading[i];
    if (!holdingAtSignal && speed > 0.045) {
      const desiredHeading = Math.atan2(vx, vz);
      let difference = ((desiredHeading - heading + Math.PI) % TAU + TAU) % TAU - Math.PI;
      difference = Math.max(-3.5 * dt, Math.min(3.5 * dt, difference));
      heading += difference;
    }
    write.x[i] = x; write.z[i] = z; write.vx[i] = vx; write.vz[i] = vz; write.heading[i] = heading;
    // Unbounded phase avoids interpolation seams; stride length is measured in world meters.
    const strideScale = 1 - PASSING_STRIDE_REDUCTION * Math.abs(this.encounters.shoulderTurn[i]);
    write.phase[i] = read.phase[i] + speed * dt * 4.5 / strideScale;
    a.stalledTime[i] = !holdingAtSignal && !this.activities?.stationary[i] && speed < a.preferredSpeed[i] * 0.2 ? a.stalledTime[i] + dt : 0;
    return speed;
  }

  private readonly eligibleForDispersal = (id: number): boolean => !this.intentionalWait[id];

  private needsRoadToFinish(id: number, radius: number, landing: Point2): boolean {
    const x = this.agents.current.x[id], z = this.agents.current.z[id];
    // A runner displaced onto a neighboring stripe can otherwise be routed back
    // to the shared entry curb to reach their stripe. Check the direct road leg.
    return this.enhancedCrossing && !this.navigation.lineOfSight(x, z, landing.x, landing.z, radius, true, false)
      && !!this.navigation.urban?.detourLine(x, z, landing.x, landing.z, radius)
      && !this.vehicles?.blocksWalker(id, x, z, landing.x, landing.z);
  }

  step(dt = FIXED_DT): void {
    if (!Number.isFinite(dt) || dt <= 0 || dt > 0.1) throw new RangeError('Simulation step must be between 0 and 0.1 seconds.');
    const a = this.agents, read = a.current;
    this.traffic?.update(this.time + dt);
    const scramble = this.navigation.scramble;
    const pedestrian = this.signal?.pedestrian;
    this.heldCrossings = pedestrian === 'green' ? this.vehicles?.protectedCrossings() ?? 0 : 0;
    const signalClosed = pedestrian === 'red' || pedestrian === 'flashingGreen';
    const greenRemaining = this.signal?.remaining;
    const greenEnding = pedestrian === 'green' && greenRemaining != null && greenRemaining <= 6;
    this.signalQueue?.beginStep();
    this.grid.rebuild(read.x, read.z, a.count);
    this.crossingPassages?.beginStep(this.stepCount, this.settings.crossingCoordination);
    const activities = this.activities;
    const stallRecovery = this.stallRecovery;
    stallRecovery?.updateDispersalNeighborhood();
    if (activities && this.signal) activities.beginStep(dt, this.signal);
    this.influence?.update(a, dt);
    this.crosswalkFlow?.updateTraffic(a, dt);
    this.forecourt?.update(dt);
    this.encounterContext.dt = dt;
    const socialAvoidance = this.settings.avoidanceStrength > 0;
    const guardedRoad = socialAvoidance && pedestrian === 'green' && this.enhancedCrossing
      ? this.navigation.urban : undefined;
    const courtesy = socialAvoidance ? this.courtesy : undefined;
    const headway = socialAvoidance ? this.headway : undefined;
    if (this.portals) this.portals.yieldForEmergence = socialAvoidance;
    courtesy?.update(this.time);
    for (const recovery of this.recoveryByTarget) {
      if (recovery) recovery.update(this.time, this.completedPortalTrips(recovery.targetIndex));
    }
    if (this.avoidance instanceof Steering) this.avoidance.candidateChecks = 0;
    let totalSpeed = 0, stopped = 0, waiting = 0, crossing = 0;
    const b = this.scenario.bounds;
    for (let i = 0; i < a.count; i++) {
      // Use one clearance for classification, routing and integration. A person who
      // has only partly cleared the exit curb must keep moving onto the sidewalk.
      const radius = a.radius[i] + 0.015;
      const onSidewalkAtStart = !!scramble && (signalClosed || !!this.heldCrossings) && scramble.isSidewalk(read.x[i], read.z[i], radius);
      const curbRoute = onSidewalkAtStart && this.heldCrossings && this.crosswalkFlow
        ? this.waitingSpace?.shiftedRoute[i] || this.forecourtQueue?.route[i] || this.signalQueue?.previous[i] ||
          this.crosswalkFlow.plannedRoute(i, read.x[i], read.z[i], a.targetId[i]) : 0;
      const crossingClosed = signalClosed || (onSidewalkAtStart &&
        !!this.crosswalkFlow?.entryHeld(this.heldCrossings, read.x[i], read.z[i], radius + CURB_APPROACH_MARGIN, curbRoute));
      const sidewalkOnly = crossingClosed && onSidewalkAtStart;
      // At the first flashing step, choose a reachable curb. Keep that decision
      // until the person lands, including through a red or a later green.
      const wasReturning = this.crossings?.returningOnGreen(i);
      if (wasReturning && crossingClosed) this.crossings!.reset(i);
      const roadDetour = this.crosswalkFlow?.usesDetourSurface(i);
      // A forward merge measures progress from the point where it was selected.
      // Time spent stalled in the previous lane must not cancel the first step.
      if (!crossingClosed && roadDetour && a.stalledTime[i] >= 2 && !wasReturning && !this.crosswalkFlow!.usingForwardMerge(i)
        && !this.navigation.urban!.isSidewalk(read.x[i], read.z[i], radius)) {
        this.crosswalkFlow!.returnFromBlockedDetour(i, read.x[i], read.z[i]);
      }
      const greenReturn = !crossingClosed && !!this.navigation.urban && (wasReturning || this.crosswalkFlow?.needsRoadReturn(i)
        || (!roadDetour && this.navigation.urban.needsDetourClearance(read.x[i], read.z[i], radius)));
      const clearance = this.crossings && (this.crossings.clearing[i] || greenReturn || (crossingClosed && !sidewalkOnly))
        ? this.crossings : undefined;
      const clearRoad = !!clearance;
      const recovery = this.recoveryByTarget[a.targetId[i]];
      const order = clearRoad ? undefined : recovery?.order(i);
      const dispersing = !clearRoad && !activities?.stationary[i] && stallRecovery?.guide(i, this.direction);
      const passageAllowed = !dispersing && (!order || order === 'pass');
      const tx = a.targetX[i] - read.x[i], tz = a.targetZ[i] - read.z[i];
      const previousPeer = this.encounters.gazeTarget[i];
      const passer = previousPeer >= 0 && a.generation[previousPeer] === this.encounters.gazeLife[i] ? previousPeer : -1;
      const passSide = this.encounters.passSide[i];
      this.encounters.advance(i, dt);
      const yielding = !dispersing && !order && !clearRoad && courtesy?.yielding(i) && !this.portals?.steppingAside(i);
      if (this.portals) {
        if (passageAllowed && !yielding && (!clearRoad || this.portals.inPassage(i)) && this.portals.move(i, dt, this.stepCount, this.grid, this.projected)) {
          if (stallRecovery) { this.intentionalWait[i] = 1; stallRecovery.cancel(i); }
          this.crosswalkFlow?.reset(i);
          this.waitingSpace?.reset(i);
          this.forecourtQueue?.reset(i);
          this.forecourt?.reset(i);
          this.sidewalkPassing?.reset(i);
          this.attention.settle(i, dt);
          const speed = this.writeMotion(i, dt, this.projected.x, this.projected.z);
          if (this.navigation.urban?.occupiesCrossing(a.next.x[i], a.next.z[i], radius)) crossing++;
          totalSpeed += speed;
          if (speed < a.preferredSpeed[i] * 0.45) stopped++;
          continue;
        }
      } else if (!dispersing && !clearRoad && tx * tx + tz * tz < 10) this.nextTarget(i);
      const steppingAside = this.portals?.steppingAside(i);
      const waitingAtMouth = !dispersing && !order && !clearRoad && !yielding && this.portals?.waitingAtMouth;
      const freeToNavigate = !dispersing && !clearRoad && !order && !yielding && !waitingAtMouth && !steppingAside;
      const leavingCrossing = freeToNavigate && !!this.crosswalkFlow?.guideExit(i, read.x[i], read.z[i], radius, this.direction, dt);
      const onOrdinaryTrip = freeToNavigate && !leavingCrossing;
      const queue = this.forecourtQueue;
      const signalQueue = this.signalQueue;
      const previousRoute = onOrdinaryTrip ? signalQueue?.previous[i] ?? 0 : 0;
      const heldRoute = sidewalkOnly ? previousRoute : 0;
      if (!onOrdinaryTrip) queue?.reset(i);
      const staging = !heldRoute && sidewalkOnly && onOrdinaryTrip && queue?.guide(i, this.stepCount, this.direction);
      const queuedRoute = !crossingClosed && queue ? queue.route[i] : 0;
      const shiftedRoute = !crossingClosed && pedestrian === 'green' && onOrdinaryTrip ? this.waitingSpace?.shiftedRoute[i] ?? 0 : 0;
      const startingClearance = clearance && !clearance.clearing[i];
      const runningLanding = startingClearance && pedestrian === 'flashingGreen'
        ? this.crosswalkFlow?.runningLanding(i, read.x[i], read.z[i], a.targetId[i]) : undefined;
      const clearanceRoadRoute = startingClearance && (this.crosswalkFlow?.usesDetourSurface(i)
        || (runningLanding && this.needsRoadToFinish(i, radius, runningLanding)));
      // Keep the selected track during a green recovery. If flashing starts
      // before landing, its original curb-to-curb progress still decides the bank.
      if ((clearance && !greenReturn) || dispersing) this.crosswalkFlow?.reset(i);
      const followingTrack = !leavingCrossing && !dispersing && !heldRoute && !staging && !clearance && this.crosswalkFlow?.guide(i, a.generation[i],
        read.x[i], read.z[i], a.targetId[i], radius, this.direction,
        this.enhancedCrossing ? activities?.groupTrackKey[i] : undefined, activities?.groupSlot[i], shiftedRoute || queuedRoute || previousRoute,
        !crossingClosed && pedestrian === 'green' && onOrdinaryTrip, greenEnding);
      if (queuedRoute && followingTrack) queue!.reset(i);
      const returningFromSpace = !!shiftedRoute && !followingTrack && this.waitingSpace!.approach(i, this.direction);
      const returningToCrossing = returningFromSpace || (queuedRoute && !followingTrack && queue!.approach(i, this.direction));
      if (heldRoute) {
        // Keep the approach bearing for a natural glance while the feet are at rest.
        this.direction.x = Math.sin(read.heading[i]); this.direction.z = Math.cos(read.heading[i]);
      } else if (!leavingCrossing && !dispersing && !staging && !returningToCrossing && !followingTrack && !clearance) {
        this.navigation.direction(read.x[i], read.z[i], a.targetId[i], a.targetX[i], a.targetZ[i], this.direction, radius);
        if (onOrdinaryTrip) this.forecourt?.guide(i, this.direction);
      } else this.forecourt?.reset(i);
      const crossingPace = clearance
        ? clearance.guide(i, read.x[i], read.z[i], radius, dt, a.preferredSpeed[i], this.direction,
          greenReturn || clearanceRoadRoute || undefined,
          startingClearance && greenReturn ? this.crosswalkFlow?.destinationLanding(i) : runningLanding, greenReturn) : 1;
      if (this.sidewalkPassing) {
        if (socialAvoidance && onOrdinaryTrip && !followingTrack && !staging && !heldRoute) {
          this.sidewalkPassing.guide(i, this.stepCount, this.direction);
        } else this.sidewalkPassing.reset(i);
      }
      if (order) recovery!.guide(i, this.direction);
      else if (yielding) courtesy!.guide(i, this.direction);
      else if (waitingAtMouth) { this.direction.x = 0; this.direction.z = 0; }
      let routeX = this.direction.x, routeZ = this.direction.z;
      const approachingOnRed = !leavingCrossing && !dispersing && sidewalkOnly && !heldRoute && !staging;
      let curbDistance = approachingOnRed
        ? scramble!.brakeAtCurb(read.x[i], read.z[i], this.direction, radius) : Infinity;
      const intendedRoute = approachingOnRed && onOrdinaryTrip
        ? this.crosswalkFlow?.plannedRoute(i, read.x[i], read.z[i], a.targetId[i]) ?? 0 : 0;
      if (Number.isFinite(curbDistance) && onOrdinaryTrip && this.crosswalkFlow
        && (!intendedRoute || !this.crosswalkFlow.approachingMouth(intendedRoute, read.x[i], read.z[i], curbDistance))) {
        // Follow the sidewalk past this corner, including when the trip will use a different zebra.
        if (this.navigation.sidewalkDirection(read.x[i], read.z[i], a.targetId[i], a.targetX[i], a.targetZ[i], this.direction, radius)) {
          routeX = this.direction.x; routeZ = this.direction.z;
        }
        curbDistance = Infinity;
      }
      let waitingRoute = heldRoute;
      if (sidewalkOnly && onOrdinaryTrip && signalQueue) {
        if (staging) waitingRoute = queue!.settled[i] ? queue!.route[i] : 0;
        else if (intendedRoute && signalQueue.hasArrived(i, this.stepCount, intendedRoute, curbDistance, routeX, routeZ)) waitingRoute = intendedRoute;
        signalQueue.route[i] = waitingRoute;
      }
      const waitingAtSignal = waitingRoute !== 0 || (Number.isFinite(curbDistance) && (!!intendedRoute || !this.crosswalkFlow));
      const shiftingAtSignal = !returningFromSpace && this.waitingSpace?.guide(i,
        pedestrian === 'red' && socialAvoidance && a.preferredSpeed[i] > 0 ? waitingRoute : 0, this.stepCount, this.direction, this.settings.rain);
      if (shiftingAtSignal && queue?.route[i]) queue.reset(i);
      const holdingAtSignal = waitingRoute !== 0 && !shiftingAtSignal;
      if (waitingAtSignal) {
        waiting++;
        if (signalQueue) signalQueue.waitingRoute[i] = waitingRoute || intendedRoute;
      }
      if (holdingAtSignal) { this.direction.x = 0; this.direction.z = 0; }
      const allowHesitation = !leavingCrossing && !dispersing && !clearRoad && !waitingAtSignal && !staging && !waitingAtMouth && !this.doorways?.cells[this.grid.cells[i]];
      const freeToAct = allowHesitation && !order && !yielding && !steppingAside;
      let trailLimit: number | undefined;
      this.encounterContext.crossingBearing = undefined;
      if (this.crossingPassages && this.settings.crossingCoordination !== 'individual' && followingTrack
        && socialAvoidance && pedestrian === 'green' && !crossingClosed && freeToAct && !activities?.stationary[i]) {
        trailLimit = this.crossingPassages.guide(i, this.stepCount, this.crosswalkFlow!.activeCrossing(i), this.direction,
          this.crosswalkFlow!.usesDetourSurface(i), this.settings.crossingCoordination);
        this.encounterContext.crossingBearing = this.crossingPassages.crossingBearing;
      }
      const activityPace = shiftingAtSignal ? 0.6 : activities && freeToAct ? activities.guide(i, this.direction, this.enhancedCrossing) : 1;
      const takingPhoto = freeToAct && !!activities?.stationary[i];
      if (stallRecovery) {
        // A red queue can extend behind the curb. Walkers on its approach need a
        // fresh observation window after the signal permits their crossing.
        const waitingForCrossing = sidewalkOnly && (waitingAtSignal || staging || followingTrack);
        const excluded = clearRoad || waitingForCrossing || waitingAtMouth || yielding || steppingAside
          || activities?.stationary[i] || activityPace < 0.25;
        this.intentionalWait[i] = excluded ? 1 : 0;
        if (excluded) stallRecovery.cancel(i);
      }
      let speedScale = crossingPace * activityPace * this.attention.update(i, dt, waitingAtSignal, routeX, routeZ, allowHesitation, passer, passSide);
      if (trailLimit !== undefined && a.preferredSpeed[i] > 0) speedScale = Math.min(speedScale, trailLimit / a.preferredSpeed[i]);
      const desiredSpeed = a.preferredSpeed[i] * speedScale;
      a.preferredVX[i] = this.direction.x * desiredSpeed; a.preferredVZ[i] = this.direction.z * desiredSpeed;
      const stayOnSidewalk = sidewalkOnly || returningFromSpace || leavingCrossing || !!order || !!dispersing;
      const maxSpeed = a.preferredSpeed[i] * crossingPace * Math.max(1, activityPace) * 1.12;
      const speedLimit = Math.max(maxSpeed, Math.hypot(read.vx[i], read.vz[i]) - PEDESTRIAN_ACCELERATION * dt);
      this.encounterContext.speedLimit = speedLimit;
      // Displaced walkers can temporarily lose sight of their track. Keep the
      // trip axis until they reach the sidewalk, even during a lateral merge.
      const canAvoid = this.enhancedCrossing && !crossingClosed && freeToAct && !takingPhoto;
      const axis = guardedRoad && (canAvoid || greenReturn || followingTrack)
        ? this.crosswalkFlow?.progressAxis(i, read.x[i], read.z[i], radius, this.progressAxis) : undefined;
      const reciprocal = canAvoid && (followingTrack || !!axis);
      const roadAccess = clearance ? !!clearance.roadAccess[i] : !!followingTrack && this.crosswalkFlow!.usesDetourSurface(i);
      this.encounterContext.reciprocal = !!reciprocal;
      this.encounterContext.progressAxis = axis;
      this.encounterContext.crossingDensity = reciprocal ? this.crosswalkFlow!.densityAt(read.x[i], read.z[i]) : undefined;
      this.encounterContext.followingTrail = trailLimit !== undefined;
      this.encounterContext.roadAccess = roadAccess;
      const inSignalQueue = this.enhancedCrossing && sidewalkOnly && (waitingAtSignal || staging || followingTrack);
      const walkingContext = reciprocal || roadAccess || axis ? this.encounterContext : inSignalQueue ? this.queueContext : undefined;
      this.avoidance.compute(i, a, this.grid, this.direction, this.settings, this.velocity, speedScale, stayOnSidewalk,
        holdingAtSignal ? this.holdingContext : walkingContext);
      if (takingPhoto || (order === 'wait' && !this.avoidance.yieldingAtCurb)) {
        this.velocity.x = 0; this.velocity.z = 0;
      } else if (!holdingAtSignal && !this.avoidance.resolvedNextVelocity && !dispersing && !order && !clearRoad && !yielding && !steppingAside && !this.avoidance.yieldingAtCurb) {
        headway?.limit(i, this.stepCount, this.time, this.direction, this.velocity);
      }
      let vx = this.velocity.x, vz = this.velocity.z;
      if (!this.avoidance.resolvedNextVelocity) {
        let ax = (vx - read.vx[i]) / 0.3, az = (vz - read.vz[i]) / 0.3;
        const acceleration = Math.hypot(ax, az);
        if (acceleration > PEDESTRIAN_ACCELERATION) {
          ax *= PEDESTRIAN_ACCELERATION / acceleration; az *= PEDESTRIAN_ACCELERATION / acceleration;
        }
        vx = read.vx[i] + ax * dt; vz = read.vz[i] + az * dt;
        if (holdingAtSignal && this.velocity.x === 0 && this.velocity.z === 0
          && Math.hypot(read.vx[i], read.vz[i]) <= Math.min(0.045, PEDESTRIAN_ACCELERATION * dt)) {
          vx = 0; vz = 0;
        }
      }
      const velocityLength = Math.hypot(vx, vz);
      if (velocityLength > speedLimit && velocityLength > 0) { vx *= speedLimit / velocityLength; vz *= speedLimit / velocityLength; }
      let x = read.x[i] + vx * dt, z = read.z[i] + vz * dt;
      x = Math.max(b.minX + radius, Math.min(b.maxX - radius, x));
      z = Math.max(b.minZ + radius, Math.min(b.maxZ - radius, z));
      for (const obstacle of this.scenario.obstacles) {
        const left = obstacle.x - obstacle.width * 0.5 - radius, right = obstacle.x + obstacle.width * 0.5 + radius;
        const top = obstacle.z - obstacle.depth * 0.5 - radius, bottom = obstacle.z + obstacle.depth * 0.5 + radius;
        if (x > left && x < right && z > top && z < bottom) {
          const dl = x - left, dr = right - x, dtp = z - top, db = bottom - z;
          const minimum = Math.min(dl, dr, dtp, db);
          if (minimum === dl) x = left;
          else if (minimum === dr) x = right;
          else if (minimum === dtp) z = top;
          else z = bottom;
        }
      }
      if (scramble) {
        scramble.constrain(read.x[i], read.z[i], x, z, radius, stayOnSidewalk, this.projected,
          this.avoidance.allowCrossingMargin, roadAccess);
        x = this.projected.x; z = this.projected.z;
      }
      if (this.doorways) {
        // A neighbor frozen by the broad-phase scan cap can seal the only way out.
        // Let ordinary walkers beside an active retreat take their own collision-checked steps.
        const nearDispersal = stallRecovery?.dispersalNeighborhood[this.grid.cells[i]] && !a.portalStage[i]
          && (sidewalkOnly || this.navigation.urban!.isSidewalk(read.x[i], read.z[i], radius));
        // Include the sidewalk neighbor of a walker straddling the curb. Both
        // must reserve their step even if only one body reaches the road.
        const reach = radius + CURB_NEIGHBOR_REACH;
        const guardedStep = !!guardedRoad && !clearRoad
          && (guardedRoad.occupiesCrossing(read.x[i], read.z[i], reach) || guardedRoad.occupiesCrossing(x, z, reach));
        this.doorways.limit(i, x, z, dt, this.projected, stayOnSidewalk,
          !!dispersing || !!nearDispersal || !!shiftingAtSignal, roadAccess, guardedStep);
        x = this.projected.x; z = this.projected.z;
      }
      const stepX = Math.fround(x), stepZ = Math.fround(z);
      const vehicleBlocked = !!this.vehicles?.blocksPedestrian(read.x[i], read.z[i], stepX, stepZ, a.scale[i]);
      if (vehicleBlocked) {
        this.crosswalkFlow?.returnFromBlockedDetour(i, read.x[i], read.z[i]);
        x = read.x[i]; z = read.z[i];
      } else if (this.heldCrossings && onSidewalkAtStart && !sidewalkOnly && !this.permitsRoadEntry(stepX, stepZ, radius)) {
        // A step toward an open marking may actually enter its neighbor at a shared curb.
        x = read.x[i]; z = read.z[i];
      }
      if (scramble) {
        const onSidewalk = scramble.isSidewalk(Math.fround(x), Math.fround(z), radius);
        if (!onSidewalk && (!this.navigation.urban || this.navigation.urban.occupiesCrossing(Math.fround(x), Math.fround(z), radius))) crossing++;
        if (onSidewalk && (clearance || this.crosswalkFlow?.activeCrossing(i)) && !scramble.isSidewalk(read.x[i], read.z[i], radius)) {
          this.crosswalkFlow?.finishCrossing(i, Math.fround(x), Math.fround(z), a.targetId[i], radius,
            clearance?.runningToExit(i), clearance?.bypassLanding(i));
        }
        this.crossings!.observeStep(i, onSidewalk, vehicleBlocked && (stepX !== read.x[i] || stepZ !== read.z[i]));
      }
      const speed = this.writeMotion(i, dt, x, z, holdingAtSignal);
      totalSpeed += speed;
      if (!takingPhoto && speed < a.preferredSpeed[i] * 0.45) stopped++;
    }
    // Observe the old positions against their matching spatial grid and this tick's intentions.
    stallRecovery?.update(this.time, this.eligibleForDispersal);
    // Use accepted pedestrian trajectories while both endpoints still belong to
    // the same life. A portal replacement has no path across the intervening map.
    this.vehicles?.step(dt, this.signal ?? VEHICLES_STOPPED);
    if (this.portals && this.portals.transferCount) {
      this.arrivals += this.portals.replaceArrivals(id => {
        this.newPerson(id);
        activities?.reset(id);
        this.attention.reset(id, a.generation[id]);
        this.encounters.reset(id, a.generation[id]);
        this.crossings?.reset(id);
        this.crosswalkFlow?.reset(id);
      }, this.vehicles && this.permitsSpawn);
    }
    a.swap(); this.stepCount++; this.time += dt;
    this.stats.meanSpeed = totalSpeed / a.count; this.stats.congestion = stopped / a.count;
    if (this.signal) { this.signal.waiting = waiting; this.signal.crossing = crossing; }
  }
  writeVehicleSnapshot(target: Float32Array): void {
    if (this.vehicles) this.vehicles.writeSnapshot(target);
    else if (target.length !== 0) throw new RangeError('Snapshot has an invalid vehicle capacity.');
  }
  writeSnapshot(target: Float32Array): void {
    const a = this.agents, state = a.current;
    if (target.length !== a.count * SNAPSHOT_STRIDE) throw new RangeError('Snapshot has an invalid length.');
    for (let i = 0; i < a.count; i++) {
      const offset = i * SNAPSHOT_STRIDE, speed = Math.hypot(state.vx[i], state.vz[i]);
      target[offset] = state.x[i]; target[offset + 1] = state.z[i]; target[offset + 2] = state.heading[i];
      target[offset + 3] = speed; target[offset + 4] = state.phase[i]; target[offset + 5] = a.appearance[i];
      target[offset + 6] = a.scale[i]; target[offset + 7] = this.encounters.shoulderTurn[i];
      target[offset + 8] = a.tint[i * 3]; target[offset + 9] = a.tint[i * 3 + 1]; target[offset + 10] = a.tint[i * 3 + 2];
      target[offset + 11] = a.generation[i]; target[offset + 12] = a.opacity[i];
      const photo = this.activities?.selfiePose[i] ?? 0;
      target[offset + 13] = this.attention.headYaw[i] * (1 - photo) + 0.24 * photo;
      target[offset + 14] = this.encounters.lean[i];
      target[offset + 15] = photo;
    }
  }
}
