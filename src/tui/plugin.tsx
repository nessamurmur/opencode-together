import type { LocationRef } from "@opencode/client"
import { Plugin } from "@opencode/plugin/tui"
import type { ScrollBoxRenderable, TextareaRenderable, TextRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { type Accessor, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import type { ChatEvent, PresenceEvent, RoomKey } from "../rpc.ts"
import { Together } from "../rpc.ts"
import { invite } from "./invite.ts"
import { openSeat, rpcMessage, type Seat } from "./seat.ts"
import { summarize } from "./summarize.ts"
import { chatLayout, pickName, roster, rosterOrder, senderLabels, terminalLayout, unread, type View } from "./view.ts"

const selected = { dark: "#79c0ff", light: "#0550ae" }
const tabs = ["Chat", "Summary", "Plan", "Diff"] as const
type RoomTab = (typeof tabs)[number]
type TabShortcut = { bind: string; run: () => void }
type Draft = { text: string; finish: (value?: string) => void }
const PANEL = "together.chat"
const CONNECTING = "Connecting to the room…"
const NO_ROOM = "Open a session to join its room."

export default Plugin.define({
  id: "together",
  setup(ctx) {
    const rpc = ctx.client.rpc(Together)
    const [view, setView] = createSignal<View>({ status: "idle" })
    const [tab, select] = createSignal<RoomTab>("Chat")
    const [shortcuts, setShortcuts] = createSignal<TabShortcut[]>()
    const [draft, setDraft] = createSignal<Draft>()
    const [writing, setWriting] = createSignal(false)
    const [count, setCount] = createSignal(0)
    const [first, setFirst] = createSignal<string>()
    let log: ScrollBoxRenderable | undefined
    let field: TextareaRenderable | undefined
    let seat: Seat | undefined
    let room: RoomKey | undefined
    // Remembered for later joins in this run only: a name is not worth a file.
    let chosen: string | undefined

    const name = () => pickName(process.env.OPENCODE_TOGETHER_NAME, chosen)

    const location = async (id: RoomKey): Promise<LocationRef | undefined> => {
      const known = ctx.data.session.get(id)?.location
      if (known) return known
      await ctx.data.session.sync(id)
      return ctx.data.session.get(id)?.location
    }

    const follow = async (id: RoomKey | undefined) => {
      if (id === room) return
      room = id
      draft()?.finish()
      select("Chat")
      setCount(0)
      setFirst(undefined)
      const previous = seat
      seat = undefined
      await previous?.stop()
      if (id === undefined || room !== id) return
      const where = await location(id)
      if (room !== id) return
      if (!where) return setView({ status: "failed", room: id, reason: "This session has no directory." })
      seat = openSeat({ rpc, room: id, location: where, name: name(), onView })
    }

    const heard = (event: ChatEvent) => seat?.apply({ type: "chat", event })
    const onView = (next: View) => {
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
      setView(next)
    }

    const showRoom = async (argument: string) => {
      if (/^name(\s|$)/.test(argument)) {
        const raw = argument.slice("name".length).trim()
        chosen = raw || undefined
        await seat?.rename(name())
        return
      }
      if (argument) {
        ctx.ui.toast.show({ message: "Try /room, or /room name <your name>", variant: "warning" })
        return
      }
      const current = view()
      const label = current.status === "joined" && senderLabels(current.members, current.me)
      await ctx.ui.dialog.alert({
        title: "Room",
        message: label
          ? rosterOrder(current)
              .map((member) => label(member))
              .join("\n")
          : current.status === "connecting"
            ? CONNECTING
            : current.status === "failed"
              ? current.reason
              : NO_ROOM,
      })
    }

    const openChat = (compose = false) => {
      if (!compose && ctx.ui.panel.current()?.name === PANEL) return ctx.ui.panel.close()
      select("Chat")
      if (!ctx.ui.panel.open(PANEL)) return ctx.ui.toast.show({ message: NO_ROOM, variant: "warning" })
      // The host focuses its pane on mount. Restore the prompt unless the caller asked to type here.
      setTimeout(() => (compose ? field?.focus() : ctx.keymap.dispatch("pane.focus.left")))
    }

    const sendChat = async (text: string) => {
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

    const sendInvite = async (insecure: boolean) => {
      const route = ctx.ui.router.current()
      try {
        const [info, pairing] = await Promise.all([ctx.client.server.info(), ctx.client.server.pair()])
        const made = invite({
          urls: info.urls,
          publicUrl: process.env.OPENCODE_TOGETHER_PUBLIC_URL,
          code: pairing.code,
          expiresInSeconds: pairing.expires_in,
          sessionID: route.type === "session" ? route.sessionID : undefined,
          insecure,
        })
        // The line wraps in the dialog, and a wrapped copy can paste as several commands.
        const copied = made.kind === "line" && ctx.renderer.copyToClipboardOSC52(made.line)
        const closed = ctx.ui.dialog.alert({
          title: "Invite a teammate",
          message: copied
            ? `${made.message}\n\nThe line is also on your clipboard, if your terminal allows that.`
            : made.message,
        })
        ctx.ui.dialog.set({ size: "xlarge" })
        await closed
      } catch (error) {
        ctx.ui.toast.show({ message: rpcMessage(error), variant: "error" })
      }
    }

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
        const owner = seat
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
          edit: (text) => (owner === seat ? editSummary(text) : Promise.resolve(undefined)),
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

    ctx.ui.slot({
      append: "app",
      render: () => {
        const open = createMemo(() => {
          const route = ctx.ui.router.current()
          return route.type === "session" ? route.sessionID : undefined
        })
        createEffect(on(open, (id) => void follow(id)))
        const listen = () => {
          const offPresence = rpc.events.on("presence", (event) =>
            seat?.apply({ type: "presence", event: event.data as unknown as PresenceEvent }),
          )
          const offChat = rpc.events.on("chat", (event) => heard(event.data as unknown as ChatEvent))
          return () => {
            offPresence()
            offChat()
          }
        }
        let unlisten = listen()
        onCleanup(() => unlisten())
        // RPC subscriptions can end with the stream that carried them, and a reconnected stream missed whatever
        // happened while it was down: subscribe again, then catch up.
        onCleanup(
          ctx.data.on("server.connected", () => {
            unlisten()
            unlisten = listen()
            void seat?.resync()
          }),
        )
        // Panel-scoped shortcuts stop working while the session prompt has focus.
        ctx.keymap.layer(() => ({ commands: shortcuts() }))
        ctx.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "together.room",
              title: "Show the room",
              description: "Who is in this room, and /room name <your name> to change what they see",
              group: "Room",
              palette: true,
              slash: { name: "room", arguments: true },
              // Chat and names are between people, so the input is handled here and never returned to the prompt.
              run: (input) => void showRoom(input?.trim() ?? ""),
            },
            {
              id: "together.chat",
              title: "Room chat",
              description: "Toggle the chat panel, or /chat <message> to send a message",
              group: "Room",
              palette: true,
              slash: { name: "chat", arguments: true },
              bind: "ctrl+alt+r",
              run: (input) => (input?.trim() ? void sendChat(input.trim()) : openChat()),
            },
            {
              id: "together.message",
              title: "Message the room",
              group: "Room",
              palette: true,
              bind: "ctrl+alt+m",
              run: () => openChat(true),
            },
            {
              id: "together.invite",
              title: "Invite a teammate",
              description: "One line a teammate pastes to join this room with no password",
              group: "Room",
              palette: true,
              slash: { name: "invite", arguments: true },
              run: (input) => void sendInvite(input?.trim() === "--insecure"),
            },
            {
              id: "together.summary",
              title: "Room summary",
              description: "Summarize the room chat, edit it, then send only your edit to the agent",
              group: "Room",
              palette: true,
              slash: { name: "summary" },
              run: () => void sendSummary(),
            },
          ],
        }))
        return null
      },
    })

    ctx.ui.slot({
      append: "sidebar.content",
      render: (input) => <Roster ctx={ctx} view={view} sessionID={input.sessionID} />,
    })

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

    return async () => {
      draft()?.finish()
      const last = seat
      seat = undefined
      room = undefined
      await last?.stop()
    }
  },
})

function Roster(props: { ctx: Plugin.Context; view: Accessor<View>; sessionID: string }) {
  const theme = props.ctx.theme
  const mine = createMemo(() => {
    const current = props.view()
    return current.status !== "idle" && current.room === props.sessionID ? current : undefined
  })
  const members = createMemo(() => {
    const current = mine()
    return current ? rosterOrder(current) : []
  })
  const label = createMemo(() => {
    const current = mine()
    return current?.status === "joined" ? senderLabels(current.members, current.me) : undefined
  })
  const reason = createMemo(() => {
    const current = mine()
    return current?.status === "failed" ? current.reason : undefined
  })

  const people = () => (
    <For each={members()}>
      {(member) => <text fg={plain ? theme.text.base : member.colour[props.ctx.themeMode]}>{label()?.(member)}</text>}
    </For>
  )

  return (
    <Show when={mine()}>
      <box flexShrink={0}>
        <text fg={theme.text.base}>
          <b>Room</b>
        </text>
        <Show when={mine()?.status === "connecting"}>
          <text fg={theme.text.muted}>{CONNECTING}</text>
        </Show>
        <Show when={reason()}>
          <text fg={theme.text.muted}>{reason()}</text>
        </Show>
        {people()}
      </box>
    </Show>
  )
}

const press = (action: () => void) => (text: TextRenderable) => {
  text.onMouseUp = action
}
const plain = !!process.env.NO_COLOR
const accent = (ctx: Plugin.Context) => (plain ? ctx.theme.text.base : ctx.theme.text.action.primary.base)
// tmux can leave cells from the previous frame inside joined emoji. Separate the pictographs for display only.
const body = (text: string) => (process.env.TMUX ? text.replace(/\u200d(?=\p{Extended_Pictographic})/gu, " ") : text)
const atBottom = (log: ScrollBoxRenderable) => log.scrollTop + log.viewport.height >= log.scrollHeight
const drafts = new Map<string, string>()

export function Chat(props: {
  tab: Accessor<RoomTab>
  select: (tab: RoomTab) => void
  draft?: Draft
  writing: boolean
  summarize: () => void
  ctx: Plugin.Context
  view: Accessor<View>
  sessionID: string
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
  const muted = () => (plain || ctx.themeMode === "light" ? theme.text.base : theme.text.muted)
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
  const rule = () => <text fg={plain ? theme.text.base : theme.border.base}>{"─".padEnd(props.width - 2, "─")}</text>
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
          <text fg={muted()}>{reason()}</text>
        </Show>
        <Show when={total() === 1 && !room()?.messages.length}>
          <text fg={theme.text.base} marginTop={1} content="Only you are here. To bring someone in, run /invite." />
        </Show>
        <For each={room()?.messages}>
          {(m, i) => {
            const mine = () => m.from.memberID === room()?.me
            const divider = () => m.id === props.first
            const header = () => {
              const prev = room()?.messages[i() - 1]
              return divider() || prev?.from.memberID !== m.from.memberID || m.at - prev.at > 120000
            }
            return (
              <>
                <Show when={divider()}>
                  <text id="room-divider" fg={accent(ctx)}>
                    <b>{"── New messages ".padEnd(props.width - 2, "─")}</b>
                  </text>
                </Show>
                <box
                  backgroundColor={mine() ? tint() : undefined}
                  marginTop={header() && i() > 0 && !divider() && rows() > 14 ? 1 : 0}
                >
                  <Show when={header()}>
                    <box flexDirection="row" gap={1}>
                      <text fg={theme.text.base} flexGrow={1} truncate wrapMode="none">
                        <b>{label()(m.from, "message")}</b>
                      </text>
                      <text fg={muted()} flexShrink={0}>
                        {new Date(m.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                      </text>
                    </box>
                  </Show>
                  <text fg={theme.text.base} paddingLeft={2} wrapMode="word" content={body(m.text)} />
                </box>
              </>
            )
          }}
        </For>
      </scrollbox>
      {rule()}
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
          placeholder="Message the room"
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
        <text fg={muted()}>Only people in this room see this. The agent doesn't.</text>
        <text fg={muted()}>Enter sends · Shift+Enter new line · Esc back to prompt</text>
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
          <text fg={muted()} content="Alt+1–4" />
        </Show>
      </box>
      <Show when={props.fullscreen && rows() >= 18}>
        <text fg={muted()} marginBottom={1} content="The window is narrow, so Room opens on its own screen." />
      </Show>
      <Show when={rows() >= 16}>{rule()}</Show>
      {conversation}
      <Show when={tab() !== "Chat"}>
        <Show
          when={tab() === "Summary"}
          fallback={
            <box paddingY={1}>
              <text fg={theme.text.base}>
                <b>{tab() === "Plan" ? "No plan to show" : "No changes to show"}</b>
              </text>
              <text fg={muted()}>
                {tab() === "Plan"
                  ? "Session tasks aren't available here yet."
                  : "Session changes aren't available here yet."}
              </text>
            </box>
          }
        >
          <Show
            when={props.draft}
            keyed
            fallback={
              <box paddingY={1} gap={1}>
                <text fg={theme.text.base}>
                  Review the decisions and next step before sending anything to the agent.
                </text>
                <text fg={muted()}>A separate model reads the room chat to write a draft.</text>
                <text fg={accent(ctx)} ref={press(props.summarize)}>
                  <b>{props.writing ? "Writing a summary…" : "[Summarize chat · Enter]"}</b>
                </text>
              </box>
            }
          >
            {(draft: Draft) => <SummaryEditor ctx={ctx} draft={draft} focused={props.focused} mount={mountSummary} />}
          </Show>
        </Show>
      </Show>
    </box>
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
