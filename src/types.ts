import type { VehicleLane } from './simulation/VehicleLanes';

/** Shared data-only boundary: Simulation has no dependency on DOM or WebGPU. */
export type ScenarioId = 'shibuya' | 'plaza' | 'corridor' | 'bottleneck' | 'crossing';
export type TrafficAxis = 'eastWest' | 'northSouth';
export type SignalService = 'pedestrian' | TrafficAxis;
export type PedestrianSignal = 'red' | 'green' | 'flashingGreen';
export type VehicleSignal = 'red' | 'yellow' | 'green';
export type SignalMode = 'auto' | SignalService | 'allRed';
export interface SignalState {
  /** Operator request. The lamps below can still be clearing the previous movement. */
  mode: SignalMode;
  pedestrian: PedestrianSignal;
  eastWest: VehicleSignal;
  northSouth: VehicleSignal;
  /** Simulation seconds until the next indication, null during a hold. */
  remaining: number | null;
  waiting: number;
  crossing: number;
}
export type Quality = 'performance' | 'balanced' | 'ultra';
export type CameraView = 'perspective' | 'overview' | 'street' | 'live';
/** Shibuya layout order, from → to then to → from for each marking. */
export interface CrossingCounts {
  cycle: number;
  startStep: number;
  current: number[];
  previous?: { startStep: number; counts: number[] };
}
export type CrowdPreset = 'none' | 'runner' | 'selfie' | 'group' | 'mixed';
export type CrowdModel = 'baseline' | 'enhanced';
export type CrossingCoordination = 'individual' | 'anticipate' | 'follow' | 'trail';
export interface Point2 { x: number; z: number }
/** A reachable routing goal and its short, directed passage behind a facade or past a street edge. */
export interface PedestrianPortal {
  id: string;
  kind: 'door' | 'street';
  /** Direction served by a street gateway, including termini just inside the map's walkable extent. */
  edge?: 'north' | 'south' | 'east' | 'west';
  approach: Point2;
  end: Point2;
  width: number;
  /** Optional public-side waiting point along a storefront on a busy sidewalk. */
  queueApproach?: Point2;
  /** Exit-only passage in a one-way pedestrian flow. */
  entry?: boolean;
}
export interface Bounds { minX: number; maxX: number; minZ: number; maxZ: number }
export interface Zone { x: number; z: number; width: number; depth: number }
export interface Obstacle extends Zone {
  height: number;
  kind: 'building' | 'planter' | 'barrier';
}
/** First ring is the exterior; subsequent rings are holes. Coordinates are local meters. */
export interface Polygon2 { rings: Point2[][] }
export interface UrbanMap {
  schemaVersion: number;
  origin: { latitude: number; longitude: number; crs: string };
  renderBounds: Bounds;
  /** Unioned surfaces, with building footprints and traffic islands removed. */
  sidewalks: Polygon2[];
  walkable: Polygon2[];
  /** Crossing and apron surface including limited lateral passing room on the carriageway. */
  crossingManeuvers?: Polygon2[];
  roads: Polygon2[];
  buildingFootprints: Polygon2[];
  mesh: {
    vertices: string; indices: string; vertexCount: number; indexCount: number;
    /** Content digests bind the rendered geometry to this exact navigation map. */
    vertexSha256: string; indexSha256: string;
  };
  /** Optional photographic appearance; coordinates are float32 u,v,page per mesh vertex. */
  appearance?: {
    coordinates: string;
    coordinateSha256: string;
    width: number;
    height: number;
    atlases: { path: string; sha256: string }[];
  };
  statistics: { buildings: number; lod2Buildings: number; lod1Buildings: number; triangles: number };
}
export interface Scenario {
  id: ScenarioId;
  name: string;
  description: string;
  bounds: Bounds;
  obstacles: Obstacle[];
  /** An optional point on the assigned sidewalk keeps the whole starting cohort on that bank. */
  spawnZones: (Zone & { sidewalkAnchor?: Point2 })[];
  targets: Point2[];
  /** When present, targets are the corresponding portal approaches, in the same order. */
  portals?: PedestrianPortal[];
  /** Initial destination per zone. An array samples among routes, with repeats giving a route more weight. */
  spawnTargets?: (number | number[])[];
  /** Next destination from each target, or the destination for a trip starting at that portal. */
  targetTransitions?: number[];
  /** Draw a trip purpose first. The remaining share represents people leaving shops for the street. */
  portalTripMix?: {
    through: number; shopping: number;
    /** Multiply destination weights between the two sidewalks of this marking, in both directions. */
    preferredCrossing?: { markIndex: number; weight: number };
  };
  /** Doorways to keep clear at initial placement, shared by alternative layouts of the same map. */
  initialDoorways?: PedestrianPortal[];
  /** Defaults to enabled for legacy Shibuya scenarios. */
  portalRecoveryByDefault?: boolean;
  /** Disperse persistent groups on the sidewalk while preserving individual trips. */
  sidewalkRecoveryByDefault?: boolean;
  targetSpread?: number;
  navigationCellSize?: number;
  urbanMap?: UrbanMap;
  /** Calibrated surface markings for the renderer, in the local coordinates of the urban map. */
  roadMarkings?: 'shibuya';
  /** Route pedestrians through Hachikō Square and spread the queue behind its crossing mouths. */
  forecourtRouting?: boolean;
  vehicleLanes?: readonly VehicleLane[];
  /** Shared geometry for navigation, stop lines, zebra markings and signal fixtures. */
  scramble?: {
    roadHalfWidth: number;
    crosswalks: { from: Point2; to: Point2; width: number }[];
    /** Bounded road and sidewalk surface for an active pedestrian detour or its clearance. */
    detourSurface?: Polygon2[];
    signalPositions: (Point2 & { direction?: Point2 })[];
  };
}
export interface SimulationSettings {
  rain: boolean;
  crossingCoordination: CrossingCoordination;
  simulationSpeed: number;
  walkingSpeed: number;
  avoidanceStrength: number;
  signalMode: SignalMode;
}
export interface SimulationConfig extends SimulationSettings {
  count: number;
  seed: number;
  scenario: ScenarioId;
  crowdPreset?: CrowdPreset;
  crowdModel?: CrowdModel;
  densityGuidance?: boolean;
  /** Directional trip demand, in the same order as CrossingCounts. */
  crossingWeights?: number[];
}
export const POPULATION_COUNTS = [1000, 2000, 3000, 4000, 5000] as const;
export const MAX_AGENTS = Math.max(...POPULATION_COUNTS);
export const DEFAULT_CONFIG: Required<SimulationConfig> = {
  count: 1000, seed: 42, scenario: 'shibuya',
  crowdPreset: 'mixed', crowdModel: 'enhanced', densityGuidance: true, crossingCoordination: 'trail',
  crossingWeights: Array(10).fill(1),
  simulationSpeed: 1, walkingSpeed: 1.35, avoidanceStrength: 1, signalMode: 'auto', rain: false,
};
/** Open canopy radius in metres, shared by steering and rendering. */
export const UMBRELLA_RADIUS = 0.50;
/** Maximum fractional stride reduction when turning to slip past someone. */
export const PASSING_STRIDE_REDUCTION = 0.16;
/** Packed slot: x,z,heading,speed,phase,appearance,scale,shoulderTurn,r,g,b,life,opacity,headYaw,contactLean,selfiePose. */
export const SNAPSHOT_STRIDE = 16;
/** A fixed vehicle slot holds x, z, heading (+Z forwards), life (0 when unused), and speed. */
export const VEHICLE_SNAPSHOT_STRIDE = 5;
/** Toyota Corolla Sport G (2026), meters. The safety envelope includes the open door mirrors. */
export const VEHICLE_LENGTH = 4.375;
export const VEHICLE_BODY_WIDTH = 1.790;
export const VEHICLE_WIDTH = 2.080;
export const VEHICLE_HEIGHT = 1.460;
export const FIXED_DT = 1 / 30;
export interface SnapshotMessage {
  type: 'snapshot';
  generation: number;
  buffer: ArrayBuffer;
  count: number;
  /** Vehicle slots following the pedestrian records in the same transferable buffer. */
  vehicleCapacity: number;
  step: number;
  simulationTime: number;
  stepMs: number;
  meanSpeed: number;
  congestion: number;
  signal?: SignalState;
  crossingCounts?: CrossingCounts;
  /** A featured participant in the same snapshot, when the preset has one. */
  subjectId?: number;
}
export interface OverlayOptions {
  waypoints: boolean;
  influence: boolean;
  grid: boolean;
}
export interface GridLayout {
  bounds: Bounds;
  cellSize: number;
  columns: number;
  rows: number;
}
export interface WaypointNetwork {
  nodes: Point2[];
  /** Node index pairs, one per undirected sidewalk segment. */
  edges: [number, number][];
}
export interface InfluenceMap extends GridLayout {
  /** Row-major cells, each storing smoothed people/m², x flux and z flux. */
  values: Float32Array;
}
export interface OverlayData {
  waypoints?: WaypointNetwork;
  /** A detour's waypoint pair or the current leg toward a sidewalk (x1, z1, x2, z2). */
  crossingWaypoints?: Float32Array;
  influence?: InfluenceMap;
  grid?: GridLayout;
}
export type WorkerInput =
  | { type: 'init'; config: SimulationConfig; generation: number; paused: boolean; overlays?: OverlayOptions }
  | { type: 'overlays'; generation: number; options: OverlayOptions }
  | { type: 'settings'; settings: Partial<SimulationSettings> }
  | { type: 'pause'; paused: boolean }
  | { type: 'recycle'; buffer: ArrayBuffer; generation: number };
export type WorkerOutput = SnapshotMessage | { type: 'overlays'; generation: number; step: number; data: OverlayData }
  | { type: 'error'; message: string };
export interface RenderStats {
  visible: number;
  lodCounts: [number, number, number];
  drawCalls: number;
  triangles: number;
  cpuMs: number;
  resolution: string;
}
export interface AppStats extends RenderStats {
  fps: number;
  frameMs: number;
  stepMs: number;
  count: number;
  meanSpeed: number;
  congestion: number;
  simulationTime: number;
  paused: boolean;
}
