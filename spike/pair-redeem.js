// Check 1 helper: make a pairing code with the password, then redeem it the way a joiner would (no password).
// Writes the session token to the file given as argv[2] (mode 600) and never prints secrets.
import { OpenCode } from "@opencode/client"
import { client, url } from "./lib.js"
import { writeFileSync } from "node:fs"
const { code, expires_in } = await client().server.pair()
const anon = OpenCode.make({ baseUrl: url })
const { token } = await anon.server.connect({ code })
writeFileSync(process.argv[2], token, { mode: 0o600 })
console.log(`pair: code=<redacted> expires_in=${expires_in}s; redeemed without password -> token=<redacted> (${token.length} chars)`)
const again = await anon.server.connect({ code }).then(() => "accepted", (e) => `rejected (${e.status ?? ""} ${e.message})`)
console.log(`redeem same code again: ${again}`)
const info = await OpenCode.make({ baseUrl: url, headers: { authorization: "Basic " + Buffer.from(`opencode:${token}`).toString("base64") } }).server.info()
console.log(`API with token as Basic password: server.info ok, version=${info.version}`)
const nope = await OpenCode.make({ baseUrl: url }).server.info().then(() => "ok", (e) => `rejected (${e.status ?? ""} ${e.message})`)
console.log(`API with no credential: ${nope}`)
