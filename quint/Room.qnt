// -*- mode: Bluespec; -*-
// Shared room state and transitions: presence, chat storage, client views and liveness.
module RoomModel {
  pure val Clients = Set("c1", "c2")
  pure val Intruder = "eve"
  pure val Actors = Clients.union(Set(Intruder))
  pure val NoRoom = "noRoom"
  pure val BeatTicks = 1
  pure val ExpiryTicks = 3
  pure val MaxAge = 2

  const Rooms: Set[str]
  const Cap: int
  const MaxJoins: int
  const MaxSaid: int
  const StopRaces: bool
  const ShowChat: bool
  const Mutant: str

  type Member = (str, int)
  type Seats = Member -> int
  type Status = Out | Stopping | GivingBack | Connected | Offline | Stopped
  type Client = { status: Status, room: str, joins: int }
  type Pending = { room: str, index: int }
  type State = {
    seats: str -> Seats,
    client: str -> Client,
    said: str -> List[int],
    stored: str -> Set[int],
    pending: str -> Pending,
    session: Set[{ kind: str }],
    breach: bool,
    view: str -> List[int],
  }
  var s: State

  pure val idle: Pending = { room: NoRoom, index: 0 }
  action init = s' = {
    seats: Rooms.mapBy(_ => Map()),
    client: Clients.mapBy(_ => { status: Out, room: NoRoom, joins: 0 }),
    said: Rooms.mapBy(_ => []),
    stored: Rooms.mapBy(_ => Set()),
    pending: Actors.mapBy(_ => idle),
    session: Set(),
    breach: false,
    view: Clients.mapBy(_ => []),
  }

  run assumptionsTest = all {
    BeatTicks > 0, ExpiryTicks > 0, Cap > 0, MaxAge > 0,
    MaxJoins >= 0, MaxSaid >= 0,
  }

  // Each successful join mints a new (client, join number) and matching secret.
  pure val Ids = Clients.map(c => 1.to(MaxJoins).map(k => (c, k))).flatten()
  def Id(c: str): Member = (c, s.client.get(c).joins)
  pure def Secret(m: Member): Member = m
  pure val Forged = ("forged", 0)
  pure def WrongSecrets(m: Member): Set[Member] = Ids.union(Set(Forged)).exclude(Set(Secret(m)))

  pure def Gone(age: int): bool = age >= ExpiryTicks
  pure def Roster(f: Seats): Set[Member] =
    if (Mutant == "RosterWithoutExpiry") f.keys()
    else f.keys().filter(m => not(Gone(f.get(m))))
  pure def Prune(f: Seats): Seats =
    f.keys().filter(m => not(Gone(f.get(m)))).mapBy(m => f.get(m))
  pure def Authenticate(f: Seats, m: Member, key: Member): bool =
    f.keys().contains(m) and not(Gone(f.get(m))) and Secret(m) == key
  pure def LeaveAccepted(f: Seats, m: Member, key: Member): bool =
    f.keys().contains(m) and Secret(m) == key
  pure def Without(f: Seats, m: Member): Seats =
    f.keys().exclude(Set(m)).mapBy(k => f.get(k))

  // Message ids are one-based indices into said[r].
  pure def Ascending(ids: Set[int]): List[int] =
    range(1, MaxSaid + 1).select(i => ids.contains(i))
  pure def Range(v: List[int]): Set[int] = v.indices().map(p => v.nth(p))
  pure def Newest(v: List[int]): List[int] =
    if (v.length() <= Cap) v else v.slice(v.length() - Cap, v.length())
  pure def TooOld(ages: List[int], i: int): bool = ages.nth(i - 1) >= MaxAge
  pure def Retain(ages: List[int], ids: Set[int]): Set[int] = {
    // Cut through the last expired position, then keep at most Cap.
    val sorted = Ascending(ids)
    val aged = sorted.indices().filter(p => TooOld(ages, sorted.nth(p)))
    val cut = aged.fold(0, (n, p) => if (p + 1 > n) p + 1 else n)
    Range(Newest(sorted.slice(cut, sorted.length())))
  }
  def History(r: str): List[int] = Ascending(Retain(s.said.get(r), s.stored.get(r)))
  def Promised(r: str): Set[int] = {
    val ages = s.said.get(r)
    val fresh = 1.to(ages.length()).filter(i => ages.nth(i - 1) < MaxAge)
    fresh.filter(i => fresh.filter(j => j > i).size() < Cap)
  }
  pure def Merge(v: List[int], ids: Set[int]): List[int] =
    if (not(ShowChat)) []
    else if (Mutant == "MergeInArrivalOrder") Newest(v.concat(Ascending(ids.exclude(Range(v)))))
    else if (Mutant == "MergeKeepingRepeats") {
      val both = v.concat(Ascending(ids))
      Newest(range(1, MaxSaid + 1).foldl([], (acc, i) => acc.concat(both.select(j => j == i))))
    } else Newest(Ascending(Range(v).union(ids)))

  pure def canJoin(cl: Client): bool =
    (cl.status == Out or cl.status == Stopped) and cl.joins < MaxJoins

  pure def SeatFresh(st: State, c: str, r: str, late: bool): State = {
    val joins = st.client.get(c).joins + 1
    val kept = Retain(st.said.get(r), st.stored.get(r))
    val seated = { status: if (late) GivingBack else Connected, room: r, joins: joins }
    { ...st,
      seats: st.seats.set(r, Prune(st.seats.get(r)).put((c, joins), 0)),
      stored: st.stored.set(r, kept),
      client: st.client.set(c, seated),
      view: if (late) st.view else st.view.set(c, Merge([], kept)),
    }
  }

  action Join(c: str, r: str): bool = all {
    canJoin(s.client.get(c)),
    s' = SeatFresh(s, c, r, false),
  }

  action StopWhileJoining(c: str, r: str): bool = all {
    StopRaces, canJoin(s.client.get(c)),
    s' = { ...s, client: s.client.set(c, { ...s.client.get(c), status: Stopping, room: r }) },
  }
  action LateJoin(c: str): bool = all {
    s.client.get(c).status == Stopping,
    s' = SeatFresh(s, c, s.client.get(c).room, true),
  }

  pure def DoLeave(st: State, r: str, m: Member): State =
    { ...st, seats: st.seats.set(r, Without(st.seats.get(r), m)) }
  pure def DoBeat(st: State, r: str, m: Member): State =
    { ...st, seats: st.seats.set(r, st.seats.get(r).set(m, 0)) }
  pure def GoOut(st: State, c: str, status: Status): State =
    { ...st, client: st.client.set(c, { ...st.client.get(c), status: status, room: NoRoom }) }

  def release(c: str): State = {
    val r = s.client.get(c).room
    if (LeaveAccepted(s.seats.get(r), Id(c), Secret(Id(c)))) DoLeave(s, r, Id(c)) else s
  }
  action GiveBack(c: str): bool = all {
    s.client.get(c).status == GivingBack,
    s' = GoOut(if (Mutant == "KeepWonSeat") s else release(c), c, Stopped),
  }
  action Leave(c: str): bool = all {
    s.client.get(c).status == Connected,
    s' = GoOut(release(c), c, Out),
  }

  def authenticated(c: str): bool =
    Authenticate(s.seats.get(s.client.get(c).room), Id(c), Secret(Id(c)))
  action Beat(c: str): bool = all {
    s.client.get(c).status == Connected,
    s' = if (authenticated(c)) DoBeat(s, s.client.get(c).room, Id(c)) else GoOut(s, c, Out),
  }
  action Disconnect(c: str): bool = all {
    s.client.get(c).status == Connected,
    s' = { ...s, client: s.client.set(c, { ...s.client.get(c), status: Offline }) },
  }
  action Crash(c: str): bool = all {
    s.client.get(c).status == Connected or s.client.get(c).status == Offline,
    s' = GoOut(s, c, Out),
  }

  pure def reconnect(st: State, c: str, r: str, m: Member): State = {
    val kept = Retain(st.said.get(r), st.stored.get(r))
    val refreshed = DoBeat(st, r, m)
    { ...refreshed,
      stored: st.stored.set(r, kept),
      client: st.client.set(c, { ...st.client.get(c), status: Connected }),
      view: st.view.set(c, Merge(st.view.get(c), kept)),
    }
  }
  action Snapshot(c: str): bool = all {
    s.client.get(c).status == Offline,
    s' = if (authenticated(c)) reconnect(s, c, s.client.get(c).room, Id(c)) else GoOut(s, c, Out),
  }

  // A say stores before awaiting history(). Its trim and event can arrive later.
  val Said = Rooms.map(r => 1.to(s.said.get(r).length()).map(i => (r, i))).flatten()
  def canSay(a: str): bool = s.pending.get(a) == idle and Said.size() < MaxSaid
  pure def DoSay(st: State, a: str, r: str): State = {
    val i = st.said.get(r).length() + 1
    { ...st,
      said: st.said.set(r, st.said.get(r).append(0)),
      stored: st.stored.set(r, st.stored.get(r).union(Set(i))),
      pending: st.pending.set(a, { room: r, index: if (ShowChat) i else 1 }),
    }
  }
  action Say(c: str): bool = all {
    s.client.get(c).status == Connected, authenticated(c), canSay(c),
    s' = DoSay(s, c, s.client.get(c).room),
  }

  def Trimming(r: str): Set[str] = Actors.filter(a => s.pending.get(a).room == r)
  pure def trim(st: State, a: str, p: Pending): State = {
    val r = p.room
    { ...st,
      stored: st.stored.set(r, Retain(st.said.get(r), st.stored.get(r))),
      view: Clients.mapBy(c =>
        if (st.client.get(c).status == Connected and st.client.get(c).room == r)
          Merge(st.view.get(c), Set(p.index))
        else st.view.get(c)),
      pending: st.pending.set(a, idle),
    }
  }
  action SayTrim(a: str): bool = all {
    s.pending.get(a) != idle,
    s' = trim(s, a, s.pending.get(a)),
  }

  action Prompt(c: str): bool = all {
    s.client.get(c).status == Connected,
    s' = { ...s, session: s.session.union(Set({ kind: "prompt" })) },
  }

  // Only accepted calls change state. Try forged and other members' secrets.
  action Intrude = {
    nondet r = Rooms.oneOf()
    nondet m = s.seats.get(r).keys().oneOf()
    nondet key = WrongSecrets(m).oneOf()
    val breached = { ...s, breach: true }
    any {
      all { Authenticate(s.seats.get(r), m, key), s' = DoBeat(breached, r, m) },
      all { Authenticate(s.seats.get(r), m, key), canSay(Intruder), s' = DoSay(breached, Intruder, r) },
      all { LeaveAccepted(s.seats.get(r), m, key), s' = DoLeave(breached, r, m) },
    }
  }

  action Expire = all {
    Rooms.exists(r => Roster(s.seats.get(r)) != s.seats.get(r).keys()),
    s' = { ...s, seats: Rooms.mapBy(r => Prune(s.seats.get(r))) },
  }
  action ChatSweep = all {
    Rooms.exists(r => s.stored.get(r).exists(i => TooOld(s.said.get(r), i))),
    s' = { ...s, stored: Rooms.mapBy(r => s.stored.get(r).filter(i => not(TooOld(s.said.get(r), i)))) },
  }

  def Due(c: str): bool = {
    val cl = s.client.get(c)
    cl.status == Connected and s.seats.get(cl.room).keys().contains(Id(c))
      and s.seats.get(cl.room).get(Id(c)) >= BeatTicks
  }
  pure def Older(age: int, limit: int): int = if (age < limit) age + 1 else limit
  pure def advance(st: State): State =
    { ...st,
      seats: Rooms.mapBy(r => st.seats.get(r).keys().mapBy(m => Older(st.seats.get(r).get(m), ExpiryTicks))),
      said: Rooms.mapBy(r => st.said.get(r).foldl([], (ages, age) => ages.append(Older(age, MaxAge)))),
    }
  action Tick = all {
    not(Clients.exists(c => Due(c))),
    s' = advance(s),
  }

  action step = any {
    {
      nondet c = Clients.oneOf()
      nondet r = Rooms.oneOf()
      any { Join(c, r), StopWhileJoining(c, r) }
    },
    {
      nondet c = Clients.oneOf()
      any { LateJoin(c), GiveBack(c), Leave(c), Say(c), Snapshot(c),
        Disconnect(c), Crash(c), Prompt(c) }
    },
    // Sampling an idle client must not strand a trace when Tick waits for a beat.
    { nondet c = Clients.filter(x => s.client.get(x).status == Connected).oneOf() Beat(c) },
    { nondet a = Actors.oneOf() SayTrim(a) },
    Intrude, Expire, ChatSweep, Tick,
  }

  // Fairness assumptions checked as the premise of SilentMemberRemoved.
  temporal Fairness = and {
    Tick.strongFair(Set(s)),
    Expire.weakFair(Set(s)),
    Clients.forall(c => Beat(c).strongFair(Set(s))),
    Actors.forall(a => SayTrim(a).weakFair(Set(s))),
  }
  def Silent(r: str, m: Member): bool =
    s.seats.get(r).keys().contains(m) and
      not(Clients.exists(c => s.client.get(c).status == Connected and Id(c) == m))
  temporal SilentMemberRemoved = Fairness implies
    Rooms.forall(r => Ids.forall(m => always(Silent(r, m) implies eventually(not(Silent(r, m))))))

  // Room safety invariants. Status and breach are also checked by Quint's types.
  val TypeOK = and {
    Rooms.forall(r => s.seats.get(r).keys().subseteq(Ids)),
    Rooms.forall(r => s.seats.get(r).keys().forall(m => s.seats.get(r).get(m).in(0.to(ExpiryTicks)))),
    Clients.forall(c => s.client.get(c).status.in(Set(Out, Stopping, GivingBack, Connected, Offline, Stopped))),
    Rooms.forall(r => s.stored.get(r).subseteq(1.to(s.said.get(r).length()))),
    Actors.forall(a => {
      val p = s.pending.get(a)
      p == idle or p.index.in(1.to(s.said.get(p.room).length()))
    }),
    s.breach.in(Set(true, false)),
    Clients.forall(c => s.view.get(c).length() <= Cap),
  }
  val NoExpiredMemberShown =
    Rooms.forall(r => Roster(s.seats.get(r)).forall(m => s.seats.get(r).get(m) < ExpiryTicks))
  val ChatNeverReachesSession = s.session.forall(entry => entry.kind == "prompt")
  val ChatWithinCap = Rooms.forall(r => {
    val history = History(r)
    history.length() <= Cap and history.indices().forall(p => s.said.get(r).nth(history.nth(p) - 1) < MaxAge)
  })
  val ChatOldestDroppedFirst = Rooms.forall(r => History(r) == Ascending(Promised(r)))
  val StoredChatWithinCap = Rooms.forall(r => s.stored.get(r).size() <= Cap + Trimming(r).size())
  val MemberInOneRoom = Rooms.forall(r1 => Rooms.forall(r2 =>
    r1 != r2 implies s.seats.get(r1).keys().intersect(s.seats.get(r2).keys()) == Set()))
  val OnlySecretHolderActs = not(s.breach)
  val BeatingMemberStays = Clients.forall(c =>
    s.client.get(c).status == Connected implies Roster(s.seats.get(s.client.get(c).room)).contains(Id(c)))
  val StoppedClientHoldsNoSeat = Clients.forall(c =>
    s.client.get(c).status == Stopped implies Rooms.forall(r => not(s.seats.get(r).keys().contains(Id(c)))))
  val ChatShownOnce = Clients.forall(c => {
    val v = s.view.get(c)
    v.indices().forall(p => v.indices().forall(q => p != q implies v.nth(p) != v.nth(q)))
  })
  val ChatShownInSendOrder = Clients.forall(c => {
    val v = s.view.get(c)
    0.to(v.length() - 2).forall(p => v.nth(p) <= v.nth(p + 1))
  })
}

module RoomSafety {
  import RoomModel(Rooms = Set("r1", "r2"), Cap = 3, MaxJoins = 2, MaxSaid = 1,
    StopRaces = true, ShowChat = false, Mutant = "none").*

  observation joined = Clients.exists(c => s.client.get(c).status == Connected)
  observation beatDue = Clients.exists(c => Due(c))
  observation offline = Clients.exists(c => s.client.get(c).status == Offline)
  observation silent = Rooms.exists(r => Ids.exists(m => Silent(r, m)))
  observation expired = Rooms.exists(r => s.seats.get(r).keys().exists(m => Gone(s.seats.get(r).get(m))))
  observation lateSeat = Clients.exists(c => s.client.get(c).status == GivingBack)
  observation gaveBack = Clients.exists(c => s.client.get(c).status == Stopped)
  observation prompted = s.session != Set()

  run stopTest = init.then(StopWhileJoining("c1", "r1")).then(LateJoin("c1"))
    .expect(lateSeat).then(GiveBack("c1")).expect(gaveBack and StoppedClientHoldsNoSeat)
  run expiryTest = init.then(Join("c1", "r1")).then(Tick).then(Beat("c1"))
    .then(Crash("c1")).then(3.reps(_ => Tick)).expect(expired and NoExpiredMemberShown)
    .then(Expire).expect(s.seats.get("r1") == Map())
}

module RoomChat {
  import RoomModel(Rooms = Set("r1"), Cap = 3, MaxJoins = 2, MaxSaid = 4,
    StopRaces = false, ShowChat = false, Mutant = "none").*

  observation overCap = s.stored.get("r1").size() > Cap
  observation swept = s.said.get("r1").length() > 0 and s.stored.get("r1") == Set()
}

module RoomView {
  import RoomModel(Rooms = Set("r1"), Cap = 2, MaxJoins = 1, MaxSaid = 3,
    StopRaces = false, ShowChat = true, Mutant = "none").*

  observation racing = Trimming("r1").size() == 2
  observation displayed = Clients.exists(c => s.view.get(c).length() == Cap)

  run orderTest = init.then(Join("c1", "r1")).then(Join("c2", "r1"))
    .then(Say("c1")).then(Say("c2")).then(SayTrim("c2")).then(SayTrim("c1"))
    .expect(s.view.get("c1") == [1, 2])
  run snapshotTest = init.then(Join("c1", "r1")).then(Say("c1"))
    .then(Disconnect("c1")).then(Snapshot("c1")).expect(s.view.get("c1") == [1])
    .then(SayTrim("c1")).expect(s.view.get("c1") == [1])
}

// The default module uses the liveness bounds for the standalone temporal check.
module Room {
  import RoomModel(Rooms = Set("r1", "r2"), Cap = 3, MaxJoins = 2, MaxSaid = 0,
    StopRaces = false, ShowChat = false, Mutant = "none").*

  observation silentMember = Rooms.exists(r => Ids.exists(m => Silent(r, m)))
}
