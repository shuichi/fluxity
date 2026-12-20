/** Straight fits to the visible curb segments in the Shibuya sidewalk map.
 *  A signed route starts on this bank. The unit normal points onto the sidewalk.
 *  See banks.test.ts for the fit and checks against the source polygons. */
export const BANKS = [
  { route: -2, x: 9.756, z: 20.138, nx: 0.9307712, nz: 0.3656023, width: 7.752 },
  { route: 3, x: 23.825, z: -3.811, nx: 0.4791091, nz: -0.8777553, width: 8.213 },
  { route: -3, x: 22.512, z: 12.598, nx: -0.0936376, nz: 0.9956063, width: 7.501 },
  { route: 4, x: 3.875, z: -18.982, nx: -0.8749409, nz: -0.4842297, width: 10.679 },
  { route: -4, x: 19.536, z: -16.661, nx: 0.9770439, nz: 0.2130379, width: 10.023 },
  { route: 5, x: -4.251, z: -12.451, nx: -0.3174982, nz: -0.9482589, width: 11.417 },
  { route: -5, x: 14.095, z: 14.701, nx: 0.5801724, nz: 0.8144937, width: 11.003 },
];

/** Metres left when facing the crossing and back from the fitted curb.
 *  Overlapping corners count only once, against the nearest curb. */
export function bankPosition(x: number, z: number, banks = BANKS) {
  let nearest: { route: number; side: number; depth: number } | undefined;
  for (const bank of banks) {
    const dx = x - bank.x, dz = z - bank.z;
    const depth = dx * bank.nx + dz * bank.nz;
    if (!(depth >= 0 && depth < (nearest?.depth ?? 6))) continue;
    const side = -dx * bank.nz + dz * bank.nx;
    if (side >= -bank.width / 2 && side < bank.width / 2) nearest = { route: bank.route, side, depth };
  }
  return nearest;
}
