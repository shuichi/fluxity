import { type mat4, vec3 } from 'gl-matrix';
import { shibuya } from '../scenarios/shibuya';

/** Same order as the markings in data/shibuya/layout.json and the pairs in CrossingCounts. */
export const CROSSING_NAMES = ['West', 'South', 'East', 'North', 'Diagonal'];

/** SVG contents for a 960 × 540 viewBox over the fixed camera. */
export function crossingGuides(viewProjection: mat4): string {
  function project(x: number, z: number) {
    const [u, v] = vec3.transformMat4(vec3.create(), [x, 0, z], viewProjection);
    return { x: 480 * (1 + u), y: 270 * (1 - v) };
  }
  return shibuya.scramble!.crosswalks.map(({ from, to, width }, i) => {
    // Project both ends of the counting line on the ground, before perspective foreshortening.
    const x = (from.x + to.x) / 2, z = (from.z + to.z) / 2;
    const dx = to.x - from.x, dz = to.z - from.z;
    const scale = width / (2 * Math.hypot(dx, dz));
    const a = project(x + dz * scale, z - dx * scale), b = project(x - dz * scale, z + dx * scale);
    const [left, right] = a.x < b.x ? [a, b] : [b, a];
    if (right.x < 0 || left.x > 960 || Math.max(a.y, b.y) < 0 || Math.min(a.y, b.y) > 540) return '';
    const line = `M${a.x.toFixed(1)} ${a.y.toFixed(1)}L${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
    const start = project(from.x, from.z), end = project(to.x, to.z);
    const angle = Math.atan2(end.y - start.y, end.x - start.x) * 180 / Math.PI;
    const name = CROSSING_NAMES[i], labelWidth = 36 + name.length * 8;
    // Keep the north label clear of the diagonal crossing.
    const anchorLeft = name === 'North';
    const labelX = anchorLeft ? left.x - labelWidth - 5 : right.x + 5;
    const labelY = anchorLeft ? left.y : right.y;
    return `<g stroke-linecap="round" stroke-linejoin="round">
      <path d="${line}" stroke="#0a1720" stroke-width="5"/>
      <path d="${line}" stroke="#65f3c9" stroke-width="2.5"/>
      <g transform="translate(${Math.round(labelX)} ${Math.round(labelY)})">
        <rect y="-12" width="${labelWidth}" height="24" rx="5" fill="#0a1720" fill-opacity=".9"/>
        <path d="M-7 0H7 M2 -5L7 0L2 5" transform="translate(14 0) rotate(${angle.toFixed(1)})"
          stroke="#65f3c9" stroke-width="2.5" fill="none"/>
        <text x="28" y="5" font-size="14" font-weight="600" font-family="system-ui,sans-serif" fill="white">${name}</text>
      </g>
    </g>`;
  }).join('');
}
