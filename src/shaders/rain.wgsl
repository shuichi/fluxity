struct Streak {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) opacity: f32,
};

// Hash the instance, never the frame. Each streak follows one continuous path.
fn sampleDrop(id: u32) -> vec4f {
  var bits = id * vec4u(747796405u, 2891336453u, 1597334677u, 3812015801u) + 1013904223u;
  bits = (bits ^ (bits >> vec4u(16))) * 2246822519u;
  return vec4f(bits ^ (bits >> vec4u(13))) / 4294967296.0;
}

@vertex fn vertexMain(@builtin(vertex_index) vertex: u32, @builtin(instance_index) id: u32) -> Streak {
  let seed = sampleDrop(id);
  let velocity = vec3f(1.2, -5.5 - 3.0 * seed.w, 0.45);
  // Wrap world-space trajectories in a cube around the eye. Fade the edges
  // before wrapping so moving the camera never moves a visible drop.
  let eye = scene.camera.xyz;
  let offset = (fract(seed.xyz + (velocity * scene.weather.y - eye) / 26.0) - 0.5) * 26.0;
  let distance = length(offset);
  let fade = smoothstep(1.4, 3.6, distance) * (1.0 - smoothstep(9.0, 13.0, distance));
  let side = cross(velocity, offset);
  let right = side / max(length(side), 0.001);
  let uv = vec2f(f32(vertex & 1u) * 2.0 - 1.0, f32(vertex >> 1u));
  let halfWidth = (0.68 + 0.42 * seed.w) * scene.weather.w * distance;
  let world = eye + offset + right * (uv.x * halfWidth) + velocity * (uv.y * 0.035);
  var output: Streak;
  output.position = scene.viewProjection * vec4f(world, 1.0);
  output.uv = uv;
  output.opacity = fade * (0.22 + 0.32 * seed.w);
  return output;
}

@fragment fn fragmentMain(input: Streak) -> @location(0) vec4f {
  let edge = 1.0 - input.uv.x * input.uv.x;
  let trail = smoothstep(0.0, 0.75, input.uv.y) * (1.0 - smoothstep(0.85, 1.0, input.uv.y));
  return vec4f(0.82, 0.90, 0.98, input.opacity * edge * trail);
}
