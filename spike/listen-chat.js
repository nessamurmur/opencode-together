// Prints room chat and roster events for argv[2] seconds, as a headless member would see them.
import { client, Room } from "./lib.js"
const room = client().rpc(Room)
room.events.on("presence", (e) => console.log(`${new Date().toISOString()} roster: ${e.data.members.map((m) => `${m.icon} ${m.name}`).join(" | ")}`))
room.events.on("chat", (e) => console.log(`${new Date().toISOString()} chat: ${e.data.icon} ${e.data.name}: ${e.data.text}`))
setTimeout(() => process.exit(0), Number(process.argv[2] ?? 60) * 1000)
