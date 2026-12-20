import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { cameraCrop, CROPS, decodePeople, GATES, packInput, TILE, visibleGates } from '../observation/detector';

describe('FNN camera geometry and tiled person detection', () => {
  it('removes bars without changing the location of the four visible count lines', () => {
    expect(cameraCrop(1920, 1200)).toEqual({ x: 0, y: 60, width: 1920, height: 1080 });
    expect(cameraCrop(1280, 540)).toEqual({ x: 160, y: 0, width: 960, height: 540 });
    expect(GATES.map(g => g.index)).toEqual([1, 2, 3, 4]);
    GATES.forEach((g, i) => {
      const crop = CROPS[i];
      for (const [x, y] of [[g.ax, g.ay], [g.bx, g.by]]) {
        expect(Math.min(x - crop.x, crop.x + crop.size - x)).toBeGreaterThan(20);
        expect(Math.min(y - crop.y, crop.y + crop.size - y)).toBeGreaterThan(20);
      }
    });
  });

  it('does not mark a solid road as a visible zebra', () => {
    const pixels = new Uint8ClampedArray(960 * 540 * 4).fill(70);
    expect(visibleGates(pixels)).toEqual([]);
    for (let y = 240; y <= 305; y++) for (let x = 300; x <= 480; x++) {
      if (x % 14 < 7) pixels.fill(200, (960 * y + x) * 4, (960 * y + x) * 4 + 3);
    }
    expect(visibleGates(pixels)).toEqual([4]);
  });

  it('uses the raw BGR input, COCO person score and suppresses duplicate and cross-tile boxes', () => {
    const input = new Float32Array(416 * 416 * 3);
    const rgba = new Uint8ClampedArray(416 * 416 * 4);
    rgba.set([32, 64, 255, 255]);
    packInput(rgba, input);
    expect([input[0], input[416 * 416], input[2 * 416 * 416]]).toEqual([255, 64, 32]);
    const output = new Float32Array(3549 * 85);
    const box = (col: number, row: number, x: number, score: number) =>
      output.set([x, 0, Math.log(2), Math.log(5), 0.8, score], (52 * row + col) * 85);
    box(13, 13, 0, 0.9);
    box(14, 13, -0.9, 0.7);
    box(25, 13, 0.9, 0.9); // Straddles the tile boundary.
    box(39, 13, 0, 0.003); // Below even the threshold for East.
    box(39, 39, 0, 0.8);
    const boxes = decodePeople(output);
    expect(boxes).toHaveLength(2);
    expect(boxes[0].score).toBeCloseTo(0.72);
    [CROPS[0], CROPS[3]].forEach((crop, i) => {
      expect(boxes[i].x + boxes[i].width / 2).toBeCloseTo(crop.x + crop.size / 2);
      expect(boxes[i].height).toBeCloseTo(40 * crop.size / TILE);
    });
  });

  it('keeps small or umbrella-wide candidates at distance without adding weak near duplicates', () => {
    const output = new Float32Array(3549 * 85);
    for (const col of [13, 39]) {
      output.set([0, 0, Math.log(1.5), Math.log(1.4), 0.5, 0.05], (52 * 13 + col) * 85);
    }
    const boxes = decodePeople(output);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].score).toBeCloseTo(0.025);
    expect(boxes[0].x).toBeGreaterThan(CROPS[1].x);
    expect(boxes[0].width).toBeGreaterThan(boxes[0].height);
    expect(boxes[0].height).toBeLessThan(12);
  });

  it('uses faint boxes for the East crop only', () => {
    const output = new Float32Array(3549 * 85);
    for (const row of [13, 39]) for (const col of [13, 39]) {
      output.set([0, 0, Math.log(2), Math.log(5), 0.5, 0.01], (52 * row + col) * 85);
    }
    const boxes = decodePeople(output);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].x + boxes[0].width / 2).toBeCloseTo(CROPS[1].x + CROPS[1].size / 2);
  });

  it('runs the shipped model with its real input and output format on a blank frame', async () => {
    const ort = await import('onnxruntime-web');
    ort.env.wasm.numThreads = 1;
    const model = readFileSync('public/models/yolox_tiny.onnx');
    expect(createHash('sha256').update(model).digest('hex')).toBe('427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7');
    const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
    try {
      const images = new ort.Tensor('float32', new Float32Array(416 * 416 * 3), [1, 3, 416, 416]);
      const { output } = await session.run({ images });
      expect(output.dims).toEqual([1, 3549, 85]);
      expect(decodePeople(output.data as Float32Array)).toEqual([]);
    } finally { await session.release(); }
  }, 15000);
});
