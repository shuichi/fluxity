import { CROPS } from './detector';
import type { Detection } from './tracking';

const tile = CROPS.find(crop => crop.index === 4)!;
const size = tile.size;

/** Check the motion of the pixels inside each box against the motion of
 * the track. On the diagonal, travel is nearly horizontal in camera space. */
export class DiagonalMotion {
  private previous = new Uint8Array(size * size);
  private current = new Uint8Array(size * size);
  private time = -Infinity;

  update(time: number, rgba: Uint8ClampedArray, boxes: Detection[]): void {
    const dt = time - this.time;
    if (dt === 0) return;
    this.time = time;
    for (let y = 0; y < size; y++) {
      let pos = 4 * ((y + tile.y) * 960 + tile.x);
      for (let x = 0; x < size; x++, pos += 4) {
        this.current[y * size + x] = (rgba[pos] + 2 * rgba[pos + 1] + rgba[pos + 2]) >> 2;
      }
    }
    if (dt > 0 && dt <= 0.6) {
      for (const box of boxes) {
        const x = Math.round(box.x + box.width / 2 - tile.x);
        const y = Math.round(box.y + box.height / 2 - tile.y);
        const halfWidth = Math.max(2, Math.round(0.35 * box.width));
        const halfHeight = Math.round(0.30 * box.height);
        const radius = Math.ceil(1.25 * box.height * dt);
        if (x < halfWidth + radius || x + halfWidth + radius >= size
          || y < halfHeight + 2 || y + halfHeight + 2 >= size) continue;
        const cost = (dx: number) => {
          let best = Infinity;
          for (let dy = -2; dy <= 2; dy++) {
            let sum = 0;
            for (let row = y - halfHeight; row <= y + halfHeight; row += 2) {
              for (let col = x - halfWidth; col <= x + halfWidth; col += 2) {
                const i = row * size + col;
                sum += Math.abs(this.current[i] - this.previous[i - dx - dy * size]);
              }
            }
            best = Math.min(best, sum);
          }
          return best;
        };
        const still = cost(0);
        let left = still, right = still;
        for (let d = 1; d <= radius; d++) {
          left = Math.min(left, cost(-d));
          right = Math.min(right, cost(d));
        }
        if (left < 0.9 * right) box.motion = -1;
        if (right < 0.9 * left) box.motion = 1;
      }
    }
    [this.previous, this.current] = [this.current, this.previous];
  }
}
