import type { LocationRef } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import type {
  BoxRenderable,
  CursorStyleOptions,
  KeyBinding,
  KeyEvent,
  PasteEvent,
  TextareaRenderable,
} from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { type Accessor, createEffect, createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import type { RoomKey, SummaryEvent } from "../rpc.ts"
import { rpcMessage, type Seat } from "./seat.ts"
import { accent, muted, NO_ROOM, PANEL, plain, press } from "./shared.ts"
import { writeSummary } from "./summarize.ts"
import { createDraft, type DraftState, moveCursor, type UnconfirmedDraft } from "./summary-diff.ts"
import type { RoomTab } from "./tabs.tsx"
import type { View } from "./view.ts"

export type Draft = {
  text: string
  readonly change?: ReturnType<typeof createDraft>["change"]
  readonly move?: DraftState["move"]
  readonly draftID?: string
  readonly editors?: string
  readonly note?: string
  readonly retryOrRefresh?: () => void
  readonly sentBy?: string
  readonly sendUncertain?: boolean
  finish: (value?: string) => void
}

const CURSOR_STYLE: CursorStyleOptions = { style: "block", blinking: true }

// Override OpenTUI's default meta+return submit so Alt+Enter inserts a newline alongside Shift+Enter and Ctrl+J.
const SUMMARY_KEY_BINDINGS: KeyBinding[] = [
  { name: "return", action: "submit" },
  { name: "kpenter", action: "submit" },
  { name: "return", shift: true, action: "newline" },
  { name: "kpenter", shift: true, action: "newline" },
  { name: "return", meta: true, action: "newline" },
  { name: "kpenter", meta: true, action: "newline" },
  { name: "linefeed", action: "newline" },
  { name: "j", ctrl: true, action: "newline" },
]

function editorChrome(ctx: Plugin.Context, focused: boolean) {
  if (focused) {
    const highlight = accent(ctx)
    return {
      borderStyle: "heavy" as const,
      borderColor: highlight,
      title: " Edit together · editing here ",
      titleColor: highlight,
      cursorColor: highlight,
      showCursor: true,
      hintColor: highlight,
    }
  }
  const dim = muted(ctx)
  return {
    borderStyle: "single" as const,
    borderColor: plain ? ctx.theme.text.base : (ctx.theme.border?.base ?? dim),
    title: " Edit together · not focused ",
    titleColor: dim,
    cursorColor: dim,
    showCursor: false,
    hintColor: dim,
  }
}

function editorHint(draft: Draft, focused: boolean) {
  if (!focused) return "Not focused · Alt+2 to edit here"
  if (draft.retryOrRefresh) return "Edit log · Send off · Ctrl+R retry or refresh"
  return `${draft.text ? "Enter sends · " : ""}Shift+Enter or Ctrl+J new line · Esc leaves`
}

// A draft that is sent, unconfirmed, non-empty, or waiting on a retry note cannot take a generated summary.
function holdsText(target: Draft) {
  return !!(target.sentBy || target.sendUncertain || target.text || (target.retryOrRefresh && target.note))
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

  const saved = new Map<string, UnconfirmedDraft>()
  let active: ReturnType<typeof createDraft> | undefined
  let openedBy: string | undefined
  let opening: { memberID: string; ready: Promise<void> } | undefined

  const report = (error: unknown) => ctx.ui.toast.show({ message: rpcMessage(error), variant: "error" })

  const open = async (owner: Seat, room: RoomKey, memberID: string) => {
    const initial = await owner.open()
    if (owner !== seat() || opening?.memberID !== memberID) return
    openedBy = memberID
    if (draft()?.draftID === initial.draftID) return active?.apply(initial)
    void active?.stop()
    const [state, render] = createSignal<DraftState>({ summary: initial, text: initial.text })
    const key = JSON.stringify([room, owner.location])
    const editor = createDraft(owner, initial, render, report, saved.get(key))
    const remember = () => {
      const local = editor.unsaved()
      if (local) saved.set(key, local)
      else saved.delete(key)
    }
    remember()
    owner.closeSummary = async () => {
      await editor.stop()
      remember()
    }
    active = editor
    editor.resync()
    setDraft({
      get retryOrRefresh() {
        const { logged, sendUncertain } = state().summary
        return logged && !sendUncertain ? editor.retryOrRefresh : undefined
      },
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
      get sendUncertain() {
        return state().summary.sendUncertain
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

  const ensureOpen = async (owner: Seat, room: RoomKey, memberID: string) => {
    const shown = draft()
    if (shown && !shown.sentBy && openedBy === memberID) return active?.resync()
    if (opening?.memberID !== memberID) {
      const ready = open(owner, room, memberID)
        .catch(report)
        .finally(() => {
          if (opening?.memberID === memberID) opening = undefined
        })
      opening = { memberID, ready }
    }
    await opening.ready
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
    await ensureOpen(owner, current.room, current.me)
    const target = draft()
    if (mode === "visit" || owner !== seat() || !target || holdsText(target) || writing()) return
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
      if (target !== draft() || holdsText(target)) return
      const latest = (await owner.snapshot()).summary
      if (!latest || latest.draftID !== draftID || latest.sentBy || latest.sendUncertain || latest.text)
        return latest && latest.draftID === draftID ? active?.apply(latest) : active?.resync()
      if (target !== draft() || target.draftID !== draftID || holdsText(target)) return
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
      if (current.status === "joined" && current.room === event.room) active?.receive(event.summary, event.op)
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
          when={!draft.sentBy && !draft.sendUncertain}
          fallback={
            <box gap={1} paddingY={1} flexGrow={1}>
              <text fg={accent(ctx)}>
                <b>
                  {draft.sendUncertain
                    ? "Earlier Send unconfirmed. Check the session. Read only."
                    : `Sent by ${draft.sentBy}`}
                </b>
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
  const chrome = () => editorChrome(ctx, props.focused)
  const draftText = createMemo(() => draft.text)
  let editor: TextareaRenderable
  const index = (cell = editor.cursorOffset) => editor.editBuffer.cellOffsetToStringIndex(cell)
  let selection: { start: number; remove: number } | undefined
  function changed() {
    const range = selection
    selection = undefined
    const next = editor.plainText
    if (next === draft.text && !range?.remove) return
    if (draft.change) draft.change(next, index(), range)
    else draft.text = next
  }
  function beforeInput(event: KeyEvent | PasteEvent) {
    // OpenTUI can defer content callbacks until after a burst of keys.
    changed()
    if (event.defaultPrevented) return
    if (
      "sequence" in event &&
      (event.ctrl || event.meta || event.super || event.hyper || event.sequence < " " || event.sequence === "\x7f")
    )
      return
    const range = editor.getSelection()
    if (!range) return
    const start = index(range.start)
    selection = { start, remove: index(range.end) - start }
  }
  onCleanup(() => props.mount())
  createEffect(() => {
    const after = draftText()
    const before = editor.plainText
    if (before === after) return
    const move = draft.move ?? ((offset: number) => moveCursor(before, after, offset))
    const selection = editor.getSelection()
    const start = selection && move(index(selection.start), true)
    const end = selection && move(index(selection.end))
    const moved = move(index())
    editor.setText(after)
    const cell = (offset: number) => editor.editBuffer.stringIndexToCellOffset(offset)
    editor.cursorOffset = cell(moved)
    if (start != null && end != null && start < end) editor.setSelection(cell(start), cell(end))
  })
  createEffect(() => {
    if (props.focused) queueMicrotask(() => !editor.isDestroyed && props.focused && editor.focus())
    else if (!editor.isDestroyed) editor.blur()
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
          <b>
            {props.writing ? "Writing a summary…" : props.focused ? "[Summarize chat · Enter]" : "[Summarize chat]"}
          </b>
        </text>
      </Show>
      <box
        border
        borderStyle={chrome().borderStyle}
        borderColor={chrome().borderColor}
        title={chrome().title}
        titleColor={chrome().titleColor}
        backgroundColor={ctx.theme.background.raised.high}
        paddingX={1}
        flexGrow={1}
        minHeight={3}
        ref={(box: BoxRenderable) => {
          box.onMouseUp = () => editor.focus()
        }}
      >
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
          showCursor={chrome().showCursor}
          cursorStyle={CURSOR_STYLE}
          cursorColor={chrome().cursorColor}
          placeholder="Type here…"
          placeholderColor={muted(ctx)}
          onMouseUp={() => editor.focus()}
          flexGrow={1}
          minHeight={1}
          wrapMode="word"
          keyBindings={SUMMARY_KEY_BINDINGS}
          onSubmit={() => (editor.plainText ? draft.finish(editor.plainText) : props.summarize())}
        />
      </box>
      <text fg={chrome().hintColor}>{editorHint(draft, props.focused)}</text>
    </box>
  )
}
