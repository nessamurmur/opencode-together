import { expect } from "bun:test"
import type { Member, Summary, SummaryAck } from "../../../src/rpc.ts"
import { SummaryOT } from "../../../src/summary-ot.ts"
import { DraftServer, seat, type Write } from "./summary-ot.ts"

// RPC outputs have only an "object" schema. Require even optional keys here so
// adding a field to the wire types requires a decision about how to draw it.
type Options = { sent: boolean; label: string | undefined; replayed: boolean }
export function responses({ sent, label, replayed }: Options) {
  const member = {
    memberID: "1",
    name: "Bo",
    initial: "B",
    icon: "b",
    colour: { dark: "red", light: "blue" },
  } satisfies Required<Member>
  function fields({ draftID, version, text, update, editors }: Summary) {
    return { draftID, version, text, update, editors, sentBy: member } satisfies Required<Summary>
  }
  function summary(view: Summary) {
    const { sentBy, ...base } = fields(view)
    return sent ? { ...base, sentBy } : base
  }
  function ack(view: SummaryAck) {
    const { memberID, seq, committedVersion } = view
    const { requestID, sentBy, ...base } = {
      ...fields(view),
      memberID,
      seq,
      committedVersion,
      replayed,
      requestID: label ?? "",
    } satisfies Required<SummaryAck>
    return { ...base, ...(sent && { sentBy }), ...(label !== undefined && { requestID }) } satisfies SummaryAck
  }
  return { summary, ack }
}

export const deliveries = {
  "snapshot ordering": ["peer", "open"],
  "queued peer ranges": ["peer", "range", "open"],
  "opaque acknowledgement count": ["gap", "write", "ack", "wrong"],
  "superseded acknowledgement version": ["gap", "write", "ack", "reuse"],
  "draft ordering": ["send", "roll"],
  "optional requestID": ["peer", "receipt"],
  "issued request": ["write", "mutate", "ack"],
  "mixed responses": ["peer", "open", "range", "send", "roll", "receipt", "write", "ack", "mutate", "duplicate"],
} as const

type Action = (typeof deliveries)[keyof typeof deliveries][number]
type Packet = {
  read: ReturnType<SummaryOT["read"]>
  draft: number
  count: number
  view: Summary
  request?: Write["input"]
  ack?: SummaryAck
}
class Model {
  draft = 0
  count = 0
  held = 0
  visible = 0
  waiting = new Set<number>()
  pending = false
  confirmed = false
}
class Room {
  server = new DraftServer("")
  client = new SummaryOT(this.server.snapshot, seat(0))
  history: Packet[] = []
  replies: { write: Write; ack: SummaryAck }[] = []
  issued: Write | null = null
  prior = ""
}
export const start = () => ({ model: new Model(), real: new Room() })

// The oracle orders immutable server reads by draft and prefix length. The
// client sees opaque opens. Selecting history with replacement delays, drops
// and duplicates deliveries independently of commit order.
export function delivery(action: Action, pick: number, options: Options) {
  const shape = responses(options)
  const gap = 1 + pick
  let index = pick
  return {
    toString: () => {
      if (action === "gap") return `openAfter${gap}`
      if (action === "receipt") return options.label === undefined ? action : "receipt(requestID)"
      return ["open", "roll", "range", "duplicate", "mutate"].includes(action) ? action + index : action
    },
    check(m: Model) {
      if (action === "duplicate") return true
      if (action === "ack" || action === "mutate") return m.pending
      if (action === "wrong" || action === "reuse") return m.pending && m.confirmed && m.count > 1
      if (m.pending) return action === "open" || action === "range"
      if (action === "write") return m.held === m.draft && m.visible === m.count
      if (action === "gap") return !m.count
      if (action === "send") return true
      if (action === "roll") return m.draft > 0
      return action === "peer" || m.count > 0
    },
    run(m: Model, r: Room) {
      const { client, server, history, replies } = r
      const append = (insert: string) => ({ insert, start: server.snapshot.text.length, remove: 0 })
      function commit() {
        const { draftID, version } = server.snapshot
        const request = {
          ...seat(1),
          draftID,
          version,
          expectedVersion: version,
          seq: ++m.count,
          diff: [append(String.fromCharCode(65 + ((m.count - 1) % 26)))],
        }
        const result = server.submit(1, request)
        if ("type" in result) throw new Error(result.type)
        history.push({
          read: client.read(),
          draft: m.draft,
          count: m.count,
          request,
          view: server.snapshot,
          ack: result,
        })
      }
      if (action === "peer") commit()
      else if (action === "send") {
        if (!m.count) commit()
        r.server = new DraftServer("", `next-${++m.draft}`)
        m.count = 0
        history.push({ read: client.read(), draft: m.draft, count: 0, view: r.server.snapshot })
      } else if (action === "gap") {
        for (let n = 0; n < gap; n++) commit()
        client.read().reset(server.snapshot)
        m.visible = m.count
      } else if (action === "write") {
        const write = client.applyLocal(append("!"))
        if (!write) throw new Error("Missing write")
        r.issued = write
        m.pending = true
      } else if (action === "duplicate") {
        const reply = replies[pick % replies.length]
        if (reply) expect(reply.write.onAck(shape.ack(reply.ack)).status).toBe("ignored")
      } else if (r.issued && action !== "open" && action !== "range") {
        const write = r.issued
        if (action === "mutate") {
          const before = structuredClone(write.input)
          const { input } = write
          index = pick % 4
          switch (index) {
            case 0:
              Reflect.set(input.diff[0], "insert", "X")
              break
            case 1:
              Reflect.set(input.diff, "length", 0)
              break
            case 2:
              Reflect.set(input, "seq", 9)
              break
            case 3:
              Reflect.set(write, "input", {})
              break
          }
          expect(client.resend()?.input).toEqual(before)
          expect(write.input).toEqual(before)
        } else {
          const ack = server.submit(0, write.input)
          if ("type" in ack) throw new Error(ack.type)
          if (action !== "ack") {
            const change = action === "reuse" ? { version: r.prior } : { committedVersion: m.count }
            expect(write.onAck({ ...ack, ...change }).status).toBe("invalid_ack")
            expect(client.resend()).toBe(write)
            return
          }
          replies.push({ write, ack })
          history.push({ read: client.read(), draft: m.draft, count: ++m.count, view: server.snapshot })
          r.issued = null
          r.prior = client.version
          expect(write.onAck(shape.ack(ack)).status).toBe("accepted")
          m.confirmed = true
          m.pending = false
          m.visible = m.count
        }
      } else {
        const choices = history.filter((p) => (action === "roll" ? !p.count : !!p.request))
        index = pick % choices.length
        const packet = choices[index]
        if (!packet) return
        const { draft, count, view, request, ack } = packet
        if (action === "roll") {
          packet.read.rollover(view)
          if (draft > m.held) {
            m.held = draft
            m.visible = 0
            m.waiting.clear()
          }
        } else if (action === "range" && request) {
          client.onRemote(request, view.version)
          if (draft === m.held) m.waiting.add(count)
        } else {
          const snapshot = action === "receipt" && ack ? shape.ack(ack) : shape.summary(view)
          if (action === "receipt") expect(new SummaryOT(snapshot, seat(0)).text).toBe(view.text)
          packet.read.reset(snapshot)
          if (draft === m.held) m.visible = Math.max(m.visible, count)
        }
        while (m.waiting.delete(m.visible + 1)) m.visible++
      }
      const held = history.find((p) => p.draft === m.held && p.count === m.visible)
      expect(client.text).toBe((held?.view.text ?? "") + (m.pending ? "!" : ""))
      expect(client.version).toBe(held?.view.version ?? "")
      if (!m.pending) {
        client.markSubmitBoundary()
        expect(client.submission?.draftID).toBe(held?.view.draftID ?? "draft")
        client.cancelSubmitBoundary()
      }
    },
  }
}
