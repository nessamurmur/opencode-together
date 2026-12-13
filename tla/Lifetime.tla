------------------------------ MODULE Lifetime ------------------------------
EXTENDS Naturals, Sequences

\* A and optionally B have a cached draft X at version 1, order 5.
\* Versions count single-character appends. Catch-up starts at version 0.
CONSTANT Changes
VARIABLES seats, fresh, life, order, issued, history, pending, joining,
          method, phase, saving, version, output, changes
vars == <<seats, fresh, life, order, issued, history, pending, joining,
          method, phase, saving, version, output, changes>>

Cursor(l, n) == [lifetime |-> l, order |-> n]
Op(v, l) == [version |-> v, previousVersion |-> v - 1, source |-> l]
Init ==
    /\ seats \in {{"A"}, {"A", "B"}} /\ fresh = {}
    /\ life = 1 /\ order = 5 /\ issued = 5 /\ history = <<Op(1, life)>>
    /\ pending = FALSE /\ joining = [stage |-> "idle"]
    /\ method = "none" /\ phase = "idle" /\ saving = 0 /\ version = 1
    /\ output = [kind |-> "none"] /\ changes = 0

\* The oracle counts emissions since the last turnover independently of
\* the implementation's order. Replies observe the count without advancing.
Reset == 0
Clear == <<>>
Stamp(kind, n) == Cursor(life, n)
LiveStatus(kind) ==
    IF kind = "catchUp" /\ seats = {} THEN "snapshot"
    ELSE IF "A" \notin seats THEN "not_member"
    ELSE IF kind = "edit" THEN "accepted"
    ELSE IF history = <<>> \/ history[1].previousVersion # 0 THEN "snapshot" ELSE "ops"

Status(kind) == LiveStatus(kind)

Silent ==
    /\ output' = [kind |-> "none"] /\ UNCHANGED <<life, order, issued, history>>

ChangeSeats(next, reload) ==
    /\ changes < Changes /\ changes' = changes + 1
    /\ seats' = next /\ output' = [kind |-> "none"]
    /\ IF reload \/ (next = {}) # (seats = {})
          THEN /\ life' = life + 1 /\ order' = Reset /\ history' = Clear
          ELSE UNCHANGED <<life, order, history>>
    /\ issued' = IF life' # life THEN 0 ELSE issued

Join ==
    /\ joining.stage = "idle" /\ ChangeSeats(seats \cup {"C"}, FALSE)
    /\ joining' = [stage |-> "waiting"] /\ pending' = TRUE /\ fresh' = fresh \cup {"C"}
    /\ UNCHANGED <<method, phase, saving, version>>

Leave(m) ==
    /\ ChangeSeats(seats \ {m}, FALSE) /\ fresh' = fresh \ {m}
    /\ pending' = TRUE /\ UNCHANGED <<joining, method, phase, saving, version>>

Heartbeat ==
    /\ "A" \in seats \ fresh /\ fresh' = fresh \cup {"A"}
    /\ changes < Changes /\ changes' = changes + 1 /\ Silent
    /\ UNCHANGED <<seats, pending, joining, method, phase, saving, version>>

\* Time can pass to the next deadline, or past even the newest heartbeat.
Expire ==
    /\ seats # {} /\ \E remaining \in {fresh, {}} : ChangeSeats(remaining, FALSE)
    /\ fresh' = {} /\ pending' \in {pending, TRUE}
    /\ UNCHANGED <<joining, method, phase, saving, version>>

Reload ==
    /\ seats # {} /\ ChangeSeats(seats, TRUE)
    /\ UNCHANGED <<fresh, pending, joining, method, phase, saving, version>>

\* Once the last seat and queued work are gone there is no owner to
\* remember the empty cursor. A later snapshot starts at order zero.
\* A join can still be reading chat before it queues that snapshot.
ForgetIdle ==
    /\ seats = {} /\ ~pending /\ saving = 0 /\ phase \in {"idle", "done"}
    /\ ChangeSeats({}, TRUE)
    /\ UNCHANGED <<fresh, pending, joining, method, phase, saving, version>>

\* An empty room has no live event stream. Its snapshot stays at zero.
Emit(kind, status, source) ==
    LET event == kind \in {"presence", "summary"} /\ seats # {}
        n == IF event THEN order + 1 ELSE order
        ops == CASE kind = "summary" -> <<Op(version + 1, source)>>
                 [] status = "ops" -> history
                 [] OTHER -> <<>>
    IN /\ order' = n /\ issued' = IF event THEN issued + 1 ELSE issued
       /\ output' = [kind |-> kind, at |-> Stamp(kind, n), members |-> seats,
                     source |-> source, status |-> status, ops |-> ops,
                     version |-> IF kind = "summary" THEN version + 1 ELSE version]
       /\ UNCHANGED life

EmitPresence ==
    /\ pending /\ pending' = FALSE /\ Emit("presence", "event", life)
    /\ joining' = IF joining.stage = "waiting"
                   THEN [stage |-> "reply", expected |-> life, sent |-> output'.at.lifetime] ELSE joining
    /\ UNCHANGED <<seats, fresh, method, phase, saving, version, history, changes>>

JoinReply ==
    /\ joining.stage = "reply"
    /\ Emit("join", "snapshot", IF joining.expected = life THEN joining.sent ELSE life)
    /\ joining' = [stage |-> "done"]
    /\ UNCHANGED <<seats, fresh, pending, method, phase, saving, version, history, changes>>

DelaySave ==
    /\ phase = "idle" /\ saving = 0 /\ version = 1 /\ "A" \in seats
    /\ saving' = life /\ Silent
    /\ UNCHANGED <<seats, fresh, pending, joining, method, phase, version, changes>>

\* The save commits even when its operation can no longer be broadcast.
ReleaseSave ==
    /\ saving # 0 /\ saving' = 0 /\ version' = version + 1
    /\ IF saving = life
          THEN /\ Emit("summary", "event", saving) /\ history' = Append(history, Op(version', saving))
          ELSE Silent
    /\ phase' = IF phase = "saving" THEN "committed" ELSE phase
    /\ UNCHANGED <<seats, fresh, pending, joining, method, changes>>

Request(kind) ==
    /\ phase = "idle" /\ method' = kind /\ "A" \in seats
    /\ phase' = "auth" /\ Silent
    /\ UNCHANGED <<seats, fresh, pending, joining, saving, version, changes>>

Advance(before, after) ==
    /\ phase = before /\ phase' = after /\ Silent
    /\ UNCHANGED <<seats, fresh, pending, joining, method, saving, version, changes>>

Authenticate == Advance("auth", "queued")
Dequeue == saving = 0 /\ Advance("queued", "loading")
ReadRoster == Advance("loading", "roster")

\* Time may advance after the read. Stamp against the live seats here.
EmitReply ==
    /\ phase = "roster"
    /\ LET status == Status(method)
           write == status = "accepted"
       IN /\ Emit(method, status, IF status = "ops" THEN history[1].source ELSE life)
          /\ phase' = IF write THEN "saving" ELSE "done"
          /\ saving' = IF write THEN life ELSE 0
    /\ UNCHANGED <<seats, fresh, pending, joining, method, version, history, changes>>

\* The edit decision precedes I/O. The saved reply does not re-authorize it.
EditReply ==
    /\ phase = "committed" /\ phase' = "done"
    /\ Emit("ack", "saved", life)
    /\ UNCHANGED <<seats, fresh, pending, joining, method, saving, version, history, changes>>

RoomStep ==
    \/ Join \/ (\E m \in seats : Leave(m)) \/ Heartbeat \/ Expire \/ Reload \/ ForgetIdle
    \/ (saving = 0 /\ (EmitPresence \/ JoinReply))
    \/ DelaySave \/ Request("catchUp") \/ Request("edit") \/ Authenticate \/ Dequeue
    \/ ReadRoster \/ EmitReply \/ EditReply

\* Each project loads a distinct implementation into the same global slot.
\* recorded is the last implementation seen by the room at a join or save.
VARIABLES implementation, document, recorded, cache, preserved
copies == <<implementation, document, recorded, cache>>
allVars == <<vars, copies, preserved>>
Start ==
    /\ Init /\ implementation = 1 /\ document = 1 /\ recorded = 1
    /\ cache = "live" /\ preserved = TRUE

LoadCopy ==
    /\ implementation < 3 /\ implementation' = implementation + 1
    /\ UNCHANGED <<document, recorded, cache>>
    /\ Silent /\ UNCHANGED <<seats, fresh, pending, joining, method, phase, saving, version, changes>>

\* The edit stamped the current implementation before storage.set.
Uncache ==
    /\ cache' = "uncached" /\ document' = implementation /\ recorded' = implementation
    /\ UNCHANGED <<implementation, vars>>

Restore ==
    /\ cache' = "restored" /\ UNCHANGED <<implementation, document, recorded, vars>>

KeepsOwner == TRUE

\* Restoring the held document and stamping its event have no intervening wait.
Publish ==
    /\ cache' = "live" /\ document' = implementation /\ recorded' = implementation
    /\ UNCHANGED implementation
    /\ IF saving # life \/ KeepsOwner THEN ReleaseSave
          ELSE /\ life' = life + 1 /\ order' = 0 /\ issued' = 0 /\ history' = <<>>
               /\ saving' = 0 /\ version' = version + 1 /\ output' = [kind |-> "none"]
               /\ phase' = IF phase = "saving" THEN "committed" ELSE phase
               /\ UNCHANGED <<seats, fresh, pending, joining, method, changes>>

Step ==
    IF saving # 0 /\ cache = "live" THEN Uncache
    ELSE IF cache = "restored" THEN Publish
    ELSE \/ LoadCopy
         \/ cache = "uncached" /\ Restore
         \/ /\ RoomStep /\ UNCHANGED <<implementation, cache>>
            /\ LET stamp == joining.stage = "idle" /\ joining'.stage = "waiting"
               IN /\ recorded' = IF stamp THEN implementation ELSE recorded
                  /\ document' = IF stamp /\ cache = "live" THEN implementation ELSE document

\* Check the transition against the lifetime at admission, independently of
\* the implementation's decision to keep the owner or broadcast the edit.
AdvanceModel ==
    /\ Step
    /\ preserved' =
         IF cache = "restored"
         THEN /\ life' = life
              /\ (output'.kind = "summary") = (saving = life)
              /\ saving = life => /\ output'.ops = <<Op(version + 1, life)>>
                                  /\ history' = Append(history, Op(version + 1, life))
         ELSE (implementation' # implementation \/ cache' # cache
               \/ (document' # document /\ seats # {})) =>
              UNCHANGED <<life, order, history>>

Next == AdvanceModel \/ UNCHANGED allVars
Spec == Start /\ [][Next]_allVars

\* Outputs last one step, so a later event cannot invalidate an earlier reply.
I1CurrentStamp == output.kind # "none" => output.at = Cursor(life, issued)
I2OrderResets == order = issued
I3OneLifetime ==
    output.kind # "none" =>
      /\ output.members = seats /\ output.source = output.at.lifetime
      /\ output.version = version
      /\ \A i \in DOMAIN output.ops : LET op == output.ops[i] IN
            op.source = life /\ op.previousVersion + 1 = op.version /\ op.version <= version

I4RosterStatus ==
    output.kind # "none" =>
      /\ output.kind = "catchUp" =>
           IF seats = {} THEN output.status = "snapshot"
           ELSE (output.status = "not_member") = ("A" \notin seats)
      /\ output.kind = "edit" => (output.status = "accepted") = ("A" \in seats)
\* Loading another project or restoring a document preserves the room and
\* publishes exactly the committed edit if its lifetime is still current.
I5StableOwner == preserved
=============================================================================
