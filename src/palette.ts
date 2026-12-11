import type { Colour } from "./rpc.ts"

export type PaletteEntry = {
  readonly icon: string
  readonly colour: Colour
}

export const DARK = ["#000000", "#1e1e1e", "#282c34"] as const
export const LIGHT = ["#ffffff", "#f5f5f5", "#eeeeee"] as const

export const PALETTE: readonly PaletteEntry[] = [
  { icon: "🦊", colour: { dark: "#ffa657", light: "#a04100" } },
  { icon: "🐢", colour: { dark: "#39c5bb", light: "#00756b" } },
  { icon: "🦉", colour: { dark: "#d2a8ff", light: "#6e40c9" } },
  { icon: "🐙", colour: { dark: "#ff9bce", light: "#b3307f" } },
  { icon: "🌵", colour: { dark: "#7ee787", light: "#116329" } },
  { icon: "🚀", colour: { dark: "#79c0ff", light: "#0550ae" } },
  { icon: "🐝", colour: { dark: "#e3b341", light: "#845f00" } },
  { icon: "🍄", colour: { dark: "#ff7b72", light: "#cf222e" } },
]
