import { mat4 } from 'gl-matrix';
import { describe, expect, it } from 'vitest';
import { CROSSING_NAMES, crossingGuides } from '../app/crossingGuides';
import { Camera } from '../renderer/Camera';
import { shibuya } from '../scenarios/shibuya';

const labels = (svg: string) => [...svg.matchAll(/<text[^>]*>([^<]+)<\/text>/g)].map(match => match[1]);

describe('Shibuya crossing guides', () => {
  it('spans the painted width at the midpoint and keeps the table order', () => {
    const view = mat4.lookAt(mat4.create(), [0, 60, 0], [0, 0, 0], [0, 0, -1]);
    const projection = mat4.orthoZO(mat4.create(), -48, 48, -27, 27, 0, 100);
    const svg = crossingGuides(mat4.multiply(mat4.create(), projection, view));
    expect(CROSSING_NAMES).toEqual(['West', 'South', 'East', 'North', 'Diagonal']);
    expect(labels(svg)).toEqual(CROSSING_NAMES);
    // Looking straight down at 10 px/m, the 11 m diagonal line is centred on (525, 275).
    expect(svg).toContain('M570.6 244.2L479.4 305.8');
  });

  it('excludes the west line outside the fixed frame and points each arrow from start to end', () => {
    const camera = new Camera(new EventTarget() as HTMLCanvasElement);
    camera.setBounds(shibuya.bounds, true, true);
    camera.setView('live');
    camera.update(16 / 9);
    const svg = crossingGuides(camera.viewProjection);
    expect(labels(svg)).toEqual(CROSSING_NAMES.slice(1));
    const angles = [...svg.matchAll(/rotate\(([-.\d]+)\)/g)].map(match => Math.round(Number(match[1])));
    expect(angles).toEqual([-19, 22, -12, 5]);
  });
});
