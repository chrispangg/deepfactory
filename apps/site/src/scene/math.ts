export const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const ease = (t: number) => t * t * (3 - 2 * t);
/** Moves `value` towards `target` by the same amount per second at any frame rate. */
export const damp = (value: number, target: number, speed: number, dt: number) =>
  target + (value - target) * Math.exp(-speed * dt);
