import { expect } from "bun:test"
import type { Summary, SummaryAck } from "../../../src/rpc.ts"
import { SummaryOT } from "../../../src/summary-ot.ts"
import { seat as credentials, DraftServer, evict, peer, type Write } from "./summary-ot.ts"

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

type Delivery = { edit: Write; ack: SummaryAck }
class Room {
  server = new DraftServer("")
  clients = [0, 1].map((id) => new SummaryOT(this.server.snapshot, credentials(id)))
  uploads = new Map<number, Write>()
  replies = new Map<number, Delivery>()
  previous: Delivery[][] = [[], []]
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
] as const
type Action = (typeof actions)[number]

export function command(action: Action, i: number, choice: number) {
  return {
    toString: () =>
      action + i + (action === "repeat" && choice % 2 ? "/fresh" : action === "duplicate" ? `/${choice}` : ""),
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
      function send(writer: number, edit: Write | null) {
        const seat = m.seats[writer]
        if (seat.pending || !seat.queued) {
          expect(edit).toBeNull()
          return
        }
        if (!edit) throw new Error("Missing write")
        expect(edit.input).toMatchObject(credentials(writer))
        expect(edit.input.seq).toBeGreaterThan(seat.seq)
        seat.seq = edit.input.seq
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
            r.previous[j].push(receipt)
            r.replies.delete(j)
            if (!saved) seat.queued = (seat.pending?.insert ?? "") + seat.queued
            if (seat.pending?.state === "waiting") {
              expect(r.clients[j].read().rollover(r.opened).unresolved).toBe(receipt.edit)
              expect(receipt.edit.onAck(receipt.ack).status).toBe(saved ? "accepted" : "stale")
            }
          }
          const result = r.clients[j].read().rollover(r.opened)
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
        const history = r.previous[i]
        const old = history[choice % history.length]
        if (old) {
          const duplicate = old.edit.onAck(structuredClone(old.ack))
          expect(duplicate.status).toBe("ignored")
          expect(duplicate.send).toBeNull()
        }
      } else if (action === "reset" || action === "repeatReset") {
        client.read().reset(r.server.snapshot)
        if (action === "repeatReset") client.read().reset(structuredClone(r.server.snapshot))
      } else if (action === "peer" || action === "snapshot") {
        const prefix = letter()
        const event = peer(r.server, [{ start: 0, remove: 0, insert: prefix }], m.letters, 3)
        m.commits++
        m.text = prefix + m.text
        for (const [j, seat] of m.seats.entries()) {
          if (action === "snapshot" && j === i) client.read().reset(r.server.snapshot)
          else if (!seat.pending) expect(r.clients[j].onRemote(event.request, event.version).send).toBeNull()
        }
      } else if (action === "rollover") {
        rollover()
      } else if (action === "repeat") {
        const result = client.read().rollover(choice % 2 ? r.server.snapshot : r.opened)
        if (result.send) r.server.submit(i, result.send.input)
        expect(r.server.snapshot.text).toBe(m.text)
        expect(result.send).toBeNull()
      } else if (p && p.outcome === "upload") {
        const edit = r.uploads.get(i)
        if (!edit) throw new Error("Missing upload")
        if (action === "stale_base") {
          evict(r.server)
          expect(r.server.submit(i, edit.input)).toEqual({ type: "stale_base" })
          const result = edit.rebase(r.server.snapshot, r.server.log[p.at].request.diff)
          if (!result.send) throw new Error("Lost rebased write")
          expect(result.send.input.seq).toBeGreaterThan(s.seq)
          s.seq = result.send.input.seq
          p.at = m.commits
          p.text = m.text + p.insert
          r.uploads.set(i, result.send)
        } else {
          const ack = r.server.submit(i, edit.input)
          if ("type" in ack) throw new Error(ack.type)
          if (p.at === m.commits) {
            p.outcome = "saved"
            m.text = p.text
            m.commits++
            expect(ack.committedVersion).toBe(m.commits)
            if (!m.seats[1 - i].pending) expect(r.clients[1 - i].onRemote(edit.input, ack.version).send).toBeNull()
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
        switch (action) {
          case "unknown":
            p.state = "unknown"
            expect(client.read().rollover(new DraftServer("", String(m.draft + 1)).snapshot).send).toBeNull()
            break
          case "expired": {
            evict(r.server)
            const reply = r.server.submit(i, edit.input)
            expect(reply).toEqual({ type: "request_expired" })
            const result = edit.onAck(reply)
            expect(result.status).toBe("unresolved")
            expect(result.send).toBeNull()
            p.state = "expired"
            break
          }
          case "lost": {
            const retry = client.resend()
            if (!retry) throw new Error("Lost retry")
            const replay = r.server.submit(i, retry.input)
            expect(replay).toEqual({ ...ack, replayed: true })
            if ("type" in replay) throw new Error(replay.type)
            delivery.ack = replay
            break
          }
          case "mutate":
            expect(edit.onAck({ ...ack, committedVersion: Number(ack.committedVersion) - 1 }).status).toBe(
              "invalid_ack",
            )
            break
          case "ack": {
            const events = r.server.log.slice(p.at + Number(p.outcome === "saved"))
            if (p.outcome === "saved" && p.state === "waiting")
              for (const event of events) expect(client.onRemote(event.request, event.version).send).toBeNull()
            const result = edit.onAck(ack)
            expect(result.status).toBe(p.outcome === "saved" ? "accepted" : "stale")
            if (p.state === "unknown") {
              expect(result.send).toBeNull()
              expect(client.unresolved).toBeNull()
              rollover()
            } else {
              r.previous[i].push(delivery)
              r.replies.delete(i)
              if (p.outcome === "saved") {
                s.pending = null
                send(i, result.send)
              } else {
                expect(result.send).toBeNull()
                for (const event of events) {
                  const next = client.onRemote(event.request, event.version).send
                  if (!next) throw new Error("Missing retry")
                  expect(next.input.seq).toBeGreaterThan(s.seq)
                  s.seq = next.input.seq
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
        expect(c.resend()?.input.seq).toBe(p?.state === "waiting" ? seat.seq : undefined)
        expect(c.unresolved?.input.seq).toBe(p && p.state !== "waiting" ? seat.seq : undefined)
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
      while (seat.pending) command(seat.pending.outcome === "upload" ? "commit" : "ack", i, 0).run(model, real)
    }
  }
  drain()
  for (const [i, seat] of model.seats.entries()) {
    if (seat.held !== null) command("enter", i, 0).run(model, real)
    drain()
  }
  for (const client of real.clients) expect(client.text).toBe(real.server.snapshot.text)
}
