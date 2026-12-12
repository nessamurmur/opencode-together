import type { LocationRef } from "@opencode/client"
import { Plugin } from "@opencode/plugin/tui"
import type { BoxRenderable, InputRenderable, TextareaRenderable } from "@opentui/core"
import { type Accessor, createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import type { ChatEvent, PresenceEvent, RoomKey } from "../rpc.ts"
import { Together } from "../rpc.ts"
import { invite } from "./invite.ts"
import { openSeat, rpcMessage, type Seat } from "./seat.ts"
import { summarize } from "./summarize.ts"
import { chatLayout, pickName, rosterOrder, type View } from "./view.ts"

const PANEL = "together.chat"
const CONNECTING = "Connecting to the room…"
const NO_ROOM = "Open a session to join its room."

export default Plugin.define({
  id: "together",
  setup(ctx) {
    const rpc = ctx.client.rpc(Together)
    const [view, setView] = createSignal<View>({ status: "idle" })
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
      const previous = seat
      seat = undefined
      await previous?.stop()
      if (id === undefined || room !== id) return
      const where = await location(id)
      if (room !== id) return
      if (!where) return setView({ status: "failed", room: id, reason: "This session has no directory." })
      seat = openSeat({ rpc, room: id, location: where, name: name(), onView: setView })
    }

    const heard = (event: ChatEvent) => {
      seat?.apply({ type: "chat", event })
      const current = view()
      if (current.status !== "joined" || current.room !== event.room) return
      if (event.message.from.memberID === current.me) return
      const panel = ctx.ui.panel.current()
      if (panel?.name === PANEL && panel.sessionID === current.room) return
      ctx.ui.toast.show({
        title: `${event.message.from.icon} ${event.message.from.name}`,
        message: event.message.text,
      })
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
      await ctx.ui.dialog.alert({
        title: "Room",
        message:
          current.status === "joined"
            ? rosterOrder(current)
                .map((member) => `${member.icon} ${member.initial} ${member.name}`)
                .join("\n")
            : current.status === "connecting"
              ? CONNECTING
              : current.status === "failed"
                ? current.reason
                : NO_ROOM,
      })
    }

    const sendChat = async (text: string) => {
      if (!text) {
        if (ctx.ui.panel.current()?.name === PANEL) return ctx.ui.panel.close()
        if (!ctx.ui.panel.open(PANEL)) return ctx.ui.toast.show({ message: NO_ROOM, variant: "warning" })
        // An open panel holds the keyboard, but the next thing people do is type `/chat <message>` in the prompt.
        setTimeout(() => ctx.keymap.dispatch("pane.focus.left"))
        return
      }
      if (!seat) {
        ctx.ui.toast.show({ message: NO_ROOM, variant: "warning" })
        return
      }
      await seat.say(text).catch((error: unknown) => {
        ctx.ui.toast.show({ message: rpcMessage(error), variant: "error" })
      })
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

    const editSummary = (draft: string) =>
      new Promise<string | undefined>((done) => {
        let field: TextareaRenderable | undefined
        let settled = false
        const finish = (text: string | undefined) => {
          if (settled) return
          settled = true
          done(text)
        }
        ctx.ui.dialog.show(
          () => (
            <SummaryEditor
              ctx={ctx}
              draft={draft}
              field={(value) => (field = value)}
              submit={() => {
                finish(field?.plainText ?? "")
                ctx.ui.dialog.clear()
              }}
            />
          ),
          () => finish(undefined),
        )
        ctx.ui.dialog.set({ size: "large" })
      })

    const sendSummary = async () => {
      const current = view()
      const route = ctx.ui.router.current()
      if (current.status !== "joined" || route.type !== "session" || route.sessionID !== current.room)
        return ctx.ui.toast.show({ message: NO_ROOM, variant: "warning" })
      if (!current.messages.length) return ctx.ui.toast.show({ message: "No room chat to summarize yet." })
      try {
        const where = await location(current.room)
        if (!where) return ctx.ui.toast.show({ message: NO_ROOM, variant: "warning" })
        const picked = ctx.ui.model.current()
        ctx.ui.toast.show({ message: "Writing a summary of the room chat…" })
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
          edit: editSummary,
        })
        if (outcome.kind === "failed")
          ctx.ui.toast.show({
            message: `Couldn't write a summary, so nothing was sent. ${outcome.reason}`,
            variant: "error",
          })
      } catch (error) {
        ctx.ui.toast.show({ message: rpcMessage(error), variant: "error" })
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
              run: (input) => void sendChat(input?.trim() ?? ""),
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
      append: "session.panel",
      render: (input) => (
        <Show when={input.name === PANEL}>
          <Chat
            ctx={ctx}
            view={view}
            sessionID={input.sessionID}
            fullscreen={input.presentation === "fullscreen"}
            focused={input.focused}
            send={sendChat}
          />
        </Show>
      ),
    })

    return async () => {
      const last = seat
      seat = undefined
      room = undefined
      await last?.stop()
    }
  },
})

function Roster(props: {
  ctx: Plugin.Context
  view: Accessor<View>
  sessionID: string
  /** Set in the chat panel: the rows the roster may take, heading included. It scrolls past that. */
  rows?: number
}) {
  const theme = props.ctx.theme
  const mine = createMemo(() => {
    const current = props.view()
    return current.status !== "idle" && current.room === props.sessionID ? current : undefined
  })
  const members = createMemo(() => {
    const current = mine()
    return current ? rosterOrder(current) : []
  })
  const me = createMemo(() => {
    const current = mine()
    return current?.status === "joined" ? current.me : undefined
  })
  const reason = createMemo(() => {
    const current = mine()
    return current?.status === "failed" ? current.reason : undefined
  })

  const people = () => (
    <For each={members()}>
      {(member) => (
        <text fg={theme.text.base}>
          <span style={{ fg: theme.text.muted }}>{member.icon} </span>
          <span style={{ fg: member.colour[props.ctx.themeMode] }}>
            {member.initial} {member.name}
          </span>
          <Show when={member.memberID === me()}>
            <span style={{ fg: theme.text.muted }}> (you)</span>
          </Show>
        </text>
      )}
    </For>
  )

  return (
    <Show when={mine()}>
      {/* Never shrinks, so a long chat history cannot squeeze it down to its heading. In the chat panel, `rows` caps it. */}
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
        <Show when={props.rows !== undefined} fallback={people()}>
          <scrollbox height={Math.min(members().length, (props.rows ?? 0) - 1)}>{people()}</scrollbox>
        </Show>
      </box>
    </Show>
  )
}

function Chat(props: {
  ctx: Plugin.Context
  view: Accessor<View>
  sessionID: string
  fullscreen: boolean
  focused: boolean
  send: (text: string) => Promise<void>
}) {
  const theme = props.ctx.theme
  let field: InputRenderable
  const [rows, setRows] = createSignal(0)
  const messages = createMemo(() => {
    const current = props.view()
    return current.status === "joined" && current.room === props.sessionID ? current.messages : []
  })
  const people = createMemo(() => {
    const current = props.view()
    return current.status === "joined" && current.room === props.sessionID ? current.members.length : 0
  })
  // Explicit row counts, because the flexible height of the message list came out a row too tall in short panels.
  const layout = createMemo(() => chatLayout(rows(), people()))

  return (
    <box
      ref={(value: BoxRenderable) => {
        // Until the first layout the panel has no height. It starts one row under the terminal's top row.
        setRows(value.ctx.height - 1)
        value.onSizeChange = () => setRows(value.height)
      }}
      flexGrow={1}
      minHeight={0}
      padding={1}
      gap={1}
    >
      {/* The panel takes the sidebar's place, so the roster comes along. */}
      <Roster ctx={props.ctx} view={props.view} sessionID={props.sessionID} rows={layout().roster} />
      <scrollbox height={layout().messages} stickyScroll stickyStart="bottom" scrollbarOptions={{ visible: false }}>
        <For each={messages()}>
          {(message) => (
            <text fg={theme.text.base} wrapMode="word">
              <span style={{ fg: theme.text.muted }}>{message.from.icon} </span>
              <span style={{ fg: message.from.colour[props.ctx.themeMode] }}>{message.from.name}</span>
              {`: ${message.text}`}
            </text>
          )}
        </For>
      </scrollbox>
      {/* A narrow terminal shows the panel full screen and hides the prompt, so the panel takes the message itself. */}
      <Show when={props.fullscreen} fallback={<text fg={theme.text.muted}>{"Send with /chat <message>"}</text>}>
        <input
          ref={(value: InputRenderable) => (field = value)}
          focused={props.focused}
          placeholder="Message the room, then Enter. Close with ctrl+p, Room chat."
          onSubmit={(value) => {
            const text = value.trim()
            if (!text) return
            field.value = ""
            void props.send(text)
          }}
        />
      </Show>
    </box>
  )
}

function SummaryEditor(props: {
  ctx: Plugin.Context
  draft: string
  field: (value: TextareaRenderable) => void
  submit: () => void
}) {
  const theme = props.ctx.theme
  return (
    <box gap={1} paddingLeft={2} paddingRight={2} paddingBottom={1}>
      <text fg={theme.text.base}>
        <b>Room summary</b>
      </text>
      <text fg={theme.text.muted}>Only this text goes to the agent. Enter sends it, Esc sends nothing.</text>
      <textarea
        ref={(value: TextareaRenderable) => {
          props.field(value)
          setTimeout(() => value.focus(), 1)
        }}
        initialValue={props.draft}
        height={12}
        wrapMode="word"
        keyBindings={[
          { name: "return", action: "submit" },
          { name: "return", shift: true, action: "newline" },
        ]}
        onSubmit={props.submit}
      />
    </box>
  )
}
