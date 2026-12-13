---------------------------- MODULE LifetimeOwner ----------------------------
EXTENDS Naturals, Sequences

\* One room and two projects' plugin copies in one process. Every client of the
\* room belongs to "home", so home serves each request. "other" never serves the
\* room, yet its sweep timer, its teardown and its module load all reach the
\* shared roster, position records and document cache. The recorded owner
\* survives that owner's teardown and is who announces the next sweep.
\* A lifetime also ends when the last seat leaves or expires, not only when
\* the owning copy tears down while the room is occupied.
\*
\* Server facts only. The server is the only writer to storage. Clients, several
\* OpenCode processes and adversarial storage are outside this model.
\* Steps counts Join, Leave, Expire, Sweep, AdmitEdit, CatchUp, Stop, Setup and
\* Snapshot. Announce, Cleanup and ReleaseSave do not.
CONSTANT Steps
home == "home"
Copies == {"home", "other"}
NoPos == [map |-> 0, owner |-> "none", life |-> 0, order |-> 0]
NoOut == [kind |-> "none"]

\* Implementation: up are the copies whose setup runs (timer and registration).
\* live seats have a fresh heartbeat, phys seats are still in the shared map
\* whose identity is map. pos is the room's position entry. owner is the
\* recorded directory, kept when teardown deletes the position. editors counts
\* open drafts. seated is how many of those editors still have a seat. clean is
\* the copy that still owes the editor-cleanup summary.
\* job is the copy that will emit the queued presence event. held is a save
\* awaiting storage, saved the position it captured, cache the document slot for
\* cmap, docOps and docImpl
\* that document's retained operations and class, impl the latest loaded class.
VARIABLES up, live, phys, map, maps, pos, owner, editors, seated, lives, elife, job, clean, held, saved,
          admit, version, cache, cmap, docOps, docImpl, impl
\* Oracle: the lifetime, order and operations the room should report, whichever
\* copy sweeps or tears down. seen is the lifetime the implementation reported
\* since the last turnover and old holds the lifetimes it reported before.
\* owed is the copy whose presence event a sweep still owes, and told is false
\* once an owed event went missing or disagreed with the cursor.
VARIABLES out, oLife, oOrder, oHist, seen, old, owed, told, published, stopOk, steps
vars == <<up, live, phys, map, maps, pos, owner, editors, seated, lives, elife, job, clean, held, saved, admit,
          version, cache, cmap, docOps, docImpl, impl,
          out, oLife, oOrder, oHist, seen, old, owed, told, published, stopOk, steps>>

\* Who announces a sweep. The recorded owner, even after its position was
\* deleted, while that copy is still up. An empty room with no owner is
\* announced by the copy whose timer fired. A down owner announces nothing.
\* A mutant turns the announcement off.
Announces == TRUE
Announcer(c) == IF owner \in up THEN owner ELSE IF owner = "none" /\ live = 0 THEN c ELSE "none"
\* Which copy's stop deletes the room's position and clears its replay history.
StopsRoom(c) == pos.life # 0 /\ pos.owner = c
\* Whether a teardown clears the recorded owner. The default keeps it, so a
\* later sweep still announces through that owner. A mutant clears it on home.
ForgetOwner(c) == owner

Init ==
    /\ up = Copies /\ live = 2 /\ phys = 2 /\ map = 1 /\ maps = 1
    /\ pos = [map |-> 1, owner |-> home, life |-> 1, order |-> 5]
    /\ owner = home /\ editors = 2 /\ seated = 2 /\ lives = 1 /\ elife = 0 /\ job = "none" /\ clean = "none"
    /\ held = FALSE /\ saved = 0 /\ admit = 1
    /\ version = 1 /\ cache = "live" /\ cmap = 1 /\ docOps = <<1>> /\ docImpl = 1 /\ impl = 1
    /\ out = NoOut /\ oLife = 1 /\ oOrder = 5 /\ oHist = <<1>> /\ seen = 0 /\ old = {}
    /\ owed = "none" /\ told = TRUE
    /\ published = TRUE /\ stopOk = TRUE /\ steps = 0

\* Stamp and rebuild, as one synchronous step. mp and lv are the seat map and the
\* live count at the read. ch and cm say which map the cache holds. dops and
\* dimpl are the cached document. A stamp of an occupied room rebuilds a
\* document of another class, keeping its operations only for the same position,
\* then creates a position for a new seat map. An empty room has no position.
Stamped(by, mp, lv, ch, cm, dops, dimpl) ==
    LET cached == ch = "live" /\ cm = mp /\ mp # 0
        rebuild == lv > 0 /\ cached /\ dimpl # impl
        keeps == pos.life # 0 /\ pos.map = mp
        ops == IF rebuild /\ ~keeps THEN <<>> ELSE dops
        created == lv > 0 /\ ~keeps
        unseen == lv = 0 /\ elife = 0
    IN [pos |-> IF lv = 0 THEN NoPos
                ELSE IF created THEN [map |-> mp, owner |-> by, life |-> lives + 1, order |-> 0]
                ELSE pos,
        lives |-> IF created \/ unseen THEN lives + 1 ELSE lives,
        elife |-> IF lv > 0 THEN 0 ELSE IF unseen THEN lives + 1 ELSE elife,
        docOps |-> ops, docImpl |-> IF rebuild THEN impl ELSE dimpl,
        cached |-> lv > 0 /\ cached]

Tick == steps < Steps /\ steps' = steps + 1
Quiet == out' = NoOut
Turn ==
    /\ oLife' = oLife + 1 /\ oOrder' = 0 /\ oHist' = <<>>
    /\ old' = (IF seen = 0 THEN old ELSE old \cup {seen}) /\ seen' = 0
Same == UNCHANGED <<oLife, oOrder, oHist, seen, old>>
Verdicts == <<published, stopOk>>

\* The oracle's view of an owed sweep event, from the events and the cursor
\* alone. The next presence event settles it. It must come through the owing
\* copy, report the order after the cursor's and leave the cursor at that order.
\* A catch-up reply or a deleted position before it means the room went
\* unannounced. A lifetime that ends first has nothing left to announce.
Watch ==
    LET ev == out'
        ended == oLife' # oLife
        meets == ev.via = owed /\ ev.occ /\ ev.order = pos.order + 1 /\ pos'.order = ev.order
        lost == ev.kind = "catchUp" \/ (pos.life # 0 /\ pos'.life = 0)
    IN /\ owed' = IF ended \/ ev.kind = "presence" THEN "none" ELSE owed
       /\ told' = (told /\ (owed = "none" \/ ended \/ IF ev.kind = "presence" THEN meets ELSE ~lost))

\* The first seat of an empty room starts a lifetime. The join prunes expired
\* seats first, so an empty remainder gets a new seat map.
Join ==
    /\ Tick /\ home \in up /\ live < 2 /\ job = "none" /\ clean = "none"
    /\ LET replaced == live = 0
           mp == IF replaced THEN maps + 1 ELSE map
           s == Stamped(home, mp, live + 1, cache, cmap, docOps, docImpl)
       IN /\ live' = live + 1 /\ phys' = live + 1 /\ map' = mp
          /\ maps' = IF replaced THEN maps + 1 ELSE maps
          /\ pos' = s.pos /\ lives' = s.lives /\ elife' = s.elife
          /\ docOps' = s.docOps /\ docImpl' = s.docImpl
          /\ owner' = IF s.pos.life = 0 THEN "none" ELSE IF owner = "none" THEN home ELSE owner
          /\ IF replaced THEN Turn ELSE Same
    /\ job' = home /\ Quiet
    /\ UNCHANGED <<up, editors, seated, clean, held, saved, admit, version, cache, cmap, impl, Verdicts>>
    /\ Watch

\* One seat leaves. If both an editor and a non-editor are seated, either may
\* be the one that goes. An editor who leaves is reconciled by Cleanup.
Leave ==
    /\ Tick /\ home \in up /\ live > 0 /\ job = "none" /\ clean = "none"
    /\ LET mp == IF phys = 1 THEN 0 ELSE map
           lv == live - 1
           s == Stamped(home, mp, lv, cache, cmap, docOps, docImpl)
       IN /\ live' = lv /\ phys' = phys - 1 /\ map' = mp
          /\ \E n \in 0..seated : /\ (n = seated \/ n = seated - 1) /\ n <= lv
                                 /\ seated' = n
          /\ pos' = s.pos /\ lives' = s.lives /\ elife' = s.elife
          /\ docOps' = s.docOps /\ docImpl' = s.docImpl
          /\ owner' = IF s.pos.life = 0 THEN "none" ELSE owner
          /\ IF live = 1 THEN Turn ELSE Same
    /\ job' = home /\ Quiet
    /\ UNCHANGED <<up, maps, editors, clean, held, saved, admit, version, cache, cmap, impl, Verdicts>>
    /\ Watch

\* Time passes. Seats expire from the roster but stay in the shared map.
Expire ==
    /\ Tick /\ live > 0 /\ clean = "none"
    /\ \E l \in 0..(live - 1) : /\ live' = l
         /\ \E n \in 0..seated : /\ n <= l /\ n >= seated - (live - l)
                                /\ seated' = n
    /\ IF live' = 0 THEN Turn ELSE Same
    /\ Quiet
    /\ UNCHANGED <<up, phys, map, maps, pos, owner, editors, lives, elife, job, clean, held, saved, admit,
                   version, cache, cmap, docOps, docImpl, impl, Verdicts>>
    /\ Watch

\* The timer of copy c removes expired seats from every room and asks the
\* recorded owner to announce each room that changed. A second sweep finds
\* nothing to announce. Announces is false in the silent-sweep mutant.
\* Whoever announces, the oracle owes the room's event to a recorded owner that
\* is up, and an earlier sweep's event still owed is lost.
Sweep(c) ==
    /\ Tick /\ c \in up /\ phys > live /\ job = "none" /\ clean = "none"
    /\ LET mp == IF live = 0 THEN 0 ELSE map
           by == Announcer(c)
           s == Stamped(by, mp, live, cache, cmap, docOps, docImpl)
           tell == Announces /\ by # "none"
       IN /\ phys' = live /\ map' = mp
          /\ IF tell
                THEN /\ pos' = s.pos /\ lives' = s.lives /\ elife' = s.elife
                     /\ docOps' = s.docOps /\ docImpl' = s.docImpl /\ job' = by
                     /\ owner' = IF s.pos.life = 0 THEN "none" ELSE IF owner = "none" THEN by ELSE owner
                ELSE /\ job' = "none"
                     /\ UNCHANGED <<pos, lives, elife, docOps, docImpl, owner>>
    /\ owed' = IF home \in up /\ live > 0 THEN home ELSE "none"
    /\ told' = (told /\ owed = "none")
    /\ Same /\ Quiet
    /\ UNCHANGED <<up, live, maps, editors, seated, clean, held, saved, admit, version, cache, cmap, impl, Verdicts>>

\* The queued presence job runs after the room queue frees. It stamps and emits
\* through the registration of the copy that queued it, even if that copy has
\* since stopped. An occupied room advances its order, even if the emit fails.
\* When a recorded editor no longer has a seat, Cleanup then emits the summary.
Announce ==
    /\ job # "none" /\ ~held /\ clean = "none"
    /\ LET s == Stamped(job, map, live, cache, cmap, docOps, docImpl)
           occ == live > 0
           p == IF occ THEN [s.pos EXCEPT !.order = s.pos.order + 1] ELSE s.pos
           l == IF occ THEN p.life ELSE s.elife
       IN /\ pos' = p /\ lives' = s.lives /\ elife' = s.elife
          /\ docOps' = s.docOps /\ docImpl' = s.docImpl
          /\ owner' = IF p.life = 0 THEN "none" ELSE IF owner = "none" THEN job ELSE owner
          /\ out' = [kind |-> "presence", life |-> l, order |-> p.order, occ |-> occ,
                     ops |-> <<>>, via |-> job]
          /\ oOrder' = IF occ THEN oOrder + 1 ELSE oOrder
          /\ seen' = IF seen = 0 THEN l ELSE seen
          /\ clean' = IF editors > seated /\ (live > 0 \/ job = home) THEN job ELSE "none"
    /\ job' = "none"
    /\ UNCHANGED <<up, live, phys, map, maps, editors, seated, held, saved, admit, version, cache, cmap,
                   impl, oLife, oHist, old, Verdicts, steps>>
    /\ Watch

\* The editor-cleanup half of a prune. It does not count as a step. An occupied
\* room advances the order again. An empty room reports the same order.
Cleanup ==
    /\ clean # "none" /\ ~held
    /\ LET inc == live > 0 /\ pos.life # 0
           p == IF inc THEN [pos EXCEPT !.order = pos.order + 1] ELSE pos
           l == IF inc THEN p.life ELSE elife
       IN /\ pos' = p /\ editors' = seated
          /\ clean' = "none"
          /\ out' = [kind |-> "summary", life |-> l, order |-> IF inc THEN p.order ELSE 0,
                     occ |-> inc, ops |-> <<>>, via |-> clean]
          /\ oOrder' = IF inc THEN oOrder + 1 ELSE oOrder
          /\ seen' = IF seen = 0 /\ l # 0 THEN l ELSE seen
    /\ UNCHANGED <<up, live, phys, map, maps, owner, seated, lives, elife, job, held, saved, admit,
                   version, cache, cmap, docOps, docImpl, impl, oLife, oHist, old, Verdicts, steps>>
    /\ Watch

\* Home admits an edit. It stamps, loads the document if the cache missed,
\* appends the operation, takes the document out of the cache and starts the
\* storage write. It captures the position object that admitted the write.
AdmitEdit ==
    /\ Tick /\ ~held /\ job = "none" /\ clean = "none" /\ home \in up /\ live > 0 /\ version < 2
    /\ LET miss == ~(cache = "live" /\ cmap = map)
           s == Stamped(home, map, live, cache, cmap,
                        IF miss THEN <<>> ELSE docOps, IF miss THEN impl ELSE docImpl)
       IN /\ pos' = s.pos /\ lives' = s.lives /\ elife' = s.elife
          /\ docOps' = Append(s.docOps, version + 1) /\ docImpl' = s.docImpl
          /\ saved' = s.pos.life
          /\ owner' = IF s.pos.life = 0 THEN "none" ELSE IF owner = "none" THEN home ELSE owner
    /\ cache' = "held" /\ cmap' = map /\ held' = TRUE /\ admit' = oLife
    /\ Quiet /\ Same
    /\ UNCHANGED <<up, live, phys, map, maps, editors, seated, job, clean, version, impl, Verdicts>>
    /\ Watch

\* The write commits. Restore the document only if the position object is the
\* one that admitted it, then announce the captured operation. The event is sent
\* only when the cached document still ends with that operation.
ReleaseSave ==
    /\ held /\ held' = FALSE /\ version' = version + 1
    /\ LET ch == IF saved = pos.life THEN "live" ELSE "none"
           s == Stamped(home, map, live, ch, cmap, docOps, docImpl)
           op == version + 1
           send == s.cached /\ Len(s.docOps) > 0 /\ s.docOps[Len(s.docOps)] = op
           due == admit = oLife
           p == IF send THEN [s.pos EXCEPT !.order = s.pos.order + 1] ELSE s.pos
       IN /\ pos' = p /\ lives' = s.lives /\ elife' = s.elife
          /\ docOps' = s.docOps /\ docImpl' = s.docImpl /\ cache' = ch
          /\ owner' = IF p.life = 0 THEN "none" ELSE IF owner = "none" THEN home ELSE owner
          /\ out' = IF send THEN [kind |-> "summary", life |-> p.life, order |-> p.order,
                                  occ |-> TRUE, ops |-> <<>>, via |-> home] ELSE NoOut
          /\ seen' = IF send /\ seen = 0 THEN p.life ELSE seen
          /\ oOrder' = IF due THEN oOrder + 1 ELSE oOrder
          /\ oHist' = IF due THEN Append(oHist, op) ELSE oHist
          /\ published' = (send = due)
    /\ UNCHANGED <<up, live, phys, map, maps, editors, seated, job, clean, saved, admit, cmap, impl,
                   oLife, old, stopOk, steps>>
    /\ Watch

\* Catch-up reads the lifetime, order and retained operations together. A cache
\* miss loads the stored draft with no history.
CatchUp ==
    /\ Tick /\ ~held /\ job = "none" /\ clean = "none" /\ home \in up
    /\ LET hit == cache = "live" /\ cmap = map /\ map # 0
           install == ~hit /\ map # 0
           ch == IF install THEN "live" ELSE cache
           cm == IF install THEN map ELSE cmap
           s == Stamped(home, map, live, ch, cm,
                        IF hit THEN docOps ELSE <<>>, IF hit THEN docImpl ELSE impl)
           occ == live > 0
           l == IF occ THEN s.pos.life ELSE s.elife
       IN /\ pos' = s.pos /\ lives' = s.lives /\ elife' = s.elife
          /\ docOps' = s.docOps /\ docImpl' = s.docImpl /\ cache' = ch /\ cmap' = cm
          /\ owner' = IF s.pos.life = 0 THEN "none" ELSE IF owner = "none" THEN home ELSE owner
          /\ out' = [kind |-> "catchUp", life |-> l, order |-> IF occ THEN s.pos.order ELSE 0,
                     occ |-> occ, ops |-> IF s.cached THEN s.docOps ELSE <<>>, via |-> home]
          /\ seen' = IF seen = 0 THEN l ELSE seen
    /\ UNCHANGED <<up, live, phys, map, maps, editors, seated, job, clean, held, saved, admit, version, impl,
                   oLife, oOrder, oHist, old, Verdicts>>
    /\ Watch

\* A copy's teardown. It deletes the positions it owns and clears the history of
\* their cached documents. The recorded owner stays, so a later sweep still
\* announces through that copy. Queued callbacks and held saves outlive it.
\* Tearing down home's own setup while the room is occupied ends the lifetime.
Stop(c) ==
    /\ Tick /\ c \in up /\ up' = up \ {c}
    /\ LET hit == StopsRoom(c)
           cached == cache = "live" /\ cmap = pos.map
           ops == IF hit /\ cached THEN <<>> ELSE docOps
       IN /\ pos' = (IF hit THEN NoPos ELSE pos) /\ docOps' = ops
          /\ stopOk' = (stopOk /\ IF c # home THEN pos' = pos /\ ops = docOps
                                     ELSE live = 0 \/ (pos' = NoPos /\ (cached => ops = <<>>)))
    /\ IF c = home /\ live > 0 THEN Turn ELSE Same
    /\ owner' = ForgetOwner(c)
    /\ Quiet
    /\ UNCHANGED <<live, phys, map, maps, editors, seated, lives, elife, job, clean, held, saved, admit, version,
                   cache, cmap, docImpl, impl, published>>
    /\ Watch

\* An empty snapshot stamps without emitting. The position and the recorded
\* owner go away. The cursor it stores is LifetimeQueue's concern.
Snapshot ==
    /\ Tick /\ live = 0 /\ job = "none" /\ clean = "none" /\ home \in up
    /\ pos' = NoPos /\ owner' = "none"
    /\ Quiet /\ Same
    /\ UNCHANGED <<up, live, phys, map, maps, editors, seated, lives, elife, job, clean, held, saved,
                   admit, version, cache, cmap, docOps, docImpl, impl, Verdicts>>
    /\ Watch

\* A copy's setup. It registers its handle and installs a document class, either
\* a new build or the cached module entry.
Setup(c) ==
    /\ Tick /\ c \notin up /\ up' = up \cup {c}
    /\ impl < 3 /\ \E fresh \in BOOLEAN : impl' = IF fresh THEN impl + 1 ELSE impl
    /\ Same /\ Quiet
    /\ UNCHANGED <<live, phys, map, maps, pos, owner, editors, seated, lives, elife, job, clean, held, saved, admit,
                   version, cache, cmap, docOps, docImpl, Verdicts>>
    /\ Watch

Next ==
    \/ Join \/ Leave \/ Expire \/ Announce \/ Cleanup \/ AdmitEdit \/ ReleaseSave \/ CatchUp \/ Snapshot
    \/ \E c \in Copies : Sweep(c) \/ Stop(c) \/ Setup(c)
    \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

\* Replies and events report the room's one current lifetime, and a lifetime
\* the oracle ended is never reported again.
I1Lifetime == out.kind # "none" => out.life = seen /\ seen \notin old
I2OrderResets == out.kind # "none" => out.order = IF out.occ THEN oOrder ELSE 0
I3OneLifetime == out.kind = "catchUp" /\ out.occ => out.ops = oHist
\* An edit that commits while its lifetime is current is broadcast and kept.
I5Published == published
\* Ownership is per room. Only home owns it, and every event from an owned room
\* goes through home's registration. A lifetime also ends when the last seat
\* leaves or expires.
I6PerRoomOwner ==
    /\ pos.owner \in {"none", home} /\ owner \in {"none", home} /\ stopOk
    /\ out.kind # "none" => out.via = home \/ owner = "none"
\* A sweep that expires a seat of an occupied room whose recorded owner is up
\* is announced by that owner with the next order, and the cursor agrees.
I9SweepAnnounced == told
=============================================================================
