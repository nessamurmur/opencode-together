// Shared bits for the spike's headless clients.
import { OpenCode } from "@opencode/client"

export const url = process.env.OC_URL ?? "http://127.0.0.1:4517"
const auth = "Basic " + Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString("base64")

export const client = (headers = {}) => OpenCode.make({ baseUrl: url, headers: { authorization: auth, ...headers } })

// Plain copy of plugin/rpc.js, so clients do not need @opencode/plugin installed.
const any = { type: "object" }
export const Room = {
  id: "together",
  methods: { join: { input: any, output: any }, say: { input: any, output: any }, beat: { input: any, output: any }, snapshot: { input: any, output: any } },
  events: { presence: { schema: any }, chat: { schema: any }, beat: { schema: any } },
}
export const at = (directory) => ({ location: { directory } })
