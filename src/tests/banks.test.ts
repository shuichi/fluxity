import { expect, it } from 'vitest';
import { BANKS, bankPosition } from '../observation/banks';
import { FNN_CAMERA, SITES, videoBank, VIDEO_BANKS } from '../observation/ground';
import { Simulation } from '../simulation/Simulation';
import { DEFAULT_CONFIG } from '../types';

// Intersect 101 parallel rays across the stripe with the first sidewalk boundary.
// Fit distance back from mid-crossing as intercept + slope * lateral offset.
function fitBank(sim: Simulation, route: number) {
  const { from, to, width } = sim.scenario.scramble!.crosswalks[Math.abs(route) - 1];
  const mx = (from.x + to.x) / 2, mz = (from.z + to.z) / 2;
  const length = Math.hypot(to.x - from.x, to.z - from.z);
  const ux = Math.sign(route) * (to.x - from.x) / length, uz = Math.sign(route) * (to.z - from.z) / length;
  const samples = Array.from({ length: 101 }, (_, i) => {
    const offset = width * (i - 50) / 100;
    const x = mx + uz * offset, z = mz - ux * offset;
    const inside = (d: number) => sim.navigation.urban!.isSidewalk(x - ux * d, z - uz * d);
    let far = 0;
    while (far < length && !inside(far)) far += 0.05;
    if (far >= length) throw new Error(`Missing curb on route ${route} at offset ${offset}`);
    let near = far - 0.05;
    for (let k = 0; k < 18; k++) {
      const mid = (near + far) / 2;
      if (inside(mid)) far = mid;
      else near = mid;
    }
    return { offset, distance: far };
  });
  const intercept = samples.reduce((sum, p) => sum + p.distance, 0) / samples.length;
  const slope = samples.reduce((sum, p) => sum + p.offset * p.distance, 0)
    / samples.reduce((sum, p) => sum + p.offset ** 2, 0);
  const scale = Math.hypot(1, slope);
  const maxError = Math.max(...samples.map(p => Math.abs(p.distance - intercept - slope * p.offset) / scale));
  return { x: mx - ux * intercept, z: mz - uz * intercept, width: width * scale,
    nx: -(ux + uz * slope) / scale, nz: -(uz - ux * slope) / scale, maxError };
}

it('fits the visible Shibuya banks to the sidewalk polygons, including curved corners', () => {
  const sim = new Simulation({ ...DEFAULT_CONFIG, count: 1 });
  expect(BANKS.map(b => b.route)).toEqual([-2, 3, -3, 4, -4, 5, -5]);
  for (const bank of BANKS) {
    const fit = fitBank(sim, bank.route);
    for (const key of ['x', 'z', 'width'] as const) expect(bank[key]).toBeCloseTo(fit[key], 3);
    for (const key of ['nx', 'nz'] as const) expect(bank[key]).toBeCloseTo(fit[key], 7);
    expect(fit.maxError).toBeLessThan(1.07);
  }
});

it('measures depth back from the curb, with positive metres left when facing the crossing', () => {
  for (const b of BANKS) {
    const at = (side: number, depth: number) =>
      bankPosition(b.x + depth * b.nx - side * b.nz, b.z + depth * b.nz + side * b.nx);
    const center = at(0, 0)!;
    expect(center.route).toBe(b.route);
    expect(center.depth).toBeCloseTo(0);
    expect(center.side).toBeCloseTo(0);
    const left = at(1, 3)!;
    expect(left.route).toBe(b.route);
    expect(left.side).toBeCloseTo(1);
    expect(left.depth).toBeCloseTo(3);
    expect(at(-1, 1)!.side).toBeCloseTo(-1);
    expect(at(0, -0.01)?.route).not.toBe(b.route);
    expect(at(0, 6.01)?.route).not.toBe(b.route);
    expect(at(b.width / 2 + 0.01, 2)?.route).not.toBe(b.route);
    expect(at(-b.width / 2 - 0.01, 2)?.route).not.toBe(b.route);
  }
});

it('counts the shared Hachiko corner only for the nearest bank', () => {
  expect(bankPosition(10.6, 18.6)?.route).toBe(-2);
  expect(bankPosition(11.3, 17)?.route).toBe(-5);
  expect(bankPosition(0, 0)).toBeUndefined();
});

it('includes the curb and the right edge, and excludes the back and left edges', () => {
  const banks = [{ route: 3, x: 0, z: 0, nx: 0, nz: -1, width: 8 }];
  expect(bankPosition(-4, 0, banks)?.route).toBe(3);
  expect(bankPosition(4, -1, banks)).toBeUndefined();
  expect(bankPosition(0, -6, banks)).toBeUndefined();
});

it('projects the same sidewalk depth and signed width fraction from each filmed curb', () => {
  const { yaw, elevation, distance, fov } = FNN_CAMERA;
  const focal = 270 / Math.tan(fov / 2);
  expect(VIDEO_BANKS.map(b => b.route)).toEqual(BANKS.map(b => b.route));
  for (const b of VIDEO_BANKS) {
    const bank = BANKS.find(c => c.route === b.route)!;
    const center = SITES.find(s => s.route === Math.abs(b.route))!.video;
    // The road must be in front of the curb. Reversing the endpoint order
    // would count people in the road instead of the waiting crowd.
    expect((center.x - b.x) * b.nx + (center.z - b.z) * b.nz).toBeLessThan(0);
    expect(b.nx * bank.nx + b.nz * bank.nz).toBeGreaterThan(0.98);
    for (const fraction of [-0.25, 0.25]) for (const depth of [1, 3]) {
      const dx = b.x + depth * b.nx - fraction * b.width * b.nz - FNN_CAMERA.x;
      const dz = b.z + depth * b.nz + fraction * b.width * b.nx - FNN_CAMERA.z;
      const right = dx * Math.cos(yaw) - dz * Math.sin(yaw);
      const back = dx * Math.sin(yaw) + dz * Math.cos(yaw);
      const scale = focal / (distance - back * Math.cos(elevation));
      const sample = videoBank(480 + right * scale, 270 + back * Math.sin(elevation) * scale)!;
      expect(sample.route).toBe(b.route);
      expect(sample.depth).toBeCloseTo(depth, 6);
      expect(sample.side).toBeCloseTo(fraction * bank.width, 6);
    }
  }
});
