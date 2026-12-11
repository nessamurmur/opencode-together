// Check 3, slow consumer: open /api/event on a raw socket and stop reading from it for STALL seconds.
// Reports whether the server ended the stream and how many beat events arrived once reading resumed.
// Usage: bun stall.js [stallSeconds=25]
import net from "node:net"
const stall = Number(process.argv[2] ?? 25) * 1000
const auth = Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString("base64")
const sock = net.connect(4517, "127.0.0.1", () =>
  sock.write(`GET /api/event HTTP/1.1\r\nHost: 127.0.0.1:4517\r\nAuthorization: Basic ${auth}\r\nAccept: text/event-stream\r\n\r\n`))
let bytes = 0, beats = 0, text = "", closedAt
const t0 = Date.now()
sock.on("data", (d) => { bytes += d.length; text += d.toString(); beats += (d.toString().match(/rpc\.together\.beat/g) ?? []).length })
sock.on("close", () => { closedAt = Date.now() - t0 })
setTimeout(() => { sock.pause(); console.log(`paused reading at ${Date.now() - t0}ms after ${bytes} bytes`) }, 1500)
setTimeout(() => { sock.resume(); console.log(`resumed at ${Date.now() - t0}ms`) }, 1500 + stall)
setTimeout(() => {
  console.log(`after resume: bytes=${bytes} beatEvents=${beats} serverClosed=${closedAt !== undefined ? `yes at ${closedAt}ms` : "no"}`)
  console.log("last 300 bytes:", JSON.stringify(text.slice(-300)))
  process.exit(0)
}, 1500 + stall + 5000)
