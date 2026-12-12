import type { Plugin } from "@opencode/plugin/tui"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createSignal, For, onCleanup } from "solid-js"
import { loading, type PlanState, statusLabel, watchPlan } from "../plan-todos.ts"

export function Plan(props: { ctx: Plugin.Context; sessionID: string; focused: boolean }) {
  const { ctx } = props
  const [plan, draw] = createSignal<PlanState>(loading)
  onCleanup(watchPlan(ctx, props.sessionID, draw))
  let list: ScrollBoxRenderable
  ctx.keymap.layer(() => ({
    enabled: props.focused,
    commands: [
      { bind: "pageup", run: () => list.scrollBy(-1, "viewport") },
      { bind: "pagedown", run: () => list.scrollBy(1, "viewport") },
    ],
  }))
  return (
    <scrollbox
      ref={(box: ScrollBoxRenderable) => {
        list = box
      }}
      flexGrow={1}
      flexBasis={0}
      minHeight={1}
    >
      <For each={plan().todos} fallback={<text fg={ctx.theme.text.base} marginTop={1} content={plan().notice} />}>
        {(todo) => (
          <text fg={ctx.theme.text.base} marginTop={1}>
            <b>{statusLabel(todo)}</b> · {todo.content}
          </text>
        )}
      </For>
    </scrollbox>
  )
}
