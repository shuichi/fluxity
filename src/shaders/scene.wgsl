// Common prefix of every render shader. Layout matches WebGPURenderer.uniforms.
struct Scene {
  viewProjection: mat4x4<f32>,
  camera: vec4f,   // eye position, photographic appearance
  sun: vec4f,      // direction, ambient fraction
  settings: vec4f, // debug, signal bits, road half width, fog start
  fog: vec4f,      // sky color, fog end
  weather: vec4f,  // rain, simulation seconds, brightness, pixel size at unit depth
};
@group(0) @binding(0) var<uniform> scene: Scene;
