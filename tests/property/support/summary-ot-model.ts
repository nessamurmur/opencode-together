import { expect } from "bun:test"
import type { Summary, SummaryAck } from "../../../src/rpc.ts"
import { type Edit, SummaryOT, updateInput } from "../../../src/summary-ot.ts"
import { DraftServer, evict, peer } from "./summary-ot.ts"

// Each keystroke appends a unique letter. The oracle never transforms ranges.
class Seat {
  seq = 0
  pending: {
    at: number
    insert: string
    text: string
    outcome: "upload" | "saved" | "stale"
    state: "waiting" | "unknown" | "expired"
  } | null = null
  queued = ""
  held: string | null = null
  confirmed = false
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
  uploads = new Map<number, Edit>()
  replies = new Map<number, Delivery>()
  previous = new Map<number, Delivery>()
  confirmed = new Map<number, Edit>()
  opened: Summary = this.server.snapshot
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
  "commit",
  "commit",
  "ack",
  "ack",
  "lost",
  "duplicate",
  "mutate",
  "snapshot",
  "reset",
  "repeatReset",
  "stale_base",
  "rollover",
  "repeat",
  "unknown",
  "expired",
  "mismatch",
] as const
type Action = (typeof actions)[number]

export function command(action: Action, i: number, form: "edit" | "wire" | "copy") {
  return {
    toString: () => action + i + (["ack", "rollover", "expired", "repeat"].includes(action) ? `/${form}` : ""),
    check(m: Model) {
      const s = m.seats[i]
      const p = s.pending
      const other = m.seats[1 - i]
      if (action === "duplicate") return true
      if (action === "type" || action === "enter") return !m.blocked || m.blocked === s
      if (m.blocked) {
        if (m.blocked !== s) return false
        return (
          action === "reset" ||
          action === "repeatReset" ||
          (p?.state === "unknown" && ["ack", "expired"].includes(action))
        )
      }
      switch (action) {
        case "peer":
          return true
        case "reset":
        case "repeatReset":
          return !p && s.held === null
        case "snapshot":
          return m.seats.every((seat) => !seat.pending && seat.held === null)
        case "commit":
          return p?.outcome === "upload"
        case "mismatch":
          return p?.outcome === "upload" && !other.pending && !other.seq && !m.commits && !s.queued
        case "stale_base":
          return p?.outcome === "upload" && p.at + 1 === m.commits && !other.pending
        case "rollover":
          return !!m.text && m.seats.every((seat) => seat.pending?.outcome !== "upload")
        case "repeat":
          return s.confirmed && p?.outcome === "saved"
        case "mutate":
          return p?.outcome === "saved"
        case "expired":
        case "unknown":
          return !!p && p.outcome !== "upload" && !other.pending
        default:
          return !!p && p.outcome !== "upload"
      }
    },
    run(m: Model, r: Room) {
      const s = m.seats[i]
      const p = s.pending
      const client = r.clients[i]
      const letter = () => String.fromCharCode(65 + m.letters++)
      const append = (insert: string) => ({ start: client.text.length, remove: 0, insert })
      function input(edit: Edit, writer = i) {
        if (form === "edit") return edit
        if (form === "copy") return structuredClone(edit)
        return updateInput({ room: "draft", memberID: String(writer), secret: "" }, edit)
      }

      function send(writer: number, edit: Edit | null) {
        const seat = m.seats[writer]
        if (seat.pending || !seat.queued) {
          expect(edit).toBeNull()
          return
        }
        if (!edit) throw new Error("Missing write")
        expect(edit.seq).toBeGreaterThan(seat.seq)
        seat.seq = edit.seq
        seat.pending = {
          at: m.commits,
          insert: seat.queued,
          text: m.text + seat.queued,
          outcome: "upload",
          state: "waiting",
        }
        seat.queued = ""
        r.uploads.set(writer, edit)
      }

      function rollover() {
        r.sent += r.server.snapshot.text
        m.sent += m.text
        m.commits = 0
        m.text = ""
        r.server = new DraftServer("", String(++m.draft))
        r.opened = r.server.snapshot
        for (const [j, seat] of m.seats.entries()) {
          const receipt = r.replies.get(j)
          const saved = seat.pending?.outcome === "saved"
          seat.confirmed = saved && !!(seat.queued || seat.held)
          if (receipt) {
            r.previous.set(j, receipt)
            r.replies.delete(j)
            if (saved) r.confirmed.set(j, receipt.edit)
            else seat.queued = (seat.pending?.insert ?? "") + seat.queued
          }
          const outcome =
            saved && receipt ? input(receipt.edit, j) : seat.pending?.state === "unknown" ? "unknown" : "unsaved"
          const result = r.clients[j].rollover(r.opened, outcome)
          seat.pending = null
          seat.seq = 0
          seat.queued += seat.held ?? ""
          seat.held = null
          send(j, result.send)
        }
      }

      if (action === "type") {
        const ch = letter()
        if (s.held === null) s.queued += ch
        else s.held += ch
        send(i, client.applyLocal(append(ch)))
      } else if (action === "enter") {
        client.markSubmitBoundary()
        s.held ??= ""
        if (!p && !m.blocked) {
          expect(client.submission?.expectedVersion).toBe(r.server.snapshot.version)
          if (m.text && m.seats.every((seat) => seat.pending?.outcome !== "upload")) rollover()
          else if (!m.text) {
            s.queued += s.held
            s.held = null
            send(i, client.cancelSubmitBoundary())
          }
        }
      } else if (action === "duplicate") {
        const old = r.previous.get(i)
        if (old) {
          const duplicate = client.onAck(input(old.edit), old.ack)
          expect(duplicate.status).toBe("ignored")
          expect(duplicate.send).toBeNull()
        }
      } else if (action === "reset" || action === "repeatReset") {
        client.reset(r.server.snapshot)
        if (action === "repeatReset") client.reset(structuredClone(r.server.snapshot))
      } else if (action === "peer" || action === "snapshot") {
        const prefix = letter()
        const event = peer(r.server, [{ start: 0, remove: 0, insert: prefix }], m.letters, 3)
        m.commits++
        m.text = prefix + m.text
        for (const [j, seat] of m.seats.entries()) {
          if (action === "snapshot" && j === i) client.reset(r.server.snapshot)
          else if (!seat.pending) expect(r.clients[j].onRemote(event.request, event.version).send).toBeNull()
        }
      } else if (action === "rollover") {
        rollover()
      } else if (action === "repeat") {
        const confirmed = r.confirmed.get(i)
        if (!confirmed) throw new Error("Missing confirmation")
        const result = client.rollover(form === "copy" ? r.opened : r.server.snapshot, input(confirmed))
        if (result.send) r.server.submit(i, result.send)
        expect(r.server.snapshot.text).toBe(m.text)
        expect(result.send).toBeNull()
      } else if (p && p.outcome === "upload") {
        const edit = r.uploads.get(i)
        if (!edit) throw new Error("Missing upload")
        if (action === "mismatch") {
          const wrong = updateInput({ room: "draft", memberID: String(1 - i), secret: "" }, edit)
          const ack = r.server.submit(Number(wrong.memberID), wrong)
          if ("type" in ack) throw new Error(ack.type)
          client.onAck(wrong, ack)
          const retry = client.resend()
          if (retry) client.onAck(retry, r.server.submit(i, retry))
          const result = client.onRemote(wrong, ack.version)
          if (result.send) r.server.submit(i, result.send)
          expect(r.server.snapshot.text).toBe(p.text)
        } else if (action === "stale_base") {
          evict(r.server)
          expect(r.server.submit(i, edit)).toEqual({ type: "stale_base" })
          const result = client.rebase(edit, r.server.snapshot, r.server.log[p.at].request.diff)
          if (!result.send) throw new Error("Lost rebased write")
          expect(result.send.seq).toBeGreaterThan(s.seq)
          s.seq = result.send.seq
          p.at = m.commits
          p.text = m.text + p.insert
          r.uploads.set(i, result.send)
        } else {
          const ack = r.server.submit(i, edit)
          if ("type" in ack) throw new Error(ack.type)
          if (p.at === m.commits) {
            p.outcome = "saved"
            m.text = p.text
            m.commits++
            expect(ack.committedVersion).toBe(m.commits)
            if (!m.seats[1 - i].pending) expect(r.clients[1 - i].onRemote(edit, ack.version).send).toBeNull()
          } else {
            p.outcome = "stale"
            expect(ack.committedVersion).toBeNull()
          }
          r.replies.set(i, { edit, ack })
        }
      } else if (p) {
        const delivery = r.replies.get(i)
        if (!delivery) throw new Error("Missing reply")
        const { edit, ack } = delivery
        const request = input(edit)
        switch (action) {
          case "unknown":
            p.state = "unknown"
            expect(client.rollover(new DraftServer("", String(m.draft + 1)).snapshot, "unknown").send).toBeNull()
            break
          case "expired": {
            evict(r.server)
            const reply = r.server.submit(i, edit)
            expect(reply).toEqual({ type: "request_expired" })
            const result = client.onAck(request, reply)
            expect(result.status).toBe("unresolved")
            expect(result.send).toBeNull()
            p.state = "expired"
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
            const events = r.server.log.slice(p.at + Number(p.outcome === "saved"))
            if (p.outcome === "saved" && p.state === "waiting")
              for (const event of events) expect(client.onRemote(event.request, event.version).send).toBeNull()
            const result = client.onAck(request, ack)
            expect(result.status).toBe(p.outcome === "saved" ? "accepted" : "stale")
            if (p.state === "unknown") {
              expect(result.send).toBeNull()
              expect(client.unresolved).toBeNull()
              rollover()
            } else {
              r.previous.set(i, delivery)
              r.replies.delete(i)
              if (p.outcome === "saved") {
                s.pending = null
                send(i, result.send)
              } else {
                expect(result.send).toBeNull()
                for (const event of events) {
                  const next = client.onRemote(event.request, event.version).send
                  if (!next) throw new Error("Missing retry")
                  expect(next.seq).toBeGreaterThan(s.seq)
                  s.seq = next.seq
                  r.uploads.set(i, next)
                }
                p.outcome = "upload"
                p.at = m.commits
                p.text = m.text + p.insert
              }
            }
          }
        }
      }
      expect(r.sent).toBe(m.sent)
      expect(r.server.log.length).toBe(m.commits)
      expect(r.server.snapshot.text).toBe(m.text)
      for (const [j, seat] of m.seats.entries()) {
        const c = r.clients[j]
        const p = seat.pending
        expect(c.text).toBe((p?.text ?? m.text) + seat.queued + (seat.held ?? ""))
        expect(c.resend()?.seq).toBe(p?.state === "waiting" ? seat.seq : undefined)
        expect(c.unresolved?.seq).toBe(p && p.state !== "waiting" ? seat.seq : undefined)
        if (p) expect(c.submission).toBeNull()
        else expect(c.version).toBe(r.server.snapshot.version)
      }
    },
  }
}

export function settle({ model, real }: ReturnType<typeof setup>) {
  if (model.blocked?.pending?.state === "expired") return
  function drain() {
    for (const [i, seat] of model.seats.entries()) {
      while (seat.pending) command(seat.pending.outcome === "upload" ? "commit" : "ack", i, "edit").run(model, real)
    }
  }
  drain()
  for (const [i, seat] of model.seats.entries()) {
    if (seat.held !== null) command("enter", i, "edit").run(model, real)
    drain()
  }
  for (const client of real.clients) expect(client.text).toBe(real.server.snapshot.text)
}
