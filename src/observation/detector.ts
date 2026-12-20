import type { Detection, Gate } from './tracking';

// Midpoints between the visible zebra corners in the FNN frame, 2026-12-19.
// Calibrate the video independently of errors in the 3D model. West is off screen.
export const GATES: Gate[] = [
  { index: 1, ax: 407, ay: 402, bx: 462, by: 450, dx: 480, dy: -140 },
  { index: 2, ax: 561, ay: 224, bx: 665, by: 202, dx: 150, dy: 64 },
  { index: 3, ax: 273, ay: 157, bx: 320, by: 193, dx: 170, dy: -32 },
  { index: 4, ax: 411, ay: 245, bx: 357, by: 302, dx: 465, dy: 39 },
];

// A single inference covers four enlarged crops. Keep the feet and head in the same tile.
export const TILE = 208;
export const CROPS = GATES.map(({ ax, ay, bx, by, index }, i) => {
  const size = [174, 170, 130, 158][i];
  // Keep partial boxes near the East signposts. In the foreground (South)
  // weak boxes often duplicate part of a person already detected.
  const minScore = [0.04, 0.003, 0.01, 0.01][i];
  return {
    x: Math.round((ax + bx - size) / 2), y: Math.round((ay + by - size) / 2 - 16),
    size, minScore, left: i % 2 * TILE, top: Math.floor(i / 2) * TILE, index,
  };
});
const minimumScore = Math.min(...CROPS.map(crop => crop.minScore));

// Enlarge the distant curbs separately during red.
export const CURB_CROPS = [
  [[47, 139, 154], [90, 86, 140], [306, 46, 156], [445, 53, 164]],
  [[613, 151, 147], [608, 216, 126], [614, 251, 139], [662, 263, 146]],
].map(group => group.map(([x, y, size], i) =>
  ({ x, y, size, minScore: 0.008, left: i % 2 * TILE, top: Math.floor(i / 2) * TILE })));

export function cameraCrop(width: number, height: number) {
  const scale = Math.min(width / 960, height / 540);
  return { x: Math.round((width - 960 * scale) / 2), y: Math.round((height - 540 * scale) / 2),
    width: Math.round(960 * scale), height: Math.round(540 * scale) };
}

/** Check alternating light and dark stripes along the direction of travel on a clear road. */
export function visibleGates(rgba: Uint8ClampedArray): number[] {
  const visible: number[] = [];
  for (const g of GATES) {
    const length = Math.hypot(g.dx, g.dy);
    let rows = 0;
    for (const fraction of [0.25, 0.5, 0.75]) {
      const x = g.ax + (g.bx - g.ax) * fraction, y = g.ay + (g.by - g.ay) * fraction;
      let low = 255, high = 0, rising = true, peaks = 0;
      for (let i = -42; i <= 42; i++) {
        const pos = 4 * (960 * Math.round(y + i * g.dy / length) + Math.round(x + i * g.dx / length));
        const gray = (rgba[pos] + 2 * rgba[pos + 1] + rgba[pos + 2]) / 4;
        low = Math.min(low, gray);
        high = Math.max(high, gray);
        if (rising && gray - low > 32) { high = gray; rising = false; }
        if (!rising && high - gray > 32) { low = gray; rising = true; peaks++; }
      }
      if (peaks >= 3) rows++;
    }
    if (rows >= 2) visible.push(g.index);
  }
  return visible;
}

/** Official YOLOX-Tiny 0.1.1rc0 input is unnormalised BGR in channel-first order. */
export function packInput(rgba: Uint8ClampedArray, target: Float32Array): void {
  const plane = 416 * 416;
  for (let i = 0; i < plane; i++) {
    target[i] = rgba[i * 4 + 2];
    target[plane + i] = rgba[i * 4 + 1];
    target[2 * plane + i] = rgba[i * 4];
  }
}

function overlaps(a: Detection, b: Detection): boolean {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (width <= 0 || height <= 0) return false;
  const intersection = width * height;
  return intersection > 0.5 * (a.width * a.height + b.width * b.height - intersection);
}

/** Decode COCO person boxes in camera pixels before tracking across crops. */
export function decodePeople(output: Float32Array, crops: typeof CURB_CROPS[number] = CROPS): Detection[] {
  if (output.length !== 3549 * 85) throw new Error('Unexpected YOLOX output shape.');
  const people: Detection[] = [];
  let k = 0;
  for (const stride of [8, 16, 32]) {
    const cells = 416 / stride;
    for (let row = 0; row < cells; row++) for (let col = 0; col < cells; col++, k += 85) {
      const score = output[k + 4] * output[k + 5];
      if (!(score >= minimumScore)) continue;
      const cx = (col + output[k]) * stride, cy = (row + output[k + 1]) * stride;
      const crop = crops[(cx >= TILE ? 1 : 0) + (cy >= TILE ? 2 : 0)];
      if (score < crop.minScore) continue;
      const w = Math.exp(output[k + 2]) * stride, h = Math.exp(output[k + 3]) * stride;
      const x = cx - crop.left - w / 2, y = cy - crop.top - h / 2;
      if (!(x >= 0 && x + w <= TILE && y >= 0 && y + h < TILE - 1 && w < 1.2 * h && w > 2)) continue;
      const scale = crop.size / TILE;
      if (h * scale < 9 || h * scale > 72) continue;
      people.push({ x: crop.x + x * scale, y: crop.y + y * scale, width: w * scale, height: h * scale, score });
    }
  }
  return suppressOverlaps(people);
}

export function suppressOverlaps(people: Detection[]) {
  people.sort((a, b) => b.score - a.score);
  const kept: Detection[] = [];
  for (const person of people) if (!kept.some(other => overlaps(person, other))) kept.push(person);
  return kept;
}
