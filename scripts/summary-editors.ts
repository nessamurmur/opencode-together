import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { OpenCode } from "@opencode/client"
import { diff, type Summary, type SummaryEvent, Together } from "../src/rpc.ts"
import { openSeat, type Seat } from "../src/tui/seat.ts"

const home = mkdtempSync(join(tmpdir(), "together-summary-"))
const plugins = join(home, ".config", "opencode", "plugins")
const password = crypto.randomUUID()
mkdirSync(plugins, { recursive: true })
symlinkSync(resolve(import.meta.dir, ".."), join(plugins, "together"))
const server = Bun.spawn(["opencode", "serve", "--port", "0"], {
  cwd: home,
  env: { PATH: process.env.PATH, HOME: home, OPENCODE_PASSWORD: password },
  stdout: "pipe",
  stderr: "ignore",
})
const timeout = setTimeout(() => server.kill(), 30_000)
const seats: Seat[] = []
let unsubscribe: (() => void) | undefined
try {
  const reader = server.stdout.pipeThrough(new TextDecoderStream()).getReader()
  let output = ""
  while (!output.includes("\n")) {
    const { done, value } = await reader.read()
    if (done) throw new Error("Server did not start")
    output += value
  }
  const baseUrl = output.match(/listening on (http:\/\/\S+)/)?.[1]
  assert(baseUrl, "Missing server URL")
  const headers = { authorization: `Basic ${btoa(`opencode:${password}`)}` }
  const client = () => OpenCode.make({ baseUrl, headers })
  const host = client()
  const { id: room, location } = await host.session.create({ location: { directory: home } })
  const events: Summary[] = []
  const adaRpc = host.rpc(Together)
  unsubscribe = adaRpc.events.on("summary", ({ data }) => {
    const event = data as unknown as SummaryEvent
    if (event.room === room) events.push(event.summary)
  })
  async function member(name: string, rpc: typeof adaRpc) {
    const joined = Promise.withResolvers<void>()
    const seat = openSeat({
      room,
      location,
      name,
      rpc,
      onView(view) {
        if (view.status === "joined") joined.resolve()
        if (view.status === "failed") joined.reject(new Error(view.reason))
      },
    })
    seats.push(seat)
    await joined.promise
    return seat
  }
  const ada = await member("Ada", adaRpc)
  const bo = await member("Bo", client().rpc(Together))
  const initial = await ada.open()
  async function checkEditors(names: string[], members: number) {
    const snapshot = await ada.snapshot()
    assert.equal(snapshot.members.length, members)
    assert(snapshot.summary)
    assert.equal(snapshot.summary.draftID, initial.draftID)
    assert.deepEqual(snapshot.summary.editors.map((m) => m.name).sort(), names)
    for (let i = 0; !events.length && i < 100; i++) await Bun.sleep(25)
    assert.deepEqual(events.shift(), snapshot.summary)
    console.log(`PASS: ${members} in the room. Event and snapshot show ${names.join(", ")}`)
  }
  await checkEditors(["Ada"], 2)
  const both = await bo.open()
  assert.deepEqual(await bo.open(), both)
  await checkEditors(["Ada", "Bo"], 2)
  await bo.stop()
  await checkEditors(["Ada"], 1)
  const { draftID, version, text } = initial
  const edited = await ada.update(draftID, { version, diff: diff(text, "Ready") })
  assert.equal(edited.text, "Ready")
  assert.deepEqual(await ada.update(draftID, { version, expectedVersion: version, diff: diff(text, "Late") }), edited)
  assert.deepEqual(await ada.send(draftID, version), edited)
  const sent = await ada.send(draftID, edited.version)
  assert.equal(sent.sentBy?.name, "Ada")
  assert.equal(sent.text, edited.text)
  console.log("PASS: Ada edited and sent the shared draft.")
} catch (error) {
  console.error(
    error instanceof Error
      ? error.message.replaceAll(home, "<temp>").replaceAll(password, "<redacted>")
      : "Summary check failed",
  )
  process.exitCode = 1
} finally {
  unsubscribe?.()
  await Promise.all(seats.map((seat) => seat.stop()))
  clearTimeout(timeout)
  server.kill()
  await server.exited
  rmSync(home, { recursive: true, force: true })
}
