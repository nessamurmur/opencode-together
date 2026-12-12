import type { LocationRef } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import type { TextareaRenderable } from "@opentui/core"
import { type Accessor, createEffect, createSignal, onCleanup, Show } from "solid-js"
import type { RoomKey } from "../rpc.ts"
import { rpcMessage, type Seat } from "./seat.ts"
import { accent, muted, NO_ROOM, PANEL, press } from "./shared.ts"
import { summarize } from "./summarize.ts"
import type { RoomTab } from "./tabs.tsx"
import type { View } from "./view.ts"

export type Draft = { text: string; finish: (value?: string) => void }

export function createSummary({
  ctx,
  view,
  seat,
  name,
  location,
  select,
}: {
  ctx: Plugin.Context
  view: Accessor<View>
  seat: Accessor<Seat | undefined>
  name: Accessor<string | undefined>
  location: (id: RoomKey) => Promise<LocationRef | undefined>
  select: (tab: RoomTab) => void
}) {
  const [draft, setDraft] = createSignal<Draft>()
  const [writing, setWriting] = createSignal(false)

  const editSummary = (text: string) =>
    new Promise<string | undefined>((done) => {
      setDraft({
        text,
        finish(value) {
          setDraft(undefined)
          done(value)
        },
      })
    })

  const sendSummary = async () => {
    const current = view()
    const route = ctx.ui.router.current()
    if (current.status !== "joined" || route.type !== "session" || route.sessionID !== current.room)
      return ctx.ui.toast.show({ message: NO_ROOM, variant: "warning" })
    select("Summary")
    if (ctx.ui.panel.current()?.name !== PANEL) ctx.ui.panel.open(PANEL)
    setTimeout(() => ctx.keymap.dispatch("pane.focus.right"))
    if (draft() || writing()) return
    if (!current.messages.length) return ctx.ui.toast.show({ message: "No room chat to summarize yet." })
    try {
      setWriting(true)
      const owner = seat()
      const where = await location(current.room)
      if (!where) return ctx.ui.toast.show({ message: NO_ROOM, variant: "warning" })
      const picked = ctx.ui.model.current()
      const outcome = await summarize({
        client: ctx.client,
        sessionID: current.room,
        location: where,
        from: current.members.find((member) => member.memberID === current.me)?.name ?? name() ?? "someone",
        lines: current.messages.map((message) => ({ name: message.from.name, text: message.text })),
        option: ctx.options.summaryModel,
        sessionModel:
          ctx.data.session.get(current.room)?.model ??
          (picked && { providerID: picked.providerID, id: picked.modelID }),
        edit: (text) => (owner === seat() ? editSummary(text) : Promise.resolve(undefined)),
      })
      if (outcome.kind === "failed")
        ctx.ui.toast.show({
          message: `Couldn't write a summary, so nothing was sent. ${outcome.reason}`,
          variant: "error",
        })
    } catch (error) {
      ctx.ui.toast.show({ message: rpcMessage(error), variant: "error" })
    } finally {
      setWriting(false)
    }
  }

  return { draft, writing, sendSummary }
}

export function Summary(props: {
  ctx: Plugin.Context
  draft?: Draft
  writing: boolean
  summarize: () => void
  focused: boolean
  mount: (editor?: TextareaRenderable) => void
}) {
  const { ctx } = props
  const theme = ctx.theme
  return (
    <Show
      when={props.draft}
      keyed
      fallback={
        <box paddingY={1} gap={1}>
          <text fg={theme.text.base}>Review the decisions and next step before sending anything to the agent.</text>
          <text fg={muted(ctx)}>A separate model reads the room chat to write a draft.</text>
          <text fg={accent(ctx)} ref={press(props.summarize)}>
            <b>{props.writing ? "Writing a summary…" : "[Summarize chat · Enter]"}</b>
          </text>
        </box>
      }
    >
      {(draft: Draft) => <SummaryEditor ctx={ctx} draft={draft} focused={props.focused} mount={props.mount} />}
    </Show>
  )
}

function SummaryEditor(props: {
  ctx: Plugin.Context
  draft: Draft
  focused: boolean
  mount: (editor?: TextareaRenderable) => void
}) {
  const { ctx, draft } = props
  let editor: TextareaRenderable
  onCleanup(() => props.mount())
  createEffect(() => {
    if (props.focused) queueMicrotask(() => !editor.isDestroyed && props.focused && editor.focus())
  })
  return (
    <box gap={1} paddingY={1} flexGrow={1} minHeight={0}>
      <text fg={ctx.theme.text.base}>
        <b>Review your draft</b> · Only this text goes to the agent.
      </text>
      <textarea
        ref={(value: TextareaRenderable) => {
          editor = value
          props.mount(editor)
        }}
        backgroundColor={ctx.theme.background.raised.high}
        focusedBackgroundColor={ctx.theme.background.raised.high}
        initialValue={draft.text}
        onContentChange={() => {
          draft.text = editor.plainText
        }}
        textColor={ctx.theme.text.base}
        focusedTextColor={ctx.theme.text.base}
        flexGrow={1}
        minHeight={1}
        wrapMode="word"
        keyBindings={[
          { name: "return", action: "submit" },
          { name: "return", shift: true, action: "newline" },
        ]}
        onSubmit={() => draft.finish(editor.plainText)}
      />
      <text fg={accent(ctx)}>Enter sends · Shift+Enter new line · Esc cancels</text>
    </box>
  )
}
