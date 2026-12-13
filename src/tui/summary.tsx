import type { LocationRef } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import type { KeyEvent, PasteEvent, TextareaRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { type Accessor, createEffect, createSignal, onCleanup, onMount, Show } from "solid-js"
import type { RoomKey, SummaryEvent, TextDiff } from "../rpc.ts"
import { rpcMessage, type Seat } from "./seat.ts"
import { accent, muted, NO_ROOM, PANEL, press } from "./shared.ts"
import { writeSummary } from "./summarize.ts"
import { createDraft, type DraftState } from "./summary-diff.ts"
import type { RoomTab } from "./tabs.tsx"
import type { View } from "./view.ts"

export type Draft = {
  text: string
  change?: (text: string, cursor: number, range?: TextDiff) => void
  readonly move?: DraftState["move"]
  readonly draftID?: string
  readonly editors?: string
  readonly note?: string
  readonly sentBy?: string
  finish: (value?: string) => void
}

export function createSummary({
  ctx,
  view,
  seat,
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

  type Editor = ReturnType<typeof createDraft>
  const pending = new Map<RoomKey, { editor: Editor; state: Accessor<DraftState> }>()
  let active: Editor | undefined
  let openedBy: string | undefined
  let opening: { memberID: string; ready: Promise<void> } | undefined

  let joinedAs: string | undefined
  createEffect(() => {
    const current = view()
    if (current.status !== "joined" || current.me === joinedAs) return
    joinedAs = current.me
    active?.resync()
  })

  const report = (error: unknown) => ctx.ui.toast.show({ message: rpcMessage(error), variant: "error" })

  const open = async (owner: Seat, room: RoomKey, memberID: string) => {
    const initial = await owner.open()
    if (owner !== seat() || opening?.memberID !== memberID) return
    openedBy = memberID
    if (draft()?.draftID === initial.draftID) return active?.resync()
    void active?.stop()
    const saved = pending.get(room)
    pending.delete(room)
    const [initialState, render] = createSignal<DraftState>({ summary: initial, text: initial.text })
    const state = saved?.state ?? initialState
    const editor =
      saved?.editor ??
      createDraft(owner, initial, render, report, () => {
        const current = view()
        return current.status === "joined" && current.room === room ? current.me : (joinedAs ?? memberID)
      })
    owner.closeSummary = async () => {
      await editor.stop()
      if (editor.pending()) pending.set(room, { editor, state })
    }
    active = editor
    if (saved) editor.resume(owner)
    else editor.resync()
    setDraft({
      get text() {
        return state().text
      },
      set text(text) {
        editor.change(text)
      },
      change: editor.change,
      get move() {
        return state().move
      },
      get draftID() {
        return state().summary.draftID
      },
      get editors() {
        return state()
          .summary.editors.map((member) => member.name)
          .join(", ")
      },
      get sentBy() {
        return state().summary.sentBy?.name
      },
      get note() {
        return state().note
      },
      finish(value) {
        if (value !== undefined) return editor.send()
        const route = ctx.ui.router.current()
        if (route.type === "session" && route.sessionID === room) return
        active = undefined
        setDraft(undefined)
      },
    })
  }

  const sendSummary = async (mode?: "visit" | "write") => {
    const current = view()
    const owner = seat()
    const route = ctx.ui.router.current()
    if (!owner || current.status !== "joined" || route.type !== "session" || route.sessionID !== current.room)
      return ctx.ui.toast.show({ message: NO_ROOM, variant: "warning" })
    if (mode === undefined) {
      select("Summary")
      if (ctx.ui.panel.current()?.name !== PANEL) ctx.ui.panel.open(PANEL)
      setTimeout(() => ctx.keymap.dispatch("pane.focus.right"))
    }
    if (!draft() || draft()?.sentBy || openedBy !== current.me) {
      if (opening?.memberID !== current.me) {
        const ready = open(owner, current.room, current.me)
          .catch(report)
          .finally(() => {
            if (opening?.memberID === current.me) opening = undefined
          })
        opening = { memberID: current.me, ready }
      }
      await opening.ready
    }
    const target = draft()
    if (mode === "visit" || owner !== seat() || !target || target.text || writing()) return
    if (!current.messages.length) return ctx.ui.toast.show({ message: "No room chat to summarize yet." })
    const draftID = target.draftID
    setWriting(true)
    try {
      const where = await location(current.room)
      if (!where) return ctx.ui.toast.show({ message: NO_ROOM, variant: "warning" })
      const picked = ctx.ui.model.current()
      const text = await writeSummary({
        client: ctx.client,
        location: where,
        lines: current.messages.map((message) => ({ name: message.from.name, text: message.text })),
        option: ctx.options.summaryModel,
        sessionModel:
          ctx.data.session.get(current.room)?.model ??
          (picked && { providerID: picked.providerID, id: picked.modelID }),
      })
      if (target !== draft() || target.sentBy || target.text) return
      const latest = (await owner.snapshot()).summary
      if (!latest || latest.draftID !== draftID || latest.sentBy || latest.text) return active?.resync()
      if (target !== draft() || target.draftID !== draftID || target.sentBy || target.text) return
      await owner.update(latest.draftID, {
        version: latest.version,
        expectedVersion: latest.version,
        diff: { start: 0, remove: 0, insert: text },
      })
      if (target === draft()) active?.resync()
    } catch (error) {
      report(new Error(`Couldn't write a summary, so nothing was sent. ${rpcMessage(error)}`))
    } finally {
      setWriting(false)
    }
  }

  return {
    draft,
    writing,
    sendSummary,
    receive(event: SummaryEvent) {
      const current = view()
      if (current.status === "joined" && current.room === event.room) active?.receive(event.summary)
    },
    resync: () => active?.resync(),
  }
}

export function Summary(props: {
  ctx: Plugin.Context
  draft?: Draft
  writing: boolean
  summarize: (mode?: "visit" | "write") => void
  focused: boolean
  mount: (editor?: TextareaRenderable) => void
}) {
  const { ctx } = props
  const theme = ctx.theme
  onMount(() => void props.summarize("visit"))
  return (
    <Show
      when={props.draft}
      keyed
      fallback={
        <box paddingY={1} gap={1}>
          <text fg={accent(ctx)} ref={press(props.summarize)}>
            Summarize chat · Enter
          </text>
        </box>
      }
    >
      {(draft: Draft) => (
        <Show
          when={!draft.sentBy}
          fallback={
            <box gap={1} paddingY={1} flexGrow={1}>
              <text fg={accent(ctx)}>
                <b>Sent by {draft.sentBy}</b>
              </text>
              <scrollbox>
                <text fg={theme.text.base}>{draft.text}</text>
              </scrollbox>
            </box>
          }
        >
          <SummaryEditor
            ctx={ctx}
            draft={draft}
            focused={props.focused}
            mount={props.mount}
            writing={props.writing}
            summarize={() => props.summarize("write")}
          />
        </Show>
      )}
    </Show>
  )
}

function SummaryEditor(props: {
  ctx: Plugin.Context
  draft: Draft
  writing: boolean
  summarize: () => void
  focused: boolean
  mount: (editor?: TextareaRenderable) => void
}) {
  const { ctx, draft } = props
  const dimensions = useTerminalDimensions()
  const spacing = () => (dimensions().height >= 18 ? 1 : 0)
  let editor: TextareaRenderable
  const index = (cell = editor.cursorOffset) => editor.editBuffer.cellOffsetToStringIndex(cell)
  let typing: Pick<TextDiff, "start" | "remove"> | undefined
  function changed() {
    const range = typing
    typing = undefined
    const next = editor.plainText
    if (next === draft.text && !range?.remove) return
    const delta = next.length - draft.text.length
    const edit = range && { ...range, insert: next.slice(range.start, range.start + range.remove + delta) }
    draft.change?.(next, index(), edit)
  }
  function beforeInput(event: KeyEvent | PasteEvent) {
    // OpenTUI can defer content callbacks until after a whole burst of keys.
    changed()
    if (event.defaultPrevented) return
    if (
      "sequence" in event &&
      (event.ctrl || event.meta || event.super || event.hyper || event.sequence < " " || event.sequence === "\x7f")
    )
      return
    const selection = editor.getSelection()
    const start = index(selection?.start)
    typing = { start, remove: index(selection?.end) - start }
  }
  onCleanup(() => props.mount())
  createEffect(() => {
    const after = draft.text
    const before = editor.plainText
    if (before === after) return
    const moved = draft.move?.(index()) ?? 0
    editor.setText(after)
    editor.cursorOffset = editor.editBuffer.stringIndexToCellOffset(moved)
  })
  createEffect(() => {
    if (props.focused) queueMicrotask(() => !editor.isDestroyed && props.focused && editor.focus())
  })
  return (
    <box gap={spacing()} paddingY={spacing()} flexGrow={1} minHeight={0}>
      <text fg={ctx.theme.text.base}>
        <b>Editing</b> · {draft.editors}
      </text>
      <Show when={draft.note}>
        <text fg={accent(ctx)}>{draft.note}</text>
      </Show>
      <Show when={!draft.text}>
        <Show when={spacing() > 0}>
          <text fg={muted(ctx)}>Type together or let a separate model summarize the room chat.</text>
        </Show>
        <text fg={accent(ctx)} ref={press(props.summarize)}>
          <b>{props.writing ? "Writing a summary…" : "[Summarize chat · Enter]"}</b>
        </text>
      </Show>
      <textarea
        ref={(value: TextareaRenderable) => {
          editor = value
          props.mount(editor)
        }}
        backgroundColor={ctx.theme.background.raised.high}
        focusedBackgroundColor={ctx.theme.background.raised.high}
        initialValue={draft.text}
        onKeyDown={beforeInput}
        onPaste={beforeInput}
        onContentChange={changed}
        textColor={ctx.theme.text.base}
        focusedTextColor={ctx.theme.text.base}
        cursorColor={ctx.theme.text.base}
        flexGrow={1}
        minHeight={1}
        wrapMode="word"
        keyBindings={[
          { name: "return", action: "submit" },
          { name: "return", shift: true, action: "newline" },
        ]}
        onSubmit={() => (editor.plainText ? draft.finish(editor.plainText) : props.summarize())}
      />
      <text fg={accent(ctx)}>{draft.text && "Enter sends · "}Shift+Enter new line · Esc leaves</text>
    </box>
  )
}
