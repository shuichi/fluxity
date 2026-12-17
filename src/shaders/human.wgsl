override hip: f32;
override hipX: f32;
override knee: f32;
override ankle: f32;
override shoulder: f32;
override shoulderX: f32;
override elbow: f32;
override neck: f32;
override walkStride: f32;
override runExtraStride: f32;
override passingStrideReduction: f32;
override leanAngle: f32;
override bobHeight: f32;
override runTilt: f32;

struct Instance {
  groundPoseHeading: vec4<f32>, // x, selfie pose, z, heading
  style: vec4<f32>,
  tint: vec4<f32>,
  extra: vec4<f32>, // simulation ID, signed shoulder turn, opacity, head yaw
};
@group(1) @binding(0) var<storage, read> agents: array<Instance>;

struct VertexInput {
  @location(0) position: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) part: f32,
  @builtin(instance_index) instance: u32,
};
struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) normal: vec3<f32>,
  @location(1) color: vec3<f32>,
  @location(2) world: vec3<f32>,
  @location(3) @interpolate(flat) personId: u32,
  @location(4) @interpolate(flat) opacity: f32,
  @location(5) canopy: vec2<f32>,
};
struct FragmentOutput {
  @location(0) color: vec4<f32>,
  @location(1) personId: u32,
};
fn rotateX(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a); let s = sin(a);
  return vec3<f32>(v.x, c * v.y - s * v.z, s * v.y + c * v.z);
}
fn rotateY(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a); let s = sin(a);
  return vec3<f32>(c * v.x + s * v.z, v.y, -s * v.x + c * v.z);
}
fn aroundX(v: vec3<f32>, center: vec3<f32>, a: f32) -> vec3<f32> {
  return rotateX(v - center, a) + center;
}

const canopyColors = array<vec3<f32>, 12>(
  vec3<f32>(0.88, 0.91, 0.94), vec3<f32>(0.76, 0.84, 0.89), vec3<f32>(0.74, 0.78, 0.81),
  vec3<f32>(0.97, 0.95, 0.90), vec3<f32>(0.61, 0.74, 0.83), vec3<f32>(0.45, 0.54, 0.62),
  vec3<f32>(0.17, 0.20, 0.24), vec3<f32>(0.14, 0.21, 0.33), vec3<f32>(0.27, 0.31, 0.39),
  vec3<f32>(0.76, 0.23, 0.29), vec3<f32>(0.91, 0.66, 0.24), vec3<f32>(0.18, 0.48, 0.48),
);

@vertex fn vertexMain(input: VertexInput) -> VertexOutput {
  let agent = agents[input.instance];
  let part = u32(input.part + 0.1);
  let phone = part == 13u;
  let umbrella = part >= 14u;
  let arm = (part >= 3u && part <= 6u) || phone || umbrella;
  let photo = agent.groundPoseHeading.y;
  let speed = agent.style.y;
  let phase = agent.style.z;
  let appearance = agent.style.w;
  let movement = smoothstep(0.02, 0.55, speed);
  let running = smoothstep(1.9, 3.2, speed);
  let turn = agent.extra.y;
  let stride = (walkStride + running * runExtraStride) * movement * (1.0 - passingStrideReduction * abs(turn));
  var p = input.position;
  var n = input.normal;
  let side = select(-1.0, 1.0, part == 4u || part == 6u || part == 8u || part == 10u || part == 12u || phone);
  let cycle = sin(phase + select(0.0, 3.14159265, side > 0.0));
  if (part == 1u || part == 2u) {
    let pivot = vec3<f32>(0.0, neck, 0.0);
    p = rotateY(p - pivot, agent.extra.w) + pivot;
    n = rotateY(n, agent.extra.w);
  } else if (part >= 7u && part <= 12u) {
    let hipPivot = vec3<f32>(side * hipX, hip, 0.0);
    let kneePivot = vec3<f32>(side * hipX, knee, 0.0);
    let upperAngle = cycle * stride;
    let lowerAngle = max(0.0, -cycle) * (1.2 + running * 0.8) * movement;
    if (part >= 11u) {
      // Counter-rotate the foot so the supporting sole stays approximately level.
      let anklePivot = vec3<f32>(side * hipX, ankle, 0.0);
      p = aroundX(p, anklePivot, -upperAngle - lowerAngle);
      n = rotateX(n, -upperAngle - lowerAngle);
    }
    if (part >= 9u) {
      p = aroundX(p, kneePivot, lowerAngle);
      n = rotateX(n, lowerAngle);
    }
    p = aroundX(p, hipPivot, upperAngle);
    n = rotateX(n, upperAngle);
  } else if (arm) {
    let shoulderPivot = vec3<f32>(side * shoulderX, shoulder, 0.0);
    let elbowPivot = vec3<f32>(side * shoulderX, elbow, 0.0);
    let reach = select(0.0, photo, side > 0.0);
    var armAngle = mix(-cycle * stride * 0.76 * (1.0 - 0.65 * abs(turn)), -1.57, reach);
    var elbowAngle = mix(-(0.10 + running * 0.8 + max(0.0, cycle) * 0.18) * movement, -0.50, reach);
    if (scene.weather.x > 0.5 && side < 0.0) {
      // Carry the umbrella in the left hand. Pose its grip with the same
      // elbow, shoulder, twist and gait as the hand, leaving the phone free.
      armAngle = 0.05 + 0.30 * fract(appearance * 0.3291) + 0.026 * cycle * movement;
      elbowAngle = -2.48;
      if (part == 3u) { p.y = max(p.y, elbow - 0.012); }
      if (umbrella) { p = vec3<f32>(-shoulderX, 0.66, 0.009); }
    }
    if (phone) {
      let grip = vec3<f32>(shoulderX, 0.65, 0.029);
      p = grip + rotateX(p - grip, -armAngle - elbowAngle) * smoothstep(0.03, 0.32, photo);
      n = rotateX(n, -armAngle - elbowAngle);
    }
    if (part >= 5u) {
      p = aroundX(p, elbowPivot, elbowAngle);
      n = rotateX(n, elbowAngle);
    }
    p = aroundX(p, shoulderPivot, armAngle);
    n = rotateX(n, armAngle);
  }
  if ((part == 0u || arm) && turn != 0.0) {
    // Rotate the rib cage and attached arms. Keep hips planted and gaze independent.
    let twist = 0.40 * turn * select(1.0, smoothstep(hip, shoulder, p.y), part == 0u);
    p = rotateY(p, twist);
    n = rotateY(n, twist);
  }
  if ((part <= 2u || arm) && agent.tint.w != 0.0) {
    // A light contact rolls the upper body away from the other walker about the hips.
    let angle = agent.tint.w * leanAngle;
    let c = cos(angle); let s = sin(angle);
    let dy = p.y - hip;
    p = vec3<f32>(c * p.x + s * dy, hip - s * p.x + c * dy, p.z);
    n = vec3<f32>(c * n.x + s * n.y, -s * n.x + c * n.y, n.z);
  }
  // The straight supporting leg determines pelvis height; bent swing legs lift naturally.
  let supportAngle = abs(sin(phase)) * stride;
  p.y -= (hip - ankle) * (1.0 - cos(supportAngle));
  p.y += abs(sin(phase * 2.0)) * bobHeight * movement;
  p.z += (p.y - hip) * running * runTilt;
  let width = 0.87 + fract(appearance * 0.618034) * 0.25;
  p.x *= width;
  p *= agent.style.x;
  n.x /= width;
  if (umbrella) {
    // Tilt the shaft back over the head, with slight variations in grip.
    // Attach after body scaling to keep the simulated diameter in metres.
    let slope = vec3<f32>(0.12 + 0.09 * fract(appearance * 0.279), 1.0,
      -0.22 + 0.10 * fract(appearance * 0.581) + 0.015 * cycle * movement);
    let axis = rotateY(normalize(slope), 0.40 * turn);
    let right = normalize(cross(axis, vec3<f32>(0.0, 0.0, 1.0)));
    let basis = mat3x3<f32>(right, axis, cross(right, axis));
    p += basis * (input.position - vec3<f32>(0.0, 0.10, 0.0));
    n = basis * input.normal;
  }
  p = rotateY(p, agent.groundPoseHeading.w) + vec3<f32>(agent.groundPoseHeading.x, 0.0, agent.groundPoseHeading.z);
  n = rotateY(n, agent.groundPoseHeading.w);

  let skin = mix(vec3<f32>(0.49, 0.31, 0.21), vec3<f32>(0.91, 0.70, 0.51), fract(appearance * 0.381966));
  let hair = mix(vec3<f32>(0.12, 0.12, 0.10), vec3<f32>(0.47, 0.33, 0.19), fract(appearance * 0.754878));
  var color = agent.tint.rgb;
  if (part == 1u || part == 5u || part == 6u) { color = skin; }
  if (part == 2u) { color = hair; }
  if (part >= 7u) { color = mix(vec3<f32>(0.17, 0.22, 0.23), vec3<f32>(0.44, 0.42, 0.35), fract(appearance * 0.414214)); }
  if (part >= 11u) { color = vec3<f32>(0.16, 0.17, 0.15); }
  if (phone) { color = select(vec3<f32>(0.13, 0.16, 0.18), vec3<f32>(0.50, 0.61, 0.67), input.normal.z < -0.5); }
  if (part == 14u) { color = canopyColors[u32(appearance) % 12u]; }
  if (part == 15u) { color = vec3<f32>(0.46, 0.49, 0.52); }
  if (scene.settings.x > 0.5) {
    color = agent.tint.rgb;
  }
  var output: VertexOutput;
  output.position = scene.viewProjection * vec4<f32>(p, 1.0);
  output.normal = normalize(n);
  output.world = p;
  output.color = color;
  // Zero is background. extra.x is the simulation ID, independent of LOD packing.
  output.personId = u32(agent.extra.x) + 1u;
  output.opacity = agent.extra.z;
  output.canopy = select(vec2<f32>(2.0), input.position.xz, part == 14u);
  return output;
}

@fragment fn fragmentMain(input: VertexOutput) -> FragmentOutput {
  // Screen-door coverage fades overlapping meshes without sorting them. Discarded
  // fragments also leave depth and the picking attachment untouched.
  if (input.opacity < 1.0) {
    let pixel = floor(input.position.xy);
    let threshold = fract(52.9829189 * fract(dot(pixel, vec2<f32>(0.06711056, 0.00583715))));
    if (threshold >= input.opacity) { discard; }
  }
  let normal = normalize(input.normal);
  let diffuse = max(dot(normal, scene.sun.xyz), 0.0);
  let shade = scene.sun.w + (1.0 - scene.sun.w) * diffuse;
  let distance = length(input.world - scene.camera.xyz);
  let fogAmount = smoothstep(scene.settings.w, scene.fog.w, distance) * 0.72;
  var lit = input.color * shade;
  if (input.canopy.x < 1.0 && scene.settings.x < 0.5) {
    // Eight seams fade below pixel size, keeping the far canopy stable.
    let q = abs(input.canopy);
    let rib = min(min(q.x, q.y), abs(q.x - q.y) * 0.7071);
    lit *= 1.0 - 0.40 * (1.0 - smoothstep(0.002, 0.007, rib)) * (1.0 - smoothstep(4.0, 15.0, distance));
    let halfway = normalize(scene.sun.xyz + normalize(scene.camera.xyz - input.world));
    lit += vec3<f32>(0.15) * pow(max(dot(normal, halfway), 0.0), 24.0);
  }
  return FragmentOutput(vec4<f32>(mix(lit * scene.weather.z, scene.fog.rgb, fogAmount), 1.0), input.personId);
}
