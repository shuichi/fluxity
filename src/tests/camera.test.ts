import { vec3 } from 'gl-matrix';
import { describe, expect, it, vi } from 'vitest';
import { Camera, DEFAULT_FOV } from '../renderer/Camera';

function cameraFixture() {
  const canvas = Object.assign(new EventTarget(), { setPointerCapture: vi.fn() });
  const pick = vi.fn();
  const camera = new Camera(canvas as unknown as HTMLCanvasElement, pick);
  const pointer = (type: string, x = 40, y = 30, options: Partial<PointerEventInit> = {}) => {
    canvas.dispatchEvent(Object.assign(new Event(type), {
      clientX: x, clientY: y, pointerId: 1, isPrimary: true, button: 0, buttons: type === 'pointerup' ? 0 : 1,
      ...options,
    }));
  };
  return { canvas, camera, pick, pointer };
}

describe('fixed Shibuya camera', () => {
  const bounds = { minX: -125, minZ: -125, maxX: 125, maxZ: 125 };

  it('projects the markings near their observed locations in the FNN frame', () => {
    const { camera } = cameraFixture();
    camera.setBounds(bounds, true, true);
    camera.setView('live');
    camera.update(16 / 9);
    // Estimated (x,z) in metres and (u,v) in pixels from top left, 873×491.
    // https://www.youtube.com/watch?v=dfVK7ld38Ys, 2026-12-19 around 22:20 JST.
    const rms = (points: number[][]) => {
      let squared = 0;
      for (const [x, z, u, v] of points) {
        const [px, py, depth] = vec3.transformMat4(vec3.create(), [x, 0, z], camera.viewProjection);
        expect(depth).toBeGreaterThan(0);
        expect(depth).toBeLessThan(1);
        squared += ((px + 1) * 873 / 2 - u) ** 2 + ((1 - py) * 491 / 2 - v) ** 2;
      }
      return Math.sqrt(squared / points.length);
    };
    // Fit the upright camera to visible crossing corners (north, east, diagonal, south).
    expect(rms([
      [0.4, -14.44, 205, 189], [18.83, -11.71, 372, 162], [5.8, -23.75, 173, 156], [20.68, -21.55, 314, 125],
      [20.29, -6.6, 446, 173], [18.77, 12.4, 579, 221], [27.48, -2.47, 557, 155], [26.24, 13.02, 647, 208],
      [-10, -11.13, 101, 258], [10.2, 18.76, 554, 296], [0.81, -14.78, 184, 210], [19.17, 12.39, 581, 236],
      [-19.33, 12.9, 134, 407], [11.51, 16.57, 597, 302], [8.46, 23.76, 634, 329],
    ])).toBeLessThan(20);
    // Independent check on the north chevron, excluded from the fit.
    expect(rms([[12.59, -11.44, 331, 172], [11.12, -5.1, 378, 201], [15.07, -4.54, 416, 188]])).toBeLessThan(12);
  });

  it('locks the framing across drags, wheel events, resizing and a first-person round trip', () => {
    const { camera, canvas, pick, pointer } = cameraFixture();
    camera.setBounds(bounds, true, true);
    camera.setView('live');
    camera.update(16 / 9);
    const fixed = Array.from(camera.viewProjection);
    for (const shiftKey of [false, true]) {
      pointer('pointerdown', 40, 30, { shiftKey });
      pointer('pointermove', 90, 50, { shiftKey });
      pointer('pointerup', 40, 30, { shiftKey });
    }
    canvas.dispatchEvent(Object.assign(new Event('wheel'), { deltaY: 300 }));
    camera.update(873 / 491);
    expect(Array.from(camera.viewProjection)).toEqual(fixed);
    pointer('pointerdown');
    pointer('pointerup');
    expect(pick).toHaveBeenCalledExactlyOnceWith(40, 30);
    camera.update(1.5, 0, { x: 2, z: 3, scale: 1, heading: 1, headYaw: 0 });
    expect(camera.fov).toBe(DEFAULT_FOV);
    camera.update(16 / 9);
    expect(Array.from(camera.viewProjection)).toEqual(fixed);
    camera.frameParticipant(0, 0, 0);
    camera.update(1.5);
    expect(camera.fov).toBe(DEFAULT_FOV);
    const yaw = camera.yaw;
    pointer('pointerdown');
    pointer('pointermove', 90, 50);
    expect(camera.yaw).not.toBe(yaw);
  });

  it('returns to the normal perspective when changing to a basic scenario', () => {
    const { camera } = cameraFixture();
    camera.setBounds(bounds, true, true);
    camera.setView('live');
    camera.setBounds(bounds);
    camera.update(1);
    const perspective = Array.from(camera.viewProjection);
    expect(camera.fov).toBe(DEFAULT_FOV);
    camera.setView('live');
    camera.update(1);
    expect(Array.from(camera.viewProjection)).toEqual(perspective);
  });
});

describe('pedestrian viewpoint', () => {
  it('treats a primary tap with slight jitter as a selection and keeps the orbit steady', () => {
    const { camera, pick, pointer } = cameraFixture();
    const initialYaw = camera.yaw;
    pointer('pointerdown');
    pointer('pointermove', 42, 31);
    pointer('pointerup', 42, 31);
    expect(pick).toHaveBeenCalledExactlyOnceWith(42, 31);
    expect(camera.yaw).toBe(initialYaw);
  });

  it('does not select on a drag, a modified click, a canceled contact or a multi-touch gesture', () => {
    const { camera, pick, pointer } = cameraFixture();
    const initialYaw = camera.yaw;
    pointer('pointerdown');
    pointer('pointermove', 65);
    expect(camera.yaw).not.toBe(initialYaw);
    pointer('pointermove');
    pointer('pointerup');
    for (const options of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { button: 2 }]) {
      pointer('pointerdown', 40, 30, options);
      pointer('pointerup', 40, 30, options);
    }
    for (const cancel of ['pointercancel', 'lostpointercapture']) {
      pointer('pointerdown');
      pointer(cancel);
      pointer('pointerup');
    }
    pointer('pointerdown');
    pointer('pointerdown', 80, 30, { isPrimary: false, pointerId: 2 });
    pointer('pointerup', 80, 30, { isPrimary: false, pointerId: 2 });
    pointer('pointerup');
    expect(pick).not.toHaveBeenCalled();
  });

  it('follows eye position and heading while preserving the customized orbit exactly', () => {
    const { canvas, camera, pick, pointer } = cameraFixture();
    camera.setView('street');
    camera.yaw = -0.34;
    camera.elevation = 0.16;
    camera.distance = 17;
    vec3.set(camera.target, 5.2, 1.4, -8.7);
    camera.update(1.5);
    const originalView = Array.from(camera.viewProjection);
    const originalPosition = Array.from(camera.position);
    const person = { x: -1, z: 7, scale: 1.2, heading: Math.PI / 2, headYaw: Math.PI / 4 };
    camera.update(1.5, 0, person);
    expect(camera.position[0]).toBe(-1);
    expect(camera.position[1]).toBeCloseTo(1.535 * 1.2);
    expect(camera.position[2]).toBe(7);
    const ahead = vec3.transformMat4(vec3.create(), [2, camera.position[1], 7], camera.view);
    expect(ahead[0]).toBeCloseTo(0);
    expect(ahead[2]).toBeCloseTo(-3);
    const firstPersonView = Array.from(camera.viewProjection);
    camera.update(1.5, 1 / 60, { ...person, headYaw: -Math.PI / 4 });
    expect(Array.from(camera.viewProjection)).toEqual(firstPersonView);
    camera.update(1.5, 1 / 60, { ...person, x: 4, z: -2 });
    expect(camera.position[0]).toBe(4);
    expect(camera.position[2]).toBe(-2);
    pointer('pointerdown');
    pointer('pointermove', 80, 50);
    pointer('pointerup', 80, 50);
    pointer('pointerdown', 40, 30, { shiftKey: true });
    pointer('pointermove', 80, 50, { shiftKey: true });
    pointer('pointerup', 80, 50, { shiftKey: true });
    pointer('pointerdown');
    pointer('pointerup');
    canvas.dispatchEvent(Object.assign(new Event('wheel'), { deltaY: 100 }));
    camera.update(1.5);
    expect(Array.from(camera.viewProjection)).toEqual(originalView);
    expect(Array.from(camera.position)).toEqual(originalPosition);
    expect(pick).not.toHaveBeenCalled();
  });

  it('eases toward body turns over the shortest arc at different render rates', () => {
    const headingAfterTurn = (fps: number) => {
      const { camera } = cameraFixture();
      const person = { x: 0, z: 0, scale: 1, heading: Math.PI - 0.1, headYaw: 0 };
      camera.update(1.5, 0, person);
      person.heading = -Math.PI + 0.1;
      for (let frame = 0; frame < fps / 2; frame++) camera.update(1.5, 1 / fps, person);
      return Math.atan2(-camera.view[2], -camera.view[10]);
    };
    const heading = headingAfterTurn(30);
    expect(heading).toBeGreaterThan(-Math.PI);
    expect(heading).toBeLessThan(-Math.PI + 0.1);
    expect(headingAfterTurn(60)).toBeCloseTo(heading, 5);
  });

  it('projects gaze relative to the camera at each aspect ratio and pins off-screen glances to their side', () => {
    const { camera } = cameraFixture();
    const person = { x: 3, z: -7, scale: 1, heading: 0.7, headYaw: 0 };
    camera.update(1, 0, person);
    expect(camera.gazeScreenX).toBeCloseTo(0);
    person.headYaw = 0.15;
    camera.update(1, 1 / 60, person);
    const squareX = camera.gazeScreenX;
    expect(squareX).toBeLessThan(0);
    const gaze = person.heading + person.headYaw;
    const point = vec3.transformMat4(vec3.create(),
      [person.x + Math.sin(gaze), camera.position[1], person.z + Math.cos(gaze)], camera.viewProjection);
    expect(squareX).toBeCloseTo(point[0], 5);
    camera.update(2, 1 / 60, person);
    expect(camera.gazeScreenX).toBeCloseTo(squareX / 2);
    person.headYaw *= -1;
    camera.update(2, 1 / 60, person);
    expect(camera.gazeScreenX).toBeCloseTo(-squareX / 2);
    for (const yaw of [0.9, -0.9, 2.5, -2.5]) {
      camera.update(1, 1 / 60, { ...person, headYaw: yaw });
      expect(camera.gazeScreenX).toBe(-Math.sign(yaw));
    }
  });

  it('limits a sudden body turn and starts each newly selected view facing its own pedestrian', () => {
    const { camera } = cameraFixture();
    const person = { x: 0, z: 0, scale: 1, heading: 0, headYaw: 0 };
    camera.update(1.5, 0, person);
    person.heading = Math.PI / 2;
    camera.update(1.5, 0.05, person);
    const heading = Math.atan2(-camera.view[2], -camera.view[10]);
    expect(heading).toBeCloseTo(Math.PI / 2 * 0.05);
    expect(camera.gazeScreenX).toBe(-1);
    camera.update(1.5);
    camera.update(1.5, 0, person);
    expect(Math.atan2(-camera.view[2], -camera.view[10])).toBeCloseTo(person.heading);
    expect(camera.gazeScreenX).toBeCloseTo(0);
  });

  it('holds the view and gaze marker mid-turn while paused and resumes from the same heading', () => {
    const { camera } = cameraFixture();
    const person = { x: 0, z: 0, scale: 1, heading: 0, headYaw: 0 };
    camera.update(1.5, 0, person);
    person.heading = 0.25;
    camera.update(1.5, 1 / 60, person);
    const view = Array.from(camera.viewProjection);
    const gazeX = camera.gazeScreenX;
    camera.update(1.5, 0, person);
    expect(Array.from(camera.viewProjection)).toEqual(view);
    expect(camera.gazeScreenX).toBe(gazeX);
    camera.update(1.5, 1 / 60, person);
    expect(camera.gazeScreenX).toBeGreaterThan(gazeX);
    expect(camera.gazeScreenX).toBeLessThan(0);
  });
});
