----------------------------- MODULE LifetimeQueue -----------------------------
EXTENDS Naturals

\* The room queue and the cursor of a room nobody occupies. Each job is a
\* presence prune or a snapshot that a copy's setup queued. An empty room's
\* cursor has two anchors: the shared seat map until a sweep or the last leave
\* deletes it, and the queue's tail promise until the queue drains. While an
\* anchor remains, every report of the empty room carries one lifetime. When the
\* last anchor is gone the next report starts a new lifetime at order zero.
\* A sweep after that drain does not keep the cursor the deleted map held.
\* An occupied room never reports an empty room's lifetime again.
\* Steps counts Leave, Expire, Sweep, Join and Enqueue. Drain does not.
\*
\* Server facts only. Which copy queued a job does not matter here, because a
\* job inherits its predecessor's cursor whatever copy queued it. LifetimeOwner
\* covers which copy stamps and emits.
CONSTANT Steps

\* live: the room has a live seat. mapOn: the seat map is still in the shared
\* roster. q: queued jobs. mapCur and tailCur: the lifetime each anchor carries,
\* 0 for none. lives numbers lifetimes. seenE is the lifetime reported since the
\* room last emptied and past those reported in earlier empty periods.
\* dropped is the cursor the last sweep took off the map. kept is true when
\* that sweep still had a tail anchor, so the tail may hold the same cursor.
VARIABLES live, mapOn, q, mapCur, tailCur, lives, seenE, past, carried, dropped, kept, steps
vars == <<live, mapOn, q, mapCur, tailCur, lives, seenE, past, carried, dropped, kept, steps>>

\* An occupied stamp deletes the pending tail's cursor. An empty stamp records
\* the cursor under the map. A mutant replaces either.
ClearsTail == TRUE
RecordsMap == TRUE

Init ==
    /\ live = TRUE /\ mapOn = TRUE /\ q = 0 /\ mapCur = 0 /\ tailCur = 0
    /\ lives = 0 /\ seenE = 0 /\ past = {} /\ carried = TRUE /\ dropped = 0 /\ kept = FALSE /\ steps = 0

Tick == steps < Steps /\ steps' = steps + 1
Anchored(on, pending) == on \/ pending > 0

\* The stamp of an empty room: the map's cursor, else the pending tail's, else a
\* new one, recorded under the anchors that exist.
EmptyStamp(on, mc, pending, tc) ==
    LET found == IF on /\ mc # 0 THEN mc ELSE IF pending > 0 /\ tc # 0 THEN tc ELSE 0
        l == IF found # 0 THEN found ELSE lives + 1
    IN [l |-> l, lives |-> IF found # 0 THEN lives ELSE lives + 1,
        mapCur |-> IF on /\ RecordsMap THEN l ELSE IF on THEN mc ELSE 0,
        tailCur |-> IF pending > 0 THEN l ELSE tc,
        carried |-> seenE = 0 \/ l = seenE \/ ~Anchored(on, pending)]

\* A caller stamps an empty room at once, then queues a job that inherits the
\* tail's cursor.
Reported(on, s) ==
    /\ live' = FALSE /\ mapOn' = on /\ lives' = s.lives /\ mapCur' = s.mapCur
    /\ tailCur' = s.tailCur /\ carried' = s.carried
    /\ seenE' = IF seenE = 0 THEN s.l ELSE seenE
    /\ UNCHANGED past

\* The last seat leaves. Presence deletes the empty map.
Leave ==
    /\ Tick /\ live /\ q < 2
    /\ Reported(FALSE, EmptyStamp(FALSE, 0, q + 1, tailCur)) /\ q' = q + 1
    /\ UNCHANGED <<dropped, kept>>

\* The last seat expires from the roster. The map and its cursor stay until a sweep.
Expire ==
    /\ Tick /\ live /\ live' = FALSE
    /\ UNCHANGED <<mapOn, q, mapCur, tailCur, lives, seenE, past, carried, dropped, kept>>

\* A sweep deletes the empty map and announces the room. A drained tail does
\* not inherit the map cursor: expire already dropped that anchor, so the
\* announcement starts a new lifetime at order zero.
Sweep ==
    /\ Tick /\ ~live /\ mapOn /\ q < 2
    /\ LET inherited == IF tailCur # 0 THEN tailCur ELSE 0
           s == EmptyStamp(FALSE, 0, q + 1, inherited)
       IN /\ q' = q + 1 /\ live' = FALSE /\ mapOn' = FALSE
          /\ lives' = s.lives /\ mapCur' = s.mapCur /\ tailCur' = s.tailCur
          /\ dropped' = mapCur /\ kept' = (tailCur # 0)
          /\ seenE' = s.l
          /\ past' = IF seenE = 0 \/ seenE = s.l THEN past ELSE past \cup {seenE}
          /\ carried' = carried /\ (kept' \/ mapCur = 0 \/ s.l # mapCur)

\* A join into an empty room makes a new map. Its stamp deletes the tail's cursor.
Join ==
    /\ Tick /\ ~live /\ q < 2
    /\ live' = TRUE /\ mapOn' = TRUE /\ mapCur' = 0
    /\ tailCur' = IF q = 0 THEN 0 ELSE IF ClearsTail THEN 0 ELSE tailCur
    /\ q' = q + 1
    /\ seenE' = 0 /\ past' = IF seenE = 0 THEN past ELSE past \cup {seenE}
    /\ UNCHANGED <<lives, carried, dropped, kept>>

\* Any request queues behind the tail and inherits its cursor.
Enqueue ==
    /\ Tick /\ q < 2 /\ q' = q + 1
    /\ UNCHANGED <<live, mapOn, mapCur, tailCur, lives, seenE, past, carried, dropped, kept>>

\* The head job runs, stamps, and leaves. The queue deletes its promise only
\* if no later job replaced it.
Drain ==
    /\ q > 0 /\ q' = q - 1
    /\ IF live
          THEN /\ tailCur' = IF q = 1 THEN 0 ELSE IF ClearsTail THEN 0 ELSE tailCur
               /\ UNCHANGED <<live, mapOn, mapCur, lives, seenE, past, carried, dropped, kept, steps>>
          ELSE LET s == EmptyStamp(mapOn, mapCur, q, tailCur)
                   gone == q = 1 /\ ~mapOn
               IN /\ lives' = s.lives /\ mapCur' = s.mapCur /\ carried' = s.carried
                  /\ tailCur' = IF q = 1 THEN 0 ELSE s.tailCur
                  /\ seenE' = IF gone THEN 0 ELSE IF seenE = 0 THEN s.l ELSE seenE
                  /\ past' = IF gone /\ seenE # 0 THEN past \cup {seenE} ELSE past
                  /\ UNCHANGED <<live, mapOn, dropped, kept, steps>>

Next == Leave \/ Expire \/ Sweep \/ Join \/ Enqueue \/ Drain \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

\* An empty report keeps a lifetime only while an anchor holds it. After the
\* map is gone, a queued tail holds that map's cursor only when the tail
\* already held it. A drained sweep therefore starts a new lifetime.
I7EmptyAnchored == carried /\ (dropped = 0 \/ kept \/ tailCur # dropped)
I8NoReuse == seenE = 0 \/ seenE \notin past
=============================================================================
