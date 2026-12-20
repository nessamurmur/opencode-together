import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import {
  type OwnerAction,
  ownerAct,
  ownerDefined,
  ownerFields,
  ownerInit,
  type QueueAction,
  queueDefined,
  queueFields,
  queueInit,
  sweeperAnnounces,
} from "./support/lifetime-ref.ts"

function spec(file: string) {
  const text = readFileSync(new URL(`../../quint/${file}`, import.meta.url), "utf8").replace(/\/\/.*$/gm, "")
  const ops = new Map<string, string>()
  const declared = new Set<string>()
  for (const [, kind, name, body] of text.matchAll(
    /^ {2}(?:pure )?(action|def) (\w+).*? = ([\s\S]*?)(?=^ {2}\w|^})/gm,
  )) {
    ops.set(name, body)
    if (kind === "action") declared.add(name)
  }
  const step = ops.get("step") ?? ""
  const actions = [...declared].filter((name) => new RegExp(`\\b${name}\\b`).test(step))

  // Each State spread names the fields written on that path. Include updates
  // in helpers such as Turn and Watch, but skip fresh records such as events.
  const primes = (name: string, seen = new Set<string>()): string[] => {
    if (seen.has(name)) return []
    seen.add(name)
    const body = ops.get(name) ?? ""
    const found = new Set<string>()
    for (const [, update] of body.matchAll(/\{\s*\.\.\.\w+,([^{}]*)\}/g)) {
      for (const [, key] of update.matchAll(/\b(\w+)\s*:/g)) found.add(key)
    }
    for (const [, helper] of body.matchAll(/\b(\w+)\s*\(/g)) {
      if (ops.has(helper)) {
        for (const field of primes(helper, seen)) found.add(field)
      }
    }
    return [...found]
  }
  return { actions, primes }
}

test("the owner reference defines every field each LifetimeOwner action primes", () => {
  const { actions, primes } = spec("LifetimeOwner.qnt")
  expect(actions.sort()).toEqual(Object.keys(ownerDefined).sort())
  const state = ownerInit()
  for (const action of actions) {
    const fields = ownerFields(state, action as OwnerAction, "other")
    expect(Object.keys(fields).sort(), action).toEqual(primes(action).sort())
  }
})

test("the queue reference defines every field each LifetimeQueue action primes", () => {
  const { actions, primes } = spec("LifetimeQueue.qnt")
  expect(actions.sort()).toEqual(Object.keys(queueDefined).sort())
  const state = queueInit()
  for (const action of actions) {
    const fields = queueFields(state, action as QueueAction)
    expect(Object.keys(fields).sort(), action).toEqual(primes(action).sort())
  }
})

test("a foreign sweep that stops during a held save omits the summary event", () => {
  let state = ownerInit()
  state = ownerAct(state, "Expire")
  state = ownerAct(state, "Stop", "home")
  state = ownerAct(state, "Setup", "home")
  state = ownerAct(state, "Sweep", "other", sweeperAnnounces)
  state = ownerAct(state, "Announce")
  state = ownerAct(state, "AdmitEdit")
  state = ownerAct(state, "Stop", "other", sweeperAnnounces)
  const released = ownerFields(state, "ReleaseSave")
  expect(released).toMatchObject({
    held: false,
    version: 2,
    published: false,
    out: { kind: "none" },
    oHist: [2],
    docOps: [2],
  })
  expect(released.pos).toMatchObject({ owner: "home", order: 0 })
})

test("a foreign sweep that reloads the owner keeps the previous lifetime", () => {
  let state = ownerInit()
  state = ownerAct(state, "Expire")
  state = ownerAct(state, "Stop", "home")
  state = ownerAct(state, "Setup", "home")
  state = ownerAct(state, "Sweep", "other", sweeperAnnounces)
  state = ownerAct(state, "Announce")
  state = ownerAct(state, "AdmitEdit")
  state = ownerAct(state, "ReleaseSave")
  state = ownerAct(state, "Stop", "home")
  state = ownerAct(state, "Setup", "home")
  const reply = ownerFields(state, "CatchUp")
  expect(reply.out).toEqual({ kind: "catchUp", life: 2, order: 2, occ: true, ops: [2], via: "home" })
  expect(reply.docOps).toEqual([2])
  expect(state.oHist).toEqual([])
  expect(state.oLife).toBe(3)
})
