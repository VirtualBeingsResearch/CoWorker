/** Euclidean length of a vector. */
export function vectorNorm(vec: readonly number[]): number {
  let sum = 0
  for (const value of vec) sum += value * value
  return Math.sqrt(sum)
}

/**
 * The unit vector in the same direction. A zero vector has no direction, so it
 * is returned as it is instead of becoming NaN.
 */
export function normalizeVector(vec: number[]): number[] {
  const norm = vectorNorm(vec)
  if (!(norm > 0)) return [...vec]
  return vec.map((value) => value / norm)
}

/** Whether a vector already has unit length, within a small numeric tolerance. */
export function isNormalized(vec: readonly number[], tolerance = 1e-3): boolean {
  const norm = vectorNorm(vec)
  return Number.isFinite(norm) && Math.abs(norm - 1) <= tolerance
}
