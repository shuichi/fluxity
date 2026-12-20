import { BANKS, bankPosition } from './banks';
import { GATES } from './detector';
import layout from '../../data/shibuya/layout.json';

export const FNN_CAMERA = {
  x: 9.02, z: 5.94, yaw: -0.74013, elevation: 0.40282, distance: 91.51, fov: 22.365 * Math.PI / 180,
};

const { yaw, elevation, distance, fov } = FNN_CAMERA;
const focal = 270 / Math.tan(fov / 2);

/** Intersect a 960×540 pixel ray with the flat roadway. */
export function ground(u: number, v: number) {
  const slope = (v - 270) / focal;
  const range = distance / (1 + slope / Math.tan(elevation));
  const right = range * (u - 480) / focal, back = range * slope / Math.sin(elevation);
  return {
    x: FNN_CAMERA.x + right * Math.cos(yaw) + back * Math.sin(yaw),
    z: FNN_CAMERA.z - right * Math.sin(yaw) + back * Math.cos(yaw),
  };
}

// Endpoints from right to left facing the road, in the FNN image on
// 2026-12-20. The southwest curb is cut off by the frame and a tree.
export const VIDEO_BANKS = [
  [-2, 640, 330, 709, 382], [3, 477, 182, 592, 169], [-3, 732, 223, 645, 258],
  [4, 210, 211, 181, 169], [-4, 349, 135, 414, 174],
  [5, 89, 278, 191, 218], [-5, 644, 256, 633, 328],
].map(([route, u, v, s, t]) => {
  const a = ground(u, v), b = ground(s, t);
  const length = Math.hypot(b.x - a.x, b.z - a.z);
  return { route, x: (a.x + b.x) / 2, z: (a.z + b.z) / 2,
    nx: (b.z - a.z) / length, nz: (a.x - b.x) / length, width: length };
});

/** Map the photographed curb to the same sidewalk patch as the fitted
 * map curb. Normal distance stays metric. Side is a fraction of the width. */
export function videoBank(u: number, v: number) {
  const p = ground(u, v);
  const local = bankPosition(p.x, p.z, VIDEO_BANKS);
  if (!local) return;
  const { route, side, depth } = local;
  const observed = VIDEO_BANKS.find(b => b.route === route)!;
  const mapped = BANKS.find(b => b.route === route)!;
  return { route, depth, side: side / observed.width * mapped.width };
}

// Align the local origins. Keep both ground-plane axes in metres so
// lateral separation is independent of errors in the apparent stripe width.
export const SITES = GATES.map(g => {
  const { from, to, width } = layout.crosswalks[g.index];
  const length = Math.hypot(to.x - from.x, to.z - from.z);
  return {
    route: g.index + 1, width, ux: (to.x - from.x) / length, uz: (to.z - from.z) / length,
    map: { x: (from.x + to.x) / 2, z: (from.z + to.z) / 2 },
    video: ground((g.ax + g.bx) / 2, (g.ay + g.by) / 2),
  };
});

export function crossingPosition(x: number, z: number, source: 'map' | 'video') {
  for (const site of SITES) {
    const dx = x - site[source].x, dz = z - site[source].z;
    const along = dx * site.ux + dz * site.uz, side = dx * site.uz - dz * site.ux;
    if (Math.abs(along) <= 3 && Math.abs(side) <= site.width / 2) return { route: site.route, along, side };
  }
}
