// Check 4: join from two directories, then read each directory's room.
import { client, Room, at } from "./lib.js"
const [dirA, dirB] = process.argv.slice(2)
const room = client().rpc(Room)
const retry = async (f) => { for (let i = 0; ; i++) try { return await f() } catch (e) { if (i > 20) throw e; await Bun.sleep(250) } }
await retry(() => room.join({ name: "ada" }, at(dirA)))
await retry(() => room.join({ name: "bo" }, at(dirB)))
for (const dir of [dirA, dirB]) {
  const s = await room.snapshot({}, at(dir))
  console.log(dir.replace(/.*\//, "<tmp>/"), { instance: s.instance, moduleID: s.moduleID, globalID: s.globalID, storageEntries: s.storage, members: s.members.map((m) => m.name) })
}
