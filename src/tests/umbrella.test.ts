import { describe, expect, it } from 'vitest';
import { createHumanMesh, HUMAN_VERTEX_STRIDE } from '../renderer/HumanMesh';
import { UMBRELLA_RADIUS } from '../types';

describe.each([0, 1, 2])('umbrella LOD %i', lod => {
  const { vertices, indices, bodyIndexCount } = createHumanMesh(lod);
  const stride = HUMAN_VERTEX_STRIDE / vertices.BYTES_PER_ELEMENT;
  const part = (index: number) => vertices[index * stride + 6];

  it('keeps the umbrella outside the dry draw and includes a forearm for the grip', () => {
    expect(bodyIndexCount % 3).toBe(0);
    expect(indices.subarray(0, bodyIndexCount).every(i => part(i) < 14)).toBe(true);
    expect(indices.some(i => part(i) === 5)).toBe(true);
    expect(indices.subarray(bodyIndexCount).some(i => part(i) === 15)).toBe(true);
  });

  it('covers the same footprint from above and below with the radius used for spacing', () => {
    let above = 0, below = 0, radius = 0;
    for (let i = bodyIndexCount; i < indices.length; i += 3) {
      if (part(indices[i]) !== 14) continue;
      const a = indices[i] * stride, b = indices[i + 1] * stride, c = indices[i + 2] * stride;
      for (const p of [a, b, c]) radius = Math.max(radius, Math.hypot(vertices[p], vertices[p + 2]));
      const area = ((vertices[b + 2] - vertices[a + 2]) * (vertices[c] - vertices[a])
        - (vertices[b] - vertices[a]) * (vertices[c + 2] - vertices[a + 2])) / 2;
      expect(area * vertices[a + 4]).toBeGreaterThan(0);
      if (area > 0) above += area;
      else below -= area;
    }
    expect(radius).toBeCloseTo(UMBRELLA_RADIUS, 6);
    expect(above).toBeGreaterThan(Math.PI * radius ** 2 * 0.85);
    expect(below).toBeCloseTo(above, 6);
  });
});
