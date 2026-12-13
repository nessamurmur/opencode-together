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
  const text = readFileSync(new URL(`../../tla/${file}`, import.meta.url), "utf8").replace(/\\\*.*$/gm, "")
  const declared = text.match(/vars == <<([\s\S]*?)>>/)
  if (!declared?.[1]) throw new Error(`${file} does not declare vars`)
  const vars = declared[1]
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
  const ops = new Map<string, string>()
  const marks = [...text.matchAll(/^([A-Za-z][A-Za-z0-9]*)(?:\([^)]*\))? ==/gm)]
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i]
    if (mark.index === undefined) continue
    const next = marks[i + 1]?.index ?? text.length
    ops.set(mark[1], text.slice(mark.index + mark[0].length, next))
  }
  const primes = (name: string, seen = new Set<string>()): string[] => {
    if (seen.has(name) || !ops.has(name)) return []
    seen.add(name)
    const body = ops.get(name) ?? ""
    const found = new Set(vars.filter((variable) => new RegExp(`\\b${variable}'\\s*(=|\\\\in)`).test(body)))
    for (const other of ops.keys()) {
      if (other !== name && new RegExp(`\\b${other}\\b`).test(body)) {
        for (const field of primes(other, seen)) found.add(field)
      }
    }
    return [...found]
  }
  const next = ops.get("Next") ?? ""
  const actions = [...new Set([...next.matchAll(/\b([A-Za-z][A-Za-z0-9]*)\b/g)].map((match) => match[1]))].filter(
    (name) => ops.has(name) && ((ops.get(name) ?? "").includes("'") || (ops.get(name) ?? "").includes("UNCHANGED")),
  )
  return { actions, primes }
}

test("the owner reference defines every field each LifetimeOwner action primes", () => {
  const { actions, primes } = spec("LifetimeOwner.tla")
  expect(actions.sort()).toEqual(Object.keys(ownerDefined).sort())
  const state = ownerInit()
  for (const action of actions) {
    const fields = ownerFields(state, action as OwnerAction, "other")
    expect(Object.keys(fields).sort(), action).toEqual(primes(action).sort())
  }
})

test("the queue reference defines every field each LifetimeQueue action primes", () => {
  const { actions, primes } = spec("LifetimeQueue.tla")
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
