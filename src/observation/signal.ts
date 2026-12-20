/** The crop supplied by the observer is always a 960 × 540 RGBA frame. */
export interface Lamp { x: number; y: number; radius: number; walk?: [number, number] }
type LampColour = 'red' | 'green' | 'unknown';
export type Light = LampColour | 'single green' | 'single red';
const WIDTH = 960, HEIGHT = 540;

// Each window covers both bulbs of one of the three visible FNN walk signals.
export const FNN_LAMPS: Lamp[] = [
  { x: 137, y: 181, radius: 10, walk: [137, 177] },
  { x: 543, y: 135, radius: 10, walk: [542, 134] },
  { x: 677, y: 296, radius: 10, walk: [673, 291] },
];

// Positive for red, negative for walk green (including cyan LEDs), zero for weak
// colour, neutral highlights, amber or blue. Use contrast rather than brightness.
function colour(pixels: Uint8ClampedArray, i: number, walk?: [number, number]): number {
  const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
  if (!pixels[i + 3]) return 0;
  const red = r - Math.max(g, b);
  if (r >= 80 && red >= Math.max(24, 0.25 * r)) return red;
  if (g >= 80 && g - r >= Math.max(24, 0.25 * g) && b <= 1.35 * g) return r - g;
  // Compression can desaturate the small walk LED. Only admit a weak
  // cyan pair at the calibrated bulb itself. Cap the strength below
  // 24 / 1.5 so even the weakest accepted red takes priority.
  if (walk && g >= 70 && g - r >= Math.max(16, 0.13 * g) && b >= 0.7 * g && b <= 1.25 * g
    && (i / 4 % WIDTH - walk[0]) ** 2 + (Math.floor(i / (4 * WIDTH)) - walk[1]) ** 2 <= 9) return -15;
  return 0;
}

/** Require neighbouring pixels of the same hue. A single hot pixel or two
 * similarly strong competing colours cannot establish a signal change. */
export function readLamp(rgba: Uint8ClampedArray, lamp: Lamp): LampColour {
  const { x, y, radius } = lamp;
  if (rgba.length !== WIDTH * HEIGHT * 4 || !(radius >= 1 && radius <= HEIGHT / 2)
    || !(x >= 0 && x < WIDTH && y >= 0 && y < HEIGHT)) return 'unknown';
  let red = 0, green = 0;
  for (let row = Math.max(0, Math.ceil(y - radius)); row <= Math.min(HEIGHT - 1, y + radius); row++) {
    const half = Math.sqrt(radius ** 2 - (row - y) ** 2);
    const right = Math.min(WIDTH - 1, x + half);
    for (let col = Math.max(0, Math.ceil(x - half)); col <= right; col++) {
      const i = 4 * (row * WIDTH + col);
      const a = colour(rgba, i, lamp.walk);
      if (!a) continue;
      const horizontal = col + 1 <= right ? colour(rgba, i + 4, lamp.walk) : 0;
      const vertical = row < HEIGHT - 1 && (col - x) ** 2 + (row + 1 - y) ** 2 <= radius ** 2
        ? colour(rgba, i + 4 * WIDTH, lamp.walk) : 0;
      red = Math.max(red, Math.min(a, Math.max(horizontal, vertical)));
      green = Math.max(green, Math.min(-a, Math.max(-horizontal, -vertical)));
    }
  }
  if (red > 1.5 * green) return 'red';
  if (green > 1.5 * red) return 'green';
  return 'unknown';
}

/** A single lamp can corroborate other readings, never establish an edge. */
export function readLights(rgba: Uint8ClampedArray): Light {
  let red = 0, green = 0;
  for (const lamp of FNN_LAMPS) {
    const light = readLamp(rgba, lamp);
    if (light === 'red') red++;
    if (light === 'green') green++;
  }
  if (red >= 2) return 'red';
  if (green >= 2) return 'green';
  if (green === 1 && red === 0) return 'single green';
  if (red === 1 && green === 0) return 'single red';
  return 'unknown';
}

/** Media seconds. A cycle is witnessed from one stable red→green transition
 * to the next. The timing bounds reject missing phases; they never synthesize one. */
export class WalkCycle {
  private lastTime?: number;
  private lastSeen?: number;
  private lastEvidence?: number;
  private start?: number;
  private confirmed: LampColour = 'unknown';
  private candidate: LampColour = 'unknown';
  private since = 0;
  private samples = 0;

  get active(): boolean { return this.start !== undefined; }

  reset(): void {
    this.lastTime = this.lastSeen = this.lastEvidence = this.start = undefined;
    this.candidate = this.confirmed = 'unknown';
    this.samples = 0;
  }

  private lose(): 'lost' | undefined {
    const active = this.active;
    this.reset();
    return active ? 'lost' : undefined;
  }

  update(time: number, light: Light): 'start' | 'complete' | 'lost' | undefined {
    // Only a witnessed walk phase long enough to end may enter the flashing
    // interval. Preserve it through a dark spell, without inferring a red edge.
    const mayFlash = this.start !== undefined && this.confirmed === 'green'
      && this.lastEvidence !== undefined && this.lastEvidence - this.start >= 15;
    if (!Number.isFinite(time) || (this.lastTime !== undefined && (time < this.lastTime || time - this.lastTime > 2))
      || (this.lastEvidence !== undefined && time - this.lastEvidence > (mayFlash ? 10 : 5))) return this.lose();
    if (time === this.lastTime) return;
    this.lastTime = time;
    const age = this.start === undefined ? 0 : time - this.start;
    if (age > 210 || (this.confirmed === 'green' && age > 75)) return this.lose();
    if (light === 'unknown') return;
    // A dim LED may be the only one visible in the rain. Keep the timeout
    // separate from the two-lamp samples that vote on the next transition.
    if (light === 'single green') {
      if (this.active && this.confirmed === 'green') this.lastEvidence = time;
      // Keep a recent stop while waiting for a second walk lamp. A single
      // lamp cannot keep a stale stop alive or add a vote for the transition.
      if (this.confirmed === 'red' && this.lastSeen !== undefined && time - this.lastSeen <= 5) this.lastEvidence = time;
      return;
    }
    // During flashing, wait for the other lamps to confirm a possible stop.
    // A solitary red cannot extend a short green or establish a stop on its own.
    if (light === 'single red') {
      if (mayFlash) this.lastEvidence = time;
      return;
    }

    // Allow brief dark frames from LED flicker and the flashing walk interval.
    // Require three positive samples over at least half a second to change colour.
    const bridged = light === 'green' && this.confirmed === 'red'
      && this.lastSeen !== undefined && this.lastEvidence !== undefined && this.lastEvidence > this.lastSeen;
    if (light !== this.candidate || this.lastSeen === undefined || time - this.lastSeen > (bridged ? 2 : 1.5)) {
      this.candidate = light;
      this.since = time;
      this.samples = 0;
    }
    this.lastSeen = this.lastEvidence = time;
    if (++this.samples < 3 || time - this.since < 0.5 || light === this.confirmed) return;
    const previous = this.confirmed;
    this.confirmed = light;
    if (light === 'red' && this.active && age < 15) return this.lose();
    if (previous !== 'red' || light !== 'green') return;
    if (this.active && age < 80) return this.lose();
    const event = this.active ? 'complete' : 'start';
    this.start = time;
    return event;
  }
}
