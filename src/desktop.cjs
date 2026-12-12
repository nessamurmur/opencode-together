// Desktop loads this file on its own, so it must stay one file: it may only require modules the app provides.
// Those are required inside `setup`, so tests can load the room logic below without the app.

// ---- The room: one person's seat in one room ----------------------------------------------------------------
// It joins, sends a heartbeat, keeps the roster and chat current from the room's events, and rejoins or re-reads
// the room after a lost connection. It knows nothing about OpenCode's UI, so tests drive it with a fake RPC client.

const MAX_MESSAGES = 500

/**
 * @typedef {{ memberID: string, name: string, initial: string, icon: string, colour: { dark: string, light: string } }} Member
 * @typedef {{ id: string, at: number, from: Member, text: string }} ChatMessage
 * @typedef {{ status: "connecting" | "joined" | "offline", unavailable: boolean, members: readonly Member[], messages: readonly ChatMessage[] }} RoomState
 */

const typeOf = (error) => (typeof error === "object" && error !== null ? error.type : undefined)

/** The first call to a freshly loaded plugin can fail for a moment with `rpc.unavailable`. */
async function retryUnavailable(
  call,
  { attempts = 20, delayMs = 250, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) } = {},
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call()
    } catch (error) {
      if (attempt >= attempts || typeOf(error) !== "rpc.unavailable") throw error
      await sleep(delayMs)
    }
  }
}

/**
 * Adds messages we have not seen, oldest first, keeping the newest `MAX_MESSAGES`. Messages sent in the same
 * millisecond go by id, which rises in send order. This matches the terminal UI's rule (time, then id), so every
 * client shows the same order whatever order the events arrive in.
 */
function mergeMessages(current, incoming) {
  const seen = new Set(current.map((message) => message.id))
  const added = incoming.filter((message) => !seen.has(message.id) && seen.add(message.id))
  if (added.length === 0) return current
  return [...current, ...added]
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(-MAX_MESSAGES)
}

/**
 * @param {object} options
 * @param {{ join, leave, beat, say, snapshot, events: { on(name: string, handler: (event: { data: any }) => void): () => void } }} options.rpc
 * @param {string} options.room The session's ID.
 * @param {object} options.location The session's own location, sent with every call.
 * @param {string} [options.name]
 * @param {number} [options.beatMs]
 * @param {(call: () => Promise<any>) => Promise<any>} [options.retry]
 */
function createRoom({ rpc, room, location, name, beatMs = 5_000, retry = retryUnavailable }) {
  /** @type {RoomState} */
  let state = { status: "connecting", unavailable: false, members: [], messages: [] }
  /** @type {{ memberID: string, secret: string } | undefined} */
  let seat
  let stopped = false
  let busy = false
  let timer
  const listeners = new Set()
  const unsubscribe = []

  const set = (next) => {
    state = { ...state, ...next }
    for (const listener of listeners) listener(state)
  }
  const credentials = () => ({ room, memberID: seat.memberID, secret: seat.secret })
  const take = (snapshot) =>
    set({ members: snapshot.members, messages: mergeMessages(state.messages, snapshot.messages) })

  async function join() {
    try {
      const joined = await retry(() => rpc.join(name === undefined ? { room } : { room, name }, location))
      if (stopped)
        return void rpc.leave({ room, memberID: joined.memberID, secret: joined.secret }, location).catch(() => {})
      seat = { memberID: joined.memberID, secret: joined.secret }
      take(joined)
      set({ status: "joined", unavailable: false })
    } catch (error) {
      if (!stopped) set({ status: seat ? "offline" : "connecting", unavailable: typeOf(error) === "rpc.unavailable" })
    }
  }

  /** The room's current roster and history, for after a lost connection. */
  async function refresh() {
    if (stopped || !seat) return
    try {
      take(await rpc.snapshot({ room }, location))
      set({ status: "joined" })
    } catch {
      set({ status: "offline" })
    }
  }

  async function tick() {
    if (busy || stopped) return
    busy = true
    try {
      if (!seat) return await join()
      try {
        await rpc.beat(credentials(), location)
        if (state.status !== "joined") await refresh()
      } catch (error) {
        if (typeOf(error) === "not_member") {
          seat = undefined
          await join()
        } else set({ status: "offline" })
      }
    } finally {
      busy = false
    }
  }

  return {
    get me() {
      return seat?.memberID
    },
    get state() {
      return state
    },
    /** Calls `listener` with each new state. Returns a function that stops it. */
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start() {
      const forThisRoom = (handler) => (event) => {
        if (event.data?.room === room) handler(event.data)
      }
      unsubscribe.push(
        rpc.events.on(
          "presence",
          forThisRoom((data) => set({ members: data.members })),
        ),
        rpc.events.on(
          "chat",
          forThisRoom((data) => set({ messages: mergeMessages(state.messages, [data.message]) })),
        ),
      )
      busy = true
      void join().finally(() => {
        busy = false
        if (!stopped) timer = setInterval(tick, beatMs)
      })
    },
    refresh,
    /** Rejects with the host's error, such as `not_member` or `invalid_text`. */
    async say(text) {
      if (!seat) throw new Error("Not in the room yet")
      const { message } = await rpc.say({ ...credentials(), text }, location)
      set({ messages: mergeMessages(state.messages, [message]) })
    },
    async stop() {
      stopped = true
      clearInterval(timer)
      for (const off of unsubscribe.splice(0)) off()
      if (seat) await rpc.leave(credentials(), location).catch(() => {})
      seat = undefined
      listeners.clear()
    },
  }
}

// Desktop loads one file and the terminal loader only imports ES modules. The same tests cover both.
function desktopLayout(width, preferred = 360) {
  const chat = width < 800 ? width : Math.max(320, Math.min(preferred, width - 480, 420))
  return { session: width - chat, chat, divider: 0 }
}

function roster(members, me, expanded = false) {
  const people = [...members].sort((a, b) => Number(b.memberID === me) - Number(a.memberID === me))
  return expanded ? { people, more: 0 } : { people: people.slice(0, 6), more: Math.max(0, people.length - 6) }
}

function unread(count, mine, visibleAtBottom) {
  return visibleAtBottom ? 0 : count + Number(!mine)
}

function draftText(raw) {
  return raw.replace(/(?![\n\t])\p{Cc}/gu, "").trim()
}

const waiting = {
  connecting: "Connecting to the room…",
  offline: "Can't reach the room. Trying again…",
  unavailable: "This server has no room yet. OpenCode Together needs to be installed on the host.",
}

/** The status line to show instead of the room, or undefined once we are in. */
function statusText(state) {
  if (state.status === "joined") return undefined
  return state.unavailable ? waiting.unavailable : waiting[state.status]
}

/**
 * Sends what is in the field and clears it at once, so text typed while the send is pending is a new draft.
 * A failed send puts the text back only if nothing new was typed. Resolves to the error, or undefined on success.
 * The host limits a message to 2,000 characters, counted as Unicode code points, so the field has no length limit.
 */
async function submitDraft(field, say, saved) {
  const raw = field.value
  const text = draftText(raw)
  if (text === "") return undefined
  field.value = ""
  try {
    await say(text)
    saved?.drafts.update((values) => {
      if (values[saved.key] === raw) delete values[saved.key]
    })
    return undefined
  } catch (error) {
    if (field.value === "") field.value = raw
    return error ?? new Error("Could not send")
  }
}

/** What to tell the person when a send fails. */
function problemText(error) {
  if (error?.type === "not_member") return "You were dropped from the room. Try again in a moment."
  if (error?.type === "invalid_text") return "Messages can have 1 to 2,000 characters."
  return "Could not send that message."
}

// ---- The plugin ---------------------------------------------------------------------------------------------

const any = { type: "object" }
// The host checks inputs against its own copy of the contract. These shapes only name the methods and events.
const Together = {
  id: "together",
  methods: {
    join: { input: any, output: any },
    leave: { input: any, output: any },
    beat: { input: any, output: any },
    say: { input: any, output: any },
    snapshot: { input: any, output: any },
  },
  events: { presence: { schema: any }, chat: { schema: any } },
}

exports.default = {
  setup(ctx) {
    const { Command, Panel, Style, createKeyed, usePanel } = require("@opencode/plugin/gui")
    const { createEffect, createSignal, onCleanup } = require("solid-js")
    const [active, setActive] = createSignal(undefined)
    const { Schema } = require("effect")
    const [count, setCount] = createSignal(0)
    const [size, setSize] = createSignal(0)
    // A send can finish after the session or its panel unmounts.
    const drafts = ctx.storage.store("drafts", { schema: Schema.Record(Schema.String, Schema.String), initial: {} })
    const divider = {}
    const key = "together:room"
    ctx.add(Style, css)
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
        const room = createRoom({ rpc: server.client.rpc(Together), room: session.id, location: session.location })
        const seat = { room, drafts, key: session.key }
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
          void room.stop()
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
        createKeyed(active, (seat) => {
          const view = createView({ ctx, seat, root, panel, back, divider, setCount, createEffect, onCleanup })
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
}

exports.desktopLayout = desktopLayout
exports.roster = roster
exports.unread = unread
exports.createRoom = createRoom
exports.retryUnavailable = retryUnavailable
exports.mergeMessages = mergeMessages
exports.submitDraft = submitDraft
exports.problemText = problemText
exports.MAX_MESSAGES = MAX_MESSAGES

const css = `
.together-room,.together-tab{--accent:#0550ae;--ink:white;--tint:#eef3fb;--edge:#767676}
[data-color-scheme=dark] :is(.together-room,.together-tab){--accent:#79c0ff;--ink:#0b1220;--tint:#2b3445;--edge:#8b929e}
.together-label{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.together-tab.new,.together-room .send:enabled{background:var(--accent);color:var(--ink);border-color:var(--accent)}
.together-tab.new{padding:2px 8px;border-radius:99px;font-weight:600}
[data-pane-row]:has(.together-room.solo) > [data-slot=session-chat-panel]{display:none}
[data-slot=session-review-content]:has(.together-room.solo){width:100%!important}
.together-room{
 display:flex;flex-direction:column;height:100%;min-height:0;font-size:13px;line-height:1.5;
 background:var(--v2-background-bg-layer-01,var(--background-base));color:var(--text-strong);--line:1px solid var(--border-weak-base);
 & :is(header,li,.who,.field,.hint,.divider){display:flex;align-items:center;gap:8px}
 & :is(time,small,footer p,.hint,.divider){font-size:12px;color:color-mix(in srgb,var(--text-base),var(--text-strong) 25%)}
 & button{min-height:24px;cursor:pointer;border-radius:4px}
 & button:enabled:hover{background:var(--surface-base-hover)}
 & :focus-visible{outline:2px solid var(--accent);outline-offset:2px}
 & .back,& .close{display:flex;align-items:center;gap:8px;justify-content:center}
 & .back{justify-content:start;padding:10px 16px;text-align:left}
 & .note{background:var(--tint);padding:8px 16px;font-size:12px}
 &:not(.single) :is(.back,.note),&.single .close{display:none}
 & header{padding:12px 16px 8px}
 & .views{display:flex;flex:none;gap:4px;border-bottom:var(--line);padding:0 12px}
 & .views button{flex:1;padding:6px 4px 8px;border-radius:4px 4px 0 0;border-bottom:2px solid transparent}
 & .views [aria-selected=true]{color:var(--accent);border-color:currentColor;font-weight:600}
 & .page:not([hidden]){display:flex;flex:1;min-height:0;flex-direction:column}
 & .page[hidden]{display:none}
 & .page ul{padding-top:12px}
 & .page .notice{padding:20px 16px;display:grid;gap:6px}
 & .close{width:24px;margin-left:auto;font-size:18px}
 & ul{padding:0 16px 12px;overflow:auto;max-height:min(216px,32%);border-bottom:var(--line)}
 & li{padding:2px 0}
 & .more{color:var(--accent);text-decoration:underline;text-underline-offset:2px}
 & .icon{width:20px;font-size:16px;text-align:center}
 & .identity-ring{display:grid;place-items:center;width:24px;height:24px;border-radius:50%;border:2px solid var(--person);font-size:12px;font-weight:600;flex:none}
 & .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
 & .log{flex:1;overflow:auto;min-height:0;padding:16px;outline-offset:-2px}
 & .empty{display:grid;place-content:center;justify-items:center;gap:12px;height:100%;text-align:center;color:var(--text-base)}
 & article{border-left:3px solid var(--person);padding:4px 8px 4px 12px;border-radius:0 4px 4px 0}
 & article+article{margin-top:12px}
 & article p{margin-top:4px;white-space:pre-wrap;overflow-wrap:anywhere}
 & .mine{background:var(--tint)}
 & .divider{color:var(--accent);margin:12px 0;font-weight:600}
 & .divider:before,& .divider:after{content:"";border-top:1px solid;flex:1}
 & footer{padding:16px;border-top:var(--line)}
 & .field{align-items:end;gap:12px}
 & textarea,& .send{padding:8px;border:1px solid var(--edge);border-radius:4px;background:var(--background-base)}
 & textarea{flex:1;min-width:0;resize:none;line-height:1.5;field-sizing:content;min-height:calc(2lh + 18px);max-height:calc(6lh + 18px)}
 & .send{padding-inline:12px}
 & .send:disabled{cursor:default;color:var(--text-base)}
 & .hint{flex-wrap:wrap;gap:4px}
 & time,& .hint b{margin-left:auto;white-space:nowrap}
 & footer p,& .hint:not(:empty){margin-top:8px}
}
`
function el(tag, cls = "", ...children) {
  const node = document.createElement(tag)
  node.className = cls
  node.append(...children)
  return node
}

function tabStrip(pages, onSelect) {
  const tabs = el("div", "views")
  tabs.role = "tablist"
  tabs.ariaLabel = "Room views"
  const buttons = Object.keys(pages).map((name, index) => {
    const button = el("button", "", name)
    button.role = "tab"
    button.title = `${name} · Alt+${index + 1}`
    button.setAttribute("aria-keyshortcuts", `Alt+${index + 1}`)
    button.id = `view-${crypto.randomUUID()}`
    const page = pages[name]
    page.role = "tabpanel"
    page.id = `${button.id}-page`
    page.tabIndex = 0
    button.setAttribute("aria-controls", page.id)
    page.setAttribute("aria-labelledby", button.id)
    button.onclick = () => select(index)
    button.onkeydown = (event) => {
      const last = buttons.length - 1
      const next = {
        ArrowLeft: index ? index - 1 : last,
        ArrowRight: index === last ? 0 : index + 1,
        Home: 0,
        End: last,
      }[event.key]
      if (next === undefined) return
      event.preventDefault()
      event.stopPropagation()
      select(next)
    }
    tabs.append(button)
    return button
  })
  function select(index, focus = true) {
    buttons.forEach((button, i) => {
      button.ariaSelected = String(i === index)
      button.tabIndex = i === index ? 0 : -1
      Object.values(pages)[i].hidden = i !== index
    })
    if (focus) buttons[index].focus()
    onSelect(index)
  }
  return { tabs, select }
}

function createView({ ctx, seat, root, panel, back, divider, setCount, createEffect, onCleanup }) {
  const { room, drafts, key } = seat
  const mobile = panel.placement() === "mobile"
  const icon = (name) => ctx.ui.Icon({ name })
  const empty = el(
    "div",
    "empty",
    icon("speech-bubble"),
    el("p", "", "Only you are here.", el("br"), "To bring someone in, run ", el("code", "", "/invite"), "."),
  )
  const exit = el("button", "back", icon("arrow-left"), "Back to session")
  exit.ariaLabel = "Back to session"
  const close = el("button", "close", icon("chevron-right"))
  close.title = close.ariaLabel = "Collapse room chat"
  close.onclick = exit.onclick = back
  const note = el("p", "note", "The window is narrow, so Room opens on its own screen.")
  const count = el("small")
  const list = el("ul")
  list.ariaLabel = "People in the room"
  const log = el("div", "log")
  log.role = "region"
  log.ariaLabel = "Room messages"
  log.tabIndex = 0
  const input = el("textarea")
  input.placeholder = input.ariaLabel = "Message the room"
  const send = el("button", "send", "Send")
  const error = el("div")
  error.role = "alert"
  const hint = el("div", "hint")
  const help = el("p", "", "Only people in this room see this. The agent doesn't.")
  input.ariaDescribedByElements = [hint, help]
  const footer = el("footer", "", error, el("div", "field", input, send), hint, help)
  const chat = el("div", "page", list, log, footer)
  const notice = (title, body) => el("div", "page", el("div", "notice", el("b", "", title), el("p", "", body)))
  const pages = {
    Chat: chat,
    Summary: notice("Room summary", "Run /summary in the terminal to review a draft and send it to the agent."),
    Plan: notice("No plan to show", "Session tasks aren't available here yet."),
    Diff: notice("No changes to show", "Session changes aren't available here yet."),
  }
  let expanded = false
  let pinned = true
  const show = () => {
    if (panel.visible() && !chat.hidden && pinned) {
      setCount(0)
      requestAnimationFrame(bottom)
    }
  }
  const { tabs, select } = tabStrip(pages, show)
  root.replaceChildren(exit, note, el("header", "", el("b", "", "Room"), count, close), tabs, ...Object.values(pages))
  const shortcut = (event) => {
    if (!panel.visible() || !event.altKey || event.shiftKey || event.ctrlKey || event.metaKey || event.isComposing)
      return
    const index = ["Digit1", "Digit2", "Digit3", "Digit4"].indexOf(event.code)
    if (index < 0) return
    event.preventDefault()
    event.stopPropagation()
    select(index)
  }
  window.addEventListener("keydown", shortcut, true)
  onCleanup(() => window.removeEventListener("keydown", shortcut, true))
  function sync() {
    const n = Array.from(draftText(input.value)).length
    send.disabled = !n || n > 2000 || room.state.status !== "joined"
    hint.replaceChildren()
    if (n) hint.append("Enter sends · Shift+Enter new line")
    if (n >= 1800)
      hint.append(el("b", "", n > 2000 ? problemText({ type: "invalid_text" }) : `${2000 - n} characters left`))
  }
  createEffect(() => {
    if (!drafts.value) return
    const text = drafts.value[key] ?? ""
    if (input.value !== text) {
      input.value = text
      sync()
      input.scrollTop = input.scrollHeight
    }
  })
  input.oninput = () => {
    sync()
    const text = input.value
    drafts.update((values) => {
      if (text) values[key] = text
      else delete values[key]
    })
  }
  send.onclick = async () => {
    const pending = submitDraft(input, room.say, seat)
    sync()
    input.focus()
    const problem = await pending
    error.textContent = problem ? problemText(problem) : ""
    if (problem) sync()
  }
  root.onkeydown = (event) => {
    if (event.isComposing) return
    if (event.key === "Escape") {
      event.stopPropagation()
      if (root.classList.contains("single")) back()
      else ctx.screen.current()?.composer.focus()
    }
    if (event.target === input && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      send.click()
    }
  }
  const bottom = () => {
    log.scrollTop = log.scrollHeight
  }
  log.onscroll = () => {
    if (!panel.visible() || chat.hidden) return
    pinned = log.scrollTop + log.clientHeight >= log.scrollHeight - 4
    if (pinned) setCount(0)
  }
  select(0, false)
  const observer = new ResizeObserver(() => {
    if (pinned) bottom()
  })
  observer.observe(log)
  onCleanup(() => observer.disconnect())

  function who(node, member, message = false) {
    const self = member.memberID === room.me
    const name = el(message ? "b" : "span", "name", self && message ? "You" : member.name)
    name.title = member.name
    node.style.setProperty("--person", member.colour[ctx.appearance.mode()])
    node.append(el("span", "icon", member.icon), el("span", "identity-ring", member.initial), name)
    if (!message && self) node.append(el("small", "", "(you)"))
    return node
  }
  function draw({ members, messages }) {
    const { people, more } = roster(members, room.me, expanded)
    const summary = members.length === 1 ? "Just you" : `${members.length} in the room`
    count.textContent = `· ${statusText(room.state) ?? summary}`
    list.replaceChildren(...people.map((member) => who(el("li"), member)))
    if (more) {
      const button = el("button", "more", `+${more} more`)
      button.title = button.ariaLabel = "Show everyone in the room"
      button.onclick = () => {
        expanded = true
        draw(room.state)
        list.tabIndex = 0
        list.focus()
        list.scrollTop = list.children[5].offsetHeight * 5
      }
      list.append(el("li", "", button))
    }
    const content = document.createDocumentFragment()
    if (!messages.length && members.length === 1) content.append(empty)
    let prev
    let group
    for (const m of messages) {
      const divider = m.id === seat.first
      if (divider) content.append(el("div", "divider", "New messages"))
      if (divider || prev?.from.memberID !== m.from.memberID || m.at - prev.at > 120000) {
        const head = who(el("div", "who"), m.from, true)
        head.append(el("time", "", new Date(m.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })))
        group = el("article", m.from.memberID === room.me ? "mine" : "", head)
        group.style.setProperty("--person", m.from.colour[ctx.appearance.mode()])
        content.append(group)
      }
      group.append(el("p", "", m.text))
      prev = m
    }
    log.replaceChildren(content)
    if (pinned) bottom()
    sync()
  }
  createEffect(() => draw(room.state))
  onCleanup(room.subscribe(draw))
  root.classList.toggle("single", mobile)
  createEffect(() => {
    if (!panel.visible() || mobile) return root.classList.remove("solo")
    const row = root.closest("[data-pane-row]")
    if (!row) return
    const stored = ctx.layout.side.width("room") ?? 360
    if (stored !== divider.applied) divider.preferred = stored
    const resize = () => {
      const width = row.clientWidth - parseFloat(getComputedStyle(row).columnGap)
      const { session, chat } = desktopLayout(width, divider.preferred)
      root.classList.toggle("solo", !session)
      root.classList.toggle("single", !session)
      if (!session) return
      divider.applied = chat
      if (stored !== chat) ctx.layout.side.resize("room", chat)
    }
    const sizes = new ResizeObserver(resize)
    sizes.observe(row)
    onCleanup(() => sizes.disconnect())
  })
  return {
    reading: () => !chat.hidden && pinned,
    show,
    compose() {
      select(0, false)
      input.focus()
    },
  }
}
