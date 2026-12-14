------------------------------ MODULE EditLog ------------------------------
EXTENDS Naturals, FiniteSets, Sequences

\* A model of the server's durable edit log: saved order, restart, and
\* checkpoint replay. The server is the only writer to storage. Crashes,
\* partial writes and lost acknowledgements happen, but power loss and
\* hand-edited storage are out of scope.
CONSTANTS MaxEdits, MaxOps, Capacity

\* log is what storage holds after the floor; view is the server's memory.
\* uncertain is TRUE after a save whose acknowledgement was lost, until the
\* server reloads from storage.
VARIABLES log, view, floor, checkpointVersion, checkpointOrder,
          checkpointDeltas, savedDeltas, ops, uncertain

vars == <<log, view, floor, checkpointVersion, checkpointOrder,
          checkpointDeltas, savedDeltas, ops, uncertain>>

Record ==
  [kind   : {"edit", "presence"},
   offset : Nat,
   order  : Nat,
   delta  : 0..MaxEdits,
   version: Nat,
   prevVersion: Nat]

\* Default helpers that mutant modules override.
RecordOrder(currentOrder, kind) == IF kind = "edit" THEN currentOrder + 1 ELSE currentOrder
RecordVersion(prev, kind) == IF kind = "edit" THEN prev + 1 ELSE prev
Admit(d, committed) == d \notin committed
RestartView(currentLog, currentView, lostAck) == currentLog
CheckpointOrderAt(order) == order

IsEdit(r) == IF r.kind = "edit" THEN 1 ELSE 0
EditIndices(seq) == {i \in 1..Len(seq) : seq[i].kind = "edit"}
LogDeltas(seq) == {seq[i].delta : i \in EditIndices(seq)}
EditCount(seq) == Cardinality(EditIndices(seq))

LastVersion(seq) == IF Len(seq) = 0 THEN checkpointVersion ELSE seq[Len(seq)].version
LastOrder(seq)  == IF Len(seq) = 0 THEN checkpointOrder  ELSE seq[Len(seq)].order

Cursor(seq) == [offset |-> floor + Len(seq), version |-> LastVersion(seq), order |-> LastOrder(seq)]

Committed == LogDeltas(view) \cup checkpointDeltas

TypeOK ==
  /\ log \in Seq(Record)
  /\ view \in Seq(Record)
  /\ floor \in Nat
  /\ checkpointVersion \in Nat
  /\ checkpointOrder \in Nat
  /\ checkpointDeltas \in SUBSET (1..MaxEdits)
  /\ savedDeltas \in SUBSET (1..MaxEdits)
  /\ ops \in Nat
  /\ uncertain \in BOOLEAN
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
  /\ uncertain = FALSE

\* Append a record to memory. Every record takes the next offset; order and
\* version advance only for edits. Delta 0 marks a non-edit.
Append1(kind, d) ==
  LET prev == LastVersion(view)
  IN view' = Append(view, [kind        |-> kind,
                           offset      |-> floor + Len(view) + 1,
                           order       |-> RecordOrder(LastOrder(view), kind),
                           delta       |-> d,
                           version     |-> RecordVersion(prev, kind),
                           prevVersion |-> prev])

\* A client sends edit d. A fresh delta is appended. A retry of a delta the
\* server already holds, in memory or in the checkpoint, is answered from the
\* log and appends nothing. While a save is uncertain the server decides
\* nothing until it reloads.
Edit ==
  /\ ~uncertain
  /\ ops < MaxOps
  /\ \E d \in 1..MaxEdits :
       IF Admit(d, Committed) THEN Append1("edit", d) ELSE UNCHANGED view
  /\ ops' = ops + 1
  /\ UNCHANGED <<log, floor, checkpointVersion, checkpointOrder,
                 checkpointDeltas, savedDeltas, uncertain>>

\* A non-edit record: presence, no-ops and fences are modelled uniformly.
Presence ==
  /\ ~uncertain
  /\ ops < MaxOps
  /\ Append1("presence", 0)
  /\ ops' = ops + 1
  /\ UNCHANGED <<log, floor, checkpointVersion, checkpointOrder,
                 checkpointDeltas, savedDeltas, uncertain>>

\* Storage atomically commits the in-memory log. Either the server hears the
\* acknowledgement, or it is lost: storage still holds the new generation but
\* the server keeps its pre-save view (the last generation it knows was saved)
\* and must reload before it decides anything else.
Save ==
  /\ ~uncertain
  /\ view # log
  /\ log' = view
  /\ savedDeltas' = savedDeltas \cup LogDeltas(view)
  /\ \/ UNCHANGED <<view, uncertain>>
     \/ /\ view' = log
        /\ uncertain' = TRUE
  /\ UNCHANGED <<floor, checkpointVersion, checkpointOrder, checkpointDeltas, ops>>

\* Fold the oldest records into a checkpoint and advance the floor. The
\* checkpoint stores the draft state after the floor: one version and one
\* order step per folded edit. Only a fully saved log is checkpointed.
Checkpoint ==
  /\ ~uncertain
  /\ Len(view) > Capacity
  /\ log = view
  /\ LET drop    == Len(view) - Capacity
         folded  == SubSeq(view, 1, drop)
         kept    == SubSeq(view, drop + 1, Len(view))
     IN /\ floor' = floor + drop
        /\ checkpointVersion' = checkpointVersion + EditCount(folded)
        /\ checkpointOrder'  = CheckpointOrderAt(checkpointOrder + EditCount(folded))
        /\ checkpointDeltas' = checkpointDeltas \cup LogDeltas(folded)
        /\ view' = kept
        /\ log'  = kept
  /\ UNCHANGED <<savedDeltas, ops, uncertain>>

\* A crash or reload resets memory from storage. The durable floor,
\* checkpoint and log are read back as one atomic generation.
Restart ==
  /\ view' = RestartView(log, view, uncertain)
  /\ uncertain' = FALSE
  /\ UNCHANGED <<log, floor, checkpointVersion, checkpointOrder,
                 checkpointDeltas, savedDeltas, ops>>

Next ==
  \/ Edit
  \/ Presence
  \/ Save
  \/ Checkpoint
  \/ Restart

Spec == Init /\ [][Next]_vars

\* Complete: every delta accepted by a save is in durable storage exactly
\* once: in the suffix or the checkpoint, never twice in the suffix and never
\* in both.
Complete ==
  /\ savedDeltas \subseteq LogDeltas(log) \cup checkpointDeltas
  /\ \A i, j \in EditIndices(log) : log[i].delta = log[j].delta => i = j
  /\ LogDeltas(log) \cap checkpointDeltas = {}

\* Gapless: order equals the edit prefix count. Each record's order is the
\* number of edits up to and including that record, starting from the
\* checkpoint's order. This holds for both edit and presence records.
Gapless ==
  \A i \in 1..Len(view) :
    view[i].order = checkpointOrder + Cardinality({j \in 1..i : view[j].kind = "edit"})

\* Checkpoint floor equality: replay starts from the checkpoint and reads the
\* first record after the floor, so that record must chain onto the
\* checkpoint's version and order, in storage and in memory.
CheckpointFloor ==
  \A seq \in {log, view} :
    Len(seq) > 0 =>
      /\ seq[1].prevVersion = checkpointVersion
      /\ seq[1].order = checkpointOrder + IsEdit(seq[1])

\* Checkpoint head equality: folding the suffix forward from the checkpoint
\* gives the head's version and order, in storage and in memory. Once the
\* server knows its saves landed, its head never falls behind storage's.
CheckpointHead ==
  /\ \A seq \in {log, view} :
       /\ LastVersion(seq) = checkpointVersion + EditCount(seq)
       /\ LastOrder(seq) = checkpointOrder + EditCount(seq)
  /\ ~uncertain =>
       /\ Cursor(view).offset  >= Cursor(log).offset
       /\ Cursor(view).version >= Cursor(log).version
       /\ Cursor(view).order   >= Cursor(log).order

\* Restart preserves every saved edit: once the server has reloaded after a
\* lost acknowledgement, each delta a save accepted is in its memory or the
\* checkpoint. This is the lost-ack case: save succeeds, acknowledgement is
\* lost, the server restarts and A is still there.
RestartPreservesA == ~uncertain => savedDeltas \subseteq Committed
=============================================================================
