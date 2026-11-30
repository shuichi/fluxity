struct Scene {
  viewProjection: mat4x4<f32>, camera: vec4<f32>, sun: vec4<f32>, settings: vec4<f32>, fog: vec4<f32>,
};
@group(0) @binding(0) var<uniform> scene: Scene;

struct Glyph {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) @interpolate(flat) kind: u32,
  @location(2) @interpolate(flat) values: vec3<f32>,
};
@vertex fn vertexMain(@builtin(vertex_index) index: u32, @location(0) origin: vec2<f32>,
  @location(1) axisU: vec2<f32>, @location(2) axisV: vec2<f32>,
  @location(3) kind: f32, @location(4) values: vec3<f32>) -> Glyph {
  let corners = array<vec2<f32>, 6>(
    vec2f(0, 0), vec2f(1, 0), vec2f(0, 1), vec2f(0, 1), vec2f(1, 0), vec2f(1, 1));
  let uv = corners[index];
  let point = origin + uv.x * axisU + uv.y * axisV;
  var glyph: Glyph;
  glyph.position = scene.viewProjection * vec4f(point.x, 0.035, point.y, 1);
  glyph.uv = uv;
  glyph.kind = u32(kind);
  glyph.values = values;
  return glyph;
}

fn distanceToSegment(p: vec2f, a: vec2f, b: vec2f) -> f32 {
  let ab = b - a;
  return length(p - a - ab * clamp(dot(p - a, ab) / dot(ab, ab), 0.0, 1.0));
}

@fragment fn fragmentMain(input: Glyph) -> @location(0) vec4f {
  let uv = input.uv;
  let pixel = max(fwidth(uv), vec2f(0.00001));
  let crossing = input.values.x > 0.5;
  let color = select(vec3f(0.05, 1.0, 0.86), vec3f(1.0, 0.55, 0.08), crossing);
  let ink = select(vec3f(0.025, 0.21, 0.24), vec3f(0.28, 0.10, 0.015), crossing);
  switch input.kind {
    case 0u, 1u: {
      // The grid is anchored to the worker's minimum bounds, including partial last cells.
      let cells = uv * input.values.xy;
      let cellPixel = max(pixel * input.values.xy, vec2f(0.00001));
      let edge = min(uv, 1.0 - uv) * input.values.xy;
      if (input.kind == 1u) {
        let d = min(edge.x / cellPixel.x, edge.y / cellPixel.y);
        return vec4f(1.0, 0.76, 0.29, 0.8 * (1.0 - smoothstep(0.6, 1.6, d)));
      }
      let nearest = min(abs(fract(cells + 0.5) - 0.5), edge);
      let distancePx = nearest / cellPixel;
      // Fade a line family once several cells project into a single pixel at the horizon.
      let coverage = (1.0 - smoothstep(vec2f(0.12), vec2f(1.1), distancePx))
        * (1.0 - smoothstep(vec2f(0.25), vec2f(0.6), cellPixel));
      return vec4f(0.47, 0.42, 0.96, 0.78 * max(coverage.x, coverage.y));
    }
    case 2u: {
      let density = input.values.x;
      let heat = clamp(density / 2.0, 0.0, 1.0);
      let fill = mix(vec3f(1.0, 0.85, 0.22), vec3f(0.94, 0.16, 0.10), heat);
      let opacity = 0.74 * smoothstep(0.0, 0.32, density);
      // Flux is smoothed velocity per unit area. Project the cell onto its mean flow.
      let flux = input.values.yz;
      let magnitude = length(flux);
      let dir = flux / max(magnitude, 0.00001);
      let local = uv - 0.5;
      let p = vec2f(dot(local, dir), dot(local, vec2f(-dir.y, dir.x)));
      let shaft = distanceToSegment(p, vec2f(-0.29, 0.0), vec2f(0.27, 0.0));
      let head = distanceToSegment(vec2f(p.x, abs(p.y)), vec2f(0.08, 0.16), vec2f(0.27, 0.0));
      let aa = max(pixel.x, pixel.y) * 0.6;
      let arrow = (1.0 - smoothstep(0.035 - aa, 0.035 + aa, min(shaft, head)))
        * smoothstep(0.1, 0.3, magnitude / max(density, 0.00001)) * smoothstep(0.03, 0.15, density);
      return vec4f(mix(fill, vec3f(0.18, 0.12, 0.07), arrow), max(opacity, arrow));
    }
    case 3u: {
      let edge = abs(uv.y - 0.5);
      let core = 1.0 - smoothstep(0.23, 0.23 + pixel.y * 0.6, edge);
      return vec4f(mix(ink, color, core), 0.92);
    }
    case 5u: {
      // The local x axis follows the committed trip. Outline the arrow over white paint.
      let edge = min(uv.x, 0.5 * (1.0 - uv.x) - abs(uv.y - 0.5));
      let aa = max(pixel.x, pixel.y) * 0.5;
      return vec4f(mix(ink, color, smoothstep(0.07 - aa, 0.07 + aa, edge)), smoothstep(-aa, aa, edge));
    }
    default: {
      let radius = 2.0 * length(uv - 0.5);
      let aa = max(pixel.x, pixel.y);
      let core = 1.0 - smoothstep(0.68 - aa, 0.68 + aa, radius);
      return vec4f(mix(ink, color, core), 1.0 - smoothstep(0.96 - aa, 0.96 + aa, radius));
    }
  }
}
