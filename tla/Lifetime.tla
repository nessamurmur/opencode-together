------------------------------ MODULE Lifetime ------------------------------
EXTENDS Naturals

\* One cached draft at order 5. A holds valid credentials at admission.
\* A second edit can already own the queue. Only operation provenance
\* matters here, so history is its lifetime, or 0 for a snapshot.
CONSTANT Changes
VARIABLES seats, fresh, life, order, issued, history, pending, joining,
          method, phase, saving, text, output, changes
vars == <<seats, fresh, life, order, issued, history, pending, joining,
          method, phase, saving, text, output, changes>>

Cursor(l, n) == [lifetime |-> l, order |-> n]
Init ==
    /\ seats \in {{"A"}, {"A", "B"}} /\ fresh = {}
    /\ life = 1 /\ order = 5 /\ issued = 5 /\ history = life
    /\ pending = FALSE /\ joining = [stage |-> "idle"]
    /\ method = "none" /\ phase = "idle" /\ saving = 0 /\ text = ""
    /\ output = [kind |-> "none"] /\ changes = 0

\* The oracle counts emissions since the last turnover independently of
\* the implementation's order. Replies observe the count without advancing.
Reset == 0
Clear == 0
Stamp(kind, n) == Cursor(life, n)
LiveStatus(kind) ==
    IF kind = "catchUp" /\ seats = {} THEN "snapshot"
    ELSE IF "A" \notin seats THEN "not_member"
    ELSE IF kind = "edit" THEN "accepted"
    ELSE IF history = 0 THEN "snapshot" ELSE "ops"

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
    /\ UNCHANGED <<method, phase, saving, text>>

Leave(m) ==
    /\ ChangeSeats(seats \ {m}, FALSE) /\ fresh' = fresh \ {m}
    /\ pending' = TRUE /\ UNCHANGED <<joining, method, phase, saving, text>>

Heartbeat ==
    /\ "A" \in seats \ fresh /\ fresh' = fresh \cup {"A"}
    /\ changes < Changes /\ changes' = changes + 1 /\ Silent
    /\ UNCHANGED <<seats, pending, joining, method, phase, saving, text>>

\* Time can pass to the next deadline, or past even the newest heartbeat.
Expire ==
    /\ seats # {} /\ \E remaining \in {fresh, {}} : ChangeSeats(remaining, FALSE)
    /\ fresh' = {} /\ pending' \in {pending, TRUE}
    /\ UNCHANGED <<joining, method, phase, saving, text>>

Reload ==
    /\ seats # {} /\ ChangeSeats(seats, TRUE)
    /\ UNCHANGED <<fresh, pending, joining, method, phase, saving, text>>

\* Once the last seat and queued work are gone there is no owner to
\* remember the empty cursor. A later snapshot starts at order zero.
\* A join can still be reading chat before it queues that snapshot.
ForgetIdle ==
    /\ seats = {} /\ ~pending /\ saving = 0 /\ phase \in {"idle", "done"}
    /\ ChangeSeats({}, TRUE)
    /\ UNCHANGED <<fresh, pending, joining, method, phase, saving, text>>

\* An empty room has no live event stream. Its snapshot stays at zero.
Emit(kind, status, source) ==
    LET event == kind \in {"presence", "summary"} /\ seats # {}
        n == IF event THEN order + 1 ELSE order
    IN /\ order' = n /\ issued' = IF event THEN issued + 1 ELSE issued
       /\ output' = [kind |-> kind, at |-> Stamp(kind, n), members |-> seats,
                     source |-> source, status |-> status]
       /\ UNCHANGED life

EmitPresence ==
    /\ pending /\ pending' = FALSE /\ Emit("presence", "event", life)
    /\ joining' = IF joining.stage = "waiting"
                   THEN [stage |-> "reply", expected |-> life, sent |-> output'.at.lifetime] ELSE joining
    /\ UNCHANGED <<seats, fresh, method, phase, saving, text, history, changes>>

JoinReply ==
    /\ joining.stage = "reply"
    /\ Emit("join", "snapshot", IF joining.expected = life THEN joining.sent ELSE life)
    /\ joining' = [stage |-> "done"]
    /\ UNCHANGED <<seats, fresh, pending, method, phase, saving, text, history, changes>>

DelaySave ==
    /\ phase = "idle" /\ saving = 0 /\ text = "" /\ "A" \in seats
    /\ saving' = life /\ Silent
    /\ UNCHANGED <<seats, fresh, pending, joining, method, phase, text, changes>>

\* The save commits even when its operation can no longer be broadcast.
ReleaseSave ==
    /\ saving # 0 /\ saving' = 0 /\ text' = "X"
    /\ IF saving = life
          THEN /\ Emit("summary", "event", saving) /\ history' = saving
          ELSE Silent
    /\ phase' = IF phase = "saving" THEN "committed" ELSE phase
    /\ UNCHANGED <<seats, fresh, pending, joining, method, changes>>

Request(kind) ==
    /\ phase = "idle" /\ method' = kind /\ "A" \in seats
    /\ phase' = "auth" /\ Silent
    /\ UNCHANGED <<seats, fresh, pending, joining, saving, text, changes>>

Advance(before, after) ==
    /\ phase = before /\ phase' = after /\ Silent
    /\ UNCHANGED <<seats, fresh, pending, joining, method, saving, text, changes>>

Authenticate == Advance("auth", "queued")
Dequeue == saving = 0 /\ Advance("queued", "loading")
ReadRoster == Advance("loading", "roster")

\* Time may advance after the read. Stamp against the live seats here.
EmitReply ==
    /\ phase = "roster"
    /\ LET status == Status(method)
           write == status = "accepted"
       IN /\ Emit(method, status, IF status = "ops" THEN history ELSE life)
          /\ phase' = IF write THEN "saving" ELSE "done"
          /\ saving' = IF write THEN life ELSE 0
    /\ UNCHANGED <<seats, fresh, pending, joining, method, text, history, changes>>

\* The edit decision precedes I/O. The saved reply does not re-authorize it.
EditReply ==
    /\ phase = "committed" /\ phase' = "done"
    /\ Emit("ack", "saved", life)
    /\ UNCHANGED <<seats, fresh, pending, joining, method, saving, text, history, changes>>

Next ==
    \/ Join \/ (\E m \in seats : Leave(m)) \/ Heartbeat \/ Expire \/ Reload \/ ForgetIdle
    \/ EmitPresence \/ JoinReply \/ DelaySave \/ ReleaseSave
    \/ Request("catchUp") \/ Request("edit") \/ Authenticate \/ Dequeue
    \/ ReadRoster \/ EmitReply \/ EditReply \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

\* Outputs last one step, so a later event cannot invalidate an earlier reply.
I1CurrentStamp == output.kind # "none" => output.at = Cursor(life, issued)
I2OrderResets == order = issued
I3OneLifetime ==
    output.kind # "none" => output.members = seats /\ output.source = output.at.lifetime
I4RosterStatus ==
    output.kind # "none" =>
      /\ output.kind = "catchUp" =>
           IF seats = {} THEN output.status = "snapshot"
           ELSE (output.status = "not_member") = ("A" \notin seats)
      /\ output.kind = "edit" => (output.status = "accepted") = ("A" \in seats)
=============================================================================
