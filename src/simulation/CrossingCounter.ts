import type { CrossingCounts, Scenario, SignalState } from '../types';
import type { AgentData } from './AgentData';

type Markings = NonNullable<Scenario['scramble']>['crosswalks'];

/** Count a trip's first passage through each painted midsection between successive walk signals. */
export class CrossingCounter {
  readonly counts: CrossingCounts;
  private readonly sections;
  private readonly generations: Uint32Array;
  private readonly visited: Uint8Array;
  private green = false;
  private lastStep = 0;

  constructor(private readonly agents: AgentData, markings: Markings, private readonly signal: SignalState) {
    this.sections = markings.map(({ from, to, width }) => {
      const dx = to.x - from.x, dz = to.z - from.z, length = Math.hypot(dx, dz);
      return { x: (from.x + to.x) / 2, z: (from.z + to.z) / 2, ux: dx / length, uz: dz / length, width };
    });
    this.generations = agents.generation.slice();
    this.visited = new Uint8Array(agents.count); // One bit per Shibuya marking.
    this.counts = { cycle: 0, startStep: 0, current: new Array(2 * markings.length).fill(0) };
    this.observe(0);
  }

  /** Called after every numerical step and also when the operator changes the signal while paused. */
  observe(step: number): void {
    const green = this.signal.pedestrian === 'green', counts = this.counts;
    if (green && !this.green) {
      if (counts.cycle) {
        counts.previous = { startStep: counts.startStep, counts: counts.current };
        counts.current = new Array(counts.current.length).fill(0);
        this.visited.fill(0);
      }
      counts.cycle++;
      counts.startStep = step;
    }
    this.green = green;
    if (step === this.lastStep) return;
    this.lastStep = step;

    // A completed step has swapped the motion buffers. Never connect two lives at a portal.
    const { current, next: previous, generation, count } = this.agents;
    if (!counts.cycle) { this.generations.set(generation); return; }
    for (let id = 0; id < count; id++) {
      if (generation[id] !== this.generations[id]) {
        this.generations[id] = generation[id];
        this.visited[id] = 0;
        continue;
      }
      const x = current.x[id], z = current.z[id], oldX = previous.x[id], oldZ = previous.z[id];
      if (oldX === x && oldZ === z) continue;
      for (let i = 0; i < this.sections.length; i++) {
        if (this.visited[id] & (1 << i)) continue;
        const c = this.sections[i], dx = x - c.x, dz = z - c.z;
        if (Math.abs(dx) > c.width || Math.abs(dz) > c.width) continue;
        const before = (oldX - c.x) * c.ux + (oldZ - c.z) * c.uz;
        const after = dx * c.ux + dz * c.uz;
        if ((before < 0) === (after < 0)) continue;
        const t = before / (before - after);
        const lateral = (oldX - c.x + t * (x - oldX)) * c.uz - (oldZ - c.z + t * (z - oldZ)) * c.ux;
        if (Math.abs(lateral) > c.width / 2) continue;
        counts.current[2 * i + (before < 0 ? 0 : 1)]++;
        this.visited[id] |= 1 << i;
      }
    }
  }
}
