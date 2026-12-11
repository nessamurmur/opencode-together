// A small seeded number stream (mulberry32). Hegel picks the seed and the shape of a long run, and this fills in the
// hundreds of small values, so a failing run shrinks to a few numbers instead of a thousand.
export function stream(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}
