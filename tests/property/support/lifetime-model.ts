// Lifetime.tla, with a concrete clock instead of fresh and one character per commit.
// Start before Init so the setup events count too. A queue of continuations in
// the driver lets several instances of the spec's single request overlap.
export type Method = "catchUp" | "edit" | "send"
export type Stamp = { life: number; order: number }
export type Op = { source: number; previousVersion: number; version: number; seq: number; writer: string }
export type Draft = { version: number; text: string; editors: string[]; sentBy?: string }
type Event = Stamp & ({ kind: "presence"; members: string[] } | { kind: "summary"; draft: Draft; op?: Op })

export class Lifetime {
  now = 0
  seats = new Map<string, number>()
  life = 0
  order = 0
  history: Op[] = []
  events: Event[] = []
  editors = new Set<string>()
  text = ""
  sent = false
  draft = false
  project = Symbol()
  implementation = this.project
  document: symbol | undefined = this.project
  saving?: { life: number; document: symbol; editors: string[] }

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
    if (this.document) this.document = this.implementation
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

  // Reload tears down the original project. LoadCopy leaves its room running.
  reload(fresh: boolean) {
    if (fresh) this.project = Symbol()
    this.implementation = this.project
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

  view(): Draft {
    const editors = [...this.seats.keys()].filter((name) => this.editors.has(name))
    return { version: this.text.length, text: this.text, editors, sentBy: this.sent ? "A" : undefined }
  }

  // Emit for ReleaseSave. Open, editor cleanup and Send also emit snapshots.
  summary(op?: Op) {
    this.events.push({ kind: "summary", ...this.stamp(true), draft: this.view(), op })
  }

  // JoinReply, plus the same read for ordinary snapshots and catch-up.
  snapshot() {
    return { ...this.stamp(), members: [...this.seats.keys()], draft: this.draft ? this.view() : undefined }
  }

  // LoadCopy changes the single process-wide implementation.
  loadCopy() {
    this.implementation = Symbol()
  }

  // DelaySave for a preceding edit, or the accepted branch of EmitReply.
  delaySave() {
    this.document = this.implementation
    this.saving = { life: this.life, document: this.document, editors: this.view().editors }
  }

  // Uncache during the storage write.
  uncache() {
    this.document = undefined
  }

  // Restore the saved document only for its original room lifetime.
  restore() {
    if (!this.saving || this.document) throw new Error("No uncached save")
    if (this.saving.life === this.life) this.document = this.saving.document
    return this.saving.editors
  }

  // Publish includes ReleaseSave. A stale write still commits without an event.
  releaseSave(writer: string, seq: number, insert: string) {
    const previousVersion = this.text.length
    this.text += insert
    if (this.document) {
      this.document = this.implementation
      const op = { source: this.life, previousVersion, version: this.text.length, seq, writer }
      this.history.push(op)
      this.summary(op)
    }
    this.saving = undefined
  }

  // Request and Authenticate happen together before queuing.
  request(name: string) {
    return this.seats.has(name)
  }

  // The driver resumes at Dequeue after the preceding save, and at ReadRoster
  // after a held load. EmitReply uses that roster. Send and missing drafts
  // extend LiveStatus. The driver calls delaySave for an accepted edit.
  reply(method: Method, name: string) {
    if (!this.seats.has(name) && (method !== "catchUp" || this.seats.size)) return "not_member"
    if (!this.draft) return "draft_sent"
    if (method === "catchUp") return this.history[0]?.previousVersion === 0 && !this.sent ? "ops" : "snapshot"
    if (this.sent) return "draft_sent"
    if (method === "send") {
      if (!this.text) return "empty_draft"
      this.sent = true
      this.editors.clear()
      this.summary()
      return "sent"
    }
    return "accepted"
  }

  // EditReply
  ack() {
    return { committedVersion: this.text.length, replayed: false }
  }
}
