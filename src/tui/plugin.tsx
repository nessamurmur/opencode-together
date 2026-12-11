import type { LocationRef } from "@opencode/client"
import { Plugin } from "@opencode/plugin/tui"
import { type Accessor, createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import type { ChatEvent, PresenceEvent, RoomKey } from "../rpc.ts"
import { Together } from "../rpc.ts"
import { openSeat, rpcMessage, type Seat } from "./seat.ts"
import { pickName, rosterOrder, type View } from "./view.ts"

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
        ctx.ui.panel.open(PANEL)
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

    ctx.ui.slot({
      append: "app",
      render: () => {
        const open = createMemo(() => {
          const route = ctx.ui.router.current()
          return route.type === "session" ? route.sessionID : undefined
        })
        createEffect(on(open, (id) => void follow(id)))
        // A reconnected stream missed whatever happened while it was down.
        onCleanup(ctx.data.on("server.connected", () => void seat?.resync()))
        onCleanup(
          rpc.events.on("presence", (event) =>
            seat?.apply({ type: "presence", event: event.data as unknown as PresenceEvent }),
          ),
        )
        onCleanup(rpc.events.on("chat", (event) => heard(event.data as unknown as ChatEvent)))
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
          <Chat ctx={ctx} view={view} sessionID={input.sessionID} />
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
  const me = createMemo(() => {
    const current = mine()
    return current?.status === "joined" ? current.me : undefined
  })
  const reason = createMemo(() => {
    const current = mine()
    return current?.status === "failed" ? current.reason : undefined
  })

  return (
    <Show when={mine()}>
      <box>
        <text fg={theme.text.base}>
          <b>Room</b>
        </text>
        <Show when={mine()?.status === "connecting"}>
          <text fg={theme.text.muted}>{CONNECTING}</text>
        </Show>
        <Show when={reason()}>
          <text fg={theme.text.muted}>{reason()}</text>
        </Show>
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
      </box>
    </Show>
  )
}

function Chat(props: { ctx: Plugin.Context; view: Accessor<View>; sessionID: string }) {
  const theme = props.ctx.theme
  const messages = createMemo(() => {
    const current = props.view()
    return current.status === "joined" && current.room === props.sessionID ? current.messages : []
  })

  return (
    <box flexGrow={1} minHeight={0} padding={1} gap={1}>
      {/* The panel takes the sidebar's place, so the roster comes along. */}
      <Roster ctx={props.ctx} view={props.view} sessionID={props.sessionID} />
      <scrollbox flexGrow={1} stickyScroll stickyStart="bottom" scrollbarOptions={{ visible: false }}>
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
      <text fg={theme.text.muted}>{"Send with /chat <message>"}</text>
    </box>
  )
}
