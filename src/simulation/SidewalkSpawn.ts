import type { Point2, Zone } from '../types';
import type { Navigation } from './Navigation';
import { PolygonRegion } from './UrbanGeometry';

/** Reserve distinct, shoulder-spaced places on one sidewalk, expanding from the starting rectangle. */
export function sidewalkSpawnPlaces(nav: Navigation, zone: Zone, anchor: Point2, count: number, spacing: number): Point2[] {
  const bank = nav.scenario.urbanMap?.sidewalks.map(p => new PolygonRegion([p])).find(p => p.contains(anchor.x, anchor.z));
  if (!bank) throw new Error('Spawn anchor must lie on a mapped sidewalk.');
  const { minX, maxX, minZ, maxZ } = nav.scenario.bounds;
  const rowHeight = spacing * Math.sqrt(3) / 2;
  const columns = Math.ceil((maxX - minX) / spacing), rows = Math.ceil((maxZ - minZ) / rowHeight);
  const visited = new Uint8Array(columns * rows);
  const queue: { col: number; row: number; x: number; z: number }[] = [];
  const places: Point2[] = [];

  const visit = (col: number, row: number, from?: Point2): void => {
    if (col < 0 || row < 0 || col >= columns || row >= rows || visited[row * columns + col]) return;
    const x = minX + (col + (row % 2) / 2) * spacing, z = minZ + row * rowHeight;
    if (!bank.contains(x, z, nav.clearance) || !nav.isReachable(x, z)) return;
    if (from && !bank.lineInside(from.x, from.z, x, z, nav.clearance)) return;
    visited[row * columns + col] = 1;
    const site = { col, row, x, z };
    queue.push(site);
    if (nav.isSpawnable(x, z)) places.push(site);
  };

  // The same staggered rows define both the separation distance and the six evenly spaced neighbors.
  const firstRow = Math.ceil((zone.z - zone.depth / 2 - minZ) / rowHeight);
  const lastRow = Math.floor((zone.z + zone.depth / 2 - minZ) / rowHeight);
  for (let row = firstRow; row <= lastRow; row++) {
    const origin = minX + (row % 2) * spacing / 2;
    const firstCol = Math.ceil((zone.x - zone.width / 2 - origin) / spacing);
    const lastCol = Math.floor((zone.x + zone.width / 2 - origin) / spacing);
    for (let col = firstCol; col <= lastCol; col++) visit(col, row);
  }
  let next = 0;
  while (places.length < count && next < queue.length) {
    const layerEnd = queue.length;
    while (next < layerEnd) {
      const site = queue[next++], { col, row } = site, offset = row % 2;
      visit(col - 1, row, site); visit(col + 1, row, site);
      for (const r of [row - 1, row + 1]) {
        visit(col + offset - 1, r, site); visit(col + offset, r, site);
      }
    }
  }
  if (places.length < count) throw new Error(`Assigned sidewalk fits ${places.length} of ${count} initial pedestrians.`);
  return places;
}
