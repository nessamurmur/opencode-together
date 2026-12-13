import { expect, test } from "bun:test"
import type { TextDiff } from "../src/rpc.ts"
import { SummaryOT } from "../src/summary-ot.ts"
import { DraftServer } from "../tests/property/support/summary-ot.ts"

const range = (start: number, remove: number, insert = "") => ({ start, remove, insert })
const caret = (anchor: number) => ({ anchor, head: anchor })

function write(client: SummaryOT, ...edits: TextDiff[]) {
  for (const edit of edits) client.applyLocal(edit)
  const request = client.resend()
  if (!request) throw new Error("Expected an outstanding edit")
  return request
}

function save(server: DraftServer, client: SummaryOT, writer = 0) {
  for (let request = client.resend(); request; request = client.resend()) {
    expect(server.submit(writer, request)).toBe("accepted")
    client.onAck(request, server.snapshot.version)
  }
  expect(client.text).toBe(server.snapshot.text)
  return client.text
}

function concurrent(base: string, local: TextDiff[], remote: TextDiff[], first: number, refused?: TextDiff) {
  const server = new DraftServer(base)
  const clients = [new SummaryOT(server.snapshot), new SummaryOT(server.snapshot)]
  if (refused) expect(() => clients[0].applyLocal(refused)).toThrow(RangeError)
  const requests = [write(clients[0], ...local), write(clients[1], ...remote)]
  save(server, clients[first], first)
  const other = 1 - first
  expect(server.submit(other, requests[other])).toBe("stale")
  const split = server.log.length
  for (const { request, version } of server.log) clients[other].onRemote(request, version)
  save(server, clients[other], other)
  for (const { request, version } of server.log.slice(split)) clients[first].onRemote(request, version)
  for (const client of clients) expect(client.text).toBe(server.snapshot.text)
  return server
}

for (const first of [0, 1]) {
  const order = first ? "remote first" : "local first"

  test(`retyping after deleting original and pending characters, ${order}`, () => {
    const edits = [range(2, 0, "!"), range(1, 2), range(1, 0, "!")]
    expect(concurrent("dog", edits, [range(0, 0, "big ")], first).snapshot.text).toBe("big d!g")
  })

  test(`interior punctuation keeps its order and stays deleted, ${order}`, () => {
    const edits = [range(3, 0, "."), range(0, 3, "cat")]
    const punctuation = [range(1, 0, "!"), range(2, 0, "?")]
    expect(concurrent("dog", edits, punctuation, first).snapshot.text).toBe("!?cat.")
    expect(concurrent("dog", edits, [...punctuation, range(1, 1)], first).snapshot.text).toBe("?cat.")
  })

  test(`a remote deletion preserves the order of buffered typing and a final select all, ${order}`, () => {
    const edits = [range(2, 1), range(0, 1, "A"), range(2, 0, "B")]
    expect(concurrent("abc", edits, [range(1, 1)], first).snapshot.text).toBe("AB")
    expect(concurrent("abc", [...edits, range(0, 3)], [range(1, 1)], first).snapshot.text).toBe("")
  })

  test(`replacing a concurrent insertion never revives its first value, ${order}`, () => {
    const local = [range(2, 0, "x"), range(0, 3, "Q")]
    const remote = [range(1, 0, "X"), range(1, 1, "Y")]
    expect(concurrent("ab", local, remote, first).snapshot.text).toBe("YQ")
  })

  test(`a replacement at the limit never copies an interior insertion, ${order}`, () => {
    const paste = "z".repeat(65_536)
    const edits = [range(3, 0, "."), range(0, 3, paste)]
    const server = concurrent("dog", edits, [range(1, 0, "!")], first)
    expect(server.snapshot.text).toBe(`!${paste}.`)
    expect(server.log.filter(({ writer }) => !writer).map(({ request }) => request.diff.insert)).toContain(paste)
  })

  test(`correcting a refused paste targets the first repeated word, ${order}`, () => {
    const paste = range(0, 4, "x".repeat(65_537))
    const server = concurrent("cat cat!", [range(0, 4)], [range(0, 4, "dog ")], first, paste)
    expect(server.snapshot.text).toBe("dog cat!")
  })
}

test("one outstanding edit, then one atomic replacement before the pending suffix", () => {
  for (const [base, before, after, final] of [
    ["dog", range(3, 0, "."), range(0, 3, "cat"), "cat."],
    ["abcd", range(2, 0, "x"), range(0, 2, "y"), "yxcd"],
  ] as const) {
    const server = new DraftServer(base)
    const client = new SummaryOT(server.snapshot)
    const request = write(client, before)
    expect(client.applyLocal(after)).toBeNull()
    expect(client.resend()).toEqual(request)
    expect(save(server, client)).toBe(final)
    expect(server.log.map(({ request }) => request.diff)).toEqual([before, after])
  }
})

test("deleting and retyping an unconfirmed suffix saves it once", () => {
  const server = new DraftServer("dog")
  const client = new SummaryOT(server.snapshot)
  write(client, range(3, 0, "!"), range(3, 1), range(3, 0, "!"))
  expect(save(server, client)).toBe("dog!")
})

test("an over-limit replacement leaves the selection and pending typing intact", () => {
  const server = new DraftServer("abcd")
  const client = new SummaryOT(server.snapshot)
  write(client, range(2, 0, "x"))
  expect(() => client.applyLocal(range(0, 5, "x".repeat(65_537)))).toThrow(RangeError)
  expect(save(server, client)).toBe("abxcd")
})

test("a refused paste before a pending period leaves the whole word for Send", () => {
  const server = new DraftServer("Ready")
  const client = new SummaryOT(server.snapshot)
  const period = write(client, range(5, 0, "."), range(0, 5, "paste"))
  server.submit(0, period)
  const { send } = client.onAck(period, server.snapshot.version)
  if (!send) throw new Error("Missing paste")
  client.onReject(send)
  expect(save(server, client)).toBe("Ready.")
})

test("a permanent rejection restores the selection and keeps later typing on both sides", () => {
  const server = new DraftServer("Status: ready")
  const client = new SummaryOT(server.snapshot)
  const paste = write(client, range(8, 5, "waiting"), range(0, 8, "("), range(8, 0, ")"))
  client.onReject(paste)
  expect(save(server, client)).toBe("(ready)")
})

test("the RPC counts code points for the limit and UTF-16 units for ranges", () => {
  const server = new DraftServer("🦊e\u0301")
  const client = new SummaryOT(server.snapshot)
  for (const invalid of [
    range(1, 0, "!"),
    range(0, 1),
    range(2, 0, "\ud800"),
    range(-1, 1),
    range(0, 5),
    range(0.5, 0, "x"),
  ])
    expect(() => client.applyLocal(invalid)).toThrow(RangeError)
  write(client, range(3, 1, "\u0300"))
  expect(save(server, client)).toBe("🦊e\u0300")
  const foxes = "🦊".repeat(65_536)
  write(client, range(2, 2, foxes))
  expect(save(server, client)).toBe(`🦊${foxes}`)
})

test("a backwards selection follows the second occurrence and excludes adjacent insertions", () => {
  const server = new DraftServer("cat cat")
  const client = new SummaryOT(server.snapshot)
  const remote = new SummaryOT(server.snapshot)
  let selection = { anchor: 7, head: 4 }
  for (const edit of [range(4, 0, "🦊"), range(9, 0, "!"), range(0, 4)]) {
    const request = write(remote, edit)
    save(server, remote, 1)
    const result = client.onRemote(request, server.snapshot.version, selection)
    if (!result.selection) throw new Error("Missing selection")
    selection = result.selection
    expect(client.text.slice(selection.head, selection.anchor)).toBe("cat")
  }
  expect(selection).toEqual({ anchor: 5, head: 2 })
})

test("a delayed reply after reset cannot confirm a new request on the same base", () => {
  const server = new DraftServer("")
  const client = new SummaryOT(server.snapshot)
  const old = write(client, range(0, 0, "A"))
  client.reset(server.snapshot)
  client.onAck(old, "late")
  const current = write(client, range(0, 0, "B"))
  client.onAck(old, "late")
  expect(client.resend()).toEqual(current)
  expect(save(server, client)).toBe("B")
})

test("a lost ack and a duplicated remote event across a session switch keep both edits once", () => {
  const server = new DraftServer("")
  const client = new SummaryOT(server.snapshot)
  const other = new SummaryOT(new DraftServer("other", "other").snapshot)
  const request = write(client, range(0, 0, "A"), range(1, 0, "B"))
  server.submit(0, request)
  const ack = server.snapshot.version
  const prefix = write(new SummaryOT(server.snapshot), range(0, 0, "X"))
  server.submit(1, prefix)
  const version = server.snapshot.version
  other.onAck(request, ack)
  other.onRemote(prefix, version)
  expect(other.text).toBe("other")

  const retry = client.resend()
  if (!retry) throw new Error("Lost request")
  expect(server.submit(0, retry)).toBe("duplicate")
  expect(client.onRemote(prefix, version).changes).toEqual([])
  const result = client.onAck(retry, ack, caret(2))
  expect(result.selection).toEqual(caret(3))
  expect(client.onAck(request, ack).send).toBeNull()
  expect(client.onRemote(prefix, version).changes).toEqual([])
  expect(save(server, client, 2)).toBe("XAB")
})

test("a 503 before commit retries the same range and drains the buffer", () => {
  const server = new DraftServer("dog")
  const client = new SummaryOT(server.snapshot)
  const failed = write(client, range(0, 3, "cat"), range(3, 0, "!"))
  expect(client.resend()).toEqual(failed)
  expect(server.snapshot.text).toBe("dog")
  expect(save(server, client)).toBe("cat!")
})

test("a deletion behind a lost ack spares a teammate's intervening replacement", () => {
  const server = new DraftServer("")
  const client = new SummaryOT(server.snapshot)
  const request = write(client, range(0, 0, "ABC"), range(0, 3))
  server.submit(0, request)
  const { version } = server.snapshot
  const remote = write(new SummaryOT(server.snapshot), range(1, 1, "X"))
  server.submit(1, remote)
  client.onRemote(remote, server.snapshot.version)
  client.onAck(request, version)
  expect(save(server, client)).toBe("X")
})

test("a 503 before a teammate sends P and opens a new draft carries both A and B", () => {
  const server = new DraftServer("P")
  const client = new SummaryOT(server.snapshot)
  const failed = write(client, range(1, 0, "A"), range(2, 0, "B"))
  expect(server.snapshot.text).toBe("P")
  const next = new DraftServer("", "second")
  const result = client.rollover(next.snapshot, "unsaved", caret(3))
  expect(result.selection).toEqual(caret(2))
  expect(result.send?.diff.insert).toBe("AB")
  client.onReject(failed)
  expect(save(next, client)).toBe("AB")
})

for (const delivered of [true, false]) {
  test(`a sent A leaves B at the caret with the ack ${delivered ? "delivered" : "lost"}`, () => {
    const server = new DraftServer("")
    const client = new SummaryOT(server.snapshot)
    const request = write(client, range(0, 0, "A"), range(1, 0, "B"))
    server.submit(0, request)
    expect(server.snapshot.text).toBe("A")
    if (delivered) client.onAck(request, server.snapshot.version)
    const next = new DraftServer("", "second")
    const { selection } = client.rollover(next.snapshot, request, caret(2))
    expect(selection).toEqual(caret(1))
    if (!selection) throw new Error("Missing caret")
    client.onAck(request, server.snapshot.version)
    write(client, range(selection.head, 0, "C"))
    expect(save(next, client)).toBe("BC")
  })
}

test("a lost reply to cat dog before Send leaves only the later prefix in the next draft", () => {
  const first = new DraftServer("dog")
  const client = new SummaryOT(first.snapshot)
  const request = write(client, range(0, 0, "cat "), range(0, 0, "big "))
  first.submit(0, request)
  expect(first.snapshot.text).toBe("cat dog")
  const next = new DraftServer("", "second")
  client.rollover(next.snapshot, request)
  expect(save(next, client)).toBe("big ")
})

test("late insertions move in display order even after another edit to the prefix", () => {
  for (const capital of [false, true]) {
    const first = new DraftServer("dog")
    const client = new SummaryOT(first.snapshot)
    write(client, range(0, 0, "cat "), range(0, 0, "big "))
    if (capital) client.applyLocal(range(0, 1, "B"))
    const next = new DraftServer("", "second")
    client.rollover(next.snapshot, "unsaved")
    expect(save(next, client)).toBe(capital ? "Big cat " : "big cat ")
  }
})

test("two valid pastes roll over without exceeding the request limit or splitting an emoji", () => {
  const server = new DraftServer("dog")
  const client = new SummaryOT(server.snapshot)
  const a = "a".repeat(32_769)
  const b = `${"b".repeat(32_766)}🦊b`
  write(client, range(0, 0, a), range(a.length, 0, b))
  const next = new DraftServer("", "second")
  client.rollover(next.snapshot, "unsaved")
  expect(save(next, client)).toBe(a + b)
  expect(next.log.map(({ request }) => [...request.diff.insert].length)).toEqual([65_536, 1])
})

test("with no old draft or receipt only B moves and A remains available for review", () => {
  for (const committed of [true, false]) {
    const server = new DraftServer("")
    const client = new SummaryOT(server.snapshot)
    const request = write(client, range(0, 0, "A"), range(1, 0, "B"))
    if (committed) server.submit(0, request)
    else server.submit(1, write(new SummaryOT(server.snapshot), range(0, 0, "P")))
    const next = new DraftServer("", "second")
    const { unresolved } = client.rollover(next.snapshot, "unknown")
    expect(unresolved).toEqual(request)
    expect(unresolved?.diff.insert).toBe("A")
    expect(save(next, client)).toBe("B")
    expect(server.snapshot.text).toBe(committed ? "A" : "P")
  }
})
