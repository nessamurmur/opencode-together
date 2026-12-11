// Check 3: N clients each send RATE presence beats per second through the room RPC for SECONDS.
// Every client has its own /api/event stream and counts the beats it receives from everyone.
// Usage: bun throughput.js <dir> [clients=3] [rate=4] [seconds=60] [stallMs=0]
// stallMs > 0 makes client 0 stop reading its stream for that long halfway through (a slow consumer).
import { client, Room, at } from "./lib.js"
const [dir, n = 3, rate = 4, seconds = 60, stallMs = 0] = [process.argv[2], ...process.argv.slice(3).map(Number)]
const clients = []
for (let i = 0; i < n; i++) {
  const room = client().rpc(Room)
  const me = await room.join({ name: `bot${i}` }, at(dir))
  const c = { i, room, me, sent: 0, got: new Set(), lat: [], errors: [], locations: new Set(), ended: false }
  const ac = new AbortController()
  c.stop = () => ac.abort()
  ;(async () => {
    try {
      for await (const ev of room.events.subscribe("beat", { signal: ac.signal })) {
        c.got.add(`${ev.data.memberID}:${ev.data.seq}`)
        c.lat.push(Date.now() - ev.data.sentAt)
        c.locations.add(ev.location?.directory ?? "none")
        if (i === 0 && stallMs && !c.stalled && c.lat.length > rate * n * seconds / 2) { c.stalled = true; await Bun.sleep(stallMs) }
      }
    } catch (e) { if (!ac.signal.aborted) c.errors.push(String(e?.message ?? e)) }
    c.ended = !ac.signal.aborted
  })()
  clients.push(c)
}
await Bun.sleep(1000) // let streams connect
const t0 = Date.now()
await Promise.all(clients.map(async (c) => {
  for (let seq = 0; Date.now() - t0 < seconds * 1000; seq++) {
    const due = t0 + seq * (1000 / rate)
    if (due > Date.now()) await Bun.sleep(due - Date.now())
    c.room.beat({ ...c.me, seq, sentAt: Date.now() }, at(dir)).then(() => c.sent++, (e) => c.errors.push("send " + e.message))
  }
}))
await Bun.sleep(2000 + stallMs) // drain
const total = clients.reduce((s, c) => s + c.sent, 0)
const pct = (a, p) => a.sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))]
console.log(`clients=${n} rate=${rate}/s each duration=${seconds}s stallMs=${stallMs} totalSent=${total}`)
for (const c of clients) {
  console.log(`client${c.i}: sent=${c.sent} received=${c.got.size}/${total} dropped=${total - c.got.size} p50=${pct(c.lat, 0.5)}ms p99=${pct(c.lat, 0.99)}ms max=${Math.max(...c.lat)}ms streamEnded=${c.ended} errors=${JSON.stringify(c.errors.slice(0, 3))} eventLocations=${[...c.locations].map((d) => d.replace(/.*\//, "<tmp>/"))}`)
  c.stop()
}
process.exit(0)
