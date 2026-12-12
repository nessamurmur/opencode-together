import type { Plugin } from "@opencode/plugin/tui"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createSignal, onCleanup, onMount } from "solid-js"
import { watchDiff } from "../diff-files.ts"

export function Diff(props: { ctx: Plugin.Context; sessionID: string; focused: boolean }) {
  const [text, setText] = createSignal("")
  let list: ScrollBoxRenderable
  onMount(() => onCleanup(watchDiff(props.ctx.client, props.sessionID, setText, props.ctx.data)))
  createEffect(() => {
    if (props.focused) queueMicrotask(() => !list.isDestroyed && props.focused && list.focus())
  })
  return (
    <scrollbox
      ref={(box: ScrollBoxRenderable) => {
        list = box
      }}
      flexGrow={1}
      minHeight={0}
      paddingY={1}
    >
      <text fg={props.ctx.theme.text.base} wrapMode="word" content={text()} />
    </scrollbox>
  )
}
