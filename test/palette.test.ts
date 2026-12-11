import { expect, test } from "bun:test"
import { DARK, LIGHT, PALETTE } from "../src/palette.ts"

const relativeLuminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5]
    .map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrastRatio = (a: string, b: string) => {
  const [lighter, darker] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x)
  return (lighter + 0.05) / (darker + 0.05)
}

test("contrast matches known WCAG values", () => {
  expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5)
  expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 2)
})

test("the palette has at least 8 entries with distinct icons and colours", () => {
  expect(PALETTE.length).toBeGreaterThanOrEqual(8)
  expect(PALETTE.every((entry) => entry.icon.trim() !== "")).toBe(true)
  expect(new Set(PALETTE.map((entry) => entry.icon)).size).toBe(PALETTE.length)
  expect(new Set(PALETTE.map((entry) => entry.colour.dark)).size).toBe(PALETTE.length)
  expect(new Set(PALETTE.map((entry) => entry.colour.light)).size).toBe(PALETTE.length)
})

test.each(PALETTE.map((entry) => [entry.icon, entry] as const))(
  "%s is readable on every supported background",
  (_, entry) => {
    for (const background of DARK) {
      expect(contrastRatio(entry.colour.dark, background)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(entry.colour.dark, background)).toBeGreaterThanOrEqual(3)
    }
    for (const background of LIGHT) {
      expect(contrastRatio(entry.colour.light, background)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(entry.colour.light, background)).toBeGreaterThanOrEqual(3)
    }
  },
)
