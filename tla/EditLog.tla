------------------------------ MODULE EditLog ------------------------------
EXTENDS Naturals, FiniteSets, Sequences

\* A model of the server's durable edit log: saved order, restart, and
\* checkpoint replay. The server is the only writer to storage. Crashes,
\* partial writes and lost acknowledgements happen, but power loss and
\* hand-edited storage are out of scope.
CONSTANTS MaxEdits, MaxOps, Capacity

VARIABLES log, view, floor, checkpointVersion, checkpointOrder,
          checkpointDeltas, savedDeltas, ops, restarted

vars == <<log, view, floor, checkpointVersion, checkpointOrder,
          checkpointDeltas, savedDeltas, ops, restarted>>

Record ==
  [kind   : {"edit", "presence"},
   offset : Nat,
   order  : Nat,
   delta  : 0..MaxEdits,
   version: Nat,
   prevVersion: Nat]

\* Default helpers that mutant modules override.
PersistLog(currentView, currentLog) == currentView
RecordOrder(currentOrder, kind) == IF kind = "edit" THEN currentOrder + 1 ELSE currentOrder
RestartView(currentLog) == currentLog
CheckpointOrderAt(order) == order

LogDeltas(seq) == {seq[i].delta : i \in {j \in 1..Len(seq) : seq[j].kind = "edit"}}

LastVersion(seq) == IF Len(seq) = 0 THEN checkpointVersion ELSE seq[Len(seq)].version
LastOrder(seq)  == IF Len(seq) = 0 THEN checkpointOrder  ELSE seq[Len(seq)].order
EditCount(seq)  == Cardinality({i \in 1..Len(seq) : seq[i].kind = "edit"})

HeadCursor ==
  [offset  |-> floor + Len(view),
   version |-> LastVersion(view),
   order   |-> LastOrder(view)]

DurableHeadCursor ==
  [offset  |-> floor + Len(log),
   version |-> LastVersion(log),
   order   |-> LastOrder(log)]

TypeOK ==
  /\ log \in Seq(Record)
  /\ view \in Seq(Record)
  /\ floor \in Nat
  /\ checkpointVersion \in Nat
  /\ checkpointOrder \in Nat
  /\ checkpointDeltas \in SUBSET (1..MaxEdits)
  /\ savedDeltas \in SUBSET (1..MaxEdits)
  /\ ops \in Nat
  /\ restarted \in BOOLEAN
  /\ \A i \in 1..Len(log)  : log[i].offset  = floor + i
  /\ \A i \in 1..Len(view) : view[i].offset = floor + i

Init ==
  /\ log = <<>>
  /\ view = <<>>
  /\ floor = 0
  /\ checkpointVersion = 0
  /\ checkpointOrder = 0
  /\ checkpointDeltas = {}
  /\ savedDeltas = {}
  /\ ops = 0
  /\ restarted = FALSE

\* Append an edit record. Edits advance offset, order, version and carry a
\* unique delta. The set of committed deltas is the union of deltas in the
\* current view and those already folded into the checkpoint.
Edit ==
  /\ ops < MaxOps
  /\ Cardinality(LogDeltas(view) \cup checkpointDeltas) < MaxEdits
  /\ \E d \in 1..MaxEdits \ (LogDeltas(view) \cup checkpointDeltas) :
       LET prev == LastVersion(view)
           o    == RecordOrder(LastOrder(view), "edit")
           rec  == [kind        |-> "edit",
                    offset      |-> floor + Len(view) + 1,
                    order       |-> o,
                    delta       |-> d,
                    version     |-> prev + 1,
                    prevVersion |-> prev]
       IN view' = Append(view, rec)
  /\ UNCHANGED <<log, floor, checkpointVersion, checkpointOrder,
                 checkpointDeltas, savedDeltas, restarted>>
  /\ ops' = ops + 1

\* A non-edit record advances offset only. Presence, no-ops and fences are
\* modelled uniformly: they consume an offset but do not change version or
\* order in the correct model.
Presence ==
  /\ ops < MaxOps
  /\ LET prev == LastVersion(view)
         o    == RecordOrder(LastOrder(view), "presence")
         rec  == [kind        |-> "presence",
                  offset      |-> floor + Len(view) + 1,
                  order       |-> o,
                  delta       |-> 0,
                  version     |-> prev,
                  prevVersion |-> prev]
     IN view' = Append(view, rec)
  /\ UNCHANGED <<log, floor, checkpointVersion, checkpointOrder,
                 checkpointDeltas, savedDeltas, restarted>>
  /\ ops' = ops + 1

\* Atomically persist the in-memory log to durable storage. The correct
\* model always keeps the saved generation; a lost acknowledgement must not
\* roll it back. The set of saved deltas is the set of edit deltas that have
\* been accepted by a save, regardless of whether the server heard the ack.
Save ==
  /\ view # log
  /\ log' = PersistLog(view, log)
  /\ savedDeltas' = savedDeltas \cup LogDeltas(view)
  /\ UNCHANGED <<view, floor, checkpointVersion, checkpointOrder,
                 checkpointDeltas, restarted>>
  /\ ops' = ops

\* Fold the oldest records into a checkpoint and advance the floor. The
\* checkpoint stores the exact state after the floor offset. Only a fully
\* saved log is checkpointed so an unsaved edit can never be evicted.
Checkpoint ==
  /\ Len(view) > Capacity
  /\ log = view
  /\ LET drop    == Len(view) - Capacity
         folded  == SubSeq(view, 1, drop)
         kept    == SubSeq(view, drop + 1, Len(view))
         edits   == EditCount(folded)
     IN /\ floor' = floor + drop
        /\ checkpointVersion' = checkpointVersion + edits
        /\ checkpointOrder'  = CheckpointOrderAt(checkpointOrder + edits)
        /\ checkpointDeltas' = checkpointDeltas \cup LogDeltas(folded)
        /\ view' = kept
        /\ log'  = kept
  /\ UNCHANGED <<savedDeltas, restarted>>
  /\ ops' = ops

\* Restart resets the in-memory view from durable storage. The durable floor,
\* checkpoint and log are read back as one atomic generation.
Restart ==
  /\ view' = RestartView(log)
  /\ restarted' = TRUE
  /\ UNCHANGED <<log, floor, checkpointVersion, checkpointOrder,
                 checkpointDeltas, savedDeltas>>
  /\ ops' = ops

Next ==
  \/ Edit
  \/ Presence
  \/ Save
  \/ Checkpoint
  \/ Restart

Spec == Init /\ [][Next]_vars

\* Complete: every delta that has been accepted by a save is present exactly
\* once in the durable state, either in the current suffix or folded into the
\* checkpoint. Deltas are unique, so presence is also uniqueness.
Complete == savedDeltas \subseteq (LogDeltas(log) \cup checkpointDeltas)

\* Gapless: order equals the edit prefix count. Each record's order is the
\* number of edits up to and including that record, starting from the
\* checkpoint's order. This holds for both edit and presence records.
Gapless ==
  \A i \in 1..Len(view) :
    view[i].order = checkpointOrder + Cardinality({j \in 1..i : view[j].kind = "edit"})

\* Checkpoint floor equivalence: the checkpoint state matches the fold of the
\* records that were evicted at the floor. With one version per edit, both the
\* checkpoint version and order equal the number of folded edit deltas.
CheckpointFloor ==
  /\ checkpointVersion = Cardinality(checkpointDeltas)
  /\ checkpointOrder   = Cardinality(checkpointDeltas)

\* Checkpoint head equivalence: the in-memory head must not regress below the
\* durable head read back from storage. The view may run ahead before a save,
\* but it must never fall behind after a restart.
CheckpointHead ==
  /\ HeadCursor.offset  >= DurableHeadCursor.offset
  /\ HeadCursor.version >= DurableHeadCursor.version
  /\ HeadCursor.order   >= DurableHeadCursor.order

\* Restart preserves every saved edit: a delta that has been accepted by a save
\* must still be reachable after a restart, either in the in-memory suffix or
\* in the checkpoint. This is the lost-ack case: save succeeds, acknowledgement
\* is lost, then the server restarts and A is still there.
RestartPreservesA == savedDeltas \subseteq (LogDeltas(view) \cup checkpointDeltas)
=============================================================================
