// Check 6: hit the HTTP and WebSocket listeners the plugin's server part opened.
import { client, Room, at } from "./lib.js"
const s = await client().rpc(Room).snapshot({}, at(process.argv[2]))
console.log("plugin runtime:", s.runtime.bun ? `bun ${s.runtime.bun}` : "node", "execPath:", s.runtime.execPath.replace(/.*\//, "<bin>/"), "listeners:", s.listeners)
console.log("node:http  ->", (await (await fetch(`http://127.0.0.1:${s.listeners.nodeHttp}/`)).text()).trim())
console.log("Bun.serve  ->", (await (await fetch(`http://127.0.0.1:${s.listeners.bunServe}/`)).text()).trim())
const ws = new WebSocket(`ws://127.0.0.1:${s.listeners.bunServe}/`)
ws.onopen = () => ws.send("hello")
ws.onmessage = (m) => { console.log("WebSocket  ->", m.data); ws.close() }
