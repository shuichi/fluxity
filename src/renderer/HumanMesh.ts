import { MeshBuilder, TAU } from '../math/geometry';
import { UMBRELLA_RADIUS } from '../types';
import { HUMAN_HEIGHT, HUMAN_JOINTS, HUMAN_SHOULDER_BREADTH } from './HumanAnimation';

export const HUMAN_VERTEX_STRIDE = 28;

/** Parts 14–16 are in metres from the bottom of the handle. Both sides of
 * the canopy are visible, including when looking up from the street. */
function addUmbrella(mesh: MeshBuilder, lod: number): void {
  const cloth = [14], metal = [15], handle = [16];
  const top = 0.86;
  const sectors = lod === 0 ? 16 : 8;
  const rings = lod === 0 ? [0, 0.42, 0.76, 1] : lod === 1 ? [0, 0.62, 1] : [0, 1];
  function twoSided(points: number[][], material: number[]): void {
    const [a, b, c] = points;
    const u = b.map((x, j) => x - a[j]), v = c.map((x, j) => x - a[j]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const length = Math.hypot(...n);
    mesh.face(points, n.map(x => x / length), material);
    // Keep the same diagonal on the underside of a curved panel.
    mesh.face([a, ...points.slice(1).reverse()], n.map(x => -x / length), material);
  }
  // Eight curved ribs with fabric drawn up slightly between their tips.
  const point = (i: number, t: number) => {
    const between = sectors === 16 && i % 2 !== 0;
    const angle = i * TAU / sectors;
    const r = UMBRELLA_RADIUS * t * (between ? 0.90 : 1);
    const drop = 0.05 * t + 0.18 * t * t - (between ? 0.032 * t ** 4 : 0);
    return [r * Math.cos(angle), top - drop, r * Math.sin(angle)];
  };
  for (let i = 0; i < sectors; i++) {
    for (let k = 1; k < rings.length; k++) {
      const a = point(i + 1, rings[k - 1]), b = point(i + 1, rings[k]), c = point(i, rings[k]);
      twoSided(k === 1 ? [a, b, c] : [a, b, c, point(i, rings[k - 1])], cloth);
    }
    if (lod === 0 && i % 2 === 0) {
      // A thin stretcher links each rib to the sliding collar.
      const [x, y, z] = point(i, rings[1]);
      twoSided([[0, 0.62, 0], [x, y - 0.009, z], [x, y, z], [0, 0.629, 0]], metal);
    }
  }
  mesh.box(0, 0.49, 0, 0.014, 0.78, 0.014, metal);
  if (lod === 0) {
    mesh.prism(0, top + 0.018, 0, 0.035, 0.045, 0.035, handle, 6, 0.6);
    mesh.prism(0, 0.615, 0, 0.034, 0.05, 0.034, handle, 6);
    mesh.box(0, 0.086, 0, 0.03, 0.15, 0.03, handle);
    mesh.box(0, 0.015, 0.03, 0.03, 0.03, 0.09, handle);
    mesh.box(0, 0.039, 0.06, 0.03, 0.043, 0.03, handle);
  }
}

/** The three meshes share their sole, crown and joint landmarks in metres. */
export function createHumanMesh(lod: number) {
  const mesh = new MeshBuilder(7);
  const part = (id: number, x: number, bottom: number, top: number, z: number, width: number, depth: number) => {
    const y = (bottom + top) / 2, height = top - bottom;
    if (lod === 2 && id >= 3) {
      // Six vertices keep an articulated limb at far LOD. Fit the triangular
      // prism's three corners to the same width and depth as its close-up box.
      mesh.prism(x + width / 6, y, z, width * 4 / 3, height, depth * 2 / Math.sqrt(3), [id], 3);
    } else if (lod === 0 && id <= 2) {
      // The octagon's vertices sit half a sector away from the width/depth axes.
      const diameter = 1 / Math.cos(Math.PI / 8);
      mesh.prism(x, y, z, width * diameter, height, depth * diameter, [id], 8, id === 0 ? 1.06 : 0.97);
    } else mesh.box(x, y, z, width, height, depth, [id]);
  };
  const { hip, hipX, shoulder, shoulderX, elbow, knee, ankle, neck } = HUMAN_JOINTS;
  const chin = HUMAN_HEIGHT - 0.234;
  part(0, 0, hip - 0.035, lod === 2 ? chin : shoulder + 0.022, 0, 0.319, 0.217);
  part(1, 0, chin, lod < 2 ? HUMAN_HEIGHT - 0.012 : HUMAN_HEIGHT, 0.009, 0.158, 0.185);
  if (lod < 2) part(2, 0, HUMAN_HEIGHT - 0.058, HUMAN_HEIGHT, 0.002, 0.168, 0.194);
  if (lod < 2) part(1, 0, shoulder + 0.012, neck + 0.019, 0, 0.101, 0.116);
  if (lod === 0) {
    part(2, 0, HUMAN_HEIGHT - 0.149, HUMAN_HEIGHT - 0.025, -0.071, 0.152, 0.044);
    part(1, 0, 1.491, 1.534, 0.102, 0.033, 0.039);
  }
  const upperArmWidth = HUMAN_SHOULDER_BREADTH - 2 * shoulderX;
  const fingertip = 0.623;
  const forearm = (side: number) => part(side === 1 ? 6 : 5, side * shoulderX, fingertip, elbow + 0.01, 0.009, 0.073, 0.083);
  // The shader unfolds this handset at the right hand as the arm rises.
  if (lod < 2) mesh.box(shoulderX, 0.684, 0.029, 0.076, 0.147, 0.012, [13]);
  for (const side of [-1, 1]) {
    const right = side === 1, ax = side * shoulderX, lx = side * hipX;
    part(right ? 4 : 3, ax, lod < 2 ? elbow - 0.012 : fingertip, shoulder + 0.021, 0, upperArmWidth, 0.103);
    if (lod < 2) forearm(side);
    part(right ? 8 : 7, lx, knee - 0.013, hip + 0.017, 0, 0.146, 0.159);
    part(right ? 10 : 9, lx, ankle - 0.009, knee + 0.014, -0.005, 0.105, 0.114);
    part(right ? 12 : 11, lx, 0, ankle + 0.026, 0.054, 0.108, 0.258);
  }
  // Fair weather uses the original index range. The far mesh needs a separate
  // forearm only when the elbow bends to hold the umbrella.
  const bodyIndexCount = mesh.indexCount;
  if (lod === 2) forearm(-1);
  addUmbrella(mesh, lod);
  return { ...mesh.finish(), bodyIndexCount };
}
