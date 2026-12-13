---------------------------- MODULE LifetimeOwner ----------------------------
EXTENDS Naturals, Sequences

\* One room and two projects' plugin copies in one process. Every client of the
\* room belongs to "home", so home serves each request. "other" never serves the
\* room, yet its sweep timer, its teardown and its module load all reach the
\* shared roster, position records and document cache. Ownership and lifetime
\* belong to the room: home's setup alone ends or keeps them.
\*
\* Server facts only. The server is the only writer to storage. Clients, several
\* OpenCode processes and adversarial storage are outside this model.
CONSTANT Steps
home == "home"
Copies == {"home", "other"}
NoPos == [map |-> 0, owner |-> "none", life |-> 0, order |-> 0]
NoOut == [kind |-> "none"]

\* Implementation: up are the copies whose setup runs (timer and registration).
\* live seats have a fresh heartbeat, phys seats are still in the shared map
\* whose identity is map. pos is the room's position entry, job the copy that
\* will emit the queued presence event, held a save awaiting storage, saved the
\* position it captured, cache the document slot for cmap, docOps and docImpl
\* that document's retained operations and class, impl the latest loaded class.
VARIABLES up, live, phys, map, maps, pos, lives, elife, job, held, saved,
          admit, version, cache, cmap, docOps, docImpl, impl
\* Oracle: the lifetime, order and operations the room should report, whichever
\* copy sweeps or tears down. seen is the lifetime the implementation reported
\* since the last turnover and old holds the lifetimes it reported before.
VARIABLES out, oLife, oOrder, oHist, seen, old, published, stopOk, steps
vars == <<up, live, phys, map, maps, pos, lives, elife, job, held, saved, admit,
          version, cache, cmap, docOps, docImpl, impl,
          out, oLife, oOrder, oHist, seen, old, published, stopOk, steps>>

\* Who announces a sweep. The room's recorded owner, reached through the
\* registry of running copies, never the copy whose timer fired.
Announcer(c) == IF pos.life # 0 /\ pos.owner \in up THEN pos.owner ELSE "none"
\* Which copy's stop deletes the room's position and clears its replay history.
StopsRoom(c) == pos.life # 0 /\ pos.owner = c

Init ==
    /\ up = Copies /\ live = 2 /\ phys = 2 /\ map = 1 /\ maps = 1
    /\ pos = [map |-> 1, owner |-> home, life |-> 1, order |-> 5]
    /\ lives = 1 /\ elife = 0 /\ job = "none" /\ held = FALSE /\ saved = 0 /\ admit = 1
    /\ version = 1 /\ cache = "live" /\ cmap = 1 /\ docOps = <<1>> /\ docImpl = 1 /\ impl = 1
    /\ out = NoOut /\ oLife = 1 /\ oOrder = 5 /\ oHist = <<1>> /\ seen = 0 /\ old = {}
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

\* The first seat of an empty room starts a lifetime. The join prunes expired
\* seats first, so an empty remainder gets a new seat map.
Join ==
    /\ Tick /\ home \in up /\ live < 2 /\ job = "none"
    /\ LET replaced == live = 0
           mp == IF replaced THEN maps + 1 ELSE map
           s == Stamped(home, mp, live + 1, cache, cmap, docOps, docImpl)
       IN /\ live' = live + 1 /\ phys' = live + 1 /\ map' = mp
          /\ maps' = IF replaced THEN maps + 1 ELSE maps
          /\ pos' = s.pos /\ lives' = s.lives /\ elife' = s.elife
          /\ docOps' = s.docOps /\ docImpl' = s.docImpl
          /\ IF replaced THEN Turn ELSE Same
    /\ job' = home /\ Quiet
    /\ UNCHANGED <<up, held, saved, admit, version, cache, cmap, impl, Verdicts>>

Leave ==
    /\ Tick /\ home \in up /\ live > 0 /\ job = "none"
    /\ LET mp == IF phys = 1 THEN 0 ELSE map
           s == Stamped(home, mp, live - 1, cache, cmap, docOps, docImpl)
       IN /\ live' = live - 1 /\ phys' = phys - 1 /\ map' = mp
          /\ pos' = s.pos /\ lives' = s.lives /\ elife' = s.elife
          /\ docOps' = s.docOps /\ docImpl' = s.docImpl
          /\ IF live = 1 THEN Turn ELSE Same
    /\ job' = home /\ Quiet
    /\ UNCHANGED <<up, maps, held, saved, admit, version, cache, cmap, impl, Verdicts>>

\* Time passes. Seats expire from the roster but stay in the shared map.
Expire ==
    /\ Tick /\ live > 0 /\ \E l \in 0..(live - 1) : live' = l
    /\ IF live' = 0 THEN Turn ELSE Same
    /\ Quiet
    /\ UNCHANGED <<up, phys, map, maps, pos, lives, elife, job, held, saved, admit,
                   version, cache, cmap, docOps, docImpl, impl, Verdicts>>

\* The timer of copy c removes expired seats from every room and announces each
\* room that changed. A second sweep finds nothing to announce.
Sweep(c) ==
    /\ Tick /\ c \in up /\ phys > live /\ job = "none"
    /\ LET mp == IF live = 0 THEN 0 ELSE map
           by == Announcer(c)
           s == Stamped(by, mp, live, cache, cmap, docOps, docImpl)
       IN /\ phys' = live /\ map' = mp
          /\ IF by = "none"
                THEN UNCHANGED <<pos, lives, elife, docOps, docImpl, job>>
                ELSE /\ pos' = s.pos /\ lives' = s.lives /\ elife' = s.elife
                     /\ docOps' = s.docOps /\ docImpl' = s.docImpl /\ job' = by
    /\ Same /\ Quiet
    /\ UNCHANGED <<up, live, maps, held, saved, admit, version, cache, cmap, impl, Verdicts>>

\* The queued presence job runs after the room queue frees. It stamps and emits
\* through the registration of the copy that queued it, even if that copy has
\* since stopped. An occupied room advances its order, even if the emit fails.
Announce ==
    /\ job # "none" /\ ~held
    /\ LET s == Stamped(job, map, live, cache, cmap, docOps, docImpl)
           occ == live > 0
           p == IF occ THEN [s.pos EXCEPT !.order = s.pos.order + 1] ELSE s.pos
           l == IF occ THEN p.life ELSE s.elife
       IN /\ pos' = p /\ lives' = s.lives /\ elife' = s.elife
          /\ docOps' = s.docOps /\ docImpl' = s.docImpl
          /\ out' = [kind |-> "presence", life |-> l, order |-> p.order, occ |-> occ,
                     ops |-> <<>>, via |-> job]
          /\ oOrder' = IF occ THEN oOrder + 1 ELSE oOrder
          /\ seen' = IF seen = 0 THEN l ELSE seen
    /\ job' = "none"
    /\ UNCHANGED <<up, live, phys, map, maps, held, saved, admit, version, cache, cmap,
                   impl, oLife, oHist, old, Verdicts, steps>>

\* Home admits an edit. It stamps, loads the document if the cache missed,
\* appends the operation, takes the document out of the cache and starts the
\* storage write. It captures the position object that admitted the write.
AdmitEdit ==
    /\ Tick /\ ~held /\ job = "none" /\ home \in up /\ live > 0 /\ version < 2
    /\ LET miss == ~(cache = "live" /\ cmap = map)
           s == Stamped(home, map, live, cache, cmap,
                        IF miss THEN <<>> ELSE docOps, IF miss THEN impl ELSE docImpl)
       IN /\ pos' = s.pos /\ lives' = s.lives /\ elife' = s.elife
          /\ docOps' = Append(s.docOps, version + 1) /\ docImpl' = s.docImpl
          /\ saved' = s.pos.life
    /\ cache' = "held" /\ cmap' = map /\ held' = TRUE /\ admit' = oLife
    /\ Quiet /\ Same
    /\ UNCHANGED <<up, live, phys, map, maps, job, version, impl, Verdicts>>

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
          /\ out' = IF send THEN [kind |-> "summary", life |-> p.life, order |-> p.order,
                                  occ |-> TRUE, ops |-> <<>>, via |-> home] ELSE NoOut
          /\ seen' = IF send /\ seen = 0 THEN p.life ELSE seen
          /\ oOrder' = IF due THEN oOrder + 1 ELSE oOrder
          /\ oHist' = IF due THEN Append(oHist, op) ELSE oHist
          /\ published' = (send = due)
    /\ UNCHANGED <<up, live, phys, map, maps, job, saved, admit, cmap, impl,
                   oLife, old, stopOk, steps>>

\* Catch-up reads the lifetime, order and retained operations together. A cache
\* miss loads the stored draft with no history.
CatchUp ==
    /\ Tick /\ ~held /\ job = "none" /\ home \in up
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
          /\ out' = [kind |-> "catchUp", life |-> l, order |-> IF occ THEN s.pos.order ELSE 0,
                     occ |-> occ, ops |-> IF s.cached THEN s.docOps ELSE <<>>, via |-> home]
          /\ seen' = IF seen = 0 THEN l ELSE seen
    /\ UNCHANGED <<up, live, phys, map, maps, job, held, saved, admit, version, impl,
                   oLife, oOrder, oHist, old, Verdicts>>

\* A copy's teardown. It deletes the positions it owns and clears the history of
\* their cached documents. Queued callbacks and held saves outlive it. Tearing
\* down home's own setup while the room is occupied ends the lifetime.
Stop(c) ==
    /\ Tick /\ c \in up /\ up' = up \ {c}
    /\ LET hit == StopsRoom(c)
           cached == cache = "live" /\ cmap = pos.map
           ops == IF hit /\ cached THEN <<>> ELSE docOps
       IN /\ pos' = (IF hit THEN NoPos ELSE pos) /\ docOps' = ops
          /\ stopOk' = (stopOk /\ IF c # home THEN pos' = pos /\ ops = docOps
                                     ELSE live = 0 \/ (pos' = NoPos /\ (cached => ops = <<>>)))
    /\ IF c = home /\ live > 0 THEN Turn ELSE Same
    /\ Quiet
    /\ UNCHANGED <<live, phys, map, maps, lives, elife, job, held, saved, admit, version,
                   cache, cmap, docImpl, impl, published>>

\* A copy's setup. It registers its handle and installs a document class, either
\* a new build or the cached module entry.
Setup(c) ==
    /\ Tick /\ c \notin up /\ up' = up \cup {c}
    /\ impl < 3 /\ \E fresh \in BOOLEAN : impl' = IF fresh THEN impl + 1 ELSE impl
    /\ Same /\ Quiet
    /\ UNCHANGED <<live, phys, map, maps, pos, lives, elife, job, held, saved, admit,
                   version, cache, cmap, docOps, docImpl, Verdicts>>

Next ==
    \/ Join \/ Leave \/ Expire \/ Announce \/ AdmitEdit \/ ReleaseSave \/ CatchUp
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
\* Ownership and lifetime are per room. Only home owns it and only home's own
\* setup ends them, and every event goes through home's registration.
I6PerRoomOwner ==
    /\ pos.owner \in {"none", home} /\ stopOk
    /\ out.kind # "none" => out.via = home
=============================================================================
