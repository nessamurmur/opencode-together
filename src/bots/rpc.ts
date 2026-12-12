const object = { type: "object" } as const
const text = { type: "string", minLength: 1 } as const

export const botMethods = {
  listBots: { input: object, output: object },
  createBot: {
    input: { ...object, properties: { name: text, job: text }, required: ["name", "job"] },
    output: object,
  },
  deleteBot: { input: { ...object, properties: { id: text }, required: ["id"] }, output: object },
} as const
