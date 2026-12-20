// -*- mode: Bluespec; -*-
// Durable edit-log model: a single writer keeps an in-memory view and a durable log.
module EditLogModel {
  const MaxEdits: int
  const MaxOps: int
  const Capacity: int
  const Mutant: str

  type Kind = EditRecord | PresenceRecord
  type Record = {
    kind: Kind, offset: int, order: int, delta: int, version: int, prevVersion: int,
  }
  type Log = List[Record]
  type State = {
    log: Log,
    view: Log,
    floor: int,
    checkpointVersion: int,
    checkpointOrder: int,
    checkpointDeltas: Set[int],
    savedDeltas: Set[int],
    ops: int,
    uncertain: bool,
  }
  var s: State

  action init = s' = {
    log: [], view: [], floor: 0, checkpointVersion: 0, checkpointOrder: 0,
    checkpointDeltas: Set(), savedDeltas: Set(), ops: 0, uncertain: false,
  }

  pure def RecordOrder(currentOrder: int, kind: Kind): int =
    if (kind == EditRecord or Mutant == "CountPresenceAsEdit") currentOrder + 1 else currentOrder
  pure def RecordVersion(prev: int, kind: Kind): int =
    if (kind == EditRecord or Mutant == "BumpVersionOnPresence") prev + 1 else prev
  pure def Admit(d: int, committed: Set[int]): bool =
    Mutant == "AdmitAgain" or not(committed.contains(d))
  pure def RestartView(currentLog: Log, currentView: Log, lostAck: bool): Log =
    if (Mutant == "DropOnLostAck" and lostAck) currentView
    else if (Mutant == "ClearHistoryOnRestart") []
    else if (Mutant == "RegressHead" and currentLog.length() > 0)
      currentLog.slice(0, currentLog.length() - 1)
    else currentLog
  pure def CheckpointOrderAt(order: int): int =
    if (Mutant == "CorruptFloorOrder") order + 1 else order

  pure def IsEdit(r: Record): int = if (r.kind == EditRecord) 1 else 0
  pure def EditIndices(seq: Log): Set[int] = seq.indices().filter(i => seq.nth(i).kind == EditRecord)
  pure def LogDeltas(seq: Log): Set[int] = EditIndices(seq).map(i => seq.nth(i).delta)
  pure def EditCount(seq: Log): int = EditIndices(seq).size()

  pure def LastVersion(st: State, seq: Log): int =
    if (seq.length() == 0) st.checkpointVersion else seq.nth(seq.length() - 1).version
  pure def LastOrder(st: State, seq: Log): int =
    if (seq.length() == 0) st.checkpointOrder else seq.nth(seq.length() - 1).order
  pure def Cursor(st: State, seq: Log): { offset: int, version: int, order: int } =
    { offset: st.floor + seq.length(), version: LastVersion(st, seq), order: LastOrder(st, seq) }

  val Committed = LogDeltas(s.view).union(s.checkpointDeltas)

  pure def Append1(st: State, kind: Kind, d: int): Log = {
    val prev = Cursor(st, st.view)
    st.view.append({
      kind: kind, offset: prev.offset + 1, order: RecordOrder(prev.order, kind), delta: d,
      version: RecordVersion(prev.version, kind), prevVersion: prev.version,
    })
  }

  // Retries still consume an operation even when the delta is already held.
  action Edit(d: int): bool = all {
    not(s.uncertain), s.ops < MaxOps,
    s' = { ...s, view: if (Admit(d, Committed)) Append1(s, EditRecord, d) else s.view, ops: s.ops + 1 },
  }

  action Presence = all {
    not(s.uncertain), s.ops < MaxOps,
    s' = { ...s, view: Append1(s, PresenceRecord, 0), ops: s.ops + 1 },
  }

  // Both outcomes commit the same generation. Losing the acknowledgement
  // leaves the old view in memory and blocks new operations until restart.
  action Save(lostAck: bool): bool = all {
    not(s.uncertain), s.view != s.log,
    s' = { ...s,
      log: s.view, savedDeltas: s.savedDeltas.union(LogDeltas(s.view)),
      view: if (lostAck) s.log else s.view, uncertain: lostAck,
    },
  }

  pure def foldCheckpoint(st: State): State = {
    val drop = st.view.length() - Capacity
    val folded = st.view.slice(0, drop)
    val kept = st.view.slice(drop, st.view.length())
    { ...st,
      floor: st.floor + drop,
      checkpointVersion: st.checkpointVersion + EditCount(folded),
      checkpointOrder: CheckpointOrderAt(st.checkpointOrder + EditCount(folded)),
      checkpointDeltas: st.checkpointDeltas.union(LogDeltas(folded)),
      view: kept, log: kept,
    }
  }
  action Checkpoint = all {
    not(s.uncertain), s.view.length() > Capacity, s.log == s.view,
    s' = foldCheckpoint(s),
  }
  action Restart = s' = { ...s, view: RestartView(s.log, s.view, s.uncertain), uncertain: false }

  action step = any {
    { nondet d = 1.to(MaxEdits).oneOf() Edit(d) },
    Presence, Save(false), Save(true), Checkpoint, Restart,
  }

  // Valid records bound deltas to MaxEdits and use natural numbers for cursors.
  pure def validRecord(r: Record): bool = and {
    r.kind.in(Set(EditRecord, PresenceRecord)), r.offset >= 0, r.order >= 0,
    r.delta.in(0.to(MaxEdits)), r.version >= 0, r.prevVersion >= 0,
  }
  val TypeOK = and {
    s.log.indices().forall(i => validRecord(s.log.nth(i))),
    s.view.indices().forall(i => validRecord(s.view.nth(i))),
    s.floor >= 0, s.checkpointVersion >= 0, s.checkpointOrder >= 0,
    s.checkpointDeltas.subseteq(1.to(MaxEdits)), s.savedDeltas.subseteq(1.to(MaxEdits)),
    s.ops >= 0, s.uncertain.in(Set(true, false)),
    s.log.indices().forall(i => s.log.nth(i).offset == s.floor + i + 1),
    s.view.indices().forall(i => s.view.nth(i).offset == s.floor + i + 1),
  }

  // Each saved edit occurs exactly once across the durable suffix and checkpoint.
  val Complete = and {
    s.savedDeltas.subseteq(LogDeltas(s.log).union(s.checkpointDeltas)),
    EditIndices(s.log).forall(i => EditIndices(s.log).forall(j =>
      s.log.nth(i).delta == s.log.nth(j).delta implies i == j)),
    LogDeltas(s.log).intersect(s.checkpointDeltas) == Set(),
  }
  val Gapless = s.view.indices().forall(i =>
    s.view.nth(i).order == s.checkpointOrder + EditCount(s.view.slice(0, i + 1)))

  val CheckpointFloor = Set(s.log, s.view).forall(seq => seq.length() > 0 implies and {
    seq.head().prevVersion == s.checkpointVersion,
    seq.head().order == s.checkpointOrder + IsEdit(seq.head()),
  })
  val CheckpointHead = and {
    Set(s.log, s.view).forall(seq => and {
      LastVersion(s, seq) == s.checkpointVersion + EditCount(seq),
      LastOrder(s, seq) == s.checkpointOrder + EditCount(seq),
    }),
    not(s.uncertain) implies and {
      Cursor(s, s.view).offset >= Cursor(s, s.log).offset,
      Cursor(s, s.view).version >= Cursor(s, s.log).version,
      Cursor(s, s.view).order >= Cursor(s, s.log).order,
    },
  }
  val RestartPreservesA = not(s.uncertain) implies s.savedDeltas.subseteq(Committed)
}

module EditLog {
  import EditLogModel(MaxEdits = 4, MaxOps = 6, Capacity = 3, Mutant = "none").*

  observation edited = EditCount(s.view) > 0
  observation presenceLogged = s.view.indices().exists(i => s.view.nth(i).kind == PresenceRecord)
  observation saved = s.savedDeltas != Set()
  observation lostAck = s.uncertain
  observation checkpointed = s.floor > 0
  observation discardedUnsaved = s.ops > 0 and s.view == [] and not(s.uncertain)

  run recoverTest = init.then(Edit(1)).then(Save(true)).expect(lostAck and s.view == [])
    .then(Restart).expect(s.view == s.log and Committed == Set(1))
    .then(3.reps(_ => Presence)).then(Save(false)).then(Checkpoint)
    .then(Edit(1)).expect(s.checkpointDeltas == Set(1) and s.view == s.log)
}
