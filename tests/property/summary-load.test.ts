import { expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import type { DraftChange, Summary, SummaryAck } from "../../src/rpc.ts"
import { decode, type State } from "../../src/summary-draft.ts"
import { freshRoom, type Seat, startRoom } from "./support/room.ts"

type Reply = State["recent"][number]
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const word = gs.oneOf(gs.text({ codec: "utf-8", maxSize: 8 }), gs.sampledFrom(["", "🦊", "x", "日", "e\u0301"]))
const badNumber = gs.sampledFrom([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])

function digest(id: string, r: Reply) {
  return createHash("sha256")
    .update(JSON.stringify([id, r.memberID, r.seq, r.position, r.committedVersion, r.snapshot, r.editors, r.requestID]))
    .digest("hex")
}

function checkState(state: State) {
  const { version, recent, highest, draftID } = state
  expect(Number.isSafeInteger(version) && version >= 0).toBe(true)
  expect(recent.length).toBeLessThanOrEqual(64)
  const last = new Map<string, number>()
  let previous = 0
  for (const r of recent) {
    expect(r.checksum).toBe(digest(draftID, r))
    expect(Number.isSafeInteger(r.position) && r.position >= previous && r.position <= version).toBe(true)
    expect(r.committedVersion === null || r.committedVersion === r.position).toBe(true)
    expect(Number.isSafeInteger(r.seq) && r.seq > (last.get(r.memberID) ?? -1)).toBe(true)
    if (r.position === 0) expect(r.snapshot).toBe("")
    if (r.position === version) expect(r.snapshot).toBe(state.snapshot)
    last.set(r.memberID, r.seq)
    previous = r.position
  }
  for (const seq of Object.values(highest)) expect(Number.isSafeInteger(seq) && seq >= 0).toBe(true)
  for (const [id, seq] of last) expect(highest[id]).toBe(seq)
}

function recovery({ draftID, version, snapshot }: State) {
  return { stored: { draftID, version, snapshot, highest: {}, recent: [] }, horizon: version }
}

function valid(stored: State) {
  return { stored, horizon: Math.max(0, stored.version - 64, stored.recent[0]?.position ?? 0) }
}

// Recompute the checksum so each structural mutation has to fail on its own.
test("loading arbitrary replies checks their order, counters and boundaries even with matching checksums", () =>
  hegel.test((tc) => {
    const n = tc.draw(gs.integers({ minValue: 2, maxValue: 1_000 }), "position")
    const first = tc.draw(gs.integers({ minValue: 0, maxValue: 100 }), "seq")
    const snapshot = tc.draw(word, "snapshot")
    const seat = randomUUID()
    const draftID = randomUUID()
    const positions = [n - 1, n, n + 1]
    const recent = positions.map((position, i) => ({
      memberID: seat,
      seq: first + i,
      position,
      committedVersion: null,
      snapshot,
      editors: [],
      checksum: "",
    }))
    const base: State = { draftID, version: n + 1, snapshot, highest: { [seat]: first + 2 }, recent }
    function signed(change: (s: State) => void) {
      const s = json(base)
      change(s)
      for (const r of s.recent) r.checksum = digest(draftID, r)
      return s
    }
    const saved = signed(() => {})
    expect(decode(saved)).toEqual(valid(saved))
    const invalid = [
      signed((s) => {
        s.recent[0] = { ...s.recent[0], seq: first + 1 }
        s.recent[1] = { ...s.recent[1], seq: first }
      }),
      signed((s) => {
        s.recent[1] = { ...s.recent[1], seq: first }
      }),
      signed((s) => {
        s.recent[0].position = n
        s.recent[1].position = n - 1
      }),
      signed((s) => {
        s.recent[0].position = n - 1.5
      }),
      signed((s) => {
        s.recent[2].position = n + 2
      }),
      signed((s) => {
        s.recent[0].position = 0
        s.recent[0].snapshot = "x"
      }),
      signed((s) => {
        s.recent[1] = { ...s.recent[1], committedVersion: n - 1 }
      }),
      signed((s) => {
        s.recent[2].snapshot += "!"
      }),
      signed((s) => {
        s.highest[seat]++
      }),
      signed((s) => {
        s.highest[seat]--
      }),
      ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1].map((seq) =>
        signed((s) => {
          s.recent[0] = { ...s.recent[0], seq }
        }),
      ),
      ...["", "a".repeat(129)].map((requestID) =>
        signed((s) => {
          s.recent[0] = { ...s.recent[0], requestID }
        }),
      ),
    ]
    for (const value of invalid) expect(decode(value)).toEqual(recovery(saved))
    const oversized = signed((s) => {
      s.recent = Array.from({ length: 65 }, (_, seq) => ({ ...s.recent[0], seq }))
      s.highest[seat] = 64
    })
    expect(decode(oversized)).toEqual(recovery(saved))
    expect(decode({ ...saved, snapshotAt: n + 2 })).toEqual(recovery(saved))
    expect(decode({ ...saved, recent: [...saved.recent].reverse() })).toEqual(recovery(saved))
    saved.recent[0].checksum = "0".repeat(64)
    expect(decode(saved)).toEqual(recovery(saved))
  }))

const action = gs.record({
  writer: gs.integers({ minValue: 0, maxValue: 2 }),
  insert: word,
  kind: gs.sampledFrom(["replace", "legacy", "miss", "no-op", "edit"]),
  gap: gs.integers({ minValue: 1, maxValue: 30 }),
  label: gs.booleans(),
})

test(
  "loading arbitrary JSON mutations either decodes the draft or drops all retry data without applying a retry",
  () =>
    new hegel.Hegel(async (tc) => {
      const room = freshRoom()
      const server = await startRoom(0)
      const seats: Seat[] = []
      try {
        for (const name of ["Ada", "🦊", "Cy"]) {
          const { memberID, secret } = await server.join(room, name)
          seats.push({ room, memberID, secret })
        }
        const members = Reflect.get(globalThis, Symbol.for("opencode-together/presence@1")).get(room)
        const { live, attempts } = Reflect.get(globalThis, Symbol.for("opencode-together/summary@1"))
        const key = `summary/${room}/`
        const { draftID } = (await server.call("open", seats[0])) as Summary
        const write = (seat: Seat, change: DraftChange) =>
          server.call("update", { ...seat, draftID, ...change }) as Promise<SummaryAck>
        const writes: { seat: Seat; change: DraftChange; ack: SummaryAck }[] = []
        const size = tc.draw(gs.integers({ minValue: 0, maxValue: 100 }), "size")
        const actions = tc.draw(gs.arrays(action, { minSize: size, maxSize: size }), "writes")
        let version = ""
        let snapshot = ""
        let count = 0
        const highest: Record<string, number> = {}
        for (const { writer, insert, kind, gap, label } of actions) {
          const seat = seats[writer]
          const seq = kind === "legacy" ? undefined : (highest[seat.memberID] ?? -1) + gap
          const diff = {
            start: 0,
            remove: kind === "replace" ? snapshot.length : 0,
            insert: kind === "no-op" ? "" : insert || "a",
          }
          const change = {
            version,
            diff,
            seq,
            requestID: seq !== undefined && label ? String(seq) : undefined,
            expectedVersion: kind === "miss" ? "miss" : undefined,
          }
          const ack = await write(seat, change)
          if (kind !== "miss" && kind !== "no-op") {
            snapshot = diff.insert + snapshot.slice(diff.remove)
            count++
          }
          expect(ack.text).toBe(snapshot)
          version = ack.version
          if (seq !== undefined) highest[seat.memberID] = seq
          writes.push({ seat, change, ack })
        }
        const saved = json(await server.storage.get(key)) as State
        const identified = writes.filter((w) => w.change.seq !== undefined).slice(-64)
        expect(saved).toMatchObject({ draftID, version: count, snapshot, highest })
        expect(saved.recent.map((r) => [r.memberID, r.seq, r.snapshot])).toEqual(
          identified.map(({ seat, ack }) => [seat.memberID, ack.seq, ack.text]),
        )
        expect(Object.keys(saved).sort()).toEqual(["draftID", "highest", "recent", "snapshot", "version"])
        checkState(saved)
        const index = tc.draw(gs.integers({ minValue: 0, maxValue: Math.max(0, saved.recent.length - 1) }), "reply")
        const bad = tc.draw(badNumber, "invalid number")
        const mutations: object[] = [
          { ...saved, log: [] },
          { ...saved, sentBy: {} },
          { ...saved, highest: { ...highest, invalid: 0 } },
          { ...saved, recent: [null] },
          { ...saved, snapshotAt: count + 1 },
          { ...saved, highest: [] },
          { ...saved, recent: null },
          { ...saved, highest: { ...highest, [seats[0].memberID]: bad } },
          { ...saved, highest: { ...highest, [seats[1].memberID]: "1" } },
        ]
        for (const key of ["highest", "recent"]) mutations.push({ ...saved, [key]: undefined })
        for (const invalid of [false, [], null, undefined, "invalid"]) {
          const replaced = decode(json({ ...saved, draftID: invalid }))
          expect(replaced.stored.draftID).not.toBe(saved.draftID)
          expect(replaced).toEqual(recovery({ ...saved, draftID: replaced.stored.draftID }))
        }
        const r = saved.recent[index]
        if (r) {
          const patch = (fields: object) =>
            mutations.push({ ...saved, recent: saved.recent.with(index, { ...r, ...fields }) })
          for (const key of Object.keys(r)) if (key !== "requestID") patch({ [key]: undefined })
          patch({ snapshot: `${r.snapshot}!` })
          patch({ requestID: `${r.requestID}!` })
          patch({ checksum: r.checksum.slice(1) })
          patch({ seq: bad })
          patch({ position: bad })
          patch({ committedVersion: false })
          patch({ text: "WRONG" })
          patch({ hash: "old" })
          patch({ logLength: 1 })
          const editor = r.editors[0]
          patch({ editors: [{ ...editor, extra: 0 }] })
          patch({ editors: [{ ...editor, colour: { ...editor.colour, extra: 0 } }] })
          patch({ editors: [{ ...editor, initial: 7 }] })
          patch({ editors: [null] })
          patch({ editors: [{ ...editor, name: "changed" }] })
          mutations.push({ ...saved, recent: saved.recent.toSpliced(index, 0, r) })
        }
        if (saved.recent.length > 1) {
          const [a, b] = saved.recent
          if (a.position !== b.position || a.memberID === b.memberID)
            mutations.push({ ...saved, recent: [b, a, ...saved.recent.slice(2)] })
        }
        const changed = json(saved)
        if (r) {
          const edited = { ...r, requestID: "different" }
          edited.checksum = digest(draftID, edited)
          changed.recent[index] = edited
        } else changed.version++
        for (const invalid of [bad, "1", null, undefined]) {
          const recovered = recovery({ ...saved, version: snapshot ? 1 : 0 })
          expect(decode(json({ ...saved, version: invalid }))).toEqual(recovered)
        }
        for (const missing of [7, null, undefined, "\ud800"]) {
          expect(decode(json({ ...saved, snapshot: missing }))).toEqual(recovery({ ...saved, snapshot: "" }))
        }
        const failed = recovery(saved)
        for (const value of mutations) expect(decode(json(value))).toEqual(failed)
        const mutated = mutations[tc.draw(gs.integers({ minValue: 0, maxValue: mutations.length - 1 }), "mutation")]
        for (const [value, expected] of [
          [saved, valid(saved)],
          [mutated, failed],
          [changed, valid(changed)],
        ] as const) {
          live.delete(members)
          const input = JSON.parse(JSON.stringify(value))
          await server.storage.set(key, input)
          const before = (await server.snapshot(room)).summary
          expect(before).toMatchObject({ draftID, text: snapshot })
          if (expected.stored.version === count) expect(before?.version).toBe(version)
          const loaded = live.get(members)
          expect(loaded.log).toEqual([])
          expect({ stored: loaded.stored, horizon: loaded.horizon }).toEqual(expected)
          checkState(loaded.stored)
          const events = server.events.length
          for (const { seat, change, ack } of writes) {
            const exact = await write(seat, change)
            const retained = expected.stored.recent.some(
              (reply, i) =>
                reply.seq === change.seq &&
                reply.memberID === seat.memberID &&
                reply.checksum === saved.recent[i].checksum,
            )
            if (retained) expect(exact).toEqual({ ...ack, replayed: true })
            else expect(exact).toMatchObject({ type: expect.stringMatching(/^(request_expired|stale_base)$/) })
            if (change.seq !== undefined) {
              for (const base of [change.version, before?.version ?? ""]) {
                const changed = await write(seat, {
                  version: base,
                  seq: change.seq,
                  diff: { start: 0, remove: 0, insert: "changed" },
                  expectedVersion: before?.version,
                })
                expect(changed).toMatchObject({
                  type: retained ? "request_id_conflict" : expect.stringMatching(/^(request_expired|stale_base)$/),
                })
              }
            }
          }
          expect((await server.snapshot(room)).summary).toEqual(before)
          expect(server.events).toHaveLength(events)
          expect(JSON.stringify(await server.storage.get(key))).toBe(JSON.stringify(value))
        }
        for (const seat of seats) attempts.delete(members.get(seat.memberID))
        live.delete(members)
        await server.storage.set(key, saved)
        for (const { seat, change } of identified) {
          expect(await write(seat, change)).toMatchObject({ type: "request_expired" })
          expect(await write(seat, { ...change, version, diff: { start: 0, remove: 0, insert: "!" } })).toMatchObject({
            type: "request_expired",
          })
        }
        expect((await server.snapshot(room)).summary).toMatchObject({ text: snapshot, version })
      } finally {
        for (const seat of seats) await server.leave(seat)
        await server.stop()
      }
    })
      .settings({ testCases: 100 })
      .run(),
  60_000,
)
