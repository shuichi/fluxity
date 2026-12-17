export const LIGHTING = {
  background: { r: 0.91, g: 0.925, b: 0.90, a: 1 },
  direction: [-0.45, 0.83, 0.32],
  ambient: 0.58,
  brightness: 1,
  fogNear: 130,
  fogFar: 490,
} as const;

export const OVERCAST = {
  background: { r: 0.64, g: 0.70, b: 0.76, a: 1 },
  direction: LIGHTING.direction,
  ambient: 0.72,
  brightness: 0.78,
  fogNear: 60,
  fogFar: 425,
} as const;
