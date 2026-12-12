-------------------------------- MODULE Room --------------------------------
(***************************************************************************)
(* The room protocol of OpenCode Together: who is shown in a room, how     *)
(* chat history is capped, and that chat never reaches the session.        *)
(*                                                                         *)
(* Server steps follow src/presence.ts, src/chat.ts and src/server.ts.     *)
(* Client steps follow src/desktop.cjs createRoom(), src/tui/seat.ts and   *)
(* docs/slice-1.md: beat every 5 s, re-read the room on reconnect, join    *)
(* again on not_member, leave on stop, give back a seat won after stop.    *)
(* What a client shows follows src/tui/view.ts step().                     *)
(* .claude/skills/verify-room-protocol/SKILL.md maps each step to code.    *)
(*                                                                         *)
(* Time is a discrete clock. One tick is one heartbeat interval (5 s).     *)
(* Instead of timestamps the model keeps ages (now - lastSeen, now - at),  *)
(* capped at the limit they are compared with. Every comparison the code   *)
(* makes stays exact, and the state space stays finite without cutting     *)
(* off any behaviour.                                                      *)
(***************************************************************************)
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANTS
    Clients,      \* people's clients
    Intruder,     \* knows every member id, holds no right secret
    Rooms,        \* OpenCode sessions; a room is keyed by its session id
    Forged,       \* a secret join never handed out
    NoRoom,       \* "no room" marker
    BeatTicks,    \* BEAT_MS in ticks
    ExpiryTicks,  \* EXPIRY_MS in ticks
    Cap,          \* MAX_MESSAGES, scaled down
    MaxAge,       \* MAX_AGE_MS in ticks, scaled down
    MaxJoins,     \* joins per client, to keep the model finite
    MaxSaid,      \* messages said in all rooms together, to keep the model finite
    StopRaces,    \* a client may stop while its join is in flight
    ShowChat      \* track what each client shows; FALSE keeps every view empty

ASSUME BeatTicks \in Nat \ {0} /\ ExpiryTicks \in Nat \ {0}
ASSUME Cap \in Nat \ {0} /\ MaxAge \in Nat \ {0}
ASSUME MaxJoins \in Nat /\ MaxSaid \in Nat
ASSUME StopRaces \in BOOLEAN /\ ShowChat \in BOOLEAN

Actors == Clients \cup {Intruder}

(* join() mints a random UUID and a random secret. Which ones never        *)
(* matters, only that they are fresh, so the k-th join of client c gets    *)
(* member id <<c, k>> and the secret is the id itself.                     *)
Ids == Clients \X (1..MaxJoins)
Secret(m) == m

VARIABLES
    seats,    \* the Presence map: room -> (member id -> age of lastSeen)
    client,   \* client -> [status, room, joins]
    said,     \* room -> age of every message ever said there, oldest first
    stored,   \* room -> messages (indexes into said) still in plugin storage
    pending,  \* actor -> <<room, message>> of a say that stored its message, not yet trimmed
    session,  \* the session's message list, as records with a kind: what the model sees
    breach,   \* a call with a wrong secret was accepted
    view      \* client -> the messages of its room it shows, as indexes into said, top to bottom

vars == <<seats, client, said, stored, pending, session, breach, view>>

Id(c) == <<c, client[c].joins>>

-----------------------------------------------------------------------------
(* Presence: src/presence.ts                                               *)

Gone(age) == age >= ExpiryTicks                           \* gone()

Roster(r) ==                                              \* roster()
    {m \in DOMAIN seats[r] : ~Gone(seats[r][m])}

Prune(f) ==                                               \* prune()
    [m \in {k \in DOMAIN f : ~Gone(f[k])} |-> f[m]]

Authenticate(r, m, s) ==                                  \* authenticate()
    /\ m \in DOMAIN seats[r]
    /\ ~Gone(seats[r][m])
    /\ Secret(m) = s

LeaveAccepted(r, m, s) ==                                 \* leave()
    m \in DOMAIN seats[r] /\ Secret(m) = s

Without(f, k) == [x \in DOMAIN f \ {k} |-> f[x]]

-----------------------------------------------------------------------------
(* Chat retention: src/chat.ts                                             *)

Max(S) == CHOOSE x \in S : \A y \in S : y <= x

Ascending(S) == [i \in 1..Cardinality(S) |->
                 CHOOSE x \in S : Cardinality({y \in S : y < x}) = i - 1]

TooOld(r, i) == said[r][i] >= MaxAge                      \* tooOld()

Retain(r, S) ==                                           \* retain(): keep
    LET sorted   == Ascending(S)
        aged     == {p \in 1..Len(sorted) : TooOld(r, sorted[p])}
        freshCut == IF aged = {} THEN 0 ELSE Max(aged)
        cut      == Max({freshCut, Len(sorted) - Cap})
    IN  {sorted[p] : p \in cut + 1..Len(sorted)}

(* What a snapshot returns now: history() trims storage, then returns it.  *)
History(r) == Ascending(Retain(r, stored[r]))

-----------------------------------------------------------------------------
(* What a client shows: src/tui/view.ts merge(), and mergeMessages() in    *)
(* src/desktop.cjs. One copy of each message by id, sorted by time then    *)
(* id, which is send order, and only the newest Cap.                       *)

Range(v) == {v[p] : p \in DOMAIN v}

Newest(v) == IF Len(v) <= Cap THEN v ELSE SubSeq(v, Len(v) - Cap + 1, Len(v))

Merge(v, S) == IF ShowChat THEN Newest(Ascending(Range(v) \cup S)) ELSE <<>>

(* What slice 1 promises, written apart from retain(): the newest Cap      *)
(* messages said in the room that are younger than MaxAge.                 *)
Promised(r) ==
    LET fresh == {i \in 1..Len(said[r]) : said[r][i] < MaxAge}
    IN  {i \in fresh : Cardinality({j \in fresh : j > i}) < Cap}

-----------------------------------------------------------------------------
(* Effects shared by a client and the wrong-secret actor                   *)

DoBeat(r, m)  == seats' = [seats EXCEPT ![r][m] = 0]
DoLeave(r, m) == seats' = [seats EXCEPT ![r] = Without(@, m)]

(* Every message said so far, in any room.                                 *)
Said == UNION {{<<x, i>> : i \in DOMAIN said[x]} : x \in Rooms}

(* The say handler, first half: storage.set(). history() runs after an     *)
(* await, so the trim is its own step, SayTrim.                            *)
DoSay(a, r) ==
    /\ pending[a] = NoRoom
    /\ Cardinality(Said) < MaxSaid
    /\ said'    = [said EXCEPT ![r] = Append(@, 0)]
    /\ stored'  = [stored EXCEPT ![r] = @ \cup {Len(said[r]) + 1}]
    \* Which message is in flight matters only to what clients show.
    /\ pending' = [pending EXCEPT ![a] = <<r, IF ShowChat THEN Len(said[r]) + 1 ELSE 1>>]

Trimming(r) == {a \in Actors : pending[a] # NoRoom /\ pending[a][1] = r}

(* The client is out of the room and has to join again.                    *)
GoOut(c) == client' = [client EXCEPT ![c] = [status |-> "out", room |-> NoRoom, joins |-> @.joins]]

(* The client gives back a seat it won after it stopped wanting one: the   *)
(* leave in the stale branch of seat.ts rejoin(), and createRoom's leave   *)
(* straight after a join that finished after stop.                         *)
GiveBackSeat(r, m) ==
    IF LeaveAccepted(r, m, Secret(m)) THEN DoLeave(r, m) ELSE UNCHANGED seats

-----------------------------------------------------------------------------
(* Steps                                                                   *)

Init ==
    /\ seats   = [r \in Rooms |-> <<>>]
    /\ client  = [c \in Clients |-> [status |-> "out", room |-> NoRoom, joins |-> 0]]
    /\ said    = [r \in Rooms |-> <<>>]
    /\ stored  = [r \in Rooms |-> {}]
    /\ pending = [a \in Actors |-> NoRoom]
    /\ session = {}
    /\ breach  = FALSE
    /\ view    = [c \in Clients |-> <<>>]

(* A client connects: join() prunes the room and seats a fresh member,     *)
(* then the handler announces the roster and returns a snapshot, which     *)
(* the client shows.                                                       *)
SeatFresh(c, r) ==
    LET m == <<c, client[c].joins + 1>>
    IN  /\ seats' = [seats EXCEPT ![r] = (m :> 0) @@ Prune(@)]
        /\ stored' = [stored EXCEPT ![r] = Retain(r, @)]

Join(c, r) ==
    /\ client[c].status \in {"out", "stopped"}
    /\ client[c].joins < MaxJoins
    /\ SeatFresh(c, r)
    /\ client' = [client EXCEPT ![c] = [status |-> "in", room |-> r, joins |-> @.joins + 1]]
    /\ view' = [view EXCEPT ![c] = Merge(<<>>, Retain(r, stored[r]))]
    /\ UNCHANGED <<said, pending, session, breach>>

(* The client sends join, and the person closes the room before the reply  *)
(* comes back. Nothing has reached the host yet.                           *)
StopWhileJoining(c, r) ==
    /\ StopRaces
    /\ client[c].status \in {"out", "stopped"}
    /\ client[c].joins < MaxJoins
    /\ client' = [client EXCEPT ![c] = [status |-> "stopping", room |-> r, joins |-> @.joins]]
    /\ UNCHANGED <<seats, said, stored, pending, session, breach, view>>

(* That join reaches the host after the stop and wins a seat. The client   *)
(* shows nothing and has the seat to give back.                            *)
LateJoin(c) ==
    /\ client[c].status = "stopping"
    /\ SeatFresh(c, client[c].room)
    /\ client' = [client EXCEPT ![c] = [status |-> "givingBack", room |-> @.room, joins |-> @.joins + 1]]
    /\ UNCHANGED <<said, pending, session, breach, view>>

GiveBack(c) ==
    /\ client[c].status = "givingBack"
    /\ GiveBackSeat(client[c].room, Id(c))
    /\ client' = [client EXCEPT ![c] = [status |-> "stopped", room |-> NoRoom, joins |-> @.joins]]
    /\ UNCHANGED <<said, stored, pending, session, breach, view>>

(* The person quits: the client calls leave with its own secret.           *)
Leave(c) ==
    /\ client[c].status = "in"
    /\ IF LeaveAccepted(client[c].room, Id(c), Secret(Id(c)))
       THEN DoLeave(client[c].room, Id(c))
       ELSE UNCHANGED seats
    /\ GoOut(c)
    /\ UNCHANGED <<said, stored, pending, session, breach, view>>

(* A connected client beats. On not_member it has to join again.           *)
Beat(c) ==
    /\ client[c].status = "in"
    /\ IF Authenticate(client[c].room, Id(c), Secret(Id(c)))
       THEN DoBeat(client[c].room, Id(c)) /\ UNCHANGED client
       ELSE UNCHANGED seats /\ GoOut(c)
    /\ UNCHANGED <<said, stored, pending, session, breach, view>>

Say(c) ==
    /\ client[c].status = "in"
    /\ Authenticate(client[c].room, Id(c), Secret(Id(c)))
    /\ DoSay(c, client[c].room)
    /\ UNCHANGED <<seats, client, session, breach, view>>

(* The say handler, second half: history() trims storage, then the chat    *)
(* event goes out. Every client in the room with its stream up shows it;   *)
(* one that is offline misses it. Nothing here touches the session.        *)
SayTrim(a) ==
    /\ pending[a] # NoRoom
    /\ LET r == pending[a][1]
           i == pending[a][2]
       IN  /\ stored' = [stored EXCEPT ![r] = Retain(r, @)]
           /\ view' = [c \in Clients |->
                          IF client[c].status = "in" /\ client[c].room = r
                          THEN Merge(view[c], {i}) ELSE view[c]]
    /\ pending' = [pending EXCEPT ![a] = NoRoom]
    /\ UNCHANGED <<seats, client, said, session, breach>>

(* The connection comes back. The client's next heartbeat goes through:    *)
(* if beat is accepted it re-reads the room with snapshot and carries      *)
(* on, and on not_member it has to join again.                             *)
Snapshot(c) ==
    /\ client[c].status = "offline"
    /\ LET r == client[c].room
       IN  IF Authenticate(r, Id(c), Secret(Id(c)))
           THEN /\ DoBeat(r, Id(c))
                /\ stored' = [stored EXCEPT ![r] = Retain(r, @)]
                /\ client' = [client EXCEPT ![c].status = "in"]
                /\ view' = [view EXCEPT ![c] = Merge(@, Retain(r, stored[r]))]
           ELSE /\ GoOut(c)
                /\ UNCHANGED <<seats, stored, view>>
    /\ UNCHANGED <<said, pending, session, breach>>

(* The connection drops. The client is still running but cannot beat.      *)
Disconnect(c) ==
    /\ client[c].status = "in"
    /\ client' = [client EXCEPT ![c].status = "offline"]
    /\ UNCHANGED <<seats, said, stored, pending, session, breach, view>>

(* The client process dies, or the person closes it, without leave.        *)
Crash(c) ==
    /\ client[c].status \in {"in", "offline"}
    /\ GoOut(c)
    /\ UNCHANGED <<seats, said, stored, pending, session, breach, view>>

(* A person prompts the model. This is the only way into the session.      *)
Prompt(c) ==
    /\ client[c].status = "in"
    /\ session' = session \cup {[kind |-> "prompt"]}
    /\ UNCHANGED <<seats, client, said, stored, pending, breach, view>>

(* Someone reads member ids off the roster (any caller can) and calls      *)
(* beat, say or leave for another member with a forged secret or another   *)
(* member's secret. A rejected call changes nothing, so only an accepted   *)
(* one is a step, and it marks a breach.                                   *)
WrongSecrets(m) == (Ids \cup {Forged}) \ {Secret(m)}

Intrude ==
    \E r \in Rooms : \E m \in DOMAIN seats[r] : \E s \in WrongSecrets(m) :
        /\ \/ /\ Authenticate(r, m, s)
              /\ DoBeat(r, m)
              /\ UNCHANGED <<said, stored, pending>>
           \/ /\ Authenticate(r, m, s)
              /\ DoSay(Intruder, r)
              /\ UNCHANGED seats
           \/ /\ LeaveAccepted(r, m, s)
              /\ DoLeave(r, m)
              /\ UNCHANGED <<said, stored, pending>>
        /\ breach' = TRUE
        /\ UNCHANGED <<client, session, view>>

(* The sweep timer: expire() prunes gone members from every room and       *)
(* announces each room that changed.                                       *)
Expire ==
    /\ \E r \in Rooms : Roster(r) # DOMAIN seats[r]
    /\ seats' = [r \in Rooms |-> Prune(seats[r])]
    /\ UNCHANGED <<client, said, stored, pending, session, breach, view>>

(* The chat sweep timer: removes stored chat that is too old, in every     *)
(* room, including rooms nobody opens again.                               *)
ChatSweep ==
    /\ \E r \in Rooms : \E i \in stored[r] : TooOld(r, i)
    /\ stored' = [r \in Rooms |-> {i \in stored[r] : ~TooOld(r, i)}]
    /\ UNCHANGED <<seats, client, said, pending, session, breach, view>>

(* One heartbeat interval passes. A connected client beats every           *)
(* BeatTicks, so the clock waits for a connected member that is due.       *)
Due(c) ==
    /\ client[c].status = "in"
    /\ Id(c) \in DOMAIN seats[client[c].room]
    /\ seats[client[c].room][Id(c)] >= BeatTicks

Older(age, limit) == IF age < limit THEN age + 1 ELSE limit

Tick ==
    /\ ~\E c \in Clients : Due(c)
    /\ seats' = [r \in Rooms |-> [m \in DOMAIN seats[r] |-> Older(seats[r][m], ExpiryTicks)]]
    /\ said'  = [r \in Rooms |-> [i \in DOMAIN said[r] |-> Older(said[r][i], MaxAge)]]
    /\ UNCHANGED <<client, stored, pending, session, breach, view>>

Next ==
    \/ \E c \in Clients, r \in Rooms : Join(c, r) \/ StopWhileJoining(c, r)
    \/ \E c \in Clients :
          \/ LateJoin(c) \/ GiveBack(c)
          \/ Leave(c) \/ Beat(c) \/ Say(c) \/ Snapshot(c)
          \/ Disconnect(c) \/ Crash(c) \/ Prompt(c)
    \/ \E a \in Actors : SayTrim(a)
    \/ Intrude
    \/ Expire
    \/ ChatSweep
    \/ Tick

(* Time keeps moving, the sweep timer keeps firing, a connected client     *)
(* beats when due, and a stored say finishes its trim. Tick and Beat       *)
(* need strong fairness: clients that keep dropping and reconnecting       *)
(* switch them off again and again before they fire, and without it the    *)
(* clock could wait forever, which real time never does.                   *)
Fairness ==
    /\ SF_vars(Tick)
    /\ WF_vars(Expire)
    /\ \A c \in Clients : SF_vars(Beat(c))
    /\ \A a \in Actors : WF_vars(SayTrim(a))

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
(* Rules                                                                   *)

TypeOK ==
    /\ \A r \in Rooms : DOMAIN seats[r] \subseteq Ids
    /\ \A r \in Rooms : \A m \in DOMAIN seats[r] : seats[r][m] \in 0..ExpiryTicks
    /\ \A c \in Clients :
          client[c].status \in {"out", "stopping", "givingBack", "in", "offline", "stopped"}
    /\ \A r \in Rooms : stored[r] \subseteq DOMAIN said[r]
    /\ \A a \in Actors : pending[a] = NoRoom \/ pending[a][2] \in DOMAIN said[pending[a][1]]
    /\ breach \in BOOLEAN
    /\ \A c \in Clients : Len(view[c]) <= Cap

(* Nobody silent for 15 s or more is in a roster. Every presence event     *)
(* and snapshot sends roster() as it is at that step.                      *)
NoExpiredMemberShown ==
    \A r \in Rooms : \A m \in Roster(r) : seats[r][m] < ExpiryTicks

(* Chat never enters the session's message list, so never the model.       *)
ChatNeverReachesSession ==
    \A entry \in session : entry.kind = "prompt"

(* A snapshot's history has at most Cap messages, none of them too old.    *)
ChatWithinCap ==
    \A r \in Rooms :
        /\ Len(History(r)) <= Cap
        /\ \A p \in 1..Len(History(r)) : said[r][History(r)[p]] < MaxAge

(* The oldest go first: a snapshot's history is exactly the newest         *)
(* messages slice 1 promises to keep, oldest first.                        *)
ChatOldestDroppedFirst ==
    \A r \in Rooms : History(r) = Ascending(Promised(r))

(* Storage holds at most Cap messages per room, plus one for each say      *)
(* that stored its message and has not trimmed yet.                        *)
StoredChatWithinCap ==
    \A r \in Rooms :
        Cardinality(stored[r]) <= Cap + Cardinality(Trimming(r))

(* A member id belongs to one room.                                        *)
MemberInOneRoom ==
    \A r1, r2 \in Rooms : r1 # r2 => DOMAIN seats[r1] \cap DOMAIN seats[r2] = {}

(* Beat, say and leave work only with the member's own secret.             *)
OnlySecretHolderActs == ~breach

(* A connected client that beats on time stays in the roster.              *)
BeatingMemberStays ==
    \A c \in Clients : client[c].status = "in" => Id(c) \in Roster(client[c].room)

(* A client that stopped holds no seat, even one whose join landed after   *)
(* the stop.                                                               *)
StoppedClientHoldsNoSeat ==
    \A c \in Clients : client[c].status = "stopped" => \A r \in Rooms : Id(c) \notin DOMAIN seats[r]

(* A client shows each message once, though the same message can reach it  *)
(* in a snapshot and again as an event.                                    *)
ChatShownOnce ==
    \A c \in Clients : \A p, q \in 1..Len(view[c]) : p # q => view[c][p] # view[c][q]

(* A client shows messages in send order, though two says can finish, and  *)
(* send their events, in the other order.                                  *)
ChatShownInSendOrder ==
    \A c \in Clients : \A p \in 1..Len(view[c]) - 1 : view[c][p] <= view[c][p + 1]

-----------------------------------------------------------------------------
(* Liveness                                                                *)

(* m is seated in r and no connected client is beating for it.             *)
Silent(r, m) ==
    /\ m \in DOMAIN seats[r]
    /\ ~\E c \in Clients : client[c].status = "in" /\ Id(c) = m

(* A member who stops beating is eventually removed, unless their client   *)
(* reconnects first. A crashed client never comes back as the same id.     *)
SilentMemberRemoved ==
    \A r \in Rooms, m \in Ids : Silent(r, m) ~> ~Silent(r, m)

(* Symmetry for the safety run. TLC turns it off for liveness.             *)
Symmetry == Permutations(Clients) \cup Permutations(Rooms)

=============================================================================
