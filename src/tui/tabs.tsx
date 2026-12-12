import type { Plugin } from "@opencode/plugin/tui"
import { type Accessor, For, Show } from "solid-js"
import { muted, plain, press } from "./shared.ts"

const selected = { dark: "#79c0ff", light: "#0550ae" }
export const tabs = ["Chat", "Summary", "Plan", "Diff"] as const
export type RoomTab = (typeof tabs)[number]
export type TabShortcut = { bind: string; run: () => void }

export function Tabs(props: {
  ctx: Plugin.Context
  tab: Accessor<RoomTab>
  activate: (name: RoomTab) => void
  width: number
  rows: Accessor<number>
}) {
  const { ctx, tab, activate, rows } = props
  const theme = ctx.theme
  return (
    <box
      flexDirection="row"
      gap={props.width >= 40 ? 2 : 1}
      flexShrink={0}
      marginTop={rows() >= 22 ? 1 : 0}
      flexWrap="wrap"
    >
      <For each={tabs}>
        {(name) => (
          <text
            fg={tab() === name && !plain ? selected[ctx.themeMode] : theme.text.base}
            ref={press(() => activate(name))}
            wrapMode="none"
          >
            {tab() === name ? <b>[{name}]</b> : props.width >= 33 ? ` ${name} ` : name}
          </text>
        )}
      </For>
      <Show when={props.width >= 52}>
        <text flexGrow={1} />
        <text fg={muted(ctx)} content="Alt+1–4" />
      </Show>
    </box>
  )
}
