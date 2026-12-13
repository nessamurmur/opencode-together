-------------------------- MODULE LifetimeCurrent --------------------------
EXTENDS Lifetime
VARIABLE cached

\* At 4046dcb, act authenticates only once it owns the queue. Failure
\* returns immediately, before load or the empty-roster snapshot path.
OldDequeue ==
    /\ UNCHANGED cached
    /\ phase = "queued" /\ saving = 0
    /\ IF "A" \in seats THEN Dequeue
          ELSE /\ Emit(method, "not_member", life) /\ phase' = "done"
               /\ UNCHANGED <<seats, fresh, pending, joining, method, saving, text, history, changes>>

DelayedEdit == DelaySave /\ UNCHANGED cached
QueueCatchUp == saving # 0 /\ Request("catchUp") /\ UNCHANGED cached
Enqueue == Advance("auth", "queued") /\ UNCHANGED cached
QueuedHeartbeat == phase = "queued" /\ saving # 0 /\ Heartbeat /\ UNCHANGED cached
ExpireAfterBeat == saving # 0 /\ "A" \in fresh /\ Expire /\ UNCHANGED cached
FinishSave == ReleaseSave /\ UNCHANGED cached
QueueNext ==
    \/ DelayedEdit \/ QueueCatchUp \/ Enqueue
    \/ QueuedHeartbeat \/ ExpireAfterBeat \/ FinishSave
    \/ OldDequeue \/ ((ReadRoster \/ EmitReply) /\ UNCHANGED cached)
    \/ UNCHANGED <<vars, cached>>
QueueSpec ==
    /\ Init /\ seats = {"A"} /\ cached = Cursor(life, order)
    /\ [][QueueNext]_<<vars, cached>>

\* Reload leaves seats.cursor intact until load reconstructs the cached
\* document. Presence increments that cursor, then the join reads the new one.
OldReload ==
    /\ joining.stage = "idle" /\ Reload
    /\ cached' = Cursor(life, order)

OldPresence ==
    /\ pending /\ pending' = FALSE
    /\ LET at == Cursor(cached.lifetime, cached.order + 1)
       IN /\ output' = [kind |-> "presence", at |-> at, status |-> "event",
                        source |-> cached.lifetime, members |-> seats]
          /\ joining' = [stage |-> "reply", expected |-> life, sent |-> at.lifetime]
          /\ order' = at.order /\ issued' = issued + 1
    /\ UNCHANGED <<life, history, seats, fresh, method, phase, saving, text, changes, cached>>

LoadCached ==
    /\ joining.stage = "reply" /\ cached.lifetime # life
    /\ cached' = Cursor(life, 0) /\ order' = 0 /\ output' = [kind |-> "none"]
    /\ UNCHANGED <<life, issued, history, seats, fresh, pending, joining, method, phase, saving, text, changes>>

JoinC == Join /\ UNCHANGED cached
OldJoinReply == cached.lifetime = life /\ JoinReply /\ UNCHANGED cached
JoinNext ==
    \/ OldReload \/ JoinC \/ OldPresence \/ LoadCached \/ OldJoinReply
    \/ UNCHANGED <<vars, cached>>
JoinSpec ==
    /\ Init /\ seats = {"A", "B"} /\ cached = Cursor(life, order)
    /\ [][JoinNext]_<<vars, cached>>
=============================================================================
