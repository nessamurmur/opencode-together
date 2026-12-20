// -*- mode: Bluespec; -*-
// Summary lifetime model: one cached draft, one join and one request racing a preceding save.
module LifetimeModel {
  const Changes: int
  const Mutant: str

  type CursorValue = { lifetime: int, order: int }
  type Operation = { version: int, previousVersion: int, source: int }
  type Joining = { stage: str, expected: int, sent: int }
  type Output = {
    kind: str, at: CursorValue, members: Set[str], source: int,
    status: str, ops: List[Operation], version: int,
  }
  type State = {
    seats: Set[str], fresh: Set[str], life: int, order: int, issued: int,
    history: List[Operation], pending: bool, joining: Joining, method: str,
    phase: str, saving: int, version: int, output: Output, changes: int,
    implementation: int, document: int, recorded: int, cache: str, preserved: bool,
  }
  var s: State

  pure def Cursor(l: int, n: int): CursorValue = { lifetime: l, order: n }
  pure def Op(v: int, l: int): Operation = { version: v, previousVersion: v - 1, source: l }
  pure def Stage(name: str): Joining = { stage: name, expected: 0, sent: 0 }
  pure val NoOutput: Output = {
    kind: "none", at: Cursor(0, 0), members: Set(), source: 0, status: "none", ops: [], version: 0,
  }

  action Start(members: Set[str]): bool = s' = {
    seats: members, fresh: Set(), life: 1, order: 5, issued: 5, history: [Op(1, 1)],
    pending: false, joining: Stage("idle"), method: "none", phase: "idle", saving: 0,
    version: 1, output: NoOutput, changes: 0,
    implementation: 1, document: 1, recorded: 1, cache: "live", preserved: true,
  }
  action init = {
    nondet members = Set(Set("A"), Set("A", "B")).oneOf()
    Start(members)
  }

  // AdvanceModel checks the proposed transition independently of KeepsOwner.
  pure def Preserved(st: State, n: State): bool =
    if (st.cache == "restored") and {
      n.life == st.life,
      (n.output.kind == "summary") == (st.saving == st.life),
      st.saving == st.life implies and {
        n.output.ops == [Op(st.version + 1, st.life)],
        n.history == st.history.append(Op(st.version + 1, st.life)),
      },
    } else (n.implementation != st.implementation or n.cache != st.cache or
      (n.document != st.document and st.seats != Set())) implies
      (n.life == st.life and n.order == st.order and n.history == st.history)

  action AdvanceModel(n: State): bool = s' = { ...n, preserved: Preserved(s, n) }

  // The oracle resets issued even when a mutant keeps the old order or history.
  pure def ChangeSeats(st: State, members: Set[str], reload: bool): State = {
    val changed = { ...st, seats: members, changes: st.changes + 1, output: NoOutput }
    if (reload or ((members == Set()) != (st.seats == Set()))) {
      ...changed, life: st.life + 1, issued: 0,
      order: if (Mutant == "KeepOrder") st.order else 0,
      history: if (Mutant == "KeepHistory") st.history else [],
    } else changed
  }

  // A join stamps the latest implementation even while the document is absent.
  action Join = all {
    s.joining.stage == "idle", s.changes < Changes,
    AdvanceModel({
      ...ChangeSeats(s, s.seats.union(Set("C")), false),
      joining: Stage("waiting"), pending: true, fresh: s.fresh.union(Set("C")),
      recorded: s.implementation, document: if (s.cache == "live") s.implementation else s.document,
    }),
  }
  action Leave(m: str): bool = all {
    s.changes < Changes,
    AdvanceModel({ ...ChangeSeats(s, s.seats.exclude(Set(m)), false),
      fresh: s.fresh.exclude(Set(m)), pending: true }),
  }
  action Heartbeat = all {
    s.seats.exclude(s.fresh).contains("A"), s.changes < Changes,
    AdvanceModel({ ...s, fresh: s.fresh.union(Set("A")), changes: s.changes + 1, output: NoOutput }),
  }
  action Expire = {
    nondet remaining = Set(s.fresh, Set()).oneOf()
    nondet pending = Set(s.pending, true).oneOf()
    all {
      s.seats != Set(), s.changes < Changes,
      AdvanceModel({ ...ChangeSeats(s, remaining, false), fresh: Set(), pending: pending }),
    }
  }
  action Reload = all {
    s.seats != Set(), s.changes < Changes,
    AdvanceModel(ChangeSeats(s, s.seats, true)),
  }
  action ForgetIdle = all {
    s.seats == Set(), not(s.pending), s.saving == 0, s.phase.in(Set("idle", "done")),
    s.changes < Changes, AdvanceModel(ChangeSeats(s, Set(), true)),
  }

  // Only events in occupied rooms advance the cursor. Replies read it.
  pure def Emit(st: State, kind: str, status: str, source: int): State = {
    val event = kind.in(Set("presence", "summary")) and st.seats != Set()
    val n = if (event) st.order + 1 else st.order
    val ops = if (kind == "summary") [Op(st.version + 1, source)]
      else if (status == "ops") st.history else []
    val stamp = Cursor(st.life, if (Mutant == "PreviousOrder") st.order else n)
    { ...st, order: n, issued: if (event) st.issued + 1 else st.issued,
      output: { kind: kind, at: stamp, members: st.seats, source: source, status: status,
        ops: ops, version: if (kind == "summary") st.version + 1 else st.version },
    }
  }
  action EmitPresence = {
    val emitted = Emit(s, "presence", "event", s.life)
    all {
      s.pending,
      AdvanceModel({ ...emitted, pending: false,
        joining: if (s.joining.stage == "waiting")
          { stage: "reply", expected: s.life, sent: emitted.output.at.lifetime } else s.joining }),
    }
  }
  action JoinReply = all {
    s.joining.stage == "reply",
    AdvanceModel({ ...Emit(s, "join", "snapshot",
      if (s.joining.expected == s.life) s.joining.sent else s.life), joining: Stage("done") }),
  }

  action DelaySave = all {
    s.phase == "idle", s.saving == 0, s.version == 1, s.seats.contains("A"),
    AdvanceModel({ ...s, saving: s.life, output: NoOutput }),
  }
  pure def ReleaseSave(st: State): State = {
    val commit = if (st.saving == st.life) {
      ...Emit(st, "summary", "event", st.saving),
      history: st.history.append(Op(st.version + 1, st.saving)),
    } else { ...st, output: NoOutput }
    { ...commit, saving: 0, version: st.version + 1,
      phase: if (st.phase == "saving") "committed" else st.phase }
  }

  action Request(kind: str): bool = all {
    s.phase == "idle", s.seats.contains("A"),
    AdvanceModel({ ...s, method: kind, phase: "auth", output: NoOutput }),
  }
  action Advance(before: str, after: str): bool = all {
    s.phase == before, AdvanceModel({ ...s, phase: after, output: NoOutput }),
  }
  action Authenticate = Advance("auth", "queued")
  action Dequeue = all { s.saving == 0, Advance("queued", "loading") }
  action ReadRoster = Advance("loading", "roster")

  // Time can pass between the read and the reply. Check the live roster again.
  pure def Status(st: State, kind: str): str =
    if (Mutant == "RequireSeat" and not(st.seats.contains("A"))) "not_member"
    else if (kind == "catchUp" and st.seats == Set()) "snapshot"
    else if (not(st.seats.contains("A"))) "not_member"
    else if (kind == "edit") "accepted"
    else if (st.history == [] or st.history.head().previousVersion != 0) "snapshot"
    else "ops"
  action EmitReply = {
    val status = Status(s, s.method)
    val write = status == "accepted"
    all {
      s.phase == "roster",
      AdvanceModel({ ...Emit(s, s.method, status, if (status == "ops") s.history.head().source else s.life),
        phase: if (write) "saving" else "done", saving: if (write) s.life else 0 }),
    }
  }
  action EditReply = all {
    s.phase == "committed",
    AdvanceModel({ ...Emit(s, "ack", "saved", s.life), phase: "done" }),
  }
  action RoomStep = any {
    Join, { nondet m = s.seats.oneOf() Leave(m) }, Heartbeat, Expire, Reload, ForgetIdle,
    all { s.saving == 0, any { EmitPresence, JoinReply } },
    DelaySave, Request("catchUp"), Request("edit"), Authenticate, Dequeue,
    ReadRoster, EmitReply, EditReply,
  }

  // Plugin copies share a document slot. A save can span a class change.
  action LoadCopy = all {
    s.implementation < 3,
    AdvanceModel({ ...s, implementation: s.implementation + 1, output: NoOutput }),
  }
  action Uncache = AdvanceModel({ ...s, cache: "uncached",
    document: s.implementation, recorded: s.implementation })
  action Restore = AdvanceModel({ ...s, cache: "restored" })

  val KeepsOwner =
    if (Mutant == "OwnerIsImplementation") s.document == s.implementation
    else if (Mutant == "RecognizesDocument") s.recorded == s.document
    else true
  action Publish = {
    val saved = if (s.saving != s.life or KeepsOwner) ReleaseSave(s)
      else { ...s, life: s.life + 1, order: 0, issued: 0, history: [], saving: 0,
        version: s.version + 1, output: NoOutput,
        phase: if (s.phase == "saving") "committed" else s.phase }
    AdvanceModel({ ...saved, cache: "live", document: s.implementation, recorded: s.implementation })
  }
  action Step =
    if (s.saving != 0 and s.cache == "live") Uncache
    else if (s.cache == "restored") Publish
    else any { LoadCopy, all { s.cache == "uncached", Restore }, RoomStep }

  action step = any { Step, s' = s }

  // Outputs are emitted for one step before clearing.
  val I1CurrentStamp = s.output.kind != "none" implies s.output.at == Cursor(s.life, s.issued)
  val I2OrderResets = s.order == s.issued
  val I3OneLifetime = s.output.kind != "none" implies and {
    s.output.members == s.seats, s.output.source == s.output.at.lifetime,
    s.output.version == s.version,
    s.output.ops.indices().forall(i => {
      val op = s.output.ops.nth(i)
      op.source == s.life and op.previousVersion + 1 == op.version and op.version <= s.version
    }),
  }
  val I4RosterStatus = s.output.kind != "none" implies and {
    s.output.kind == "catchUp" implies
      (if (s.seats == Set()) s.output.status == "snapshot"
       else (s.output.status == "not_member") == not(s.seats.contains("A"))),
    s.output.kind == "edit" implies (s.output.status == "accepted") == s.seats.contains("A"),
  }
  val I5StableOwner = s.preserved
}

module Lifetime {
  import LifetimeModel(Changes = 3, Mutant = "none").*

  observation joined = s.output.kind == "join"
  observation presence = s.output.kind == "presence"
  observation beating = s.fresh.contains("A")
  observation turnedOver = s.life > 1
  observation forgotten = s.seats == Set() and s.life > 2
  observation queued = s.phase == "queued" and s.saving != 0
  observation loading = s.phase == "loading"
  observation rosterRead = s.phase == "roster"
  observation emptySnapshot = s.output.kind == "catchUp" and s.seats == Set()
  observation changedCopy = s.implementation != s.document
  observation restored = s.cache == "restored"
  observation published = s.output.kind == "summary"
  observation savedEdit = s.output.kind == "ack"

  run turnoverTest = Start(Set("A")).then(DelaySave).then(Uncache)
    .then(Leave("A")).then(Restore).then(Publish)
    .expect(s.version == 2 and s.history == [] and s.output == NoOutput and I5StableOwner)
  run copyTest = Start(Set("A", "B")).then(DelaySave).then(Uncache)
    .then(LoadCopy).then(Join).then(Restore).then(Publish)
    .expect(published and I5StableOwner and s.history == [Op(1, 1), Op(2, 1)])
}
