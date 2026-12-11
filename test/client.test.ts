import { expect, test } from "bun:test"
import { retryUnavailable } from "../src/client.ts"

const failing = (errors: unknown[], value: string) => {
  let calls = 0
  const call = async () => {
    const error = errors[calls++]
    if (error) throw error
    return value
  }
  return { call, calls: () => calls }
}

test("retries while the plugin is unavailable, then returns the result", async () => {
  const sleeps: number[] = []
  const unavailable = { type: "rpc.unavailable", message: "RPC is unavailable: together" }
  const rpc = failing([unavailable, unavailable], "joined")
  const result = await retryUnavailable(rpc.call, { sleep: async (ms) => void sleeps.push(ms) })
  expect(result).toBe("joined")
  expect(rpc.calls()).toBe(3)
  expect(sleeps).toEqual([250, 250])
})

test("does not retry any other error", async () => {
  const sleeps: number[] = []
  const notMember = { type: "not_member", message: "Not in this room; join again" }
  const rpc = failing([notMember], "said")
  await expect(retryUnavailable(rpc.call, { sleep: async (ms) => void sleeps.push(ms) })).rejects.toBe(notMember)
  expect(rpc.calls()).toBe(1)
  expect(sleeps).toEqual([])
})

test("throws the last error when the attempts run out", async () => {
  const errors = [1, 2, 3, 4].map((n) => ({ type: "rpc.unavailable", message: `attempt ${n}` }))
  const rpc = failing(errors, "never")
  await expect(retryUnavailable(rpc.call, { attempts: 3, delayMs: 1, sleep: async () => {} })).rejects.toBe(errors[2])
  expect(rpc.calls()).toBe(3)
})
