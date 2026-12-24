// Run `bun run build:desktop` with Bun 1.4.4 to rebuild src/desktop.cjs.
import { el } from "./dom.js"
import { problemText, submitDraft } from "./draft.js"
import { withHost } from "./host.js"
import { createView, desktopLayout, roster } from "./panel.js"
import { createRoom, MAX_MESSAGES, mergeMessages, retryUnavailable } from "./room.js"
import { css } from "./style.js"
import { summaryRoom } from "./summary.js"

function unread(count, mine, visibleAtBottom) {
  return visibleAtBottom ? 0 : count + Number(!mine)
}

export default withHost({
  setup(ctx) {
    const { Command, Panel, Style, createKeyed, usePanel } = require("@opencode/plugin/gui")
    const { createEffect, createSignal, onCleanup } = require("solid-js")
    const [active, setActive] = createSignal(undefined)
    const { Schema } = require("effect")
    const [count, setCount] = createSignal(0)
    const [size, setSize] = createSignal(0)
    // A send can finish after the session or its panel unmounts.
    const drafts = ctx.storage.store("drafts", { schema: Schema.Record(Schema.String, Schema.String), initial: {} })
    const summaries = new WeakMap()
    const divider = {}
    const key = "together:room"
    ctx.add(Style, css)
    require("./bots.js").registerBots(ctx)
    const back = () => {
      if (ctx.layout.narrow()) document.querySelector('[data-slot="session-mobile-view-tabs"] [role="tab"]')?.click()
      else ctx.layout.hide(key, current())
      ctx.screen.current()?.composer.focus()
    }

    // One room at a time: the session on screen. Routing to it again keeps the seat; routing elsewhere leaves it.
    const current = () => {
      const session = ctx.sessions.current()
      return session && !session.pending && session.location ? session : undefined
    }
    createKeyed(
      current,
      (session) => {
        const server = session.server
        const summary = summaryRoom(session, ctx.options.summaryModel, summaries)
        const room = createRoom({ rpc: summary.rpc, room: session.id, location: { location: session.location } })
        const seat = { room, session, summary, drafts, key: session.key }
        let history
        setCount(0)
        room.subscribe(({ messages, members, status }) => {
          setSize(members.length)
          if (status !== "joined" || history === messages) return
          if (history) {
            const seen = new Set(history.map((m) => m.id))
            for (const m of messages) {
              if (seen.has(m.id)) continue
              const next = unread(count(), m.from.memberID === room.me, seat.view?.reading())
              if (next === 1 && !count()) seat.first = m.id
              setCount(next)
            }
          }
          history = messages
        })
        setActive(seat)
        room.start()
        let connected = server.connected
        const watch = setInterval(() => {
          if (server.connected && !connected) void room.refresh()
          connected = server.connected
        }, 1_000)
        onCleanup(() => {
          clearInterval(watch)
          setActive(undefined)
          void summary.stop().then(room.stop)
        })
      },
      { equals: (a, b) => a.key === b.key },
    )

    const tab = {
      id: "room",
      title: "Room",
      pinned: true,
      closable: false,
      label() {
        const badge = el("span", "together-tab")
        badge.role = "img"
        createEffect(() => {
          const n = count()
          badge.classList.toggle("new", n > 0)
          badge.textContent = n ? `Room · ${n > 99 ? "99+" : n}` : "Room"
          badge.ariaLabel = n ? `Open room chat, ${n} new, ${size()} in the room` : "Room"
        })
        return el("span", "together-label", ctx.ui.Icon({ name: "pin", size: "small" }), badge)
      },
    }
    ctx.add(Panel, {
      id: tab.id,
      region: "side",
      width: 360,
      list: () => (current() ? [tab] : []),
      mobile: { title: "Room", kind: "tab", order: 20 },
      render() {
        const panel = usePanel()
        const root = el("aside", "together-room")
        root.ariaLabel = "Room chat"
        root.addEventListener("together-summary", (event) => active()?.summary.visit(event.target))
        createKeyed(active, (seat) => {
          const view = createView({ ctx, seat, root, panel, back, divider, setCount, createEffect, onCleanup })
          if (seat.summary.visible()) root.querySelector('[aria-keyshortcuts="Alt+2"]').click()
          createKeyed(panel.visible, () => {
            seat.view = view
            view.show()
            onCleanup(() => {
              if (seat.view === view) seat.view = undefined
            })
          })
        })
        return root
      },
    })
    for (const [id, title, bind] of [
      ["chat", "Room chat", "mod+alt+shift+r"],
      ["message", "Message the room", "mod+alt+m"],
    ]) {
      ctx.add(Command, {
        id,
        title,
        bind,
        section: "session",
        get enabled() {
          return !!active()
        },
        run() {
          if (id === "chat" && active()?.view) return back()
          const prompt = ctx.screen.current()?.composer
          const restore = prompt?.focused()
          ctx.layout.open(key, current())
          requestAnimationFrame(() => {
            if (id === "message") active()?.view?.compose()
            else if (restore) prompt.focus()
          })
        },
      })
    }
  },
})

export { bindSummary, decodeSummary, followSummary, transformSummary } from "../summary-ot.ts"
export {
  createRoom,
  desktopLayout,
  MAX_MESSAGES,
  mergeMessages,
  problemText,
  retryUnavailable,
  roster,
  submitDraft,
  unread,
}
