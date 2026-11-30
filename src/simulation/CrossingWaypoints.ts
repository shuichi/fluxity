/** One current detour or clearance leg per pedestrian. Snapshots are shared with
 * the worker until a route changes, including while the simulation is paused. */
export class CrossingWaypoints {
  private readonly pairs = new Map<number, Float32Array>();
  private snapshot?: Float32Array;

  readonly update = (id: number, pair?: Float32Array): void => {
    if (pair) this.pairs.set(id, pair);
    else if (!this.pairs.delete(id)) return;
    this.snapshot = undefined;
  };

  read(): Float32Array {
    if (!this.snapshot) {
      const data = new Float32Array(this.pairs.size * 4);
      let offset = 0;
      for (const id of [...this.pairs.keys()].sort((a, b) => a - b)) {
        data.set(this.pairs.get(id)!, offset);
        offset += 4;
      }
      this.snapshot = data;
    }
    return this.snapshot;
  }
}
