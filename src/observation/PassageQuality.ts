/** Directional evidence for a single signal cycle. Only sums survive a passage.
 * Confidence describes the quality of an observation, not a probability. */
export class PassageQuality {
  private readonly loss = new Float64Array(10);
  private readonly quality = new Float64Array(10);

  reset(): void {
    this.loss.fill(0);
    this.quality.fill(0);
  }

  record(direction: number, neighbours: number, continuity: number, peak: number): void {
    // A lone neighbour is common during ordinary passing. More overlapping
    // bodies plus intermittent or weak boxes give evidence of occlusion.
    const crowd = Math.min(1, Math.max(0, neighbours - 1) / 3);
    const clarity = Math.min(1, peak / 0.25);
    const reliability = continuity * clarity;
    // Estimate misses per observed passage. Even at very low quality,
    // one passage can supply evidence for at most one hidden neighbour.
    this.loss[direction] += crowd * (1 / Math.max(0.5, reliability) - 1);
    this.quality[direction] += (0.5 + 0.5 * reliability) * (1 - 0.35 * crowd);
  }

  estimate(raw: number[], clearFrames: Uint32Array, fps: number, onsetDelay: number) {
    const confidence = new Array<number>(raw.length).fill(0);
    const cadence = Math.min(1, fps / 3);
    const timing = 3 / Math.max(3, onsetDelay);
    const counts = raw.map((n, i) => {
      if (n < 2 || clearFrames[Math.floor(i / 2)] < 3) return undefined;
      const support = Math.min(1, n / 12);
      const share = n / (n + raw[i ^ 1]);
      // Damp small streams and avoid inflating spurious counterflow. The
      // adjustment is bounded even when all sightings were in dense crowds.
      const extra = this.loss[i] * support * share;
      const estimated = n + Math.min(Math.floor(n / 2), Math.round(extra));
      confidence[i] = Math.round(100 * this.quality[i] / n * (0.5 + 0.5 * support)
        * cadence * timing * n / estimated) / 100;
      return estimated;
    });
    return { raw: raw.slice(), counts, confidence };
  }
}
