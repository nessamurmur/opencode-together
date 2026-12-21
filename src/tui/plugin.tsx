import type { LocationRef } from "@opencode/client"
import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import type { ChatEvent, PresenceEvent, RoomKey, SummaryEvent } from "../rpc.ts"
import { Together } from "../rpc.ts"
import { createChat } from "./chat.tsx"
import { registerHost } from "./host.tsx"
import { invite } from "./invite.ts"
import { joinCommand } from "./join.ts"
import { registerPrompt } from "./prompt.tsx"
import { createRoster, Roster } from "./roster.tsx"
import { openSeat, rpcMessage, type Seat } from "./seat.ts"
import { createSummary } from "./summary.tsx"
import type { View } from "./view.ts"

export default Plugin.define({
  id: "together",
  setup(ctx) {
    void import("./bots.tsx").then(({ registerBots }) => registerBots(ctx))
    const rpc = ctx.client.rpc(Together)
    const [view, setView] = createSignal<View>({ status: "idle" })
    const [notInHostedRoom, setNotInHostedRoom] = createSignal(false)
    let seat: Seat | undefined
    let room: RoomKey | undefined

    const location = async (id: RoomKey): Promise<LocationRef | undefined> => {
      const known = ctx.data.session.get(id)?.location
      if (known) return known
      await ctx.data.session.sync(id)
      return ctx.data.session.get(id)?.location
    }

    const currentSeat = () => seat
    const { name, showRoom } = createRoster(ctx, view, currentSeat, notInHostedRoom)
    const chat = createChat(ctx, view, currentSeat, notInHostedRoom)
    const summary = createSummary({ ctx, view, seat: currentSeat, name, location, select: chat.select })

    const follow = async (id: RoomKey | undefined) => {
      if (id === room) return
      room = id
      summary.draft()?.finish()
      chat.reset()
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
      chat.trackUnread(next)
      setView(next)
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
          const offSummary = rpc.events.on("summary", (event) => summary.receive(event.data as unknown as SummaryEvent))
          return () => {
            offSummary()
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
            summary.resync()
          }),
        )
        // Panel-scoped shortcuts stop working while the session prompt has focus.
        ctx.keymap.layer(() => ({ commands: chat.shortcuts() }))
        const host = registerHost(ctx)
        createEffect(() => setNotInHostedRoom(host.notInHostedRoom()))
        onCleanup(() => setNotInHostedRoom(false))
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
              run: (input) => (input?.trim() ? void chat.send(input.trim()) : chat.open()),
            },
            {
              id: "together.message",
              title: "Message the room",
              group: "Room",
              palette: true,
              bind: "ctrl+alt+m",
              run: () => chat.open(true),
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
            joinCommand(ctx),
            {
              id: "together.summary",
              title: "Room summary",
              description: "Summarize the room chat, edit it, then send only your edit to the agent",
              group: "Room",
              palette: true,
              slash: { name: "summary" },
              run: () => void summary.sendSummary(),
            },
          ],
        }))
        return null
      },
    })

    ctx.ui.slot({
      append: "sidebar.content",
      render: (input) => <Roster ctx={ctx} view={view} sessionID={input.sessionID} notInHostedRoom={notInHostedRoom} />,
    })

    chat.register(summary)
    registerPrompt(ctx, view, chat.send)

    return async () => {
      summary.draft()?.finish()
      const last = seat
      seat = undefined
      room = undefined
      await last?.stop()
    }
  },
})
