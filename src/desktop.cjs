// The Desktop part: a pill above the composer with the room's headcount. It opens the roster and chat of the
// session you are looking at, on the server that session lives on, which can be another machine.
//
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

/** Adds messages we have not seen, oldest first, keeping the newest `MAX_MESSAGES`. */
function mergeMessages(current, incoming) {
  const seen = new Set(current.map((message) => message.id))
  const added = incoming.filter((message) => !seen.has(message.id) && seen.add(message.id))
  if (added.length === 0) return current
  return [...current, ...added].sort((a, b) => a.at - b.at).slice(-MAX_MESSAGES)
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

// ---- The view: roster and chat as plain DOM -----------------------------------------------------------------
// Everything a person typed goes in through textContent.

const el = (tag, style, text) => {
  const node = document.createElement(tag)
  if (style) Object.assign(node.style, style)
  if (text !== undefined) node.textContent = text
  return node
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
async function submitDraft(field, say) {
  const text = field.value.trim()
  if (text === "") return undefined
  field.value = ""
  try {
    await say(text)
    return undefined
  } catch (error) {
    if (field.value === "") field.value = text
    return error ?? new Error("Could not send")
  }
}

/** What to tell the person when a send fails. */
function problemText(error) {
  if (error?.type === "not_member") return "You were dropped from the room. Try again in a moment."
  if (error?.type === "invalid_text") return "Messages can have 1 to 2,000 characters."
  return "Could not send that message."
}

/**
 * @param {object} options
 * @param {ReturnType<typeof import("./room.cjs").createRoom>} options.room
 * @param {() => "dark" | "light"} options.mode
 * @param {(stop: () => void) => void} options.onGone Gets the function that stops the view listening; call it when the view goes away.
 * @returns {HTMLElement}
 */
function createView({ room, mode, onGone }) {
  const root = el("div", {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    width: "320px",
    maxHeight: "420px",
    padding: "8px",
    fontSize: "13px",
  })
  const status = el("div", { opacity: "0.7" })
  const roster = el("ul", {
    margin: "0",
    padding: "0",
    listStyle: "none",
    display: "flex",
    flexDirection: "column",
    gap: "4px",
  })
  const log = el("div", {
    overflowY: "auto",
    minHeight: "80px",
    maxHeight: "200px",
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  })
  const form = el("form", { display: "flex", gap: "4px" })
  const input = el("input", { flex: "1", minWidth: "0" })
  const send = el("button", undefined, "Send")
  const problem = el("div", { color: "var(--text-critical, #cf222e)" })
  input.placeholder = "Message the room"
  input.setAttribute("aria-label", "Message the room")
  send.type = "submit"
  form.append(input, send)
  root.append(status, roster, log, problem, form)

  // Colour is an extra cue: the icon, the initial and the name carry the meaning.
  const tint = (member) => member.colour[mode()]
  const who = (member) => {
    const row = el("span", { display: "inline-flex", alignItems: "center", gap: "6px" })
    const badge = el(
      "span",
      {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        boxSizing: "border-box",
        lineHeight: "1",
        width: "20px",
        height: "20px",
        borderRadius: "50%",
        border: `2px solid ${tint(member)}`,
        fontSize: "11px",
        fontWeight: "600",
      },
      member.initial,
    )
    row.append(el("span", undefined, member.icon), badge, el("span", undefined, member.name))
    return row
  }

  const draw = (state) => {
    status.textContent = statusText(state) ?? ""
    status.hidden = status.textContent === ""
    form.hidden = log.hidden = roster.hidden = state.status !== "joined"
    if (state.status !== "joined") return
    roster.replaceChildren(
      ...state.members.map((member) => {
        const item = el("li")
        item.append(who(member))
        return item
      }),
    )
    const stuck = log.scrollTop + log.clientHeight >= log.scrollHeight - 8
    log.replaceChildren(
      ...state.messages.map((message) => {
        const line = el("div")
        const time = el(
          "span",
          { opacity: "0.6", marginLeft: "6px", fontSize: "11px" },
          new Date(message.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        )
        const head = who(message.from)
        head.append(time)
        line.append(
          head,
          el("div", { whiteSpace: "pre-wrap", overflowWrap: "anywhere", paddingLeft: "2px" }, message.text),
        )
        return line
      }),
    )
    if (stuck) log.scrollTop = log.scrollHeight
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault()
    const error = await submitDraft(input, room.say)
    problem.textContent = error === undefined ? "" : problemText(error)
  })

  onGone(room.subscribe(draw))
  draw(room.state)
  return root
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
    const { ComposerPill, createKeyed } = require("@opencode/plugin/gui")
    const { createSignal, onCleanup } = require("solid-js")
    const [active, setActive] = createSignal(undefined)
    const [state, setState] = createSignal(undefined)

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
        room.subscribe(setState)
        setState(room.state)
        setActive({ key: session.key, room })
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

    ctx.add(ComposerPill, {
      id: "room",
      show: (input) => {
        const seat = active()
        const now = state()
        if (!seat || seat.key !== input.session.key || !now) return undefined
        const joined = now.status === "joined"
        return {
          label: joined ? `${now.members.length} in the room` : "Room…",
          icon: "speech-bubble",
          title: joined ? `In the room: ${now.members.map((member) => member.name).join(", ")}` : "Room: connecting",
        }
      },
      menu: (input) => {
        const seat = active()
        if (!seat || seat.key !== input.session.key) return undefined
        return createView({ room: seat.room, mode: () => ctx.appearance.mode(), onGone: onCleanup })
      },
    })
  },
}

exports.createRoom = createRoom
exports.retryUnavailable = retryUnavailable
exports.mergeMessages = mergeMessages
exports.submitDraft = submitDraft
exports.problemText = problemText
exports.MAX_MESSAGES = MAX_MESSAGES
