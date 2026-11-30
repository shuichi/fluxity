import type { GridLayout, InfluenceMap, OverlayData, WaypointNetwork } from '../types';

// Each instance is a ground quad: origin (x,z), its two spanning vectors,
// glyph type and three glyph-specific values. Coordinates are in world metres.
const STRIDE = 10;
export const OVERLAY_VERTEX_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: STRIDE * 4, stepMode: 'instance',
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x2' },
    { shaderLocation: 1, offset: 8, format: 'float32x2' },
    { shaderLocation: 2, offset: 16, format: 'float32x2' },
    { shaderLocation: 3, offset: 24, format: 'float32' },
    { shaderLocation: 4, offset: 28, format: 'float32x3' },
  ],
};
// These glyph identifiers are also used by overlays.wgsl.
const GRID = 0, FIELD_BORDER = 1, DENSITY = 2, EDGE = 3, NODE = 4;

function gridQuad(grid: GridLayout, glyph: number): number[] {
  const { minX, maxX, minZ, maxZ } = grid.bounds;
  const width = maxX - minX, depth = maxZ - minZ;
  return [minX, minZ, width, 0, 0, depth, glyph, width / grid.cellSize, depth / grid.cellSize, 0];
}

function uniformGrid(grid: GridLayout): Float32Array<ArrayBuffer> {
  return Float32Array.from(gridQuad(grid, GRID));
}

function influenceMap(field: InfluenceMap): Float32Array<ArrayBuffer> {
  const { rows, columns, cellSize, bounds, values } = field;
  const quads = gridQuad(field, FIELD_BORDER);
  for (let row = 0; row < rows; row++) for (let col = 0; col < columns; col++) {
    const index = (row * columns + col) * 3;
    if (values[index] <= 0) continue;
    const x = bounds.minX + col * cellSize, z = bounds.minZ + row * cellSize;
    quads.push(x, z, Math.min(cellSize, bounds.maxX - x), 0, 0, Math.min(cellSize, bounds.maxZ - z),
      DENSITY, values[index], values[index + 1], values[index + 2]);
  }
  return Float32Array.from(quads);
}

function waypointGraph(graph: WaypointNetwork): Float32Array<ArrayBuffer> {
  const quads: number[] = [];
  for (const [from, to] of graph.edges) {
    const a = graph.nodes[from], b = graph.nodes[to];
    const dx = b.x - a.x, dz = b.z - a.z;
    const length = Math.hypot(dx, dz);
    if (!length) continue;
    const nx = -dz / length * 0.13, nz = dx / length * 0.13;
    quads.push(a.x - nx, a.z - nz, dx, dz, 2 * nx, 2 * nz, EDGE, 0, 0, 0);
  }
  for (const { x, z } of graph.nodes) {
    quads.push(x - 0.46, z - 0.46, 0.92, 0, 0, 0.92, NODE, 0, 0, 0);
  }
  return Float32Array.from(quads);
}

class Layer<T> {
  private source?: T;
  private buffer?: GPUBuffer;
  private count = 0;

  constructor(private readonly device: GPUDevice, private readonly label: string,
    private readonly geometry: (source: T) => Float32Array<ArrayBuffer>) {}

  draw(pass: GPURenderPassEncoder, source?: T): number {
    if (!source) return 0;
    if (source !== this.source) {
      const instances = this.geometry(source);
      if (instances.byteLength && (!this.buffer || this.buffer.size < instances.byteLength)) {
        this.buffer?.destroy();
        const capacity = 2 ** Math.ceil(Math.log2(instances.byteLength));
        this.buffer = this.device.createBuffer({ label: this.label, size: capacity,
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
      }
      if (instances.byteLength) this.device.queue.writeBuffer(this.buffer!, 0, instances);
      this.count = instances.length / STRIDE;
      this.source = source;
    }
    if (this.count > 0) {
      pass.setVertexBuffer(0, this.buffer!);
      pass.draw(6, this.count);
    }
    return this.count;
  }

  clear(): void {
    this.buffer?.destroy();
    this.buffer = undefined;
    this.source = undefined;
    this.count = 0;
  }
}

export class NavigationOverlays {
  private readonly grid: Layer<GridLayout>;
  private readonly field: Layer<InfluenceMap>;
  private readonly graph: Layer<WaypointNetwork>;

  constructor(device: GPUDevice) {
    this.grid = new Layer(device, 'Uniform grid boundaries', uniformGrid);
    this.field = new Layer(device, 'Influence density and flow', influenceMap);
    this.graph = new Layer(device, 'Waypoint network', waypointGraph);
  }

  draw(pass: GPURenderPassEncoder, data: OverlayData) {
    const field = this.field.draw(pass, data.influence);
    const grid = this.grid.draw(pass, data.grid);
    const graph = this.graph.draw(pass, data.waypoints);
    return { drawCalls: Number(field > 0) + Number(grid > 0) + Number(graph > 0),
      triangles: 2 * (field + grid + graph) };
  }

  clear(): void {
    this.field.clear(); this.grid.clear(); this.graph.clear();
  }
}
