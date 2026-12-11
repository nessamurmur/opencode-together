import { Rpc } from "@opencode/plugin/rpc"

const object = { type: "object" }
const auth = {
  type: "object",
  properties: { memberID: { type: "string" }, secret: { type: "string" } },
  required: ["memberID", "secret"],
}

export const Room = Rpc.define({
  id: "together",
  methods: {
    join: {
      input: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      output: object,
    },
    say: {
      input: { ...auth, properties: { ...auth.properties, text: { type: "string" } }, required: [...auth.required, "text"] },
      output: object,
    },
    beat: {
      input: { ...auth, properties: { ...auth.properties, seq: { type: "number" }, sentAt: { type: "number" } } },
      output: object,
    },
    snapshot: { input: object, output: object },
  },
  events: {
    presence: { schema: object },
    chat: { schema: object },
    beat: { schema: object },
  },
})
