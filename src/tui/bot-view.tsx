import type { Plugin } from "@opencode/plugin/tui"
import { createSignal, For } from "solid-js"
import type { Bot } from "../bots/store.ts"
import { accent, muted, press } from "./shared.ts"

const tabs = [
  { name: "Chat", empty: "No messages yet." },
  { name: "Routines", empty: "No routines yet." },
  { name: "Computer", empty: "No computer running." },
  { name: "Reports", empty: "No reports yet." },
] as const

export function BotView({ ctx, bot, back }: { ctx: Plugin.Context; bot: Bot; back: () => void }) {
  const [tab, select] = createSignal(0)
  ctx.keymap.layer(() => ({
    priority: 1,
    commands: [
      ...tabs.map((_, i) => ({ bind: `alt+${i + 1}`, run: () => select(i) })),
      { bind: "tab", run: () => select((current) => (current + 1) % tabs.length) },
      { bind: "escape", run: back },
    ],
  }))

  return (
    <box flexGrow={1} paddingX={2} paddingY={1}>
      <text fg={accent(ctx)} wrapMode="none" truncate>
        <b>{bot.name}</b>
      </text>
      <text fg={muted(ctx)} wrapMode="none" truncate>
        {bot.job}
      </text>
      <box flexDirection="row" gap={1} flexWrap="wrap" flexShrink={0} marginTop={1}>
        <For each={tabs}>
          {({ name }, i) => (
            <text fg={tab() === i() ? accent(ctx) : ctx.theme.text.base} ref={press(() => select(i()))} wrapMode="none">
              {tab() === i() ? <b>[{name}]</b> : ` ${name} `}
            </text>
          )}
        </For>
      </box>
      <box flexGrow={1} paddingTop={1}>
        <text fg={ctx.theme.text.base}>{tabs[tab()].empty}</text>
      </box>
      <text fg={muted(ctx)} content="tab next    Alt+1–4    esc back" />
    </box>
  )
}
