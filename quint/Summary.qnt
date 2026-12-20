// -*- mode: Bluespec; -*-
// Shared summary draft model: one room, two clients and two drafts.
// Each client can edit once per draft. Set union stands in for text merging.
module SummaryModel {
  const Mutant: str
  pure val Clients = Set("a", "b")
  pure val Drafts = 1.to(2)

  type EditId = (int, str)
  type Message = { draft: int, by: str, text: Set[EditId] }
  type Display = Blank | SentBy((int, str))
  type State = {
    opened: Set[int],
    pending: Set[EditId],
    delivered: Set[{ id: EditId, late: bool }],
    acked: Set[EditId],
    refused: Set[EditId],
    text: Set[EditId],
    sent: List[Message],
    shown: str -> Display,
  }
  var s: State

  action init = s' = {
    opened: Set(), pending: Set(), delivered: Set(),
    acked: Set(), refused: Set(), text: Set(),
    sent: [], shown: Clients.mapBy(_ => Blank),
  }

  def Sends(d: int): Set[int] = s.sent.indices().filter(i => s.sent.nth(i).draft == d)
  val Live = s.opened.filter(d => Sends(d) == Set())
  val CanOpen = Mutant == "AlwaysOpen" or Live == Set()
  def CanSend(d: int): bool = if (Mutant == "Resend") s.opened.contains(d) else Live.contains(d)
  def Refuse(e: EditId): Set[EditId] = if (Mutant == "Ignore") s.refused else s.refused.union(Set(e))
  pure def Edits(d: int, ids: Set[EditId]): Set[EditId] = ids.filter(e => e._1 == d)
  def Freeze(d: int): Set[EditId] = if (Mutant == "StaleText") Set() else Edits(d, s.text)
  pure def Show(reader: str, msg: Message): Display =
    if (Mutant == "OnlySender" and reader != msg.by) Blank else SentBy((msg.draft, msg.by))

  action Open(d: int): bool = all {
    CanOpen, not(s.opened.contains(d)),
    s' = { ...s, opened: s.opened.union(Set(d)) },
  }

  action Edit(d: int, c: str): bool = all {
    Live.contains(d), not(s.pending.union(s.acked).contains((d, c))),
    s' = { ...s, pending: s.pending.union(Set((d, c))) },
  }

  action Deliver(e: EditId): bool = {
    val receipt = { id: e, late: Sends(e._1) != Set() }
    val received = { ...s, pending: s.pending.exclude(Set(e)), delivered: s.delivered.union(Set(receipt)) }
    s' = if (Live.contains(e._1))
      { ...received, text: s.text.union(Set(e)), acked: s.acked.union(Set(e)) }
    else { ...received, refused: Refuse(e) }
  }

  // Freeze, prompt and broadcast succeed together.
  action Send(d: int, c: str): bool = {
    val msg = { draft: d, by: c, text: Freeze(d) }
    all {
      CanSend(d), Edits(d, s.text) != Set(),
      s' = { ...s, sent: s.sent.append(msg), shown: Clients.mapBy(reader => Show(reader, msg)) },
    }
  }

  action Snapshot(c: str): bool = all {
    Live == Set(), s.sent.length() > 0,
    s' = { ...s, shown: s.shown.set(c, Show(c, s.sent.nth(s.sent.length() - 1))) },
  }

  action step = any {
    { nondet d = Drafts.exclude(s.opened).oneOf() Open(d) },
    { nondet d = Live.oneOf() nondet c = Clients.oneOf() Edit(d, c) },
    { nondet d = Drafts.filter(x => CanSend(x)).oneOf() nondet c = Clients.oneOf() Send(d, c) },
    { nondet e = s.pending.oneOf() Deliver(e) },
    { nondet c = Clients.oneOf() Snapshot(c) },
  }

  val AtMostOneSendPerDraft = Drafts.forall(d => Sends(d).size() <= 1)
  val SentTextHasEveryAckedEdit = s.sent.indices().forall(i => {
    val msg = s.sent.nth(i)
    Edits(msg.draft, s.acked).subseteq(msg.text)
  })
  val SenderShownToEveryClient = s.sent.length() > 0 implies {
    val last = s.sent.nth(s.sent.length() - 1)
    Clients.forall(c => s.shown.get(c) == SentBy((last.draft, last.by)))
  }
  val NoEditLostSilently = s.delivered.forall(r =>
    if (r.late) s.refused.contains(r.id) else s.acked.intersect(s.text).contains(r.id))
  val OneLiveDraftPerRoom = Live.size() <= 1
}

module Summary {
  import SummaryModel(Mutant = "none").*

  observation openedDraft = Live != Set()
  observation pendingEdit = s.pending != Set()
  observation acceptedEdit = s.acked != Set()
  observation refusedLateEdit = s.refused != Set()
  observation sentBoth = s.sent.length() == 2

  run lateEditTest = init.then(Open(1)).then(Edit(1, "a")).then(Edit(1, "b"))
    .then(Deliver((1, "a"))).then(Send(1, "b")).then(Deliver((1, "b")))
    .then(Snapshot("a")).expect(s.refused == Set((1, "b")) and s.shown.get("a") == SentBy((1, "b")))
}
