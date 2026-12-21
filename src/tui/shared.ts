import type { Plugin } from "@opencode/plugin/tui"
import type { TextRenderable } from "@opentui/core"

export const PANEL = "together.chat"
export const CONNECTING = "Connecting to the room…"
export const NO_ROOM = "Open a session to join its room."
export const NOT_IN_HOSTED_ROOM = "You're not in this room yet"

export const press = (action: () => void) => (text: TextRenderable) => {
  text.onMouseUp = action
}
export const plain = !!process.env.NO_COLOR
export const accent = (ctx: Plugin.Context) => (plain ? ctx.theme.text.base : ctx.theme.text.action.primary.base)
export const muted = (ctx: Plugin.Context) =>
  plain || ctx.themeMode === "light" ? ctx.theme.text.base : ctx.theme.text.muted
