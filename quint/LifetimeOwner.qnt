// -*- mode: Bluespec; -*-
// One room shared by two plugin copies, as in tla/LifetimeOwner.tla.
// Only home serves requests. Either timer can sweep the shared seat map.
module LifetimeOwnerModel {
  const Steps: int
  const Mutant: str
  const Constraint: str

  pure val home = "home"
  pure val Copies = Set(home, "other")
  type Position = { map: int, owner: str, life: int, order: int }
  type Output = { kind: str, life: int, order: int, occ: bool, ops: List[int], via: str }
  pure val NoPos: Position = { map: 0, owner: "none", life: 0, order: 0 }
  pure val NoOut: Output = { kind: "none", life: 0, order: 0, occ: false, ops: [], via: "none" }

  type State = {
    up: Set[str], live: int, phys: int, map: int, maps: int, pos: Position, owner: str,
    editors: int, seated: int, lives: int, elife: int, job: str, clean: str, held: bool,
    saved: int, admit: int, version: int, cache: str, cmap: int, docOps: List[int],
    docImpl: int, impl: int,
    // The oracle tracks turnovers, retained operations and announcements independently.
    out: Output, oLife: int, oOrder: int, oHist: List[int], seen: int, old: Set[int],
    owed: str, told: bool, published: bool, stopOk: bool, steps: int,
  }
  var s: State

  action init = s' = {
    up: Copies, live: 2, phys: 2, map: 1, maps: 1,
    pos: { map: 1, owner: home, life: 1, order: 5 },
    owner: home, editors: 2, seated: 2, lives: 1, elife: 0, job: "none", clean: "none",
    held: false, saved: 0, admit: 1, version: 1, cache: "live", cmap: 1,
    docOps: [1], docImpl: 1, impl: 1,
    out: NoOut, oLife: 1, oOrder: 5, oHist: [1], seen: 0, old: Set(),
    owed: "none", told: true, published: true, stopOk: true, steps: 0,
  }

  val Tick = s.steps < Steps
  val idle = s.job == "none" and s.clean == "none"

  pure def Turn(st: State): State = {
    ...st, oLife: st.oLife + 1, oOrder: 0, oHist: [],
    old: if (st.seen == 0) st.old else st.old.union(Set(st.seen)), seen: 0,
  }

  // Watch compares the event and cursor after the action to the outstanding debt.
  def Watch(after: State): State = {
    val ev = after.out
    val ended = after.oLife != s.oLife
    val meets = ev.via == s.owed and ev.occ and ev.order == s.pos.order + 1 and after.pos.order == ev.order
    val lost = ev.kind == "catchUp" or (s.pos.life != 0 and after.pos.life == 0)
    { ...after,
      owed: if (ended or ev.kind == "presence") "none" else s.owed,
      told: s.told and (s.owed == "none" or ended or (if (ev.kind == "presence") meets else not(lost))),
    }
  }

  // Expired seats remain in the physical map until a join or sweep prunes them.
  action Expire = {
    nondet l = 0.to(s.live - 1).oneOf()
    nondet n = 0.to(s.seated).filter(k => k <= l and k >= s.seated - (s.live - l)).oneOf()
    val base = if (l == 0) Turn(s) else s
    all {
      Tick, s.live > 0, s.clean == "none",
      s' = Watch({ ...base, live: l, seated: n, steps: s.steps + 1, out: NoOut }),
    }
  }

  type Stamp = { pos: Position, lives: int, elife: int, docOps: List[int], docImpl: int, cached: bool }

  // A rebuilt document keeps its operations only for the same position.
  def Stamped(by: str, mp: int, lv: int, ch: str, cm: int, dops: List[int], dimpl: int): Stamp = {
    val cached = ch == "live" and cm == mp and mp != 0
    val rebuild = lv > 0 and cached and dimpl != s.impl
    val keeps = s.pos.life != 0 and s.pos.map == mp
    val created = lv > 0 and not(keeps)
    val unseen = lv == 0 and s.elife == 0
    {
      pos: if (lv == 0) NoPos
           else if (created) { map: mp, owner: by, life: s.lives + 1, order: 0 }
           else s.pos,
      lives: if (created or unseen) s.lives + 1 else s.lives,
      elife: if (lv > 0) 0 else if (unseen) s.lives + 1 else s.elife,
      docOps: if (rebuild and not(keeps)) [] else dops,
      docImpl: if (rebuild) s.impl else dimpl,
      cached: lv > 0 and cached,
    }
  }

  def applyStamp(t: Stamp, by: str): State = {
    ...s, pos: t.pos, lives: t.lives, elife: t.elife, docOps: t.docOps, docImpl: t.docImpl,
    owner: if (t.pos.life == 0) "none" else if (s.owner == "none") by else s.owner,
  }

  action Join = {
    val replaced = s.live == 0
    val mp = if (replaced) s.maps + 1 else s.map
    val t = Stamped(home, mp, s.live + 1, s.cache, s.cmap, s.docOps, s.docImpl)
    val stamped = applyStamp(t, home)
    val base = if (replaced) Turn(stamped) else stamped
    all {
      Tick, s.up.contains(home), s.live < 2, idle,
      s' = Watch({ ...base, live: s.live + 1, phys: s.live + 1, map: mp,
        maps: if (replaced) s.maps + 1 else s.maps, job: home, steps: s.steps + 1, out: NoOut }),
    }
  }

  action Leave = {
    val mp = if (s.phys == 1) 0 else s.map
    val lv = s.live - 1
    nondet n = 0.to(s.seated).filter(k => (k == s.seated or k == s.seated - 1) and k <= lv).oneOf()
    val t = Stamped(home, mp, lv, s.cache, s.cmap, s.docOps, s.docImpl)
    val stamped = applyStamp(t, s.owner)
    val base = if (s.live == 1) Turn(stamped) else stamped
    all {
      Tick, s.up.contains(home), s.live > 0, idle,
      s' = Watch({ ...base, live: lv, phys: s.phys - 1, map: mp, seated: n,
        job: home, steps: s.steps + 1, out: NoOut }),
    }
  }

  def Announcer(c: str): str =
    if (Mutant == "SweeperAnnounces") c
    else if (Mutant == "PositionAnnounces")
      (if (s.pos.life != 0 and s.up.contains(s.pos.owner)) s.pos.owner else "none")
    else if (s.up.contains(s.owner)) s.owner
    else if (s.owner == "none" and s.live == 0) c
    else "none"

  // The oracle always charges an occupied room's sweep to home when it is up.
  action Sweep(c: str): bool = {
    val mp = if (s.live == 0) 0 else s.map
    val by = Announcer(c)
    val tell = Mutant != "Silent" and by != "none"
    val t = Stamped(by, mp, s.live, s.cache, s.cmap, s.docOps, s.docImpl)
    val base = if (tell) applyStamp(t, by) else s
    all {
      Tick, s.up.contains(c), s.phys > s.live, idle,
      s' = { ...base, phys: s.live, map: mp, job: if (tell) by else "none",
        owed: if (s.up.contains(home) and s.live > 0) home else "none",
        told: s.told and s.owed == "none", steps: s.steps + 1, out: NoOut },
    }
  }

  pure def advance(p: Position): Position = p.with("order", p.order + 1)

  // Queued callbacks outlive the copy that registered them.
  action Announce = {
    val t = Stamped(s.job, s.map, s.live, s.cache, s.cmap, s.docOps, s.docImpl)
    val base = applyStamp(t, s.job)
    val occ = s.live > 0
    val p = if (occ) advance(t.pos) else t.pos
    val l = if (occ) p.life else t.elife
    val event = { kind: "presence", life: l, order: p.order, occ: occ, ops: [], via: s.job }
    all {
      s.job != "none", not(s.held), s.clean == "none",
      s' = Watch({ ...base, pos: p, job: "none", out: event,
        oOrder: if (occ) s.oOrder + 1 else s.oOrder,
        seen: if (s.seen == 0) l else s.seen,
        clean: if (s.editors > s.seated and (occ or s.job == home)) s.job else "none" }),
    }
  }

  action Cleanup = {
    val inc = s.live > 0 and s.pos.life != 0
    val p = if (inc) advance(s.pos) else s.pos
    val l = if (inc) p.life else s.elife
    val event = { kind: "summary", life: l, order: if (inc) p.order else 0, occ: inc, ops: [], via: s.clean }
    all {
      s.clean != "none", not(s.held),
      s' = Watch({ ...s, pos: p, editors: s.seated, clean: "none", out: event,
        oOrder: if (inc) s.oOrder + 1 else s.oOrder,
        seen: if (s.seen == 0 and l != 0) l else s.seen }),
    }
  }

  action AdmitEdit = {
    val miss = not(s.cache == "live" and s.cmap == s.map)
    val t = Stamped(home, s.map, s.live, s.cache, s.cmap,
      if (miss) [] else s.docOps, if (miss) s.impl else s.docImpl)
    val base = applyStamp(t, home)
    all {
      Tick, not(s.held), idle, s.up.contains(home), s.live > 0, s.version < 2,
      s' = Watch({ ...base, docOps: t.docOps.append(s.version + 1), saved: t.pos.life,
        cache: "held", cmap: s.map, held: true, admit: s.oLife, steps: s.steps + 1, out: NoOut }),
    }
  }

  // Compare the restored document's last operation with the obligation at admission.
  action ReleaseSave = {
    val ch = if (s.saved == s.pos.life) "live" else "none"
    val t = Stamped(home, s.map, s.live, ch, s.cmap, s.docOps, s.docImpl)
    val base = applyStamp(t, home)
    val op = s.version + 1
    val send = t.cached and t.docOps.length() > 0 and t.docOps.nth(t.docOps.length() - 1) == op
    val due = s.admit == s.oLife
    val p = if (send) advance(t.pos) else t.pos
    val event = { kind: "summary", life: p.life, order: p.order, occ: true, ops: [], via: home }
    all {
      s.held,
      s' = Watch({ ...base, held: false, version: op, pos: p, cache: ch,
        out: if (send) event else NoOut,
        seen: if (send and s.seen == 0) p.life else s.seen,
        oOrder: if (due) s.oOrder + 1 else s.oOrder,
        oHist: if (due) s.oHist.append(op) else s.oHist,
        published: send == due }),
    }
  }

  action CatchUp = {
    val hit = s.cache == "live" and s.cmap == s.map and s.map != 0
    val install = not(hit) and s.map != 0
    val ch = if (install) "live" else s.cache
    val cm = if (install) s.map else s.cmap
    val t = Stamped(home, s.map, s.live, ch, cm, if (hit) s.docOps else [], if (hit) s.docImpl else s.impl)
    val base = applyStamp(t, home)
    val occ = s.live > 0
    val l = if (occ) t.pos.life else t.elife
    val reply = { kind: "catchUp", life: l, order: if (occ) t.pos.order else 0,
      occ: occ, ops: if (t.cached) t.docOps else [], via: home }
    all {
      Tick, not(s.held), idle, s.up.contains(home),
      s' = Watch({ ...base, cache: ch, cmap: cm, out: reply,
        seen: if (s.seen == 0) l else s.seen, steps: s.steps + 1 }),
    }
  }

  def StopsRoom(c: str): bool = s.pos.life != 0 and (Mutant == "AnyStop" or s.pos.owner == c)
  def ForgetOwner(c: str): str = if (Mutant == "MutantForgetOwner" and c == home) "none" else s.owner

  // Only Stop can leave either constrained state space. AdmitEdit already
  // requires home to be up, and setup only adds copies.
  def allowed(up: Set[str]): bool = and {
    Constraint == "HomeStays" implies (s.held implies up.contains(home)),
    Constraint == "OtherStays" implies up.contains("other"),
  }

  action Stop(c: str): bool = {
    val up = s.up.exclude(Set(c))
    val hit = StopsRoom(c)
    val cached = s.cache == "live" and s.cmap == s.pos.map
    val ops = if (hit and cached) [] else s.docOps
    val p = if (hit) NoPos else s.pos
    val ok = if (c != home) p == s.pos and ops == s.docOps
             else s.live == 0 or (p == NoPos and (cached implies ops == []))
    val base = if (c == home and s.live > 0) Turn(s) else s
    all {
      Tick, s.up.contains(c), allowed(up),
      s' = Watch({ ...base, up: up, pos: p, docOps: ops, stopOk: s.stopOk and ok,
        owner: ForgetOwner(c), steps: s.steps + 1, out: NoOut }),
    }
  }

  action Snapshot = all {
    Tick, s.live == 0, idle, s.up.contains(home),
    s' = Watch({ ...s, pos: NoPos, owner: "none", steps: s.steps + 1, out: NoOut }),
  }

  action Setup(c: str): bool = {
    nondet fresh = Set(false, true).oneOf()
    all {
      Tick, not(s.up.contains(c)), s.impl < 3,
      s' = Watch({ ...s, up: s.up.union(Set(c)), impl: if (fresh) s.impl + 1 else s.impl,
        steps: s.steps + 1, out: NoOut }),
    }
  }

  action step = any {
    Join, Leave, Expire, Announce, Cleanup, AdmitEdit, ReleaseSave, CatchUp, Snapshot,
    { nondet c = Copies.oneOf() any { Sweep(c), Stop(c), Setup(c) } },
    s' = s,
  }

  // Invariants from LifetimeOwner.tla. Empty rooms report order zero.
  val I1Lifetime = s.out.kind != "none" implies (s.out.life == s.seen and not(s.old.contains(s.seen)))
  val I2OrderResets = s.out.kind != "none" implies s.out.order == (if (s.out.occ) s.oOrder else 0)
  val I3OneLifetime = (s.out.kind == "catchUp" and s.out.occ) implies s.out.ops == s.oHist
  val I5Published = s.published
  val I6PerRoomOwner = and {
    Set("none", home).contains(s.pos.owner), Set("none", home).contains(s.owner), s.stopOk,
    s.out.kind != "none" implies (s.out.via == home or s.owner == "none"),
  }
  val I9SweepAnnounced = s.told
}

module LifetimeOwner {
  import LifetimeOwnerModel(Steps = 8, Mutant = "none", Constraint = "none").*

  observation replacedMap = s.maps > 1
  observation expired = s.phys > s.live
  observation sweepOwed = s.owed == home
  observation announced = s.out.kind == "presence"
  observation cleaned = s.editors < 2
  observation saving = s.held
  observation committed = s.version == 2
  observation replayed = s.out.ops == [1, 2]
  observation stopped = not(s.up.contains(home))
  observation reloaded = s.impl > 1

  run sweepTest = init.then(Expire).then(Sweep("other")).then(Announce)
    .expect(announced and s.out.via == home and I9SweepAnnounced)
  run saveTest = init.then(AdmitEdit).then(Stop("other")).then(ReleaseSave)
    .expect(I5Published).then(CatchUp).expect(replayed)
}
