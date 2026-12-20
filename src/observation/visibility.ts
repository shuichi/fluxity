import type { Detection } from './tracking';
import { FNN_CAMERA } from './ground';
import { UMBRELLA_RADIUS } from '../types';

/** Diagnostic only. A low foreground box can hide the feet of the person behind it. */
export function coveredFoot(person: Detection, boxes: Detection[]) {
  const x = person.x + person.width / 2, y = person.y + person.height;
  return boxes.some(q => q !== person && q.y <= y && q.y + q.height > y &&
    q.x <= x && x <= q.x + q.width);
}

const camera = FNN_CAMERA;
const horizontal = Math.cos(camera.elevation) * camera.distance;
const eyeX = camera.x + horizontal * Math.sin(camera.yaw);
const eyeZ = camera.z + horizontal * Math.cos(camera.yaw);
const eyeHeight = Math.sin(camera.elevation) * camera.distance;

interface Walker { x: number; z: number; radius: number; height: number }

/** Approximate the view to a foot through upright bodies and horizontal canopies.
 * This second sample tests sensitivity to visibility. Never alter the walkers. */
export function hiddenFoot(person: Walker, people: Walker[], rain: boolean) {
  const dx = (eyeX - person.x) / eyeHeight, dz = (eyeZ - person.z) / eyeHeight;
  const length2 = dx * dx + dz * dz;
  if (!length2) return false;
  for (const q of people) {
    if (q === person) continue;
    const x = q.x - person.x, z = q.z - person.z;
    const y = (dx * x + dz * z) / length2;
    if (y <= 0) continue;
    const body = Math.min(q.height, y);
    if ((x - body * dx) ** 2 + (z - body * dz) ** 2 <= q.radius ** 2) return true;
    if (rain) {
      const canopy = q.height + 0.25;
      if ((x - canopy * dx) ** 2 + (z - canopy * dz) ** 2 <= UMBRELLA_RADIUS ** 2) return true;
    }
  }
  return false;
}
