// One function per action in LifetimeOwner.tla and LifetimeQueue.tla.
// Each returns only the variables that action primes.

export type Pos = { map: number; owner: string; life: number; order: number }
export type Out = { kind: string; life?: number; order?: number; occ?: boolean; ops?: number[]; via?: string }
export type Owner = {
  up: string[]
  live: number
  phys: number
  map: number
  maps: number
  pos: Pos
  lives: number
  elife: number
  job: string
  held: boolean
  saved: number
  admit: number
  version: number
  cache: string
  cmap: number
  docOps: number[]
  docImpl: number
  impl: number
  out: Out
  oLife: number
  oOrder: number
  oHist: number[]
  seen: number
  old: number[]
  published: boolean
  stopOk: boolean
  steps: number
}

const noPos = (): Pos => ({ map: 0, owner: "none", life: 0, order: 0 })
const noOut = (): Out => ({ kind: "none" })

export function ownerInit(): Owner {
  return {
    up: ["home", "other"],
    live: 2,
    phys: 2,
    map: 1,
    maps: 1,
    pos: { map: 1, owner: "home", life: 1, order: 5 },
    lives: 1,
    elife: 0,
    job: "none",
    held: false,
    saved: 0,
    admit: 1,
    version: 1,
    cache: "live",
    cmap: 1,
    docOps: [1],
    docImpl: 1,
    impl: 1,
    out: noOut(),
    oLife: 1,
    oOrder: 5,
    oHist: [1],
    seen: 0,
    old: [],
    published: true,
    stopOk: true,
    steps: 0,
  }
}

export const ownerDefined = {
  Join: [
    "live",
    "phys",
    "map",
    "maps",
    "pos",
    "lives",
    "elife",
    "job",
    "docOps",
    "docImpl",
    "steps",
    "out",
    "oLife",
    "oOrder",
    "oHist",
    "seen",
    "old",
  ],
  Leave: [
    "live",
    "phys",
    "map",
    "pos",
    "lives",
    "elife",
    "job",
    "docOps",
    "docImpl",
    "steps",
    "out",
    "oLife",
    "oOrder",
    "oHist",
    "seen",
    "old",
  ],
  Expire: ["live", "steps", "out", "oLife", "oOrder", "oHist", "seen", "old"],
  Announce: ["pos", "lives", "elife", "job", "docOps", "docImpl", "out", "oOrder", "seen"],
  AdmitEdit: ["pos", "lives", "elife", "held", "saved", "admit", "cache", "cmap", "docOps", "docImpl", "steps", "out"],
  ReleaseSave: [
    "pos",
    "lives",
    "elife",
    "held",
    "version",
    "cache",
    "docOps",
    "docImpl",
    "out",
    "oOrder",
    "oHist",
    "seen",
    "published",
  ],
  CatchUp: ["pos", "lives", "elife", "cache", "cmap", "docOps", "docImpl", "out", "seen", "steps"],
  Sweep: ["phys", "map", "pos", "lives", "elife", "job", "docOps", "docImpl", "steps", "out"],
  Stop: ["up", "pos", "docOps", "stopOk", "steps", "out", "oLife", "oOrder", "oHist", "seen", "old"],
  Setup: ["up", "impl", "steps", "out"],
} as const

export type OwnerAction = keyof typeof ownerDefined
type Patch = Partial<Owner>
type Announcer = (s: Owner, copy: string) => string

function pick(action: OwnerAction, state: Owner, patch: Patch): Partial<Owner> {
  const source = { ...state, ...patch }
  return Object.fromEntries(ownerDefined[action].map((key) => [key, source[key]]))
}

function turn(s: Owner): Patch {
  return {
    oLife: s.oLife + 1,
    oOrder: 0,
    oHist: [],
    old: s.seen === 0 ? s.old : [...s.old, s.seen],
    seen: 0,
  }
}

function stamped(s: Owner, by: string, mp: number, lv: number, ch: string, cm: number, dops: number[], dimpl: number) {
  const cached = ch === "live" && cm === mp && mp !== 0
  const rebuild = lv > 0 && cached && dimpl !== s.impl
  const keeps = s.pos.life !== 0 && s.pos.map === mp
  const created = lv > 0 && !keeps
  const unseen = lv === 0 && s.elife === 0
  return {
    pos: lv === 0 ? noPos() : created ? { map: mp, owner: by, life: s.lives + 1, order: 0 } : s.pos,
    lives: created || unseen ? s.lives + 1 : s.lives,
    elife: lv > 0 ? 0 : unseen ? s.lives + 1 : s.elife,
    docOps: rebuild && !keeps ? [] : dops,
    docImpl: rebuild ? s.impl : dimpl,
    cached: lv > 0 && cached,
  }
}

export function recordedAnnouncer(s: Owner, _copy: string) {
  return s.pos.life !== 0 && s.up.includes(s.pos.owner) ? s.pos.owner : "none"
}

export function sweeperAnnounces(_s: Owner, copy: string) {
  return copy
}

function stopsRoom(s: Owner, copy: string) {
  return s.pos.life !== 0 && s.pos.owner === copy
}

function apply(state: Owner, patch: Patch): Owner {
  return { ...state, ...patch }
}

export function ownerAct(
  state: Owner,
  action: OwnerAction,
  copy = "home",
  announcer: Announcer = recordedAnnouncer,
): Owner {
  return apply(state, ownerFields(state, action, copy, announcer))
}

export function ownerFields(
  state: Owner,
  action: OwnerAction,
  copy = "home",
  announcer: Announcer = recordedAnnouncer,
) {
  const s = state
  if (action === "Expire") {
    const live = Math.max(0, s.live - 1)
    return pick(action, s, { live, steps: s.steps + 1, out: noOut(), ...(live === 0 ? turn(s) : {}) })
  }
  if (action === "Stop") {
    const hit = stopsRoom(s, copy)
    const cached = s.cache === "live" && s.cmap === s.pos.map
    const docOps = hit && cached ? [] : s.docOps
    const pos = hit ? noPos() : s.pos
    const homeOk = s.live === 0 || (pos.life === 0 && (!cached || docOps.length === 0))
    const stopOk = s.stopOk && (copy === "home" ? homeOk : pos === s.pos && docOps === s.docOps)
    const ended = copy === "home" && s.live > 0
    return pick(action, s, {
      up: s.up.filter((item) => item !== copy),
      pos,
      docOps,
      stopOk,
      steps: s.steps + 1,
      out: noOut(),
      ...(ended ? turn(s) : {}),
    })
  }
  if (action === "Setup") {
    return pick(action, s, { up: s.up.includes(copy) ? s.up : [...s.up, copy], steps: s.steps + 1, out: noOut() })
  }
  if (action === "Sweep") {
    const map = s.live === 0 ? 0 : s.map
    const by = announcer(s, copy)
    const stamp = stamped(s, by, map, s.live, s.cache, s.cmap, s.docOps, s.docImpl)
    return pick(action, s, {
      phys: s.live,
      map,
      steps: s.steps + 1,
      out: noOut(),
      ...(by === "none"
        ? {}
        : {
            pos: stamp.pos,
            lives: stamp.lives,
            elife: stamp.elife,
            docOps: stamp.docOps,
            docImpl: stamp.docImpl,
            job: by,
          }),
    })
  }
  if (action === "Announce") {
    const stamp = stamped(s, s.job, s.map, s.live, s.cache, s.cmap, s.docOps, s.docImpl)
    const occ = s.live > 0
    const pos = occ ? { ...stamp.pos, order: stamp.pos.order + 1 } : stamp.pos
    const life = occ ? pos.life : stamp.elife
    return pick(action, s, {
      pos,
      lives: stamp.lives,
      elife: stamp.elife,
      job: "none",
      docOps: stamp.docOps,
      docImpl: stamp.docImpl,
      out: { kind: "presence", life, order: pos.order, occ, ops: [], via: s.job },
      oOrder: occ ? s.oOrder + 1 : s.oOrder,
      seen: s.seen === 0 ? life : s.seen,
    })
  }
  if (action === "AdmitEdit") {
    const miss = !(s.cache === "live" && s.cmap === s.map)
    const stamp = stamped(s, "home", s.map, s.live, s.cache, s.cmap, miss ? [] : s.docOps, miss ? s.impl : s.docImpl)
    return pick(action, s, {
      pos: stamp.pos,
      lives: stamp.lives,
      elife: stamp.elife,
      docOps: [...stamp.docOps, s.version + 1],
      docImpl: stamp.docImpl,
      saved: stamp.pos.life,
      cache: "held",
      cmap: s.map,
      held: true,
      admit: s.oLife,
      steps: s.steps + 1,
      out: noOut(),
    })
  }
  if (action === "ReleaseSave") {
    const ch = s.saved === s.pos.life ? "live" : "none"
    const stamp = stamped(s, "home", s.map, s.live, ch, s.cmap, s.docOps, s.docImpl)
    const op = s.version + 1
    const send = stamp.cached && stamp.docOps.length > 0 && stamp.docOps.at(-1) === op
    const due = s.admit === s.oLife
    const pos = send ? { ...stamp.pos, order: stamp.pos.order + 1 } : stamp.pos
    return pick(action, s, {
      pos,
      lives: stamp.lives,
      elife: stamp.elife,
      docOps: stamp.docOps,
      docImpl: stamp.docImpl,
      cache: ch,
      held: false,
      version: s.version + 1,
      out: send ? { kind: "summary", life: pos.life, order: pos.order, occ: true, ops: [], via: "home" } : noOut(),
      seen: send && s.seen === 0 ? pos.life : s.seen,
      oOrder: due ? s.oOrder + 1 : s.oOrder,
      oHist: due ? [...s.oHist, op] : s.oHist,
      published: send === due,
    })
  }
  if (action === "CatchUp") {
    const hit = s.cache === "live" && s.cmap === s.map && s.map !== 0
    const install = !hit && s.map !== 0
    const ch = install ? "live" : s.cache
    const cm = install ? s.map : s.cmap
    const stamp = stamped(s, "home", s.map, s.live, ch, cm, hit ? s.docOps : [], hit ? s.docImpl : s.impl)
    const occ = s.live > 0
    const life = occ ? stamp.pos.life : stamp.elife
    return pick(action, s, {
      pos: stamp.pos,
      lives: stamp.lives,
      elife: stamp.elife,
      docOps: stamp.docOps,
      docImpl: stamp.docImpl,
      cache: ch,
      cmap: cm,
      out: {
        kind: "catchUp",
        life,
        order: occ ? stamp.pos.order : 0,
        occ,
        ops: stamp.cached ? stamp.docOps : [],
        via: "home",
      },
      seen: s.seen === 0 ? life : s.seen,
      steps: s.steps + 1,
    })
  }
  if (action === "Join" || action === "Leave") {
    const live = action === "Join" ? s.live + 1 : s.live - 1
    const replaced = action === "Join" && s.live === 0
    const emptied = action === "Leave" && s.live === 1
    const map = replaced ? s.maps + 1 : emptied ? 0 : s.map
    const stamp = stamped(s, "home", map, live, s.cache, s.cmap, s.docOps, s.docImpl)
    return pick(action, s, {
      live,
      phys: action === "Join" ? live : s.phys - 1,
      map,
      ...(action === "Join" ? { maps: replaced ? s.maps + 1 : s.maps } : {}),
      pos: stamp.pos,
      lives: stamp.lives,
      elife: stamp.elife,
      docOps: stamp.docOps,
      docImpl: stamp.docImpl,
      job: "home",
      steps: s.steps + 1,
      out: noOut(),
      ...(replaced || emptied ? turn(s) : {}),
    })
  }
  const _never: never = action
  return _never
}

export type Queue = {
  live: boolean
  mapOn: boolean
  q: number
  mapCur: number
  tailCur: number
  lives: number
  seenE: number
  past: number[]
  carried: boolean
  steps: number
}

export function queueInit(): Queue {
  return { live: true, mapOn: true, q: 0, mapCur: 0, tailCur: 0, lives: 0, seenE: 0, past: [], carried: true, steps: 0 }
}

export const queueDefined = {
  Leave: ["q", "steps", "live", "mapOn", "mapCur", "tailCur", "lives", "seenE", "carried"],
  Expire: ["live", "steps"],
  Sweep: ["q", "steps", "live", "mapOn", "mapCur", "tailCur", "lives", "seenE", "carried"],
  Join: ["live", "mapOn", "q", "mapCur", "tailCur", "seenE", "past", "steps"],
  Enqueue: ["q", "steps"],
  Drain: ["q", "mapCur", "tailCur", "lives", "seenE", "past", "carried"],
} as const

export type QueueAction = keyof typeof queueDefined

function qpick(action: QueueAction, state: Queue, patch: Partial<Queue>): Partial<Queue> {
  const source = { ...state, ...patch }
  return Object.fromEntries(queueDefined[action].map((key) => [key, source[key]]))
}

function emptyStamp(s: Queue, on: boolean, mc: number, pending: number, tc: number, records = true) {
  const found = on && mc !== 0 ? mc : pending > 0 && tc !== 0 ? tc : 0
  const l = found !== 0 ? found : s.lives + 1
  const anchored = on || pending > 0
  return {
    l,
    lives: found !== 0 ? s.lives : s.lives + 1,
    mapCur: on && records ? l : on ? mc : 0,
    tailCur: pending > 0 ? l : tc,
    carried: s.seenE === 0 || l === s.seenE || !anchored,
  }
}

export function queueFields(state: Queue, action: QueueAction, records = true, clears = true) {
  const s = state
  if (action === "Leave") {
    const stamp = emptyStamp(s, false, 0, s.q + 1, s.tailCur, records)
    return qpick(action, s, {
      q: s.q + 1,
      steps: s.steps + 1,
      live: false,
      mapOn: false,
      mapCur: stamp.mapCur,
      tailCur: stamp.tailCur,
      lives: stamp.lives,
      seenE: s.seenE === 0 ? stamp.l : s.seenE,
      carried: stamp.carried,
    })
  }
  if (action === "Expire") return qpick(action, s, { live: false, steps: s.steps + 1 })
  if (action === "Sweep") {
    const inherited = s.tailCur !== 0 ? s.tailCur : s.mapCur
    const stamp = emptyStamp(s, false, 0, s.q + 1, inherited, records)
    return qpick(action, s, {
      q: s.q + 1,
      steps: s.steps + 1,
      live: false,
      mapOn: false,
      mapCur: stamp.mapCur,
      tailCur: stamp.tailCur,
      lives: stamp.lives,
      seenE: s.seenE === 0 ? stamp.l : s.seenE,
      carried: stamp.carried,
    })
  }
  if (action === "Join") {
    return qpick(action, s, {
      live: true,
      mapOn: true,
      mapCur: 0,
      tailCur: s.q === 0 ? 0 : clears ? 0 : s.tailCur,
      q: s.q + 1,
      seenE: 0,
      past: s.seenE === 0 ? s.past : [...s.past, s.seenE],
      steps: s.steps + 1,
    })
  }
  if (action === "Enqueue") return qpick(action, s, { q: s.q + 1, steps: s.steps + 1 })
  const gone = s.q === 1 && !s.mapOn
  if (s.live) return qpick(action, s, { q: s.q - 1, tailCur: s.q === 1 ? 0 : clears ? 0 : s.tailCur })
  const stamp = emptyStamp(s, s.mapOn, s.mapCur, s.q, s.tailCur, records)
  return qpick(action, s, {
    q: s.q - 1,
    lives: stamp.lives,
    mapCur: stamp.mapCur,
    carried: stamp.carried,
    tailCur: s.q === 1 ? 0 : stamp.tailCur,
    seenE: gone ? 0 : s.seenE === 0 ? stamp.l : s.seenE,
    past: gone && s.seenE !== 0 ? [...s.past, s.seenE] : s.past,
  })
}
