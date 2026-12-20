import { PassageQuality } from './PassageQuality';

/** Coordinates in the cropped 960 × 540 camera frame. Time is in video seconds. */
export interface Detection {
  x: number; y: number; width: number; height: number; score: number;
  /** Horizontal block motion between the last two frames when discernible. */
  motion?: -1 | 1;
}

export interface Gate {
  /** Zero-based crossing in layout order. (dx, dy) points from the first bank to the second. */
  index: number;
  ax: number; ay: number; bx: number; by: number;
  dx: number; dy: number;
}

/** Ephemeral ID and measured bottom centre of a person's box. */
export interface Track { id: number; x: number; y: number }

interface Person extends Track {
  time: number; height: number; vx: number; vy: number; hits: number; firstFrame: number;
  startX: number; startCenterY: number; peakScore: number; path: number;
  side: Int8Array; pending: number; counted: number;
  recent: Foot[]; diagonal: number | 'duplicate';
}

interface Foot { x: number; y: number; height: number; score: number; time: number; motion?: -1 | 1 }

// On the diagonal a cropped torso or legs can survive overlap suppression
// alongside the full person. Require repeated alignment of the head or feet
// and a common direction of travel, not just a nearby crossing point.
function samePassage(a: Person, b: Person, dx: number, dy: number): boolean {
  let firstA: Foot | undefined, firstB: Foot | undefined;
  let lastA: Foot | undefined, lastB: Foot | undefined;
  for (const p of a.recent) {
    const q = b.recent.find(point => point.time === p.time);
    if (!q) continue;
    const h = Math.max(p.height, q.height);
    const headGap = Math.abs((p.y - p.height) - (q.y - q.height));
    if (Math.abs(p.x - q.x) > 0.16 * h || Math.min(headGap, Math.abs(p.y - q.y)) > 0.10 * h) return false;
    firstA ??= p;
    firstB ??= q;
    lastA = p;
    lastB = q;
  }
  if (!firstA || !firstB || !lastA || !lastB || lastA.time - firstA.time < 0.2) return false;
  const travelA = (lastA.x - firstA.x) * dx + (lastA.y - firstA.y) * dy;
  const travelB = (lastB.x - firstB.x) * dx + (lastB.y - firstB.y) * dy;
  return Math.min(travelA, travelB) >= 0.15 * Math.max(a.height, b.height);
}

/** Predict in image space. Body height sets the motion scale at each depth. */
function candidates(track: Person, feet: Foot[], time: number) {
  const dt = time - track.time;
  const px = track.x + dt * track.vx, py = track.y + dt * track.vy;
  const radius = 0.20 + dt * (track.hits === 1 ? 1.85 : 0.8);
  const edges: { column: number; cost: number }[] = [];
  for (let i = 0; i < feet.length; i++) {
    const p = feet[i], h = (track.height + p.height) / 2;
    const sizeError = (p.height - track.height) / h;
    if (Math.abs(sizeError) > 0.45) continue;
    const error = ((p.x - px) ** 2 + (p.y - py) ** 2) / (radius * h) ** 2;
    const cost = error + 2 * sizeError ** 2 + 0.08 * (1 - p.score) + 0.1 * dt;
    if (cost < 1) edges.push({ column: i + 1, cost });
  }
  return edges;
}

/** Hungarian assignment. Each row can also choose its own unmatched column at unit cost.
 * Column zero seeds the augmenting path. Owner zero means the detection starts a new track. */
function match(people: Person[], feet: Foot[], time: number): Int32Array {
  const n = people.length, m = feet.length, columns = m + n + 1;
  const edges = people.map((person, i) => {
    const row = candidates(person, feet, time);
    row.push({ column: m + i + 1, cost: 1 });
    return row;
  });
  const owner = new Int32Array(columns), parent = new Int32Array(columns), visited = new Uint8Array(columns);
  const u = new Float64Array(n + 1), v = new Float64Array(columns), distance = new Float64Array(columns);
  for (let i = 1; i <= n; i++) {
    visited.fill(0);
    distance.fill(Infinity);
    owner[0] = i;
    let j = 0;
    do {
      visited[j] = 1;
      const row = owner[j];
      for (const { column, cost } of edges[row - 1]) {
        const reduced = cost - u[row] - v[column];
        if (!visited[column] && reduced < distance[column]) {
          distance[column] = reduced;
          parent[column] = j;
        }
      }
      let next = 0, delta = Infinity;
      for (let k = 1; k < columns; k++) {
        if (!visited[k] && distance[k] < delta) { next = k; delta = distance[k]; }
      }
      for (let k = 0; k < columns; k++) {
        if (visited[k]) { u[owner[k]] += delta; v[k] -= delta; }
        else distance[k] -= delta;
      }
      j = next;
    } while (owner[j]);
    while (j) { owner[j] = owner[parent[j]]; j = parent[j]; }
  }
  return owner.subarray(1, m + 1);
}

export class PedestrianTracker {
  readonly counts = new Array<number>(10).fill(0);
  readonly quality = new PassageQuality();
  private frame = 0;
  private readonly gates;
  private people: Person[] = [];
  private nextId = 1;
  private lastTime = -Infinity;

  constructor(gates: Gate[]) {
    this.gates = gates.map(({ index, ax, ay, bx, by, dx, dy }) => {
      const length = Math.hypot(bx - ax, by - ay);
      const travel = Math.hypot(dx, dy);
      const tx = (bx - ax) / length, ty = (by - ay) / length;
      const sign = Math.sign(tx * dy - ty * dx);
      return { index, ax, ay, length, tx, ty, nx: -ty * sign, ny: tx * sign,
        dx: dx / travel, dy: dy / travel };
    });
  }

  reset(): void {
    this.people = [];
    this.counts.fill(0);
    this.quality.reset();
    this.frame = 0;
    this.nextId = 1;
    this.lastTime = -Infinity;
  }

  update(time: number, detections: Detection[]): (Track & { confirmed: boolean })[] {
    if (!Number.isFinite(time) || time <= this.lastTime) return [];
    this.lastTime = time;
    this.frame++;
    // Keep a confirmed track over one missed frame even at 2 Hz. Never count a predicted position.
    this.people = this.people.filter(p => time - p.time <= (p.hits === 1 ? 0.6 : 1.05));
    const feet = detections.map(box => ({
      x: box.x + box.width / 2, y: box.y + box.height, height: box.height, score: box.score, time,
      motion: box.motion,
    }));
    const owners = match(this.people, feet, time);
    const matched = feet.map((foot, i) => {
      let p = this.people[owners[i] - 1];
      if (!p) {
        p = { id: this.nextId++, x: foot.x, y: foot.y, height: foot.height, time, vx: 0, vy: 0, hits: 1,
          firstFrame: this.frame, startX: foot.x, startCenterY: foot.y - foot.height / 2, peakScore: foot.score, path: 0,
          side: new Int8Array(5), pending: 0, counted: 0, recent: [], diagonal: 0 };
        this.people.push(p);
      } else {
        const dt = time - p.time, gain = p.hits === 1 ? 0.8 : dt / (dt + 0.2);
        p.vx += gain * ((foot.x - p.x) / dt - p.vx);
        p.vy += gain * ((foot.y - p.y) / dt - p.vy);
        p.height += 0.35 * (foot.height - p.height);
        p.peakScore = Math.max(p.peakScore, foot.score);
        p.path += Math.hypot(foot.x - p.x, foot.y - p.y);
        p.hits++;
      }
      while (p.recent.length && time - p.recent[0].time > 1.05) p.recent.shift();
      p.recent.push(foot);
      return p;
    });
    return matched.map((p, i) => {
      const foot = feet[i];
      const confirmed = p.hits >= 3 && p.peakScore >= 0.04;
      this.observe(p, foot, confirmed);
      p.x = foot.x; p.y = foot.y; p.time = time;
      const visible = (confirmed || p.counted !== 0) && p.diagonal !== 'duplicate';
      return { id: p.id, x: p.x, y: p.y, confirmed: visible };
    });
  }

  private observe(p: Person, foot: Foot, confirmed: boolean): void {
    const margin = Math.min(4, Math.max(1.5, 0.09 * p.height));
    for (const { index, ax, ay, length, tx, ty, nx, ny, dx, dy } of this.gates) {
      const bit = 1 << index;
      if (p.counted & bit) continue;
      const before = (p.x - ax) * nx + (p.y - ay) * ny;
      const after = (foot.x - ax) * nx + (foot.y - ay) * ny;
      if ((before < 0) !== (after < 0)) {
        // Intersect consecutive measurements, even if a later frame confirms the departure.
        const t = before / (before - after);
        const along = (p.x - ax + t * (foot.x - p.x)) * tx + (p.y - ay + t * (foot.y - p.y)) * ty;
        if (along >= 0 && along <= length) p.pending |= bit;
        else p.pending &= ~bit;
      }
      if (Math.abs(after) < margin) continue;
      const side = Math.sign(after);
      if ((p.pending & bit) && p.side[index] === -side) {
        // An umbrella can hide the feet or change the height of the box.
        // Require the body to move in the same direction as the foot crossing.
        const progress = (foot.x - p.startX) * dx + (foot.y - foot.height / 2 - p.startCenterY) * dy;
        // Behind the East signposts a longer run of partial detections can
        // establish a passage. The two measured sides are still mandatory.
        const partial = index === 2 && p.hits >= 4 && p.peakScore >= 0.02;
        if ((!confirmed && !partial) || side * progress < Math.max(0.25 * p.height, 0.5 * p.path)) continue;
        let duplicate = false;
        if (index === 4) {
          // In a crowd, successive boxes on different people can look like
          // one walker travelling against the flow. Check the image as well.
          const motion = p.recent.reduce((sum, point) => sum + (point.motion ?? 0), 0);
          if (motion * side * dx < 0) continue;
          duplicate = this.people.some(q => q.diagonal === side && samePassage(p, q, side * dx, side * dy));
          p.diagonal = duplicate ? 'duplicate' : side;
        }
        if (!duplicate) {
          const direction = index * 2 + (side > 0 ? 0 : 1);
          this.counts[direction]++;
          // Use the current measurements only. Stale predictions and one-frame
          // fragments must not inflate occupancy around the counting line.
          let neighbours = 0;
          for (const other of this.people) {
            if (other === p || other.hits < 2 || other.peakScore < 0.02 || other.diagonal === 'duplicate') continue;
            const q = other.recent.at(-1)!;
            if (q.time === foot.time && Math.hypot(q.x - foot.x, q.y - foot.y) < (q.height + foot.height) / 2) neighbours++;
          }
          this.quality.record(direction, neighbours, p.hits / (this.frame - p.firstFrame + 1), p.peakScore);
        }
        p.counted |= bit;
      }
      p.pending &= ~bit;
      p.side[index] = side;
    }
  }
}
