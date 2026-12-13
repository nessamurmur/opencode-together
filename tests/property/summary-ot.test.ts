import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { TextDiff } from "../../src/rpc.ts"
import { type Edit, SummaryOT, transform } from "../../src/summary-ot.ts"
import { DraftServer } from "./support/summary-ot.ts"

function apply(text: string, { start, remove, insert }: TextDiff) {
  return text.slice(0, start) + insert + text.slice(start + remove)
}

function edit(text: string, insert: gs.PrintableGenerator<string>) {
  const gaps = [0]
  for (const point of text) gaps.push(gaps[gaps.length - 1] + point.length)
  return gs.composite<TextDiff>((tc) => {
    const start = tc.draw(gs.sampledFrom(gaps))
    const end = tc.draw(gs.sampledFrom(gaps.filter((gap) => gap >= start)))
    return { start, remove: end - start, insert: tc.draw(insert) }
  })
}

test("TP1: concurrent ranges agree in both orders and preserve insertions at the end of each deletion", () =>
  hegel.test((tc) => {
    const text = gs.oneOf(gs.sampledFrom(["", "a", "b", "🦊🦊", "e\u0301"]), gs.text({ codec: "utf-8", maxSize: 16 }))
    const base = tc.draw(text, "base")
    const a = tc.draw(edit(base, text), "a")
    const b = tc.draw(edit(base, text), "b")
    const [afterB, afterA] = transform([a], [b])
    const result = afterA.reduceRight(apply, apply(base, a))
    expect(result).toBe(afterB.reduceRight(apply, apply(base, b)))

    let expected = ""
    for (let i = 0; i <= base.length; i++) {
      for (const op of [a, b]) if (op.start + op.remove === i) expected += op.insert
      if (![a, b].some(({ start, remove }) => start <= i && i < start + remove)) expected += base.charAt(i)
    }
    expect(result).toBe(expected)
  }))

function session(size: number, base: string, delayUploads: boolean, loseReply: () => boolean) {
  const server = new DraftServer(base)
  const clients = Array.from({ length: size }, (_, writer) => new SummaryOT(server.snapshot, String(writer)))
  const issued = clients.map(() => -1)
  const pending: (() => void)[] = []
  const surviving = new Set(base)
  const views: string[] = []

  function send(writer: number, request: Edit | null) {
    if (!request) return
    expect(request.seq).toBeGreaterThan(issued[writer])
    issued[writer] = request.seq
    const upload = () => {
      const ack = server.submit(writer, request)
      if ("type" in ack) {
        expect(ack.type).toBe("request_expired")
        expect(clients[writer].resend()).not.toBe(request)
        return
      }
      expect(ack.replayed).toBe(false)
      if (ack.committedVersion === null) {
        if (delayUploads)
          pending.push(() => {
            const result = clients[writer].onAck(request, ack)
            expect(["stale", "ignored"]).toContain(result.status)
            expect(result.send).toBeNull()
          })
        return
      }
      for (const [reader, client] of clients.entries()) {
        pending.push(() => {
          const before = client.text
          let reply = ack
          if (reader === writer && loseReply()) {
            const retry = client.resend()
            if (!retry) throw new Error("Dropped an unacknowledged edit")
            const replay = server.submit(writer, retry)
            if ("type" in replay) throw new Error(replay.type)
            expect(replay).toEqual({ ...ack, replayed: true })
            reply = replay
          }
          const result = reader === writer ? client.onAck(request, reply) : client.onRemote(request, ack.version)
          expect(result.changes.reduce(apply, before)).toBe(client.text)
          send(reader, result.send)
        })
      }
    }
    if (delayUploads) pending.push(upload)
    else upload()
  }

  return {
    clients,
    pending,
    local(writer: number, change: TextDiff) {
      const client = clients[writer]
      const { start, remove, insert } = change
      for (const ch of client.text.slice(start, start + remove)) surviving.delete(ch)
      for (const ch of insert) surviving.add(ch)
      const visible = apply(client.text, change)
      send(writer, client.applyLocal(change))
      expect(client.text).toBe(visible)
      views.push(visible)
    },
    deliver(index: number) {
      pending.splice(index, 1)[0]()
    },
    check() {
      const { text, version } = server.snapshot
      for (const client of clients) {
        expect(client.text).toBe(text)
        expect(client.version).toBe(version)
        expect(client.resend()).toBeNull()
      }
      expect([...text].sort()).toEqual([...surviving].sort())
      for (const view of views)
        expect([...text].filter((ch) => view.includes(ch))).toEqual([...view].filter((ch) => surviving.has(ch)))
    },
  }
}

function everyDelivery(base: string, edits: TextDiff[][]) {
  const results = new Set<string>()
  for (let first = 0; first < edits.length; first++) {
    const orders: number[][] = [[]]
    while (orders.length) {
      const order = orders.pop() ?? []
      const room = session(edits.length, base, false, () => true)
      for (let i = 0; i < edits.length; i++) {
        const writer = (first + i) % edits.length
        for (const change of edits[writer]) room.local(writer, change)
      }
      for (const index of order) room.deliver(index)
      while (room.pending.length) {
        for (let i = 1; i < room.pending.length; i++) orders.push([...order, i])
        order.push(0)
        room.deliver(0)
      }
      room.check()
      results.add(room.clients[0].text)
    }
  }
  return [...results]
}

test("adjacent replacements keep distinct insertion points", () => {
  const results = everyDelivery("dogcat", [
    [
      { start: 6, remove: 0, insert: "." },
      { start: 0, remove: 3, insert: "DOG" },
      { start: 3, remove: 3, insert: "CAT" },
    ],
    [{ start: 4, remove: 0, insert: "!" }],
  ])
  expect(results).toEqual(["DOG!CAT."])
})

for (const size of [2, 3]) {
  test(`${size} members converge in every delivery order of acknowledgements and remote edits`, () => {
    const edits = Array.from({ length: size }, (_, start) => [{ start, remove: 0, insert: "XYZ"[start] }])
    if (size === 2) edits[0].push({ start: 1, remove: 2, insert: "Q" })
    everyDelivery("ab", edits)
  })

  test(`${size} members converge, keep each surviving insertion once and never restore deleted text`, () =>
    hegel.test((tc) => {
      const room = session(size, tc.draw(gs.sampledFrom(["", "a🦊e\u0301b"]), "base"), true, () =>
        tc.draw(gs.booleans(), "lost reply"),
      )
      const pick = (count: number) => tc.draw(gs.integers({ minValue: 0, maxValue: count - 1 }))
      const steps = tc.draw(gs.integers({ minValue: size * 2, maxValue: 20 }), "steps")
      for (let i = 0; i < steps; i++) {
        const writer = i < size ? i : pick(size)
        const inserts = [0x41, 0x1f600, 0x320].map((first) => String.fromCodePoint(first + i))
        inserts.push(inserts.join(""))
        if (i >= size) inserts.push("")
        room.local(writer, tc.draw(edit(room.clients[writer].text, gs.sampledFrom(inserts)), "edit"))
        for (let n = pick(room.pending.length + 1); n > 0; n--) room.deliver(pick(room.pending.length))
      }
      while (room.pending.length) room.deliver(pick(room.pending.length))
      room.check()
    }))
}

test("only complete matching write acknowledgements advance the draft", () =>
  new hegel.Hegel((tc) => {
    const count = tc.draw(gs.integers({ minValue: 0, maxValue: 1000 }))
    const server = new DraftServer(count ? "a" : "")
    const base = { ...server.snapshot, committedVersion: count }
    const client = new SummaryOT(base, "ada")
    const request = client.applyLocal({ start: 0, remove: 0, insert: "🦊" })
    if (!request) throw new Error("no edit")
    const ack = {
      draftID: base.draftID,
      memberID: "ada",
      version: "saved",
      update: "AA==",
      editors: [],
      text: `🦊${base.text}`,
      seq: 1,
      committedVersion: count + 1,
      replayed: tc.draw(gs.booleans()),
    }
    const field = tc.draw(gs.sampledFrom([...Object.keys(ack), "extra"]))
    const mutation = tc.draw(gs.sampledFrom(["keep", "remove", "change", "extra"]))
    const reply: Record<string, unknown> = { ...ack }
    const invalid = tc.draw(
      gs.sampledFrom([
        null,
        {},
        [{}],
        "",
        -1,
        0,
        0.5,
        NaN,
        Infinity,
        Number.MAX_SAFE_INTEGER + 1,
        false,
        "wrong",
        count + 2,
      ]),
    )
    if (mutation === "remove") delete reply[field]
    if (mutation === "extra") reply.extra = invalid
    if (mutation === "change") reply[field] = invalid
    const valid =
      Object.keys(reply).length === Object.keys(ack).length &&
      Object.entries(ack).every(([key, value]) => {
        if (key === "replayed") return typeof reply[key] === "boolean"
        if (key === "version") return typeof reply[key] === "string" && reply[key] !== "" && reply[key] !== base.version
        if (key === "update") return typeof reply[key] === "string" && reply[key] !== ""
        return reply[key] === value
      })
    const result = client.onAck(request, reply)
    expect(result.status).toBe(valid ? "accepted" : reply.committedVersion === null ? "stale" : "invalid_ack")
    expect(client.resend()).toBe(valid ? null : request)
  })
    .settings({ testCases: 1000 })
    .runSync())
