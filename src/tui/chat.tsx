import type { Plugin } from "@opencode/plugin/tui"
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { type Accessor, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { reportByline } from "../bots/reports.ts"
import { reportTitle } from "../chat.ts"
import { labels, ROOM_LABEL } from "./aim.ts"
import { Diff } from "./diff.tsx"
import { Plan } from "./plan.tsx"
import { rpcMessage, type Seat } from "./seat.ts"
import { accent, CONNECTING, muted, NO_ROOM, NOT_IN_HOSTED_ROOM, PANEL, plain, press } from "./shared.ts"
import { type createSummary, type Draft, Summary } from "./summary.tsx"
import { type RoomTab, type TabShortcut, Tabs, tabs } from "./tabs.tsx"
import { chatLayout, roster, senderLabels, terminalLayout, unread, type View } from "./view.ts"

// tmux can leave cells from the previous frame inside joined emoji. Separate the pictographs for display only.
const body = (text: string) => (process.env.TMUX ? text.replace(/\u200d(?=\p{Extended_Pictographic})/gu, " ") : text)
const atBottom = (log: ScrollBoxRenderable) => log.scrollTop + log.viewport.height >= log.scrollHeight
const drafts = new Map<string, string>()

export const roomSeats = new WeakMap<Plugin.Context, Accessor<Pick<Seat, "snapshot"> | undefined>>()

export function createChat(
  ctx: Plugin.Context,
  view: Accessor<View>,
  currentSeat: Accessor<Seat | undefined>,
  notInHostedRoom?: Accessor<boolean>,
) {
  roomSeats.set(ctx, currentSeat)
  const [tab, select] = createSignal<RoomTab>("Chat")
  const [shortcuts, setShortcuts] = createSignal<TabShortcut[]>()
  const [count, setCount] = createSignal(0)
  const [first, setFirst] = createSignal<string>()
  let log: ScrollBoxRenderable | undefined
  let field: TextareaRenderable | undefined

  const reset = () => {
    select("Chat")
    setCount(0)
    setFirst(undefined)
  }

  const trackUnread = (next: View) => {
    const last = view()
    if (last.status === "joined" && next.status === "joined" && next.messages !== last.messages) {
      const seen = new Set(last.messages.map((m) => m.id))
      for (const m of next.messages) {
        if (seen.has(m.id)) continue
        const n = unread(count(), m.from.memberID === next.me, tab() === "Chat" && !!log && atBottom(log))
        if (n && !count()) setFirst(m.id)
        setCount(n)
      }
    }
  }

  const openChat = (compose = false) => {
    if (!compose && ctx.ui.panel.current()?.name === PANEL) return ctx.ui.panel.close()
    select("Chat")
    if (!ctx.ui.panel.open(PANEL)) return ctx.ui.toast.show({ message: NO_ROOM, variant: "warning" })
    // The host focuses its pane on mount. Restore the prompt unless the caller asked to type here.
    setTimeout(() => (compose ? field?.focus() : ctx.keymap.dispatch("pane.focus.left")))
  }

  const sendChat = async (text: string) => {
    const seat = currentSeat()
    if (!seat) {
      ctx.ui.toast.show({ message: NO_ROOM, variant: "warning" })
      return false
    }
    try {
      await seat.say(text)
      return true
    } catch (error) {
      ctx.ui.toast.show({ message: rpcMessage(error), variant: "error" })
      return false
    }
  }

  const register = ({ draft, writing, sendSummary }: ReturnType<typeof createSummary>) => {
    ctx.ui.slot({
      append: "session.composer.top",
      render: (input) => {
        const status = () => {
          const v = view()
          if (v.status === "joined" && v.room === input.sessionID && count())
            return `room ${v.members.length} · ${count()} new`
        }
        return (
          <Show when={status()}>
            <text
              fg={accent(ctx)}
              ref={press(() => {
                select("Chat")
                if (log) log.scrollTo(Infinity)
                else openChat()
              })}
            >
              <b>{status()}</b>
            </text>
          </Show>
        )
      },
    })

    ctx.ui.slot({
      append: "session.panel",
      render: (input) => (
        <Show when={input.name === PANEL}>
          <Chat
            ctx={ctx}
            tab={tab}
            select={(name) => {
              select(name)
              input.focus()
            }}
            draft={draft()}
            writing={writing()}
            summarize={sendSummary}
            view={view}
            sessionID={input.sessionID}
            notInHostedRoom={notInHostedRoom}
            fullscreen={input.presentation === "fullscreen"}
            focused={input.focused}
            width={input.width}
            close={input.close}
            takeover={input.toggleFullscreen}
            first={first()}
            read={() => setCount(0)}
            mount={(box, input, commands) => {
              log = box
              field = input
              setShortcuts(commands)
              if (!box && !count()) setFirst(undefined)
            }}
            send={sendChat}
          />
        </Show>
      ),
    })
  }

  return { select, shortcuts, reset, trackUnread, open: openChat, send: sendChat, register }
}

export function Chat(props: {
  tab: Accessor<RoomTab>
  select: (tab: RoomTab) => void
  draft?: Draft
  writing: boolean
  summarize: () => void
  ctx: Plugin.Context
  view: Accessor<View>
  sessionID: string
  notInHostedRoom?: Accessor<boolean>
  fullscreen: boolean
  focused: boolean
  width: number
  close: () => void
  takeover: () => void
  first?: string
  read: () => void
  mount: (log?: ScrollBoxRenderable, field?: TextareaRenderable, shortcuts?: TabShortcut[]) => void
  send: (text: string) => Promise<boolean>
}) {
  const { ctx, sessionID, tab } = props
  const theme = ctx.theme
  const tint = () => (plain ? theme.background.base : theme.background.raised.high)
  const [expanded, expand] = createSignal(false)
  const dimensions = useTerminalDimensions()
  const rows = () => dimensions().height - 1
  const key = `draft.${sessionID}`
  const [stored, save] = ctx.storage.store(key, { initial: { text: "" } })
  const draft = drafts.get(key) ?? stored.text
  const lengthOf = (text: string) => [...text.replace(/(?![\n\t])\p{Cc}/gu, "").trim()].length
  const [length, setLength] = createSignal(lengthOf(draft))
  const room = createMemo(() => {
    const v = props.view()
    return v.status === "joined" && v.room === sessionID ? v : undefined
  })
  const reason = () => {
    const v = props.view()
    return v.status === "failed" && v.room === sessionID ? v.reason : CONNECTING
  }
  const members = createMemo(() => roster(room()?.members ?? [], room()?.me ?? "", expanded()))
  const label = createMemo(() => senderLabels(room()?.members ?? [], room()?.me ?? ""))
  const total = () => room()?.members.length ?? 0
  const rosterRows = () => chatLayout(rows(), members().people.length + Number(!!members().more)).roster - 1
  const rule = (label = "") => (
    <text fg={plain ? theme.text.base : theme.border.base}>
      {(label && `── ${label} `).padEnd(props.width - 2, "─")}
    </text>
  )
  let field: TextareaRenderable
  let summary: TextareaRenderable | undefined
  const mountSummary = (editor?: TextareaRenderable) => {
    summary = editor
  }
  let log: ScrollBoxRenderable
  const read = () => tab() === "Chat" && atBottom(log) && props.read()
  // Disk writes can finish out of order when a whole line arrives in one keystroke burst.
  let saved = Promise.resolve()
  const persist = (text: string, previous?: string) => {
    if (previous === undefined || previous === (drafts.get(key) ?? draft)) drafts.set(key, text)
    saved = saved
      .then(() =>
        save((d) => {
          if (previous === undefined || previous === d.text) d.text = text
        }),
      )
      .catch(() => {
        ctx.ui.toast.show({
          message: "Couldn't save your draft. It stays here until you close OpenCode.",
          variant: "error",
        })
      })
  }
  let sending = false
  const submit = async () => {
    const text = field.plainText
    if (sending || !length() || length() > 2000) return
    sending = true
    const sent = await props.send(text.trim())
    sending = false
    if (!sent) return
    if (!field.isDestroyed && field.plainText === text) field.clear()
    persist("", text)
  }
  const [splitWidth, setSplitWidth] = createSignal<number>()
  onMount(() => {
    // OpenCode lays the split out beside vertical tabs, which can resize independently of either pane.
    const split = ctx.renderer.root.findDescendantById("session-pane")?.parent
    if (!split) return
    const measure = () => setSplitWidth(split.width)
    ctx.renderer.on("frame", measure)
    onCleanup(() => ctx.renderer.off("frame", measure))
  })
  createEffect(() => {
    const width = splitWidth() ?? dimensions().width
    if (!props.fullscreen && props.width > terminalLayout(width, props.width).chat) {
      // A terminal resize updates the pane and screen in separate passes.
      const timer = setTimeout(() => props.takeover(), 50)
      onCleanup(() => clearTimeout(timer))
    }
  })
  createEffect(() => {
    if (tab() !== "Chat") return field.blur()
    if (props.focused) queueMicrotask(() => !field.isDestroyed && props.focused && tab() === "Chat" && field.focus())
  })
  createEffect(
    on(
      tab,
      (name) => {
        if (name === "Chat") log.afterLayout(read)
      },
      { defer: true },
    ),
  )
  const activate = (name: RoomTab) => {
    props.select(name)
    // Reselecting a tab focuses the pane without changing either focus effect's inputs.
    ctx.renderer.once("frame", () => {
      if (!props.focused || tab() !== name) return
      if (name === "Chat") field.focus()
      if (name === "Summary") summary?.focus()
    })
    ctx.renderer.requestRender()
  }
  const shortcuts = tabs.map((name, i) => ({ bind: `alt+${i + 1}`, run: () => activate(name) }))
  ctx.keymap.layer(() => ({
    enabled: props.focused,
    commands: [
      {
        bind: "escape",
        run: () => {
          if (tab() === "Summary") props.draft?.finish()
          if (props.fullscreen) props.close()
          else ctx.keymap.dispatch("pane.focus.left")
        },
      },
      { bind: "pageup", enabled: tab() === "Chat", run: () => log.scrollBy(-1, "viewport") },
      { bind: "pagedown", enabled: tab() === "Chat", run: () => log.scrollBy(1, "viewport") },
      {
        bind: "ctrl+r",
        enabled: tab() === "Summary" && !!props.draft?.retryOrRefresh,
        run: () => props.draft?.retryOrRefresh?.(),
      },
      { bind: "return", enabled: tab() === "Summary" && !props.draft, run: props.summarize },
    ],
  }))
  onCleanup(() => props.mount())

  const conversation = (
    <box visible={tab() === "Chat"} flexGrow={1} minHeight={0}>
      <scrollbox height={rosterRows()} flexShrink={0} scrollbarOptions={{ visible: false }}>
        <For each={members().people}>
          {(member) => (
            <text fg={theme.text.base} wrapMode="none" truncate>
              {label()(member)}
            </text>
          )}
        </For>
        <Show when={members().more}>
          <text fg={accent(ctx)} paddingLeft={4} ref={press(() => expand(true))} content={`+${members().more} more`} />
        </Show>
      </scrollbox>
      {rule()}
      <scrollbox
        ref={(box: ScrollBoxRenderable) => {
          log = box
          log.verticalScrollBar.on("change", read)
          log.afterLayout(() => {
            if (props.first) log.scrollChildIntoView("room-divider", { align: "start" })
            read()
          })
        }}
        flexGrow={1}
        flexBasis={0}
        minHeight={1}
        stickyScroll
        stickyStart="bottom"
        scrollbarOptions={{ visible: false }}
      >
        <Show when={!room()}>
          <text fg={muted(ctx)}>{reason()}</text>
        </Show>
        <Show when={total() === 1 && !room()?.messages.length}>
          <text fg={theme.text.base} marginTop={1} content="Only you are here. To bring someone in, run /invite." />
        </Show>
        <For each={room()?.messages}>
          {(m, i) => {
            const title = reportTitle(m)
            const time = new Date(m.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
            // Reserve the report ID, one letter of the name, the gap and both margins.
            const showTime = () => !title || props.width >= 24 + Bun.stringWidth(time)
            const mine = () => m.from.memberID === room()?.me
            const divider = () => m.id === props.first
            const header = () => {
              const prev = room()?.messages[i() - 1]
              return title || divider() || prev?.from.memberID !== m.from.memberID || m.at - prev.at > 120000
            }
            return (
              <>
                <Show when={divider()}>
                  <text id="room-divider" fg={accent(ctx)}>
                    <b>{"── New messages ".padEnd(props.width - 2, "─")}</b>
                  </text>
                </Show>
                <box
                  backgroundColor={mine() || title ? tint() : undefined}
                  marginTop={header() && i() > 0 && !divider() && rows() > 14 ? 1 : 0}
                >
                  <Show when={header()}>
                    <box flexDirection="row" gap={1}>
                      <text fg={theme.text.base} flexGrow={1} truncate={!title} wrapMode="none">
                        <b>{title ? reportByline(m.from) : label()(m.from, "message")}</b>
                      </text>
                      <text fg={muted(ctx)} flexShrink={0} visible={showTime()}>
                        {time}
                      </text>
                    </box>
                  </Show>
                  <Show when={title}>
                    <text fg={accent(ctx)} paddingLeft={2} wrapMode="word">
                      <b>{body(title ?? "")}</b>
                    </text>
                  </Show>
                  <text fg={theme.text.base} paddingLeft={2} wrapMode="word" content={body(m.text)} />
                </box>
              </>
            )
          }}
        </For>
      </scrollbox>
      {rule(ROOM_LABEL)}
      <box flexDirection="row" flexShrink={0} backgroundColor={props.focused ? tint() : undefined}>
        <text fg={accent(ctx)}>{"> "}</text>
        <textarea
          ref={(input: TextareaRenderable) => {
            field = input
            if (draft) queueMicrotask(() => !input.isDestroyed && input.gotoBufferEnd())
            props.mount(log, input, shortcuts)
          }}
          minHeight={1}
          maxHeight={rows() < 28 ? 1 : 6}
          flexGrow={1}
          flexBasis={0}
          wrapMode="word"
          placeholder={ROOM_LABEL}
          placeholderColor={accent(ctx)}
          textColor={theme.text.base}
          focusedTextColor={theme.text.base}
          initialValue={draft}
          onMouseUp={() => field.focus()}
          keyBindings={[
            { name: "return", action: "submit" },
            { name: "return", shift: true, action: "newline" },
          ]}
          onSubmit={() => void submit()}
          onContentChange={() => {
            const text = field.plainText
            setLength(lengthOf(text))
            persist(text)
          }}
        />
      </box>
      <Show when={length() >= 1800}>
        <text fg={accent(ctx)}>
          {length() > 2000 ? "Messages can have 1 to 2,000 characters." : `${2000 - length()} characters left`}
        </text>
      </Show>
      <Show when={rows() >= 22}>
        <text fg={muted(ctx)}>Only people in this room see this. The agent doesn't.</text>
        <text fg={props.focused ? accent(ctx) : muted(ctx)}>{labels(props.focused ? "room" : "elsewhere").room}</text>
      </Show>
    </box>
  )
  return (
    <box flexGrow={1} minHeight={0} paddingX={1} backgroundColor={plain ? theme.background.base : undefined}>
      <box flexDirection="row">
        <text flexGrow={1} fg={accent(ctx)}>
          <b>Room · {total() === 1 ? "Just you" : `${total()} in the room`}</b>
        </text>
        <Show when={props.fullscreen}>
          <text fg={accent(ctx)} ref={press(props.close)} content="[Back to session]" />
        </Show>
      </box>
      <Show when={props.notInHostedRoom?.()}>
        <text fg={accent(ctx)}>{NOT_IN_HOSTED_ROOM}</text>
      </Show>
      <Tabs ctx={ctx} tab={tab} activate={activate} width={props.width} rows={rows} />
      <Show when={props.fullscreen && rows() >= 18}>
        <text fg={muted(ctx)} marginBottom={1} content="The window is narrow, so Room opens on its own screen." />
      </Show>
      <Show when={rows() >= 16}>{rule()}</Show>
      {conversation}
      <Show when={tab() !== "Chat"}>
        <Show
          when={tab() === "Summary"}
          fallback={
            <Show when={tab() === "Plan"} fallback={<Diff ctx={ctx} sessionID={sessionID} focused={props.focused} />}>
              <Plan ctx={ctx} sessionID={sessionID} focused={props.focused} />
            </Show>
          }
        >
          <Summary
            ctx={ctx}
            draft={props.draft}
            writing={props.writing}
            summarize={props.summarize}
            focused={props.focused}
            mount={mountSummary}
          />
        </Show>
      </Show>
    </box>
  )
}
