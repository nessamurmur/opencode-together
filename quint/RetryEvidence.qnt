// -*- mode: Bluespec; -*-
// One writer in one room. Offsets count decisions, versions count successful edits.
module RetryEvidenceModel {
  const RecordCap: int
  const ReplyCap: int
  const MaxSeq: int
  const MaxSteps: int
  const Mutant: str

  type RequestKey = { draft: int, seat: int, seq: int }
  type Fingerprint = {
    protocol: str, room: int, method: str, draft: int, seat: int, seq: int,
    base: int, expectedVersion: int, ranges: List[(int, int, str)],
  }
  type Entry = {
    id: int, key: RequestKey, reqId: (str, int, int, int),
    fp: Fingerprint, kind: str, ver: int,
  }
  type Generation = {
    draft: int, version: int, phase: str, suffix: List[Entry], replies: List[Entry],
    pin: List[Entry], ceilings: int -> int, horizon: int, evicted: bool,
  }
  type Reply =
    | NoReply | Admitted(Entry) | Written | Pending | Lost
    | Delivered({ status: str, proof: Set[Entry] })
    | Retried({ status: str, key: RequestKey, fp: Fingerprint, matched: Entry, proof: Set[Entry] })
    | RequestExpired(RequestKey) | DraftSent(RequestKey)
    | Resolved({ key: RequestKey, proof: Set[Entry], result: str })
    | Barrier({ key: RequestKey, result: str, cursor: int, start: int, retry: bool })
  type State = {
    store: Generation, mem: Generation, uncertain: bool,
    history: List[Entry], lastReply: Reply, steps: int,
  }
  var s: State

  pure val Seats = Set(1, 2)
  pure val Key = tuples(Set(1, 2), Seats, 1.to(MaxSeq)).map(((d, seat, seq)) =>
    { draft: d, seat: seat, seq: seq })
  pure def Blank(d: int): Generation = {
    draft: d, version: 0, phase: "open", suffix: [], replies: [], pin: [],
    ceilings: Seats.mapBy(_ => 0), horizon: 0, evicted: false,
  }
  action init = s' = {
    store: Blank(1), mem: Blank(1), uncertain: false, history: [], lastReply: NoReply, steps: 0,
  }
  pure def ReloadMem(durable: Generation, current: Generation, lostAck: bool): Generation =
    if (Mutant == "DropLostAckReload" and lostAck) current else durable
  action Reload = s' = { ...s,
    mem: ReloadMem(s.store, s.mem, s.uncertain and s.lastReply == NoReply),
    uncertain: false, lastReply: NoReply,
  }

  pure def CanonicalID(k: RequestKey): (str, int, int, int) = ("v2", k.draft, k.seat, k.seq)
  pure def Input(k: RequestKey, m: str, b: int): Fingerprint = {
    protocol: "v2", room: 1, method: m, draft: k.draft, seat: k.seat, seq: k.seq,
    base: b, expectedVersion: b, ranges: if (m == "send") [] else [(0, 0, "A")],
  }
  pure def Items(xs: List[Entry]): Set[Entry] = xs.indices().map(i => xs.nth(i))
  pure def Trim(xs: List[Entry], n: int): List[Entry] = if (xs.length() > n) xs.tail() else xs
  pure def Find(xs: List[Entry], k: RequestKey): Set[Entry] = Items(xs).filter(e => e.key == k)
  pure def ByID(xs: List[Entry], k: RequestKey): Set[Entry] =
    Items(xs).filter(e => e.reqId == CanonicalID(k))
  pure def last(xs: List[Entry]): Entry = xs.nth(xs.length() - 1)
  pure def prior(xs: List[Entry]): List[Entry] = xs.slice(0, xs.length() - 1)

  pure def StoredKey(k: RequestKey): RequestKey =
    if (Mutant == "FlipStoredKey") { ...k, seat: 3 - k.seat } else k
  pure def FenceCeilings(cs: int -> int, k: RequestKey): int -> int =
    if (Mutant == "NoCeilingOnFence") cs else cs.set(k.seat, k.seq)
  pure def NextHorizon(rs: List[Entry]): int =
    if (Mutant == "EagerHorizon") last(rs).ver
    else if (Mutant == "HoldZero") 0
    else rs.head().ver
  pure def KeepSuffix(xs: List[Entry]): List[Entry] =
    Trim(xs, if (Mutant == "JustOne") 1 else RecordCap)
  pure def FailedSaveState(cur: Generation, nxt: Generation): Generation =
    if (Mutant == "LeakCeilingOnFail") { ...cur, ceilings: nxt.ceilings } else cur
  pure def AfterLoss(st: Generation): Generation =
    if (Mutant == "ForgetDecision" and last(st.replies).kind == "ok")
      { ...st, replies: prior(st.replies), suffix: prior(st.suffix) }
    else st

  pure def AppendDecision(st: Generation, e: Entry): Generation = {
    val k = e.key
    val rs = Trim(st.replies.append(e), ReplyCap)
    val full = st.replies.length() == ReplyCap
    { ...st, version: e.ver, suffix: KeepSuffix(st.suffix.append(e)), replies: rs,
      horizon: if (full) NextHorizon(rs) else st.horizon, evicted: full,
      ceilings: if (e.kind == "fenced") FenceCeilings(st.ceilings, k) else st.ceilings.set(k.seat, k.seq),
      phase: if (e.kind == "freeze") "frozen" else st.phase,
      pin: if (e.kind == "freeze") [e] else st.pin,
    }
  }

  // Submit and Resolve each consume one request step, including read-only replies.
  action ReadOnly(r: Reply): bool = s' = { ...s, lastReply: r, steps: s.steps + 1 }
  action Admit(k: RequestKey, fp: Fingerprint, kind: str): bool =
    ReadOnly(Admitted({
      id: s.history.length() + 1, key: k, reqId: CanonicalID(k), fp: fp, kind: kind,
      ver: if (kind == "ok") s.mem.version + 1 else s.mem.version,
    }))

  // Store the new generation before its acknowledgement. A failed save commits no history.
  val admissions = match s.lastReply { Admitted(e) => Set(e) | _ => Set() }
  action SaveResult(e: Entry, written: bool): bool = {
    val k = StoredKey(e.key)
    val nxt = AppendDecision(s.mem, { ...e, key: k, reqId: CanonicalID(k) })
    s' = if (written)
      { ...s, store: nxt, history: s.history.append(e), uncertain: true, lastReply: Written }
    else {
      val failed = FailedSaveState(s.store, nxt)
      { ...s, store: failed, mem: failed, lastReply: NoReply }
    }
  }
  action Save = {
    nondet e = admissions.oneOf()
    any { SaveResult(e, true), SaveResult(e, false) }
  }
  action ReceiveAck = s' = { ...s, mem: s.store, uncertain: false, lastReply: Pending }
  action StorageAck = all {
    s.lastReply == Written,
    any { ReceiveAck, s' = { ...s, lastReply: NoReply } },
  }
  action LoseReply = {
    val lost = AfterLoss(s.store)
    s' = { ...s, store: lost, mem: lost, lastReply: Lost }
  }
  action RPC = all {
    s.lastReply == Pending,
    {
      val e = last(s.mem.replies)
      any {
        s' = { ...s, lastReply: Delivered({ status: e.kind, proof: Set(e) }) },
        LoseReply,
      }
    },
  }

  pure def MatchKey(e: Entry, k: RequestKey): bool =
    if (Mutant == "MatchWithoutSeat") e.key.draft == k.draft and e.key.seq == k.seq
    else e.key == k
  pure def SameInput(a: Fingerprint, b: Fingerprint): bool = Mutant == "AlwaysSame" or a == b
  def Writable(k: RequestKey): bool = k.draft == s.mem.draft and s.mem.phase == "open"
  def CheckExpired(st: Generation, k: RequestKey): bool =
    if (Mutant == "SkipCeilingCheck") false
    else if (Mutant == "DraftSentFirst") Writable(k) and k.seq <= st.ceilings.get(k.seat)
    else k.draft == st.draft and k.seq <= st.ceilings.get(k.seat)
  pure def Stale(b: int, horizon: int): bool =
    if (Mutant == "StaleAtHorizon") b <= horizon else b < horizon

  pure def RetryInputs(fp: Fingerprint): Set[Fingerprint] = Set(
    fp, { ...fp, base: fp.base + 1 }, { ...fp, ranges: [(0, 0, "B")] },
    { ...fp, expectedVersion: fp.expectedVersion + 1 },
    { ...fp, method: if (fp.method == "send") "update" else "send" },
  )
  action Retry(k: RequestKey, fp: Fingerprint, e: Entry): bool = {
    val same = SameInput(fp, e.fp)
    val status = if (not(same)) "conflict" else if (e.in(Items(s.mem.replies))) "replay" else "historical"
    ReadOnly(Retried({ status: status, key: k, fp: fp, matched: e, proof: if (same) Set(e) else Set() }))
  }
  pure def Evidence(st: Generation): Set[Entry] =
    Items(st.replies).union(Items(st.suffix)).union(Items(st.pin))
  action Submit(k: RequestKey): bool = {
    val hits = Evidence(s.mem).filter(e => MatchKey(e, k))
    if (hits != Set()) {
      nondet e = hits.oneOf()
      nondet fp = RetryInputs({ ...e.fp, seat: k.seat }).oneOf()
      Retry(k, fp, e)
    } else if (CheckExpired(s.mem, k)) ReadOnly(RequestExpired(k))
    else if (not(Writable(k))) ReadOnly(DraftSent(k))
    else any {
      {
        nondet b = 0.to(s.mem.version).oneOf()
        Admit(k, Input(k, "update", b), if (s.mem.evicted and Stale(b, s.mem.horizon)) "stale_base" else "ok")
      },
      all { s.mem.version > 0, Admit(k, Input(k, "send", s.mem.version), "freeze") },
    }
  }

  type Result = { status: str, proof: Set[Entry], retry: bool }
  pure def LookupSuffix(st: Generation, k: RequestKey): Set[Entry] =
    if (Mutant == "IgnoreSuffix") Find(st.suffix, k).intersect(Find(st.replies, k))
    else Find(st.suffix, k)
  pure def LookupReplies(st: Generation, k: RequestKey): Set[Entry] =
    if (Mutant == "IgnoreReplies") Set() else Find(st.replies, k)
  pure def Classify(records: Set[Entry], replies: Set[Entry]): str =
    if (records != Set()) "record"
    else if (Mutant != "ReplyAsUnknown" and replies != Set()) "historical"
    else "unknown"
  pure def Outcome(records: Set[Entry], replies: Set[Entry]): Result =
    { status: Classify(records, replies), proof: records.union(replies), retry: false }
  pure def Lookup(st: Generation, k: RequestKey): Result =
    Outcome(LookupSuffix(st, k), LookupReplies(st, k).union(Find(st.pin, k)))
  pure def CanFence(st: Generation, k: RequestKey): bool =
    Mutant == "FenceIgnoresCeiling" or k.seq > st.ceilings.get(k.seat)
  def ResolveProof(status: str): str =
    if (Mutant == "MissProof" and s.lastReply == Lost) "unknown" else status

  // A miss permits a retry only after replay through the barrier excludes the key.
  def ReplayExcludes(k: RequestKey, start: int, cursor: int): bool =
    (start + 1).to(cursor).forall(i => Items(s.mem.suffix).exists(e => e.id == i and e.key != k))
  action Resolve(k: RequestKey): bool = {
    val out = Lookup(s.mem, k)
    if (out.status != "unknown")
      ReadOnly(Resolved({ key: k, proof: out.proof, result: ResolveProof(out.status) }))
    else if (Writable(k) and CanFence(s.mem, k)) {
      nondet m = Set("update", "send").oneOf()
      Admit(k, Input(k, m, s.mem.version), "fenced")
    } else {
      val cursor = s.history.length()
      nondet start = 0.to(cursor).filter(i => Find(s.history, k).forall(e => e.id > i)).oneOf()
      ReadOnly(Barrier({ key: k, result: "unknown", cursor: cursor, start: start,
        retry: ReplayExcludes(k, start, cursor) }))
    }
  }

  action replaceGeneration(st: Generation): bool =
    s' = { ...s, store: st, mem: st, lastReply: NoReply }
  action Lifecycle = any {
    all { s.mem.phase == "frozen", replaceGeneration({ ...s.mem, phase: "closed" }) },
    all {
      s.mem.phase == "closed", s.mem.draft == 1,
      replaceGeneration({ ...Blank(2), suffix: s.mem.suffix, pin: s.mem.pin }),
    },
  }
  action step = any {
    Save, StorageAck, RPC, Reload,
    all {
      not(s.uncertain), admissions == Set(), s.lastReply != Pending,
      any {
        Lifecycle,
        all {
          s.steps < MaxSteps,
          {
            nondet k = Key.filter(key => key.draft <= s.mem.draft).oneOf()
            any { Submit(k), Resolve(k) }
          },
        },
      },
    },
  }

  // The oracle derives evidence from durable history independently of retention and lookup.
  val Active = s.history.select(e => e.key.draft == s.store.draft)
  pure def Horizon(h: List[Entry]): int =
    if (h.length() > ReplyCap) h.nth(h.length() - ReplyCap).ver else 0
  val Suffix = Items(s.history).filter(e => e.id + RecordCap > s.history.length())
  val Replies = Items(Active).filter(e => e.id + ReplyCap > s.history.length())
  val Freezes = s.history.select(e => e.kind == "freeze")
  val Pins = if (Freezes == []) Set() else Set(last(Freezes))
  def ExpectedOutcome(k: RequestKey): Result = {
    val records = Suffix.filter(e => e.key == k)
    val other = Replies.union(Pins).filter(e => e.key == k)
    { status: if (records != Set()) "record" else if (other == Set()) "unknown" else "historical",
      proof: records.union(other), retry: false }
  }
  def Covered(k: RequestKey): bool = Items(s.history).exists(e =>
    e.key.draft == k.draft and e.key.seat == k.seat and e.key.seq >= k.seq)
  def CoveredActive(k: RequestKey): bool = k.draft == s.store.draft and Covered(k)

  // Rules from tla/RetryEvidence.tla. Entry identifiers are one-based.
  val TypeOK = and {
    s.steps.in(0.to(MaxSteps)), s.uncertain.in(Set(true, false)), s.store.draft.in(Set(1, 2)),
    s.store.ceilings.keys() == Seats, Seats.forall(seat => s.store.ceilings.get(seat).in(0.to(MaxSeq))),
    s.store.version >= 0, s.store.horizon >= 0,
    s.store.suffix.length() <= RecordCap, s.store.replies.length() <= ReplyCap,
    Items(s.history).forall(e => e.key.in(Key) and e.kind.in(Set("ok", "stale_base", "fenced", "freeze"))),
  }
  val UniqueDecision = Items(s.history).map(e => e.key).size() == s.history.length()
  val IdentityBinding = and {
    Evidence(s.store).forall(e => e == s.history.nth(e.id - 1)),
    Items(s.history).forall(e =>
      e.reqId == (e.fp.protocol, e.fp.draft, e.fp.seat, e.fp.seq) and
        e.fp == Input(e.key, e.fp.method, e.fp.base)),
  }
  val NoSeatAlias = match s.lastReply {
    | Retried(r) => r.matched.key == r.key
    | _ => true
  }
  val FingerprintBinding = match s.lastReply {
    | Retried(r) => ExpectedOutcome(r.key).proof.exists(e =>
      if (r.fp != e.fp) r.status == "conflict" and r.proof == Set()
      else r.proof == Set(e) and r.status == (if (e.in(Replies)) "replay" else "historical"))
    | _ => true
  }
  val NoFalseRefusal = and {
    match s.lastReply {
      | RequestExpired(k) => CoveredActive(k) and ExpectedOutcome(k).proof == Set()
      | DraftSent(k) => not(Writable(k)) and not(CoveredActive(k)) and ExpectedOutcome(k).proof == Set()
      | _ => true
    },
    Active.length() > 0 implies (last(Active).kind == "stale_base" implies
      (Active.length() > ReplyCap + 1 and last(Active).fp.base < Horizon(prior(Active)))),
  }
  val HorizonCorrect = and {
    s.store.evicted == (Active.length() > ReplyCap), s.store.horizon == Horizon(Active),
    Active.length() > ReplyCap implies {
      val previous = Horizon(prior(Active))
      val e = last(Active)
      and {
        s.store.horizon == s.store.replies.head().ver, s.store.horizon >= previous,
        (Active.length() > ReplyCap + 1 and e.kind == "ok") implies e.fp.base >= previous,
      }
    },
  }
  val LookupAgreement = not(s.uncertain) implies Key.forall(k => {
    val want = ExpectedOutcome(k)
    Lookup(s.mem, k) == want and
      Outcome(ByID(s.mem.suffix, k), ByID(s.mem.replies, k).union(ByID(s.mem.pin, k))) == want
  })
  val FenceIrreversible = Items(s.history).forall(e =>
    e.kind == "fenced" implies not(Find(s.history, e.key).exists(a => a.kind == "ok")))
  val ReloadPreservesEvidence = not(s.uncertain) implies
    (s.mem == s.store and Items(Active).forall(e => s.store.ceilings.get(e.key.seat) >= e.key.seq))
  val LostReplyDurable = s.lastReply == Lost implies and {
    Items(s.store.replies) == Replies, Items(s.store.suffix) == Suffix, Items(s.store.pin) == Pins,
    s.store.version == last(s.history).ver,
  }
  val ResolveAgreement = match s.lastReply {
    | Admitted(e) => e.kind == "fenced" implies
      (Writable(e.key) and not(Covered(e.key)) and ExpectedOutcome(e.key).proof == Set())
    | Resolved(r) => r.result == ExpectedOutcome(r.key).status and r.proof == ExpectedOutcome(r.key).proof
    | Barrier(r) => and {
      ExpectedOutcome(r.key).proof == Set(), not(Writable(r.key)) or Covered(r.key),
      r.result == "unknown", r.cursor == s.history.length(),
      r.retry == (r.start + RecordCap >= r.cursor and Find(s.history, r.key) == Set()),
    }
    | Delivered(r) => r.status == "fenced" implies
      (r.proof == Set(last(s.history)) and last(s.history).kind == "fenced")
    | _ => true
  }
}

module RetryEvidence12 {
  import RetryEvidenceModel(RecordCap = 1, ReplyCap = 2, MaxSeq = 3, MaxSteps = 4, Mutant = "none").*

  observation replyOnly = Replies.exclude(Suffix) != Set()
  observation lostReply = s.lastReply == Lost
  observation replaced = s.mem.draft == 2

  pure val key = { draft: 1, seat: 1, seq: 1 }
  run lostReplyTest = init.then(Submit(key))
    .then({ nondet e = admissions.oneOf() SaveResult(e, true) })
    .then(ReceiveAck).then(LoseReply).expect(lostReply and LostReplyDurable)
    .then(Resolve(key)).expect(s.lastReply == Resolved({ key: key, proof: Items(s.history), result: "record" }))
}

module RetryEvidence21 {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4, Mutant = "none").*

  observation recordOnly = Suffix.exclude(Replies) != Set()
  observation lostAck = s.uncertain and s.lastReply == NoReply
  observation fenced = Items(s.history).exists(e => e.kind == "fenced")

  pure val key = { draft: 1, seat: 1, seq: 1 }
  run failedSaveTest = init.then(Submit(key))
    .then({ nondet e = admissions.oneOf() SaveResult(e, false) })
    .then(Reload).then(Submit(key)).expect(admissions.exists(e => e.id == 1 and e.kind == "ok"))
}
