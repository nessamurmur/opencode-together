import { expect, test } from "bun:test"
import type { Seat } from "../../src/presence.ts"
import type { DraftChange, SummaryAck } from "../../src/rpc.ts"
import { fingerprint, SharedText, type TextUpdate } from "../../src/shared-text.ts"
import { freshRoom, startRoom } from "./support/room.ts"

const edit = (version: string, seq: number, insert = "x") => ({ version, seq, diff: { start: 0, remove: 0, insert } })

function reply(seat: Seat, change: DraftChange & { seq: number }, logLength: number) {
  const hash = fingerprint(seat, change)
  if (!hash) throw new Error("Missing fingerprint")
  return { memberID: seat.member.memberID, seq: change.seq, hash, editors: [], logLength, committedVersion: logLength }
}

async function draft(length: number) {
  const room = freshRoom()
  const server = await startRoom(0, async () => {})
  const { memberID, secret } = await server.join(room, "Ada")
  const seats = Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")).get(room)
  const seat: Seat = seats.get(memberID)
  const live = Reflect.get(globalThis, Symbol.for("opencode-together/summary@1")).live
  const draftID = "draft"
  const key = `summary/${room}/`
  const doc = new SharedText()
  let log: TextUpdate[] = []
  const versions = [""]
  for (let i = 0; i < length; i++) {
    const next = doc.append(log, seat, edit(versions[i], i))
    if (!next) throw new Error("Rejected edit")
    log = next
    versions.push(doc.view.version)
  }
  const credentials = { memberID, room, secret, draftID }
  return {
    seat,
    memberID,
    versions,
    log,
    async seed(fields: object) {
      live.delete(seats)
      await server.storage.set(key, { draftID, log, ...fields })
    },
    snapshot: async () => (await server.snapshot(room)).summary,
    saved: () => server.storage.get(key),
    update: (change: DraftChange) => server.call("update", { ...credentials, ...change }) as Promise<SummaryAck>,
    send: () => server.call("send", credentials),
    async [Symbol.asyncDispose]() {
      await server.leave(credentials)
      await server.stop()
    },
  }
}

test("65 persisted replies expire seq 1 and reject base 2 before the first save", async () => {
  await using d = await draft(66)
  const recent = d.versions.slice(1, -1).map((version, i) => reply(d.seat, edit(version, i + 1), i + 2))
  await d.seed({ recent, highest: { [d.memberID]: 65 }, horizon: 0 })
  const retry = await d.update(edit(d.versions[1], 1))
  const stale = await d.update(edit(d.versions[2], 66))
  expect([retry, stale]).toMatchObject([{ type: "request_expired" }, { type: "stale_base" }])
  expect(await d.update(edit(d.versions[2], 2))).toMatchObject({ replayed: true, text: "xxx" })
  expect(await d.update(edit(d.versions[3], 66))).toMatchObject({ committedVersion: 67 })
})

for (const damage of ["missing entry", "wrong predecessor"]) {
  test(`a ${damage} forces a snapshot instead of replaying an untrusted prefix`, async () => {
    await using d = await draft(3)
    const change = edit(d.versions[2], 2)
    if (damage === "missing entry") d.log.splice(1, 1)
    else d.log[1].version = d.versions[1]
    await d.seed({ recent: [reply(d.seat, change, 3)], highest: { [d.memberID]: 2 } })
    expect(await d.update(change)).toMatchObject({ type: "request_expired" })
    expect(await d.update(edit("", 3))).toMatchObject({ type: "stale_base" })
    const snapshot = new SharedText(d.log).view
    expect(await d.snapshot()).toMatchObject(snapshot)
    const fresh = edit(snapshot.version, 3)
    const ack = await d.update(fresh)
    expect(ack.text).toBe(`x${snapshot.text}`)
    await d.seed((await d.saved()) as object)
    expect(await d.update(fresh)).toEqual({ ...ack, replayed: true })
  })
}

for (const first of ["no-op", "missed condition", "Send"]) {
  test(`${first} as the first save keeps only 64 sequenced edits while preserving the document`, async () => {
    await using d = await draft(65)
    await d.seed({})
    if (first === "Send") await d.send()
    else if (first === "no-op") await d.update(edit(d.versions[65], 65, ""))
    else await d.update({ ...edit(d.versions[65], 65), expectedVersion: "" })
    expect(await d.saved()).toMatchObject({ horizon: 1, log: d.log })
    expect(await d.snapshot()).toMatchObject({ version: d.versions[65], text: "x".repeat(65) })
  })
}
