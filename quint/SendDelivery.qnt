// -*- mode: Bluespec; -*-
// Send-delivery model: one server writes two drafts while the oracle tracks
// review, acceptance and close history independently of memory and storage.
module SendDeliveryModel {
  const Mutant: str
  pure val MaxEdits = 2
  pure val Drafts = Set(1, 2)
  pure val Seats = Set(1, 2)

  type FreezeRecord = { id: int, sender: int, version: int, text: int, msgId: int, proof: (int, int, int) }
  type CloseRecord = { kind: str, freezeId: int, reconciledBy: int, retainedText: int }
  type WorkerState = { id: int, state: str, freezeId: int, observedClaim: bool }
  type RoomState = {
    draft: int, predecessor: int, version: int, text: int, phase: str,
    freeze: FreezeRecord, claim: str, close: CloseRecord,
  }
  type Oracle = {
    msg: int -> str, calls: int -> int, accepted: int -> int, everAcc: Set[int],
    ver: int -> int, rev: int -> int, frozenRev: int -> int, freeze: int -> FreezeRecord,
    owner: WorkerState, authorized: Set[int], close: int -> CloseRecord, closeWrites: int -> int,
    recBy: int -> int, recMem: int -> Set[int], recEligible: int -> bool, sentBy: int -> int,
    created: Set[int], pred: int -> int, legacy: Set[int], confirmed: Set[int], roomOp: str,
  }
  type State = {
    store: RoomState, mem: RoomState, uncertain: bool,
    worker: WorkerState, members: Set[int], oracle: Oracle,
  }
  var s: State

  pure def frozen(d: int, sender: int, v: int): FreezeRecord =
    { id: d, sender: sender, version: v, text: v, msgId: d, proof: (d, sender, v) }
  pure val NoFreeze = frozen(0, 0, 0)
  pure val NoClose: CloseRecord = { kind: "none", freezeId: 0, reconciledBy: 0, retainedText: 0 }
  pure val IdleWorker: WorkerState = { id: 0, state: "idle", freezeId: 0, observedClaim: false }
  pure def BlankDraft(d: int, pred: int, ver: int): RoomState =
    { draft: d, predecessor: pred, version: ver, text: ver, phase: "open",
      freeze: NoFreeze, claim: "none", close: NoClose }

  pure val zero = Drafts.mapBy(_ => 0)
  pure val noReview = Seats.mapBy(_ => 0)
  action init = s' = {
    store: BlankDraft(1, 0, 0), mem: BlankDraft(1, 0, 0), uncertain: false,
    worker: IdleWorker, members: Seats,
    oracle: {
      msg: Drafts.mapBy(_ => "absent"), calls: zero, accepted: zero, everAcc: Set(),
      ver: zero, rev: noReview, frozenRev: zero, freeze: Drafts.mapBy(_ => NoFreeze),
      owner: IdleWorker, authorized: Set(), close: Drafts.mapBy(_ => NoClose), closeWrites: zero,
      recBy: zero, recMem: Drafts.mapBy(_ => Set()), recEligible: Drafts.mapBy(_ => false),
      sentBy: zero, created: Set(1), pred: zero, legacy: Set(), confirmed: Set(), roomOp: "none",
    },
  }

  pure def CanEdit(m: RoomState): bool =
    (m.phase == "open" or (Mutant == "ChangeVersion" and m.phase == "frozen")) and m.version < MaxEdits
  pure def EditFreeze(f: FreezeRecord, nv: int): FreezeRecord =
    if (Mutant == "ChangeVersion") { ...f, version: nv, text: nv } else f

  pure def edited(st: State): State = {
    val m = st.mem
    val nv = m.version + 1
    val nf = if (m.freeze == NoFreeze) NoFreeze else EditFreeze(m.freeze, nv)
    val nxt = { ...m, version: nv, text: nv, freeze: nf }
    val ver = if (m.phase == "open") st.oracle.ver.set(m.draft, nv) else st.oracle.ver
    { ...st, store: nxt, mem: nxt, oracle: { ...st.oracle, ver: ver } }
  }
  action Edit(seat: int): bool = all {
    not(s.uncertain), s.members.contains(seat), CanEdit(s.mem),
    s' = edited(s),
  }

  def CanReview(seat: int): bool = Mutant == "AbsentReview" or s.members.contains(seat)
  action Review(seat: int): bool = all {
    not(s.uncertain), CanReview(seat), s.mem.phase == "open",
    s.oracle.ver.get(s.mem.draft) > 0, s.oracle.rev.get(seat) != s.mem.version,
    s' = { ...s, oracle: { ...s.oracle, rev: s.oracle.rev.set(seat, s.mem.version) } },
  }

  action ImportLegacy = {
    val f = frozen(1, 1, 1)
    val nxt = { ...s.mem, version: 1, text: 1, phase: "frozen", freeze: f, claim: "legacy" }
    all {
      not(s.uncertain), s.worker.state == "idle", s.mem.draft == 1, s.mem.phase == "open",
      s.mem.version == 0, s.oracle.freeze.get(1) == NoFreeze,
      s' = { ...s, store: nxt, mem: nxt, oracle: { ...s.oracle,
        ver: s.oracle.ver.set(1, 1), freeze: s.oracle.freeze.set(1, f), legacy: s.oracle.legacy.union(Set(1)),
      } },
    }
  }

  // A lost acknowledgement leaves memory behind durable storage.
  pure def save(st: State, nxt: RoomState, lost: bool): State =
    { ...st, store: nxt, mem: if (lost) st.mem else nxt, uncertain: lost }

  def CanFreeze(m: RoomState, seat: int): bool =
    s.members.contains(seat) and m.phase == "open" and m.version > 0 and
      (if (Mutant == "UnreviewedFreeze") m.draft == 1 else s.oracle.rev.get(seat) == m.version)
  pure def FreezeVersion(m: RoomState): int =
    if (Mutant == "StaleFreeze" and m.draft == 1 and m.version > 1) m.version - 1 else m.version
  pure def freezeDraft(st: State, seat: int, lost: bool): State = {
    val d = st.mem.draft
    val o = st.oracle
    val f = frozen(d, seat, FreezeVersion(st.mem))
    val nxt = { ...st.mem, phase: "frozen", freeze: f, claim: "none" }
    val exp = frozen(d, seat, o.ver.get(d))
    val review = if (st.members.contains(seat)) o.rev.get(seat) else 0
    val recorded = { ...o,
      freeze: o.freeze.setBy(d, prev => if (prev == NoFreeze) exp else prev),
      frozenRev: o.frozenRev.set(d, review), rev: noReview,
    }
    save({ ...st, oracle: recorded }, nxt, lost)
  }
  action Freeze(seat: int, lost: bool): bool = all {
    not(s.uncertain), CanFreeze(s.mem, seat),
    s' = freezeDraft(s, seat, lost),
  }

  def CanClaim(m: RoomState, sm: int -> str): bool = m.phase == "frozen" and or {
    m.claim == "none",
    Mutant == "RepromptCancel" and s.oracle.calls.get(m.draft) == 1 and
      sm.get(m.draft).in(Set("cancelled", "reverted")),
    Mutant == "RepromptCrash" and m.claim == "claimed" and s.oracle.calls.get(m.draft) == 1,
    Mutant == "PromptLegacy" and m.claim == "legacy",
  }
  pure def ClaimWorkerOnLostAck(fid: int): WorkerState =
    if (Mutant == "LostClaimAckPrompt")
      { id: 1, state: "prompting", freezeId: fid, observedClaim: false }
    else IdleWorker
  pure def call(o: Oracle, d: int): Oracle =
    { ...o, calls: o.calls.setBy(d, n => n + 1) }
  pure def claim(st: State, lost: bool): State = {
    val fid = st.mem.freeze.id
    val w = if (lost) ClaimWorkerOnLostAck(fid)
      else { id: 1, state: "claimed", freezeId: fid, observedClaim: true }
    val o = if (not(lost)) { ...st.oracle, owner: w }
      else if (w.state == "prompting") call(st.oracle, fid) else st.oracle
    save({ ...st, worker: w, oracle: o }, { ...st.mem, claim: "claimed" }, lost)
  }
  action ClaimAttempt(lost: bool): bool = all {
    not(s.uncertain), s.worker.state == "idle", CanClaim(s.mem, s.oracle.msg),
    s' = claim(s, lost),
  }

  pure def Caller(w: WorkerState): WorkerState =
    if (Mutant == "ReplacementCaller") { ...w, id: 2, observedClaim: false } else w
  pure def start(st: State, w: WorkerState): State = {
    val o = call(st.oracle, w.freezeId)
    val authorized = if (w.observedClaim and w == o.owner)
      o.authorized.union(Set(w.freezeId)) else o.authorized
    { ...st, worker: if (w.observedClaim) { ...w, state: "prompting" } else IdleWorker,
      oracle: { ...o, authorized: authorized } }
  }
  action StartPrompt = all {
    s.worker.state == "claimed", s.worker.observedClaim,
    s' = start(s, Caller(s.worker)),
  }

  pure def outcome(st: State, result: str): State = {
    val d = st.worker.freezeId
    val done = { ...st.oracle, roomOp: "none" }
    val accepted = { ...done, accepted: done.accepted.setBy(d, n => n + 1),
      everAcc: done.everAcc.union(Set(d)), msg: done.msg.set(d, "present") }
    if (result == "confirmed") { ...st,
      oracle: { ...accepted, confirmed: accepted.confirmed.union(Set(d)) },
      worker: { ...st.worker, state: "accepted" },
    } else { ...st, oracle: if (result == "accepted") accepted else done, worker: IdleWorker }
  }
  action PromptOutcome(result: str): bool = all {
    s.worker.state == "prompting",
    s' = outcome(s, result),
  }

  pure def AcceptedAfterCancel(acc: int, status: str, w: WorkerState, kind: str): int =
    if (Mutant == "EraseAcceptOnRevert" and status == "reverted" and kind == "none" and w.state == "idle")
      0 else acc
  action CancelOrRevert(d: int, status: str): bool = all {
    s.oracle.msg.get(d) == "present",
    s' = { ...s, oracle: { ...s.oracle, msg: s.oracle.msg.set(d, status),
      accepted: s.oracle.accepted.setBy(d, n => AcceptedAfterCancel(n, status, s.worker, s.oracle.close.get(d).kind)),
    } },
  }

  pure def recordClose(o: Oracle, d: int, c: CloseRecord): Oracle =
    { ...o, close: o.close.setBy(d, prev => if (prev == NoClose) c else prev),
      closeWrites: o.closeWrites.setBy(d, n => n + 1) }
  pure def delivered(m: RoomState): RoomState =
    { ...m, phase: "delivered", close: {
      kind: "delivered", freezeId: m.freeze.id, reconciledBy: 0, retainedText: m.freeze.text,
    } }
  pure def RetryCloseNextWorker(w: WorkerState, lostAck: bool): WorkerState =
    { ...w, state: if (Mutant == "RepromptLostClose" and lostAck) "claimed" else "retry_close" }
  pure def persist(st: State, result: str): State = {
    val nxt = delivered(st.mem)
    val lost = result == "lost"
    val w = if (result == "saved") IdleWorker else RetryCloseNextWorker(st.worker, lost)
    if (result == "failed") { ...st, worker: w }
    else save({ ...st, worker: w, oracle: recordClose(st.oracle, st.mem.draft, nxt.close) }, nxt, lost)
  }
  action PersistDeliveredClose(result: str): bool = all {
    not(s.uncertain), s.worker.state == "accepted", s.mem.phase == "frozen",
    s.mem.freeze.id == s.worker.freezeId,
    s' = persist(s, result),
  }

  pure def CheckCloseOnRetry(store: RoomState, fid: int): bool =
    Mutant != "DuplicateClose" and store.phase == "delivered" and store.close.freezeId == fid
  pure def retry(st: State): State = {
    val d = st.worker.freezeId
    val nxt = delivered(st.store)
    if (CheckCloseOnRetry(st.store, d)) { ...st, mem: st.store, uncertain: false, worker: IdleWorker }
    else save({ ...st, worker: IdleWorker, oracle: recordClose(st.oracle, d, nxt.close) }, nxt, false)
  }
  action RetryReceipt = all { s.worker.state == "retry_close", s' = retry(s) }

  pure val Closed = Set("delivered", "delivery_unknown")
  def CanPublishSentBy(m: RoomState, w: WorkerState): bool =
    (m.phase == "delivered" or (Mutant == "EarlySentBy" and w.state == "accepted")
      or (Mutant == "UnknownSentBy" and m.phase.in(Closed))) and s.oracle.sentBy.get(m.draft) == 0
  action PublishSentBy = all {
    not(s.uncertain), CanPublishSentBy(s.mem, s.worker),
    s' = { ...s, oracle: { ...s.oracle, sentBy: s.oracle.sentBy.set(s.mem.draft, s.mem.freeze.sender) } },
  }

  pure def CanReconcile(m: RoomState, w: WorkerState): bool = and {
    w.state == "idle" or (Mutant.in(Set("ReconcileEarly", "ReconcileClearsWorker")) and w.state == "prompting"),
    m.phase == "frozen",
    m.claim == "legacy" or (m.claim == "claimed" and Mutant != "ReconcileLegacyOnly") or Mutant == "ReconcileUnclaimed",
  }
  pure def ReconcileKind(o: Oracle, d: int): str =
    if (Mutant == "DeliverOnReconcile" and o.msg.get(d) == "present") "delivered" else "delivery_unknown"
  pure def ReconcileNextWorker(w: WorkerState): WorkerState =
    if (Mutant == "ReconcileClearsWorker") IdleWorker else w
  pure def ReconciledBy(seat: int): int = if (Mutant == "ReconcileWrongSeat") 3 - seat else seat
  pure def ReconcileRetainedText(m: RoomState): int =
    if (Mutant == "DropRetainedText") 0 else m.freeze.text
  pure def reconcile(st: State, seat: int, lost: bool): State = {
    val d = st.mem.draft
    val c = { kind: ReconcileKind(st.oracle, d), freezeId: st.mem.freeze.id,
      reconciledBy: ReconciledBy(seat), retainedText: ReconcileRetainedText(st.mem) }
    val nxt = { ...st.mem, phase: c.kind, close: c }
    val o = recordClose(st.oracle, d, c)
    val eligible = st.worker.state == "idle" and st.store.claim.in(Set("claimed", "legacy"))
    val recorded = { ...o,
      recBy: o.recBy.setBy(d, prev => if (prev == 0) seat else prev),
      recMem: if (st.oracle.close.get(d) == NoClose) o.recMem.set(d, st.members) else o.recMem,
      recEligible: o.recEligible.set(d, eligible),
    }
    save({ ...st, worker: ReconcileNextWorker(st.worker), oracle: recorded }, nxt, lost)
  }
  action Reconcile(seat: int, lost: bool): bool = all {
    not(s.uncertain), s.members.contains(seat), CanReconcile(s.mem, s.worker),
    s' = reconcile(s, seat, lost),
  }

  pure def CanReplace(m: RoomState): bool =
    m.phase.in(Closed) or (Mutant == "ReplaceEarly" and m.phase == "frozen")
  pure def ReplacementVersion(m: RoomState): int = if (Mutant == "SkipReview") m.version else 0
  action ReplaceDraft = {
    val nxt = BlankDraft(2, s.mem.draft, ReplacementVersion(s.mem))
    all {
      not(s.uncertain), s.worker.state == "idle", s.mem.draft == 1, CanReplace(s.mem),
      s' = { ...s, store: nxt, mem: nxt, oracle: { ...s.oracle,
        created: s.oracle.created.union(Set(2)), pred: s.oracle.pred.set(2, s.mem.draft), rev: noReview,
      } },
    }
  }

  def ReloadPrompts(store: RoomState): bool =
    Mutant == "RecoverClaimPrompt" and store.phase == "frozen" and store.claim == "claimed"
      and s.oracle.calls.get(store.draft) == 0
  action CrashOrReload = {
    val o = { ...s.oracle, roomOp: "none", owner: IdleWorker }
    all {
      s.uncertain or s.worker.state != "idle" or s.mem != s.store,
      s' = { ...s, mem: s.store, uncertain: false, worker: IdleWorker,
        oracle: if (ReloadPrompts(s.store)) call(o, s.store.draft) else o },
    }
  }

  action Join(seat: int): bool = all {
    not(s.members.contains(seat)),
    s' = { ...s, members: s.members.union(Set(seat)) },
  }
  pure def CanLeave(w: WorkerState): bool =
    Mutant != "LeaveWaitsPrompt" or w.state != "prompting"
  pure def ScheduleRoom(w: WorkerState): bool =
    Mutant != "BlockRoom" or w.state != "prompting"
  pure def SweepCallsPrompt(m: RoomState, w: WorkerState, o: Oracle): bool =
    Mutant == "SweepPrompts" and m.phase == "frozen" and m.claim == "claimed"
      and w.state == "idle" and o.calls.get(m.draft) == 0
  pure def Leave(st: State, seat: int): State = {
    val rev = if (st.store.phase == "open") st.oracle.rev.set(seat, 0) else st.oracle.rev
    { ...st, members: st.members.exclude(Set(seat)), oracle: { ...st.oracle, rev: rev } }
  }
  pure def RoomOp(st: State, op: str): State =
    if (st.worker.state == "prompting") { ...st, oracle: { ...st.oracle, roomOp: op } } else st
  pure def Sweep(st: State): State =
    if (SweepCallsPrompt(st.mem, st.worker, st.oracle)) { ...st, oracle: call(st.oracle, st.mem.draft) }
    else RoomOp(st, "sweep")

  // Share the scheduled successors with RoomStep so prompting cannot block reads, sweeps or leaves.
  val roomSteps = if (not(ScheduleRoom(s.worker))) Set() else {
    val leaves = if (CanLeave(s.worker)) s.members.map(seat => Leave(s, seat)) else Set()
    Set(RoomOp(s, "read"), Sweep(s)).union(leaves)
  }
  def RoomStep(op: str, remaining: Set[int]): bool =
    roomSteps.contains({ ...s, members: remaining, oracle: { ...s.oracle, roomOp: op } })

  action step = any {
    {
      nondet seat = Seats.oneOf()
      nondet lost = Set(true, false).oneOf()
      any { Edit(seat), Review(seat), Freeze(seat, lost), Reconcile(seat, lost), Join(seat) }
    },
    {
      nondet d = Drafts.oneOf()
      nondet status = Set("cancelled", "reverted").oneOf()
      CancelOrRevert(d, status)
    },
    ImportLegacy,
    { nondet lost = Set(true, false).oneOf() ClaimAttempt(lost) },
    StartPrompt,
    { nondet result = Set("confirmed", "accepted", "done").oneOf() PromptOutcome(result) },
    { nondet result = Set("saved", "lost", "failed").oneOf() PersistDeliveredClose(result) },
    RetryReceipt, PublishSentBy, ReplaceDraft, CrashOrReload,
    { nondet nxt = roomSteps.oneOf() s' = nxt },
  }

  pure val DraftIds = Drafts.union(Set(0))
  pure val SeatIds = Seats.union(Set(0))
  pure val Versions = 0.to(MaxEdits)
  pure def validFreeze(f: FreezeRecord): bool = and {
    f.id.in(DraftIds), f.sender.in(SeatIds), f.version.in(Versions), f.text.in(Versions),
    f.msgId.in(DraftIds), f.proof._1.in(DraftIds), f.proof._2.in(SeatIds), f.proof._3.in(Versions),
  }
  pure def validClose(c: CloseRecord): bool = and {
    c.kind.in(Closed.union(Set("none"))), c.freezeId.in(DraftIds),
    c.reconciledBy.in(SeatIds), c.retainedText.in(Versions),
  }
  pure def validRoom(m: RoomState): bool = and {
    m.draft.in(Drafts), m.predecessor.in(Set(0, 1)), m.version.in(Versions), m.text.in(Versions),
    m.phase.in(Closed.union(Set("open", "frozen"))), validFreeze(m.freeze),
    m.claim.in(Set("none", "claimed", "legacy")), validClose(m.close),
  }
  pure def validWorker(w: WorkerState): bool = and {
    w.id.in(0.to(2)), w.state.in(Set("idle", "claimed", "prompting", "accepted", "retry_close")),
    w.freezeId.in(DraftIds),
  }
  pure def perDraft(m: int -> a, valid: a => bool): bool =
    m.keys() == Drafts and Drafts.forall(d => valid(m.get(d)))

  // Send-delivery invariants. Quint checks the Boolean fields statically.
  val TypeOK = {
    val o = s.oracle
    and {
      validRoom(s.store), validRoom(s.mem), validWorker(s.worker), s.members.subseteq(Seats),
      perDraft(o.msg, m => m.in(Set("absent", "present", "cancelled", "reverted"))),
      perDraft(o.calls, n => n >= 0), perDraft(o.accepted, n => n >= 0), o.everAcc.subseteq(Drafts),
      perDraft(o.ver, v => v.in(Versions)),
      o.rev.keys() == Seats, Seats.forall(seat => o.rev.get(seat).in(Versions)),
      perDraft(o.frozenRev, v => v.in(Versions)), perDraft(o.freeze, validFreeze),
      validWorker(o.owner), o.authorized.subseteq(Drafts),
      perDraft(o.close, validClose), perDraft(o.closeWrites, n => n >= 0),
      perDraft(o.recBy, seat => seat.in(SeatIds)), perDraft(o.recMem, members => members.subseteq(Seats)),
      o.recEligible.keys() == Drafts, perDraft(o.sentBy, seat => seat.in(SeatIds)),
      o.created.subseteq(Drafts), perDraft(o.pred, p => p.in(Set(0, 1))), o.legacy.subseteq(Drafts),
      o.confirmed.subseteq(Drafts), o.roomOp.in(Set("none", "read", "sweep")),
    }
  }

  val ImmutableFreeze = {
    val o = s.oracle
    val current = o.freeze.get(s.store.draft)
    and {
      Seats.exclude(s.members).forall(seat => o.rev.get(seat) == 0),
      Drafts.forall(d => {
        val f = o.freeze.get(d)
        f != NoFreeze implies and {
          f.id == d, f.sender.in(Seats), f.version.in(1.to(MaxEdits)),
          f.version == o.ver.get(d), f.text == o.ver.get(d), f.msgId == d,
          f.proof == (d, f.sender, o.ver.get(d)),
          not(d.in(o.legacy)) implies o.frozenRev.get(d) == o.ver.get(d),
        }
      }),
      current != NoFreeze implies and {
        s.store.freeze == current, s.store.version == current.version,
        s.store.text == current.text, s.store.phase != "open",
      },
      Drafts.forall(d => o.close.get(d).kind == "delivery_unknown" implies
        o.close.get(d).retainedText == o.freeze.get(d).text),
    }
  }
  val AtMostOnePrompt = Drafts.forall(d => {
    val o = s.oracle
    and {
      o.calls.get(d) <= 1, o.accepted.get(d) <= 1, o.accepted.get(d) <= o.calls.get(d),
      (o.msg.get(d) != "absent" or d.in(o.everAcc)) implies o.accepted.get(d) == 1,
    }
  })
  val ClaimBeforePrompt = {
    val w = s.worker
    val o = s.oracle
    and {
      w.state == "prompting" implies and {
        RoomStep("read", s.members), RoomStep("sweep", s.members),
        s.members.forall(seat => RoomStep(o.roomOp, s.members.exclude(Set(seat)))),
      },
      Drafts.forall(d => o.calls.get(d) > 0 implies and {
        d.in(o.authorized), o.freeze.get(d) != NoFreeze, not(d.in(o.legacy)),
        s.store.draft == d implies s.store.claim == "claimed",
      }),
      w.state.in(Set("prompting", "accepted", "retry_close")) implies and {
        w.observedClaim, w.id == o.owner.id, w.freezeId.in(o.authorized),
        w.freezeId == s.store.draft, s.store.freeze != NoFreeze,
        s.store.claim == "claimed", not(s.store.draft.in(o.legacy)),
      },
    }
  }
  val DeliveredCloseBeforeSentBy = {
    val o = s.oracle
    val m = s.store
    and {
      Drafts.forall(d => o.recBy.get(d) != 0 implies o.close.get(d).kind == "delivery_unknown"),
      Drafts.forall(d => o.close.get(d).kind == "delivered" implies d.in(o.confirmed)),
      Drafts.forall(d => o.sentBy.get(d) != 0 implies and {
        o.close.get(d).kind == "delivered", o.close.get(d).freezeId == o.freeze.get(d).id,
        o.sentBy.get(d) == o.freeze.get(d).sender, o.accepted.get(d) > 0,
      }),
      m.phase == "delivered" implies and {
        m.close.kind == "delivered", m.close.freezeId == m.freeze.id, o.accepted.get(m.draft) > 0,
      },
      m.phase == "delivery_unknown" implies and {
        m.close.kind == "delivery_unknown", m.close.freezeId == m.freeze.id,
        m.close.reconciledBy.in(Seats), o.sentBy.get(m.draft) == 0,
      },
    }
  }
  val SingleClosePerFreeze = {
    val o = s.oracle
    val m = s.store
    and {
      Drafts.forall(d => o.closeWrites.get(d) <= 1),
      Drafts.forall(d => (m.draft == d and m.close.kind != "none") implies and {
        m.close == o.close.get(d), m.freeze != NoFreeze, m.close.freezeId == m.freeze.id,
      }),
      m.phase == "delivery_unknown" implies s.worker.state == "idle",
      Drafts.forall(d => o.close.get(d).kind == "delivery_unknown" implies and {
        o.recEligible.get(d), o.close.get(d).reconciledBy.in(o.recMem.get(d)),
        o.close.get(d).reconciledBy == o.recBy.get(d),
      }),
    }
  }
  val NoReplacementBeforeClose = {
    val o = s.oracle
    val m = s.store
    val firstClosed = o.close.get(1).kind.in(Closed)
    and {
      2.in(o.created) implies (firstClosed and o.pred.get(2) == 1),
      m.draft == 2 implies and {
        firstClosed, m.predecessor == 1,
        m.phase == "open" implies (m.version == o.ver.get(2) and m.text == o.ver.get(2)),
      },
      o.freeze.get(2) != NoFreeze implies and {
        2.in(o.created), firstClosed, o.ver.get(2) > 0, o.frozenRev.get(2) == o.ver.get(2),
      },
    }
  }

  // Steps that SendEnds assumes eventually happen. Each is part of step.
  action PromptReturns = { nondet result = Set("confirmed", "accepted", "done").oneOf() PromptOutcome(result) }
  action CloseAttempt = { nondet result = Set("saved", "lost", "failed").oneOf() PersistDeliveredClose(result) }
  action ReloadAfterLostAck = all { s.uncertain, CrashOrReload }
  action ReopenEmptyRoom = all { s.members == Set(), nondet seat = Seats.oneOf() Join(seat) }
  action MemberReconciles = { nondet seat = Seats.oneOf() Reconcile(seat, false) }

  // Fairness, as weak as SendEnds needs. It states what the Send worker and the
  // server must do; src/ has no v2 Send worker yet.
  // - The Send worker is weakly fair: once it can claim, start the prompt, get the
  //   prompt's answer, write the close or retry the receipt, it eventually does.
  // - A lost storage acknowledgement is eventually resolved by reloading from storage.
  // - Reconciling is strongly fair: a member reconciles an unresolved Send when it
  //   opens the room (prepareOpen does so for an imported Send), and members may
  //   come and go, so it is enabled only now and then (SendEndsWeakReconcile fails).
  // - An empty room is eventually reopened. A Send whose worker stopped can only be
  //   closed by a member, so it stays frozen while nobody comes back.
  // Edits, review, cancel, revert, crashes and replacement need no fairness.
  temporal WorkerFair = and {
    ClaimAttempt(false).weakFair(Set(s)), StartPrompt.weakFair(Set(s)), PromptReturns.weakFair(Set(s)),
    CloseAttempt.weakFair(Set(s)), RetryReceipt.weakFair(Set(s)),
    ReloadAfterLostAck.weakFair(Set(s)), ReopenEmptyRoom.weakFair(Set(s)),
  }

  // Every Send ends: a stored freeze is eventually closed as delivered or delivery_unknown.
  def Pending: bool = s.store.phase == "frozen"
  temporal SendEnds = (WorkerFair and MemberReconciles.strongFair(Set(s))) implies always(Pending implies eventually(not(Pending)))
  // Controls that must fail, so SendEnds does not hold vacuously.
  temporal SendEndsWithoutReconcile = WorkerFair implies always(Pending implies eventually(not(Pending)))
  temporal SendEndsWeakReconcile =
    (WorkerFair and MemberReconciles.weakFair(Set(s))) implies always(Pending implies eventually(not(Pending)))
}

module SendDelivery {
  import SendDeliveryModel(Mutant = "none").*

  observation changed = s.mem.phase == "open" and s.mem.version > 0
  observation reviewed = s.oracle.rev != noReview
  observation froze = s.store.phase == "frozen" and s.store.claim == "none"
  observation imported = s.oracle.legacy != Set()
  observation lostAck = s.uncertain
  observation claimed = s.worker.state == "claimed"
  observation prompted = s.worker.state == "prompting"
  observation roomActive = s.oracle.roomOp != "none"
  observation cancelled = Drafts.exists(d => s.oracle.msg.get(d).in(Set("cancelled", "reverted")))
  observation retrying = s.worker.state == "retry_close"
  observation published = s.oracle.sentBy != zero
  observation reconciled = s.store.phase == "delivery_unknown"
  observation replaced = s.store.draft == 2

  run lostCloseTest = init.then(Edit(1)).then(Review(1)).then(Freeze(1, false))
    .then(ClaimAttempt(false)).then(StartPrompt).then(PromptOutcome("confirmed"))
    .then(PersistDeliveredClose("lost")).expect(lostAck and retrying)
    .then(RetryReceipt).then(PublishSentBy).expect(published and s.oracle.closeWrites.get(1) == 1)
}
