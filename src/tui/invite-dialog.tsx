/** @jsxImportSource @opentui/solid */
import type { Plugin } from "@opencode/plugin/tui"
import type { ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { muted } from "./shared.ts"

export type InviteDialogContext = Pick<Plugin.Context, "keymap" | "theme" | "themeMode"> & {
  ui: {
    dialog: Pick<Plugin.Context["ui"]["dialog"], "show" | "clear"> & {
      set?: Plugin.Context["ui"]["dialog"]["set"]
    }
  }
}

/**
 * Shows the /invite result in a dialog that scrolls, so a short terminal can still reach the whole shell command.
 * OpenCode's alert dialog does not scroll, and at 80x24 the end of the command falls below the screen.
 */
export function showInviteDialog(ctx: InviteDialogContext, title: string, message: string): Promise<void> {
  return new Promise((resolve) => {
    ctx.ui.dialog.show(
      () => {
        const size = useTerminalDimensions()
        let list: ScrollBoxRenderable
        ctx.keymap.layer(() => ({
          mode: "global",
          priority: 2,
          commands: [
            { bind: "pageup", run: () => list.scrollBy(-1, "viewport") },
            { bind: "pagedown", run: () => list.scrollBy(1, "viewport") },
            { bind: "up", run: () => list.scrollBy(-1) },
            { bind: "down", run: () => list.scrollBy(1) },
            { bind: "return", run: () => ctx.ui.dialog.clear() },
          ],
        }))
        return (
          <box height={Math.max(6, size().height - 8)} paddingX={2}>
            <text>
              <b>{title}</b>
            </text>
            <scrollbox
              ref={(box: ScrollBoxRenderable) => {
                list = box
              }}
              flexGrow={1}
              flexBasis={0}
              marginTop={1}
            >
              <text wrapMode="word">{message}</text>
            </scrollbox>
            <text fg={muted(ctx as Plugin.Context)} content="PgUp/PgDn or Up/Down scroll    esc close" />
          </box>
        )
      },
      () => resolve(),
    )
    ctx.ui.dialog.set?.({ size: "xlarge" })
  })
}
