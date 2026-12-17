@group(1) @binding(0) var photographs: texture_2d_array<f32>;
@group(1) @binding(1) var photoSampler: sampler;
struct VertexInput {
  @location(0) position: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) color: vec4<f32>,
  @location(3) appearance: vec3<f32>,
};
struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) normal: vec3<f32>,
  @location(1) color: vec4<f32>,
  @location(2) world: vec3<f32>,
  @location(3) uv: vec2<f32>,
  @location(4) @interpolate(flat) page: i32,
};
@vertex fn vertexMain(input: VertexInput) -> VertexOutput {
  var output: VertexOutput;
  output.position = scene.viewProjection * vec4<f32>(input.position, 1.0);
  output.normal = input.normal;
  output.color = input.color;
  output.world = input.position;
  output.uv = input.appearance.xy;
  output.page = i32(input.appearance.z);
  return output;
}
// A short-lived ring at a different point each time a patch of pavement is hit.
fn ripple(xz: vec2f, pixel: f32) -> f32 {
  let cell = xz * 1.6;
  let seed = dot(floor(cell), vec2f(12.9898, 78.233));
  let clock = scene.weather.y * 2.6 + fract(sin(seed) * 43758.5453);
  let age = fract(clock);
  let center = 0.25 + 0.5 * fract(sin(seed + floor(clock) * vec2f(17.2, 61.7)) * 43758.5453);
  let radius = length(fract(cell) - center);
  let ring = 1.0 - smoothstep(0.0, 0.014 + pixel * 1.6, abs(radius - 0.23 * age));
  return ring * (1.0 - age) * (1.0 - smoothstep(0.012, 0.05, pixel));
}

@fragment fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  var color = input.color.rgb;
  // Derivatives must be evaluated uniformly, before material-dependent branches.
  let antialias = max(fwidth(input.world.xz), vec2<f32>(0.008));
  // Sample uniformly; implicit derivatives are invalid inside a varying material branch.
  let photograph = textureSample(photographs, photoSampler, input.uv, max(input.page, 0));
  let textured = input.page >= 0 && scene.camera.w > 0.5;
  if (textured) { color = photograph.rgb; }
  let material = input.color.a;
  let roadDistance = min(abs(input.world.x), abs(input.world.z));
  let scramble = scene.settings.z > 0.5;
  var emissive = 0.0;
  if (material > 4.5 && material < 5.5) {
    // World-locked aggregate. Fade subpixel grain before it can shimmer in an overview.
    let cell = floor(input.world.xz * 18.0);
    let grain = fract(sin(dot(cell, vec2<f32>(12.9898, 78.233))) * 43758.5453) - 0.5;
    color *= 1.0 + 0.07 * grain * (1.0 - smoothstep(0.018, 0.055, max(antialias.x, antialias.y)));
  }
  let mappedPaving = material > 3.5 && material < 4.5;
  if (((material > 0.5 && material < 1.5) || mappedPaving) && input.normal.y > 0.9) {
    let tile = abs(fract(input.world.xz / 3.0 - 0.5) - 0.5) * 3.0;
    let line = 1.0 - smoothstep(vec2<f32>(0.017), vec2<f32>(0.017) + antialias, tile);
    color *= 1.0 - max(line.x, line.y) * 0.10;
    let checker = f32((i32(floor(input.world.x / 3.0)) + i32(floor(input.world.z / 3.0))) & 1);
    color *= 0.987 + checker * 0.013;
    if (scramble && !mappedPaving) {
      let road = 1.0 - smoothstep(scene.settings.z - 0.06, scene.settings.z + 0.06, roadDistance);
      color = mix(color, vec3<f32>(0.22,0.26,0.27), road);
      let edge = 1.0 - smoothstep(0.03, 0.21, abs(roadDistance - scene.settings.z));
      color = mix(color, vec3<f32>(0.83,0.85,0.78), edge * 0.75);
    } else if (!mappedPaving) {
      let path = 1.0 - smoothstep(2.95, 3.05, roadDistance);
      color = mix(color, vec3<f32>(0.79,0.79,0.73), path);
    }
    if (scene.settings.x > 0.5) {
      color = mix(color, vec3<f32>(0.30,0.57,0.43), max(line.x,line.y) * 0.55);
    }
  }
  // Zebra segments extend to their actual sidewalk endpoints, but paint belongs only on asphalt.
  if (material > 1.5 && material < 2.5 && scramble && roadDistance > scene.settings.z + 0.04) { discard; }
  if (material > 2.5 && material < 3.5) { emissive = 0.65; }
  if (material < -0.5) {
    let bit = 1u << u32(round(-material) - 1.0);
    let lampOn = (u32(scene.settings.y) & bit) != 0u;
    color = select(vec3<f32>(0.075, 0.095, 0.085), input.color.rgb, lampOn);
    emissive = select(0.0,1.0,lampOn);
  }
  let diffuse = max(dot(normalize(input.normal), scene.sun.xyz), 0.0);
  // Photographs already include lighting. Keep their color and apply only gentle shape shading.
  let shade = select(mix(scene.sun.w + (1.0 - scene.sun.w) * diffuse, 1.0, emissive), 0.82 + 0.18 * diffuse, textured);
  let distance = length(input.world - scene.camera.xyz);
  var lit = color * shade * mix(scene.weather.z, 1.0, emissive);
  if (scene.weather.x > 0.5) {
    // Diffuse cloud light, with the sky reflected at grazing angles on wet ground.
    lit *= mix(vec3f(0.92, 0.97, 1.0), vec3f(1.0), emissive);
    if (input.normal.y > 0.9 && abs(input.world.y) < 0.06) {
      let grazing = 1.0 - abs(scene.camera.y - input.world.y) / distance;
      lit = mix(lit * 0.90, scene.fog.rgb, 0.32 * grazing * grazing);
      let pixel = max(antialias.x, antialias.y);
      if (pixel < 0.05) { lit += vec3f(0.16, 0.19, 0.22) * ripple(input.world.xz, pixel); }
    }
  }
  let fogAmount = smoothstep(scene.settings.w, scene.fog.w, distance) * 0.72;
  return vec4<f32>(mix(lit, scene.fog.rgb, fogAmount), 1.0);
}
