export const roomSnapshots = new Map()

const MAX_MESSAGES = 500

/**
 * @typedef {{ memberID: string, name: string, initial: string, icon: string, colour: { dark: string, light: string } }} Member
 * @typedef {{ id: string, at: number, from: Member, text: string, reportTitle?: string }} ChatMessage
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
  const snapshot = async () => {
    if (!seat || stopped) throw new Error("Not in the room yet")
    return rpc.snapshot(credentials(), location)
  }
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
      roomSnapshots.set(room, snapshot)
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
      if (roomSnapshots.get(room) === snapshot) roomSnapshots.delete(room)
      clearInterval(timer)
      for (const off of unsubscribe.splice(0)) off()
      if (seat) await rpc.leave(credentials(), location).catch(() => {})
      seat = undefined
      listeners.clear()
    },
  }
}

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

export { createRoom, MAX_MESSAGES, mergeMessages, retryUnavailable, Together }
