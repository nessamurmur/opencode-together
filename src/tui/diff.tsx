import type { Plugin } from "@opencode/plugin/tui"
import { type ScrollBoxRenderable, TextAttributes } from "@opentui/core"
import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { type DiffView, watchDiff } from "../diff-files.ts"
import { plain, press } from "./shared.ts"

export function Diff(props: { ctx: Plugin.Context; sessionID: string; focused: boolean }) {
  const { ctx } = props
  const [view, draw] = createSignal<DiffView>({ rows: [] })
  const accent = () => (plain ? ctx.theme.text.base : ctx.themeMode === "light" ? "#0550ae" : "#79c0ff")
  let list: ScrollBoxRenderable
  onMount(() => onCleanup(watchDiff(ctx.client, props.sessionID, draw, ctx.data)))
  createEffect(() => {
    if (props.focused) queueMicrotask(() => !list.isDestroyed && props.focused && list.focus())
  })
  createEffect((title?: string) => {
    const { selected, title: next } = view()
    if (selected) list.afterLayout(() => list.scrollChildIntoView(selected))
    else if (title !== next) list.scrollTo(0)
    return next
  })
  return (
    <>
      <Show when={view().title}>
        <text fg={accent()} ref={press(() => view().pick?.())} content={view().title} />
      </Show>
      <scrollbox
        ref={(box: ScrollBoxRenderable) => {
          list = box
          box.onKeyDown = (event) => {
            if (view().key?.(event.name)) event.preventDefault()
          }
        }}
        flexGrow={1}
        flexBasis={0}
        minHeight={0}
        paddingY={1}
      >
        <Show when={view().notice}>
          <text fg={ctx.theme.text.base} content={view().notice} />
        </Show>
        <For each={view().rows}>
          {(row) => (
            <text
              id={row.file}
              ref={press(() => view().pick?.(row.file))}
              fg={view().selected === row.file ? accent() : ctx.theme.text.base}
              attributes={view().selected === row.file ? TextAttributes.BOLD : 0}
              content={row.label}
            />
          )}
        </For>
        <For each={view().blocks}>
          {({ text, color }) => <text fg={(!plain && color?.[ctx.themeMode]) || ctx.theme.text.base} content={text} />}
        </For>
      </scrollbox>
    </>
  )
}
