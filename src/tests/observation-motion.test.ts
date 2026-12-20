import { describe, expect, it } from 'vitest';
import { DiagonalMotion } from '../observation/DiagonalMotion';
import type { Detection } from '../observation/tracking';

// A small textured patch crossing the middle of the diagonal counting line.
function measure(motion: DiagonalMotion, time: number, x: number) {
  const frame = new Uint8ClampedArray(960 * 540 * 4);
  const box: Detection = { x, y: 245, width: 18, height: 32, score: 0.5 };
  for (let y = 0; y < box.height; y++) {
    for (let i = 0; i < box.width; i++) {
      const luma = 40 + (i * 41 + i * y + 7 * y) % 210;
      frame.set([luma, luma, luma, 255], 4 * ((y + box.y) * 960 + x + i));
    }
  }
  motion.update(time, frame, [box]);
  return box.motion;
}

describe('image motion at the diagonal', () => {
  it.each([-1, 1])('detects a torso moving horizontally with sign %i', sign => {
    const motion = new DiagonalMotion();
    expect(measure(motion, 0, 375)).toBeUndefined();
    expect(measure(motion, 0.25, 375 + sign * 5)).toBe(sign);
  });

  it('abstains on stationary patches, outside the tile, on a seek, or after a long gap', () => {
    const motion = new DiagonalMotion();
    measure(motion, 0, 375);
    expect(measure(motion, 0.25, 375)).toBeUndefined();
    expect(measure(motion, 1, 378)).toBeUndefined();
    expect(measure(motion, 0.75, 375)).toBeUndefined();
    expect(measure(motion, 1, 608)).toBeUndefined();
  });
});
