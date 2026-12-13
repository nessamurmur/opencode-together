import { expect } from "bun:test"
import type { SummaryAck } from "../../../src/rpc.ts"
import { type Edit, SummaryOT, updateInput } from "../../../src/summary-ot.ts"
import { DraftServer, evict, peer } from "./summary-ot.ts"

// Each keystroke appends a unique letter. This oracle needs neither OT nor the client's range arithmetic.
class Seat {
  seq = 0
  pending: { seq: number; text: string; state: "waiting" | "unknown" | "expired" } | null = null
  queued = ""
  held: string | null = null
}

class Model {
  seats = [new Seat(), new Seat()]
  text = ""
  sent = ""
  commits = 0
  draft = 0
  letters = 0
  get blocked() {
    return this.seats.find((s) => s.pending && s.pending.state !== "waiting")
  }
}

type Delivery = { edit: Edit; ack: SummaryAck }
class Room {
  server = new DraftServer("")
  clients = ["0", "1"].map((id) => new SummaryOT(this.server.snapshot, id))
  replies = new Map<number, Delivery>()
  previous = new Map<number, Delivery>()
  sent = ""
}

export function setup() {
  return { model: new Model(), real: new Room() }
}

export const actions = [
  "type",
  "type",
  "type",
  "peer",
  "enter",
  "ack",
  "ack",
  "lost",
  "duplicate",
  "mutate",
  "snapshot",
  "reset",
  "stale_base",
  "rollover",
  "unknown",
  "expired",
] as const
type Action = (typeof actions)[number]

export function command(action: Action, i: number, form: "edit" | "wire" | "copy") {
  return {
    toString: () => action + i + (["ack", "rollover", "expired"].includes(action) ? `/${form}` : ""),
    check(m: Model) {
      const s = m.seats[i]
      const other = m.seats[1 - i]
      if (action === "duplicate") return true
      if (action === "type" || action === "enter") return !m.blocked || m.blocked === s
      if (m.blocked) {
        if (m.blocked !== s) return false
        return action === "reset" || (s.pending?.state === "unknown" && ["ack", "mutate", "expired"].includes(action))
      }
      switch (action) {
        case "peer":
        case "reset":
          return !s.pending && s.held === null
        case "snapshot":
        case "stale_base":
          return m.seats.every((seat) => !seat.pending && seat.held === null)
        case "rollover":
          return !!m.text
        case "expired":
        case "unknown":
          return !!s.pending && !other.pending
        default:
          return !!s.pending
      }
    },
    run(m: Model, r: Room) {
      const s = m.seats[i]
      const client = r.clients[i]
      const delivery = r.replies.get(i)
      const letter = () => String.fromCharCode(65 + m.letters++)
      const append = (insert: string) => ({ start: client.text.length, remove: 0, insert })
      function input(edit: Edit) {
        if (form === "edit") return edit
        if (form === "copy") return structuredClone(edit)
        return updateInput({ room: "draft", memberID: String(i), secret: "" }, edit)
      }

      function upload(writer: number, edit: Edit | null) {
        const seat = m.seats[writer]
        if (seat.pending || !seat.queued) {
          expect(edit).toBeNull()
          return
        }
        if (!edit) throw new Error("Missing write")
        expect(edit.seq).toBeGreaterThan(seat.seq)
        seat.seq = edit.seq
        m.commits++
        m.text += seat.queued
        seat.queued = ""
        const ack = r.server.submit(writer, edit)
        if ("type" in ack || ack.committedVersion === null) throw new Error("Write refused")
        expect(ack.text).toBe(m.text)
        seat.pending = { seq: edit.seq, text: m.text, state: "waiting" }
        r.replies.set(writer, { edit, ack })
        expect(r.clients[1 - writer].onRemote(edit, ack.version).send).toBeNull()
      }

      function rollover(confirmed?: Edit) {
        r.sent += r.server.snapshot.text
        m.sent += m.text
        m.commits = 0
        m.text = ""
        r.server = new DraftServer("", String(++m.draft))
        for (const [j, seat] of m.seats.entries()) {
          const receipt = r.replies.get(j)
          const outcome = j === i && confirmed ? confirmed : (receipt?.edit ?? "unsaved")
          const result = r.clients[j].rollover(r.server.snapshot, outcome)
          if (receipt) r.previous.set(j, receipt)
          r.replies.delete(j)
          seat.pending = null
          seat.seq = 0
          seat.queued += seat.held ?? ""
          seat.held = null
          upload(j, result.send)
        }
      }

      if (action === "type" || action === "peer") {
        const ch = letter()
        if (s.held === null) s.queued += ch
        else s.held += ch
        upload(i, client.applyLocal(append(ch)))
        if (action === "peer") command("ack", i, "edit").run(m, r)
      } else if (action === "enter") {
        client.markSubmitBoundary()
        s.held ??= ""
        if (!s.pending && !m.blocked) {
          expect(client.submission?.expectedVersion).toBe(r.server.snapshot.version)
          if (m.text) rollover()
          else {
            s.queued += s.held
            s.held = null
            upload(i, client.cancelSubmitBoundary())
          }
        }
      } else if (action === "duplicate") {
        const old = r.previous.get(i)
        if (old) {
          const duplicate = client.onAck(input(old.edit), old.ack)
          expect(duplicate.status).toBe("ignored")
          expect(duplicate.send).toBeNull()
        }
      } else if (action === "reset") {
        const { draftID, version, text } = r.server.snapshot
        client.reset({ draftID, version, text })
      } else if (action === "stale_base" || action === "snapshot") {
        const ch = action === "stale_base" ? letter() : ""
        const edit = ch ? client.applyLocal(append(ch)) : null
        if (ch && !edit) throw new Error("Missing write")
        const prefix = letter()
        const event = peer(r.server, [{ start: 0, remove: 0, insert: prefix }], m.letters, 3)
        m.commits++
        m.text = prefix + m.text
        r.clients[1 - i].onRemote(event.request, event.version)
        if (edit) {
          evict(r.server)
          expect(r.server.submit(i, edit)).toEqual({ type: "stale_base" })
          s.seq = edit.seq
          s.queued = ch
          upload(i, client.rebase(edit, r.server.snapshot, event.request.diff).send)
        } else client.reset(r.server.snapshot)
      } else if (action === "rollover") {
        rollover(delivery && input(delivery.edit))
      } else if (delivery && s.pending) {
        const { edit, ack } = delivery
        const request = input(edit)
        switch (action) {
          case "unknown":
            s.pending.state = "unknown"
            expect(client.rollover(new DraftServer("", String(m.draft + 1)).snapshot, "unknown").send).toBeNull()
            break
          case "expired": {
            evict(r.server)
            const reply = r.server.submit(i, edit)
            expect(reply).toEqual({ type: "request_expired" })
            const result = client.onAck(request, reply)
            expect(result.status).toBe("unresolved")
            expect(result.send).toBeNull()
            s.pending.state = "expired"
            break
          }
          case "lost": {
            const retry = client.resend()
            if (!retry) throw new Error("Lost retry")
            const replay = r.server.submit(i, retry)
            expect(replay).toEqual({ ...ack, replayed: true })
            if ("type" in replay) throw new Error(replay.type)
            delivery.ack = replay
            break
          }
          case "mutate":
            expect(client.onAck(edit, { ...ack, committedVersion: Number(ack.committedVersion) - 1 }).status).toBe(
              "invalid_ack",
            )
            break
          case "ack": {
            const result = client.onAck(request, ack)
            expect(result.status).toBe("accepted")
            if (s.pending.state === "unknown") {
              expect(result.send).toBeNull()
              rollover(request)
            } else {
              r.previous.set(i, delivery)
              r.replies.delete(i)
              s.pending = null
              upload(i, result.send)
            }
          }
        }
      }
      expect(r.sent).toBe(m.sent)
      expect(r.server.snapshot.committedVersion).toBe(m.commits)
      expect(r.server.snapshot.text).toBe(m.text)
      for (const [j, seat] of m.seats.entries()) {
        const c = r.clients[j]
        const p = seat.pending
        expect(c.text).toBe((p?.text ?? m.text) + seat.queued + (seat.held ?? ""))
        expect(c.resend()?.seq).toBe(p?.state === "waiting" ? p.seq : undefined)
        expect(c.unresolved?.seq).toBe(p?.state === "waiting" ? undefined : p?.seq)
        if (p) expect(c.submission).toBeNull()
        else expect(c.version).toBe(r.server.snapshot.version)
      }
    },
  }
}

export function settle({ model, real }: ReturnType<typeof setup>) {
  if (model.blocked?.pending?.state === "expired") return
  // Deliver withheld replies, flush queued typing and complete any pending Enter.
  for (const [i, seat] of model.seats.entries()) {
    while (seat.pending) command("ack", i, "edit").run(model, real)
  }
  for (const [i, seat] of model.seats.entries()) {
    if (seat.held !== null) command("enter", i, "edit").run(model, real)
  }
  for (const [i, seat] of model.seats.entries()) {
    if (seat.pending) command("ack", i, "edit").run(model, real)
  }
  for (const client of real.clients) expect(client.text).toBe(real.server.snapshot.text)
}
