import { expect, test } from "bun:test"
import { OpenCode } from "@opencode/client"
import { retryUnavailable } from "../src/client.ts"
import { type Joined, type Snapshot, type Summary, type SummaryAck, type TextDiff, Together } from "../src/rpc.ts"
import { SummaryOT, updateInput } from "../src/summary-ot.ts"
import { freshRoom, startRoom } from "../tests/property/support/room.ts"
import { DraftServer } from "../tests/property/support/summary-ot.ts"
import { botChatServer } from "./bot-chat-server.ts"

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
    expect(client.onAck(request, server.submit(writer, request)).status).toBe("accepted")
  }
  expect(client.text).toBe(server.snapshot.text)
  return client.text
}

function concurrent(base: string, local: TextDiff[], remote: TextDiff[], first: number, refused?: TextDiff) {
  const server = new DraftServer(base)
  const clients = [new SummaryOT(server.snapshot, "0"), new SummaryOT(server.snapshot, "1")]
  if (refused) expect(() => clients[0].applyLocal(refused)).toThrow(RangeError)
  const requests = [write(clients[0], ...local), write(clients[1], ...remote)]
  save(server, clients[first], first)
  const other = 1 - first
  expect(server.submit(other, requests[other])).toMatchObject({ committedVersion: null })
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
    expect(
      server.log.filter(({ writer }) => !writer).flatMap(({ request }) => request.diff.map((r) => r.insert)),
    ).toContain(paste)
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
    const client = new SummaryOT(server.snapshot, "0")
    const request = write(client, before)
    expect(client.applyLocal(after)).toBeNull()
    expect(client.resend()).toEqual(request)
    expect(save(server, client)).toBe(final)
    expect(server.log.map(({ request }) => request.diff)).toEqual([[before], [after]])
  }
})

test("deleting and retyping an unconfirmed suffix saves it once", () => {
  const server = new DraftServer("dog")
  const client = new SummaryOT(server.snapshot, "0")
  write(client, range(3, 0, "!"), range(3, 1), range(3, 0, "!"))
  expect(save(server, client)).toBe("dog!")
})

test("an over-limit replacement leaves the selection and pending typing intact", () => {
  const server = new DraftServer("abcd")
  const client = new SummaryOT(server.snapshot, "0")
  write(client, range(2, 0, "x"))
  expect(() => client.applyLocal(range(0, 5, "x".repeat(65_537)))).toThrow(RangeError)
  expect(save(server, client)).toBe("abxcd")
})

test("a refused paste before a pending period leaves the whole word for Send", () => {
  const server = new DraftServer("Ready")
  const client = new SummaryOT(server.snapshot, "0")
  const period = write(client, range(5, 0, "."), range(0, 5, "paste"))
  const { send } = client.onAck(period, server.submit(0, period))
  if (!send) throw new Error("Missing paste")
  client.onReject(send)
  expect(save(server, client)).toBe("Ready.")
})

test("a permanent rejection restores the selection and keeps later typing on both sides", () => {
  const server = new DraftServer("Status: ready")
  const client = new SummaryOT(server.snapshot, "0")
  const paste = write(client, range(8, 5, "waiting"), range(0, 8, "("), range(8, 0, ")"))
  client.onReject(paste)
  expect(save(server, client)).toBe("(ready)")
})

test("the RPC counts code points for the limit and UTF-16 units for ranges", () => {
  const server = new DraftServer("🦊e\u0301")
  const client = new SummaryOT(server.snapshot, "0")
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
  const client = new SummaryOT(server.snapshot, "0")
  const remote = new SummaryOT(server.snapshot, "1")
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
  const client = new SummaryOT(server.snapshot, "0")
  const old = write(client, range(0, 0, "A"))
  client.reset(server.snapshot)
  client.onAck(old, "late")
  const current = write(client, range(0, 0, "B"))
  client.onAck(old, "late")
  expect(client.resend()).toEqual(current)
  expect(save(server, client)).toBe("B")
})

test("a deletion behind a lost ack spares a teammate's intervening replacement", () => {
  const server = new DraftServer("")
  const client = new SummaryOT(server.snapshot, "0")
  const request = write(client, range(0, 0, "ABC"), range(0, 3))
  server.submit(0, request)
  const remote = write(new SummaryOT(server.snapshot, "1"), range(1, 1, "X"))
  server.submit(1, remote)
  client.onRemote(remote, server.snapshot.version)
  client.onAck(request, server.submit(0, request))
  expect(save(server, client)).toBe("X")
})

for (const sent of [false, true]) {
  test(`503 before commit ${sent ? "moves unsaved AB to the next draft" : "retries the same edit and drains B"}`, async () => {
    await using d = await editors()
    const { server, ada, bo, other, update } = d
    const base = await other("", range(0, 0, "P"))
    const client = new SummaryOT(base, ada.memberID)
    const failed = write(client, range(1, 0, "A"), range(2, 0, "B"))
    const save = server.storage.set
    server.storage.set = async () => {
      throw new Error("save unavailable")
    }
    const transport = OpenCode.make({
      baseUrl: "file:///",
      fetch: (async (_, init) => {
        const { input } = JSON.parse(String(init?.body))
        await expect(update(input)).rejects.toThrow("save unavailable")
        return new Response(null, { status: 503 })
      }) as typeof fetch,
    }).rpc(Together)
    await expect(transport.update(updateInput(ada, failed))).rejects.toMatchObject({ cause: { status: 503 } })
    server.storage.set = save
    expect((await server.snapshot(ada.room)).summary?.text).toBe("P")
    expect(client.resend()).toEqual(failed)
    if (sent) {
      await server.call("send", { ...bo, draftID: base.draftID })
      expect(d.prompts).toEqual(["Room summary from Bo\nP"])
      const next = (await server.call("open", ada)) as Summary
      expect(client.rollover(next, "unsaved", caret(3)).selection).toEqual(caret(2))
      client.onReject(failed)
    }
    while (client.resend()) {
      const edit = write(client)
      const ack = await update(updateInput(ada, edit))
      expect(client.onAck(edit, ack)).toMatchObject({ status: "accepted", replayed: false })
    }
    expect((await server.snapshot(ada.room)).summary?.text).toBe(sent ? "AB" : "PAB")
  })
}

for (const delivered of [true, false]) {
  test(`a sent A leaves B at the caret with the ack ${delivered ? "delivered" : "lost"}`, () => {
    const server = new DraftServer("")
    const client = new SummaryOT(server.snapshot, "0")
    const request = write(client, range(0, 0, "A"), range(1, 0, "B"))
    const ack = server.submit(0, request)
    expect(server.snapshot.text).toBe("A")
    if (delivered) client.onAck(request, ack)
    const next = new DraftServer("", "second")
    const { selection } = client.rollover(next.snapshot, request, caret(2))
    expect(selection).toEqual(caret(1))
    if (!selection) throw new Error("Missing caret")
    client.onAck(request, ack)
    write(client, range(selection.head, 0, "C"))
    expect(save(next, client)).toBe("BC")
  })
}

test("a lost reply to cat dog before Send leaves only the later prefix in the next draft", () => {
  const first = new DraftServer("dog")
  const client = new SummaryOT(first.snapshot, "0")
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
    const client = new SummaryOT(first.snapshot, "0")
    write(client, range(0, 0, "cat "), range(0, 0, "big "))
    if (capital) client.applyLocal(range(0, 1, "B"))
    const next = new DraftServer("", "second")
    client.rollover(next.snapshot, "unsaved")
    expect(save(next, client)).toBe(capital ? "Big cat " : "big cat ")
  }
})

test("two valid pastes roll over without exceeding the request limit or splitting an emoji", () => {
  const server = new DraftServer("dog")
  const client = new SummaryOT(server.snapshot, "0")
  const a = "a".repeat(32_769)
  const b = `${"b".repeat(32_766)}🦊b`
  write(client, range(0, 0, a), range(a.length, 0, b))
  const next = new DraftServer("", "second")
  client.rollover(next.snapshot, "unsaved")
  expect(save(next, client)).toBe(a + b)
  expect(next.log.map(({ request }) => [...request.diff[0].insert].length)).toEqual([65_536, 1])
})

test("without a receipt both A and B stay queued", () => {
  for (const committed of [true, false]) {
    const server = new DraftServer("")
    const client = new SummaryOT(server.snapshot, "0")
    const request = write(client, range(0, 0, "A"), range(1, 0, "B"))
    if (committed) server.submit(0, request)
    else server.submit(1, write(new SummaryOT(server.snapshot, "0"), range(0, 0, "P")))
    const next = new DraftServer("", "second")
    const { unresolved } = client.rollover(next.snapshot, "unknown")
    expect(unresolved).toEqual(request)
    expect(unresolved?.diff[0].insert).toBe("A")
    expect(client.resend()).toBeNull()
    expect(client.text).toBe("AB")
    expect(next.snapshot.text).toBe("")
    expect(server.snapshot.text).toBe(committed ? "A" : "P")
  }
})

async function editors() {
  const prompts: string[] = []
  const server = await startRoom(0, async ({ text }) => void prompts.push(text))
  const room = freshRoom()
  async function join(name: string) {
    const { memberID, secret } = await server.join(room, name)
    return { room, memberID, secret }
  }
  const ada = await join("Ada")
  const bo = await join("Bo")
  const base = (await server.call("open", ada)) as Summary
  const client = new SummaryOT(base, ada.memberID)
  const update = (input: object) => server.call("update", input) as Promise<SummaryAck>
  const other = (version: string, change: TextDiff, seq?: number) =>
    update({ ...bo, draftID: base.draftID, version, diff: change, seq })
  return {
    server,
    ada,
    bo,
    base,
    client,
    prompts,
    update,
    other,
    async [Symbol.asyncDispose]() {
      await server.leave(ada)
      await server.leave(bo)
      await server.stop()
    },
  }
}

for (const delayed of [false, true]) {
  test(`a teammate sends A and only B rolls over with a ${delayed ? "delayed ack" : "replayed RPC input"}`, async () => {
    await using d = await editors()
    const { client, server, ada, bo } = d
    const a = write(client, range(0, 0, "A"), range(1, 0, "B"))
    const input = updateInput(ada, a)
    const ack = await d.update(input)
    await server.call("send", { ...bo, draftID: a.draftID })
    expect(d.prompts).toEqual(["Room summary from Bo\nA"])
    const reply = delayed ? ack : await d.update(input)
    expect(reply.replayed).toBe(!delayed)
    const next = (await server.call("open", ada)) as Summary
    if (delayed) {
      expect(client.rollover(next, "unknown").unresolved).toEqual(a)
      const other = write(new SummaryOT(d.base, bo.memberID), range(0, 0, "X"))
      expect(other.seq).toBe(a.seq)
      expect(client.onAck(other, { type: "request_expired" }).status).toBe("ignored")
      expect(client.rollover(next, other).unresolved).toEqual(a)
      const result = client.onAck(a, reply)
      expect(result.status).toBe("accepted")
      expect(result.send).toBeNull()
      expect(client.unresolved).toBeNull()
    } else {
      expect(client.onAck(input, reply).status).toBe("accepted")
    }
    const { send } = client.rollover(next, input)
    if (!send) throw new Error("Missing B")
    expect((await d.update(updateInput(ada, send))).text).toBe("B")
  })
}

test("open on the same version keeps the known next commit", async () => {
  await using d = await editors()
  for (const letter of "AB") {
    const edit = write(d.client, range(d.client.text.length, 0, letter))
    expect(d.client.onAck(edit, await d.update(updateInput(d.ada, edit))).status).toBe("accepted")
  }
  d.client.reset((await d.server.call("open", d.ada)) as Summary)
  const c = write(d.client, range(2, 0, "C"))
  const ack = await d.update(updateInput(d.ada, c))
  expect(ack.committedVersion).toBe(3)
  expect(d.client.onAck(c, { ...ack, committedVersion: 2 }).status).toBe("invalid_ack")
  expect(d.client.onAck(c, ack).status).toBe("accepted")
})

for (const buffered of [false, true]) {
  test(`Send sees the entire ${buffered ? "buffered" : "in-flight"} replacement across a teammate insertion`, async () => {
    await using d = await editors()
    const dog = await d.other("", range(0, 0, "dog"))
    const client = new SummaryOT(dog, d.ada.memberID)
    if (buffered) write(client, range(3, 0, "."))
    const initial = write(client, range(0, 3, "cat"))
    const bang = range(1, 0, "!")
    const saved = await d.other(dog.version, bang)
    const stale = await d.update(updateInput(d.ada, initial))
    expect(client.onAck(initial, stale).status).toBe("stale")
    client.onRemote({ draftID: dog.draftID, version: dog.version, diff: [bang] }, saved.version)
    if (buffered) {
      const period = write(client)
      client.onAck(period, await d.update(updateInput(d.ada, period)))
    }
    const edit = write(client)
    expect(edit.diff).toEqual([range(0, 1), range(2, 2, "cat")])
    const savedEdit = await d.update(updateInput(d.ada, edit))
    await d.server.call("send", { ...d.bo, draftID: dog.draftID })
    expect(d.prompts).toEqual([`Room summary from Bo\n!cat${buffered ? "." : ""}`])
    expect(client.onAck(edit, savedEdit).send).toBeNull()
  })
}

test("Enter sends AB and keeps C for the next draft before A is acknowledged", async () => {
  await using d = await editors()
  const { client, ada, server, update } = d
  const a = write(client, range(0, 0, "A"), range(1, 0, "B"))
  client.markSubmitBoundary()
  client.applyLocal(range(2, 0, "C"))
  expect(client.submission).toBeNull()
  client.onAck(a, await update(updateInput(ada, a)))
  const b = write(client)
  expect(b.diff).toEqual([range(1, 0, "B")])
  const ab = await update(updateInput(ada, b))
  expect(client.onAck(b, ab).send).toBeNull()
  expect(client.submission).toEqual({ draftID: ab.draftID, expectedVersion: ab.version })
  await server.call("send", { ...ada, ...client.submission })
  expect(d.prompts).toEqual(["Room summary from Ada\nAB"])
  const next = (await server.call("open", ada)) as Summary
  client.rollover(next, b)
  expect(client.text).toBe("C")
  const c = write(client)
  expect(c.seq).toBe(1)
  expect((await update(updateInput(ada, c))).text).toBe("C")
})

for (const [name, corrupt] of [
  ["legacy summary", ({ seq, committedVersion, memberID, replayed, ...summary }: SummaryAck) => summary],
  ["missing summary version", ({ version, ...rest }: SummaryAck) => rest],
  ["zero commit on an insertion", (ack: SummaryAck) => ({ ...ack, committedVersion: 0 })],
  ["wrong commit", (ack: SummaryAck) => ({ ...ack, committedVersion: 2 })],
  ["wrong seat", (ack: SummaryAck) => ({ ...ack, memberID: "other" })],
  ["wrong sequence", (ack: SummaryAck) => ({ ...ack, seq: 2 })],
] as const) {
  test(`rejects a ${name} without acknowledging the write`, async () => {
    await using d = await editors()
    const a = write(d.client, range(0, 0, "A"))
    const ack = await d.update(updateInput(d.ada, a))
    expect(d.client.onAck(a, corrupt(ack)).status).toBe("invalid_ack")
    expect(d.client.version).toBe("")
    expect(d.client.resend()).toEqual(a)
    expect(d.client.onAck(a, ack).status).toBe("accepted")
  })
}

test("previous request as credentials cannot replace seq 2 or save AA", async () => {
  await using d = await editors()
  const a = write(d.client, range(0, 0, "A"), range(1, 0, "B"))
  const previous = updateInput(d.ada, a)
  const first = await d.update(previous)
  d.client.onAck(a, first)
  const b = write(d.client)
  // @ts-expect-error A complete RPC input is not a credentials argument.
  const second = await d.update(updateInput(previous, b))
  expect(second).toMatchObject({ text: "AB", seq: 2 })
  expect(d.client.onAck(b, first).status).toBe("invalid_ack")
  expect(d.client.onAck(b, second).status).toBe("accepted")
  expect((await d.server.snapshot(d.ada.room)).summary?.text).toBe("AB")
})

if (Bun.which("opencode")) {
  test("OpenCode retries a lost acknowledgement and HTTP 503 with one seq and saves XAB", async () => {
    await using server = botChatServer()
    const { client, project, baseUrl, env } = await server.start()
    const { id: room, location } = await client.session.create({ location: { directory: project } })
    const at = { location }
    const rpc = client.rpc(Together)
    async function join() {
      const { memberID, secret } = (await retryUnavailable(() => rpc.join({ room }, at))) as Joined
      return { room, memberID, secret }
    }
    const ada = await join()
    const bo = await join()
    const base = (await rpc.open(ada, at)) as Summary
    const ot = new SummaryOT(base, ada.memberID)
    let attempts = 0
    const transport = OpenCode.make({
      baseUrl,
      headers: { authorization: `Basic ${btoa(`opencode:${env.OPENCODE_PASSWORD}`)}` },
      fetch: (async (url, init) => {
        const response = await fetch(url, init)
        if (response.ok && ++attempts <= 2) {
          await response.arrayBuffer()
          if (attempts === 1) throw new Error("lost reply")
          return new Response(null, { status: 503 })
        }
        return response
      }) as typeof fetch,
    }).rpc(Together)
    const a = write(ot, range(0, 0, "A"), range(1, 0, "B"))
    const saveA = () => transport.update(updateInput(ada, write(ot)), at)
    await expect(saveA()).rejects.toMatchObject({ reason: "Transport" })
    const after = (await rpc.open(bo, at)) as Summary
    const prefix = { draftID: base.draftID, version: after.version, diff: [range(0, 0, "X")] }
    const xa = (await rpc.update({ ...bo, ...prefix }, at)) as Summary
    expect(xa.text).toBe("XA")
    expect(ot.onRemote(prefix, xa.version).changes).toEqual([])
    await expect(saveA()).rejects.toMatchObject({ cause: { status: 503 } })
    expect(ot.resend()).toEqual(a)
    const replay = await saveA()
    expect(replay).toMatchObject({ seq: 1, replayed: true, text: "A", committedVersion: 1 })
    const other = new SummaryOT({ ...base, draftID: "other", text: "other" }, ada.memberID)
    other.onAck(a, replay)
    other.onRemote(prefix, xa.version)
    expect(other.text).toBe("other")
    const result = ot.onAck(a, replay, caret(2))
    expect(result.selection).toEqual(caret(3))
    expect(result.replayed).toBe(true)
    expect(ot.onAck(a, replay).send).toBeNull()
    expect(ot.onRemote(prefix, xa.version).changes).toEqual([])
    const b = write(ot)
    const ack = await rpc.update(updateInput(ada, b), at)
    expect(ot.onAck(b, ack).status).toBe("accepted")
    expect(ot.text).toBe("XAB")
    expect(((await rpc.snapshot({ room }, at)) as Snapshot).summary?.text).toBe("XAB")
  }, 30_000)
}

for (const outcome of ["stale_base", "saved", "unsaved"] as const) {
  test(
    outcome === "stale_base"
      ? "stale_base retries with a fresh seq"
      : `request_expired stays unresolved when ${outcome}`,
    async () => {
      await using d = await editors()
      const { client, ada, server, other, update } = d
      const a = write(client, range(0, 0, "A"), range(1, 0, "B"))
      const input = updateInput(ada, a)
      const version = outcome === "saved" ? (await update(input)).version : ""
      const xa = await other(version, range(0, 0, "X"))
      if (outcome === "unsaved") expect((await update(input)).committedVersion).toBeNull()
      for (let i = 1; i <= 65; i++) await other(xa.version, range(0, 0), i)
      const type = outcome === "stale_base" ? outcome : "request_expired"
      const failure = await update(input)
      expect(failure).toMatchObject({ type })
      if (type === "request_expired") {
        expect(client.onAck(input, failure).status).toBe("unresolved")
        expect(client.unresolved).toBe(a)
        expect(client.resend()).toBeNull()
        expect(client.text).toBe("AB")
        return
      }
      const { summary } = await server.snapshot(ada.room)
      if (!summary) throw new Error("no snapshot")
      client.rebase(input, summary, [range(0, 0, "X")])
      expect(write(client).seq).toBeGreaterThan(a.seq)
      while (client.resend()) {
        const edit = write(client)
        expect(client.onAck(edit, await update(updateInput(ada, edit))).status).toBe("accepted")
      }
      expect((await server.snapshot(ada.room)).summary?.text).toBe("XAB")
    },
  )
}

test("deleting all buffered typing leaves no empty write", () => {
  const server = new DraftServer("")
  const client = new SummaryOT(server.snapshot, "0")
  write(client, range(0, 0, "A"), range(1, 0, "B"), range(1, 1))
  expect(save(server, client)).toBe("A")
  expect(server.log).toHaveLength(1)
})

test("a rejected multi-range edit cancels Send and keeps later typing", () => {
  const server = new DraftServer("dog")
  const client = new SummaryOT(server.snapshot, "0")
  write(client, range(0, 3, "cat"))
  const bang = write(new SummaryOT(server.snapshot, "1"), range(1, 0, "!"))
  server.submit(1, bang)
  client.onRemote(bang, server.snapshot.version)
  const replacement = write(client)
  client.markSubmitBoundary()
  client.applyLocal(range(4, 0, "."))
  client.onReject(replacement)
  expect(save(server, client)).toBe("d!og.")
  expect(client.submission).toBeNull()
})

test("Send keeps a deletion between peer inserts and drains the next prefix before retry", async () => {
  await using d = await editors()
  const dog = await d.other("", range(0, 0, "dog"))
  const client = new SummaryOT(dog, d.ada.memberID)
  const deletion = write(client, range(0, 3))
  client.markSubmitBoundary()
  const ranges = [range(0, 0, "X"), range(3, 0, "Y")]
  const wrapped = await d.update({ ...d.bo, draftID: dog.draftID, version: dog.version, diff: ranges })
  for (let i = 1; i <= 65; i++) await d.other(wrapped.version, range(0, 0), i)
  expect(await d.update(updateInput(d.ada, deletion))).toMatchObject({ type: "stale_base" })
  const { summary } = await d.server.snapshot(d.ada.room)
  if (!summary) throw new Error("Missing snapshot")
  const prefix = range(0, 0, "!")
  const next = await d.other(summary.version, prefix)
  client.onRemote({ ...summary, diff: [prefix] }, next.version)
  const { send, selection } = client.rebase(deletion, summary, ranges, caret(0))
  expect(selection).toEqual(caret(3))
  if (!send) throw new Error("Lost deletion")
  expect(client.onAck(send, await d.update(updateInput(d.ada, send))).status).toBe("accepted")
  await d.server.call("send", { ...d.ada, ...client.submission })
  expect(d.prompts).toEqual(["Room summary from Ada\n!XY"])
})

test("after empty_draft a second Enter sends B", async () => {
  await using d = await editors()
  const dog = await d.other("", range(0, 0, "dog"))
  const client = new SummaryOT(dog, d.ada.memberID)
  client.markSubmitBoundary()
  const deletion = range(0, 3)
  const empty = await d.other(dog.version, deletion)
  client.onRemote({ ...dog, diff: [deletion] }, empty.version)
  expect(await d.server.call("send", { ...d.ada, ...client.submission })).toMatchObject({ type: "empty_draft" })
  expect(client.cancelSubmitBoundary()).toBeNull()
  const b = client.applyLocal(range(0, 0, "B"))
  if (!b) throw new Error("Missing write after empty_draft")
  client.markSubmitBoundary()
  client.onAck(b, await d.update(updateInput(d.ada, b)))
  await d.server.call("send", { ...d.ada, ...client.submission })
  expect(d.prompts).toEqual(["Room summary from Ada\nB"])
})

test("an opaque open followed by a peer commit excludes 2 and still accepts 3 and 4", async () => {
  await using d = await editors()
  const x = await d.other("", range(0, 0, "X"))
  const client = new SummaryOT((await d.server.call("open", d.ada)) as Summary, d.ada.memberID)
  const prefix = range(0, 0, "Y")
  const y = await d.other(x.version, prefix)
  client.onRemote({ ...x, diff: [prefix] }, y.version)
  const a = write(client, range(2, 0, "A"))
  const ack = await d.update(updateInput(d.ada, a))
  expect(ack.committedVersion).toBe(3)
  for (const committedVersion of [2, Number.MAX_SAFE_INTEGER])
    expect(client.onAck(a, { ...ack, committedVersion }).status).toBe("invalid_ack")
  expect(client.onAck(a, ack).status).toBe("accepted")
  const b = write(client, range(3, 0, "B"))
  const next = await d.update(updateInput(d.ada, b))
  expect(next.committedVersion).toBe(4)
  expect(client.onAck(b, next).status).toBe("accepted")
  expect(client.text).toBe("YXAB")
})

test("canceling Send releases both held pastes within the write limit", () => {
  const server = new DraftServer("")
  const client = new SummaryOT(server.snapshot, "0")
  client.markSubmitBoundary()
  const paste = "a".repeat(65_536)
  client.applyLocal(range(0, 0, paste))
  client.applyLocal(range(paste.length, 0, "🦊"))
  expect(client.cancelSubmitBoundary()?.diff).toEqual([range(0, 0, paste)])
  expect(save(server, client)).toBe(`${paste}🦊`)
})
