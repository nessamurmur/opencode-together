// Lifetime.tla, with a concrete clock instead of fresh and one X per commit.
// Start before Init so the setup events count too. A queue of continuations in
// the driver lets several instances of the spec's single request overlap.
export type Method = "catchUp" | "edit" | "send"
export type Stamp = { life: number; order: number }
type Event = Stamp & ({ kind: "presence"; members: string[] } | { kind: "summary"; text: string; seq?: number })

export class Lifetime {
  now = 0
  seats = new Map<string, number>()
  life = 0
  order = 0
  history: number[] = []
  events: Event[] = []
  editors = new Set<string>()
  text = ""
  sent = false
  draft = false
  saving = 0

  // ChangeSeats, Reset and Clear
  changeSeats(next: Map<string, number>, reload = false) {
    if (reload || (next.size === 0) !== (this.seats.size === 0)) {
      this.life++
      this.order = 0
      this.history = []
    }
    this.seats = next
  }

  // Join
  join(name: string) {
    this.changeSeats(new Map(this.seats).set(name, this.now))
  }

  // Leave
  leave(name: string) {
    const next = new Map(this.seats)
    next.delete(name)
    this.changeSeats(next)
  }

  // Heartbeat
  heartbeat(name: string) {
    if (!this.seats.has(name)) return "not_member"
    this.seats.set(name, this.now)
    return "ok"
  }

  // Expire, without a sweep notification
  expire(ms: number) {
    this.now += ms
    this.changeSeats(new Map([...this.seats].filter(([, seen]) => this.now - seen < 15_000)))
  }

  // Reload
  reload() {
    this.changeSeats(this.seats, true)
  }

  // ForgetIdle, only after the driver drains the queue of an empty room
  forgetIdle() {
    if (this.seats.size || this.saving) throw new Error("Room still active")
    this.changeSeats(this.seats, true)
  }

  // Emit and Stamp. Replies observe the event count.
  stamp(event = false) {
    if (event && this.seats.size) this.order++
    return { life: this.life, order: this.order }
  }

  // EmitPresence, followed by editor cleanup if needed
  emitPresence() {
    this.events.push({ kind: "presence", ...this.stamp(true), members: [...this.seats.keys()] })
    const before = this.editors.size
    for (const name of this.editors) if (!this.seats.has(name)) this.editors.delete(name)
    return before !== this.editors.size
  }

  // Emit for draft snapshots on open, cleanup and Send
  summary(seq?: number) {
    this.events.push({ kind: "summary", ...this.stamp(true), text: this.text, seq })
  }

  // JoinReply and ordinary snapshots
  snapshot() {
    return { ...this.stamp(), members: [...this.seats.keys()], text: this.draft ? this.text : undefined }
  }

  // DelaySave
  delaySave() {
    this.saving = this.life
  }

  // ReleaseSave. A stale write still commits.
  releaseSave() {
    this.text += "X"
    if (this.saving === this.life) {
      this.history.push(this.text.length)
      this.summary(this.text.length)
    }
    this.saving = 0
  }

  // Request and Authenticate happen together before queuing.
  request(name: string) {
    return this.seats.has(name)
  }

  // Dequeue, ReadRoster and EmitReply. LiveStatus extends the cached-draft
  // model with absent drafts and Send. Check membership after the load.
  reply(method: Method, name: string) {
    if (!this.seats.has(name) && (method !== "catchUp" || this.seats.size)) return "not_member"
    if (!this.draft) return "draft_sent"
    if (method === "catchUp") return this.history[0] === 1 && !this.sent ? "ops" : "snapshot"
    if (this.sent) return "draft_sent"
    if (method === "send") {
      if (!this.text) return "empty_draft"
      this.sent = true
      this.editors.clear()
      this.summary()
      return "sent"
    }
    this.delaySave()
    return "accepted"
  }

  // EditReply
  ack() {
    return { text: this.text, committedVersion: this.text.length, replayed: false }
  }
}
