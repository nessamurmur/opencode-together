// -*- mode: Bluespec; -*-
// Jupiter OT model of the shared summary draft: each client applies its own range edits at once,
// keeps them as local batches and sends one batch at a time. The server orders requests in a log.
// A stale request is either transformed over the records its client had not seen (Jupiter) or
// refused with a condition record and sent again after the client rebases it (the v2 server).
// Clients read the log in order: their own record acknowledges the in-flight batch, and a peer
// record is applied after rebasing the local batches over it, as transformSummary does.

// Pure OT functions of src/summary-ot.ts, shared by the protocol model and the source comparison.
module JupiterOT {
  const TransformMutant: str

  type Text = List[int]
  type Range = { start: int, remove: int, insert: List[int] }
  type Batch = List[Range]
  type Local = { id: int, ranges: Batch }

  pure def max(a: int, b: int): int = if (a > b) a else b
  pure def min(a: int, b: int): int = if (a < b) a else b
  pure def rest(l: List[Local]): List[Local] = if (l.length() == 0) l else l.slice(1, l.length())
  pure def cut(t: Text, from: int, until: int): Text = {
    val lo = max(0, min(from, t.length()))
    t.slice(lo, max(lo, min(until, t.length())))
  }
  pure def nonEmpty(r: Range): bool = r.remove > 0 or r.insert.length() > 0

  // summary-ot.ts applyRanges. InBounds checks the ranges, so cut only keeps this total.
  pure def applyRanges(t: Text, b: Batch): Text = {
    val done = b.foldl({ out: List(), end: 0 }, (a, r) =>
      { out: a.out.concat(cut(t, a.end, r.start)).concat(r.insert), end: r.start + r.remove })
    done.out.concat(cut(t, done.end, t.length()))
  }
  pure def applyAll(t: Text, local: List[Local]): Text = local.foldl(t, (acc, b) => applyRanges(acc, b.ranges))
  pure def validBatch(t: Text, b: Batch): bool =
    b.foldl({ ok: true, end: 0 }, (a, r) => {
      ok: a.ok and r.start >= a.end and r.remove >= 0 and r.start + r.remove <= t.length(),
      end: r.start + r.remove,
    }).ok

  // summary-ot.ts transform. A cursor walks the ranges of `over` once, in order.
  type Cursor = { index: int, shift: int, removedThrough: int }
  pure def shift(o: Range): int = if (TransformMutant == "WrongShift") o.insert.length() else o.insert.length() - o.remove
  pure def advance(over: Batch, c: Cursor, position: int, includeTies: bool): Cursor =
    range(0, over.length()).foldl({ c: c, stopped: false }, (a, i) =>
      if (a.stopped or i < a.c.index) a
      else {
        val o = over.nth(i)
        if (o.start > position or (o.start == position and not(includeTies))) { ...a, stopped: true }
        else { c: { index: i + 1, shift: a.c.shift + shift(o), removedThrough: o.start + o.remove }, stopped: false }
      }).c
  pure def at(c: Cursor, position: int): int = max(position, c.removedThrough) + c.shift

  type Walk = { c: Cursor, out: Batch }
  // Delete only original text, stopping before and resuming after each concurrent insertion.
  pure def transformRange(over: Batch, afterTies: bool, w: Walk, e: Range): Walk = {
    val inserted = if (e.insert.length() == 0) w else {
      val c = advance(over, w.c, e.start, afterTies)
      { c: c, out: w.out.append({ start: at(c, e.start), remove: 0, insert: e.insert }) }
    }
    val end = e.start + e.remove
    val deleted = range(0, over.length() + 1).foldl({ c: inserted.c, out: inserted.out, position: e.start }, (a, _) =>
      if (a.position >= end) a
      else {
        val c1 = advance(over, a.c, a.position, true)
        val from = at(c1, a.position)
        val stop = if (c1.index < over.length()) min(end, over.nth(c1.index).start) else end
        val c2 = advance(over, c1, stop, false)
        val until = at(c2, stop)
        { c: c2, position: stop, out: if (until > from) a.out.append({ start: from, remove: until - from, insert: [] }) else a.out }
      })
    { c: deleted.c, out: deleted.out }
  }
  pure def transform(edits: Batch, over: Batch, afterTies: bool): Batch =
    edits.foldl({ c: { index: 0, shift: 0, removedThrough: 0 }, out: List() }, (w, e) =>
      transformRange(over, afterTies, w, e)).out

  // summary-ot.ts transformSummary: local batches go after peer insertions at the same position.
  pure val LocalAfterTies = TransformMutant != "FlipTie"
  pure def rebase(peer: Batch, local: List[Local]): { peer: Batch, local: List[Local] } =
    local.foldl({ peer: peer.select(nonEmpty), local: List() }, (a, b) => {
      peer: transform(a.peer, b.ranges, not(LocalAfterTies)),
      local: a.local.append({ ...b, ranges: transform(b.ranges, a.peer, LocalAfterTies) }),
    })
}

module JupiterModel {
  // How many edits each client types. The keys are the clients.
  const Edits: int -> int
  const Mutant: str
  import JupiterOT(TransformMutant = Mutant).*

  pure val Clients = Edits.keys()
  pure val Initial: List[int] = [1, 2]
  pure val MaxRemove = 2
  pure val MaxLength = Clients.fold(Initial.length(), (n, c) => n + Edits.get(c))

  type Kind = EditRecord | ConditionRecord
  type Record = { client: int, seq: int, id: int, base: int, kind: Kind, ranges: Batch }
  type Request = { seq: int, base: int, id: int, ranges: Batch }
  type Client = {
    text: Text, rev: int, local: List[Local], waiting: bool, nextSeq: int, made: int, absorbed: Set[int],
  }
  type State = { log: List[Record], clients: int -> Client, requests: int -> List[Request], tie: bool }
  var s: State

  // The server transforms a request over every edit record after its base, in log order.
  // Like rebaseLocal, it skips condition records.
  pure def serverTransform(log: List[Record], r: Request): Batch =
    if (Mutant == "SkipServerTransform") r.ranges
    else range(r.base, log.length()).foldl(r.ranges, (b, i) =>
      if (log.nth(i).kind == EditRecord) transform(b, log.nth(i).ranges, true) else b)
  // Only edit records change the version, so only they make a request stale.
  pure def editedSince(log: List[Record], base: int, until: int): bool =
    range(base, until).foldl(false, (seen, j) => seen or log.nth(j).kind == EditRecord)
  pure def textAt(log: List[Record], k: int): Text =
    range(0, k).foldl(Initial, (t, i) => applyRanges(t, log.nth(i).ranges))
  pure def insertAt(b: Batch): Set[int] =
    b.indices().filter(i => b.nth(i).insert.length() > 0).map(i => b.nth(i).start)
  pure def hasTie(a: Batch, b: Batch): bool = insertAt(a).intersect(insertAt(b)) != Set()
  pure def charOf(c: int, k: int): int = 10 * c + k

  // followSummary: the own record ends the in-flight request without transforming it.
  // An edit record drops the batch it covered. A condition record leaves it to be sent again.
  pure def evict(local: List[Local]): List[Local] =
    if (Mutant == "KeepAcked") local
    else if (Mutant == "EvictLast") local.slice(0, max(0, local.length() - 1))
    else rest(local)
  pure def receive(c: int, cl: Client, r: Record): Client =
    if (r.client == c) {
      val local = if (r.kind == EditRecord) evict(cl.local)
        else if (Mutant == "DropOnCondition") rest(cl.local)
        else cl.local
      { ...cl, rev: cl.rev + 1, waiting: false, local: local }
    } else if (r.kind == ConditionRecord) { ...cl, rev: cl.rev + 1 }
    else {
      val merged = rebase(r.ranges, cl.local)
      { ...cl, rev: cl.rev + 1, local: merged.local, text: applyRanges(cl.text, merged.peer) }
    }

  val serverText = textAt(s.log, s.log.length())

  action init = s' = {
    log: [], tie: false,
    requests: Clients.mapBy(_ => List()),
    clients: Clients.mapBy(_ => {
      text: Initial, rev: 0, local: List(), waiting: false, nextSeq: 0, made: 0, absorbed: Set(),
    }),
  }

  action Type(c: int, start: int, remove: int, ins: bool): bool = {
    val cl = s.clients.get(c)
    val r = { start: start, remove: remove, insert: if (ins) [charOf(c, cl.made)] else List() }
    all {
      cl.made < Edits.get(c), nonEmpty(r), validBatch(cl.text, [r]),
      s' = { ...s, tie: false, clients: s.clients.set(c, { ...cl,
        text: applyRanges(cl.text, [r]), local: cl.local.append({ id: cl.made, ranges: [r] }), made: cl.made + 1,
      }) },
    }
  }

  action Send(c: int): bool = {
    val cl = s.clients.get(c)
    all {
      not(cl.waiting) or Mutant == "SendTwice", cl.local.length() > 0, cl.local.head().ranges.length() > 0,
      s.requests.get(c) == List(),
      val first = cl.local.head()
      s' = { ...s, tie: false,
        requests: s.requests.set(c, [{ seq: cl.nextSeq, base: cl.rev, id: first.id, ranges: first.ranges }]),
        clients: s.clients.set(c, { ...cl, waiting: true, nextSeq: if (Mutant == "ReuseSeq") cl.nextSeq else cl.nextSeq + 1 }),
      },
    }
  }

  // A batch emptied by rebasing over a peer is dropped instead of sent, as the client never sends empty ranges.
  action Absorb(c: int): bool = {
    val cl = s.clients.get(c)
    all {
      not(cl.waiting), cl.local.length() > 0, cl.local.head().ranges.length() == 0,
      s' = { ...s, tie: false, clients: s.clients.set(c, { ...cl,
        local: rest(cl.local), absorbed: cl.absorbed.union(Set(cl.local.head().id)),
      }) },
    }
  }

  pure def recordOf(c: int, r: Request, kind: Kind, ranges: Batch): Record =
    { client: c, seq: r.seq, id: r.id, base: r.base, kind: kind, ranges: ranges }

  action Commit(c: int): bool = all {
    s.requests.get(c).length() > 0,
    val r = s.requests.get(c).head()
    s' = { ...s,
      requests: s.requests.set(c, List()),
      log: s.log.append(recordOf(c, r, EditRecord, serverTransform(s.log, r))),
      tie: r.base < s.log.length() and hasTie(r.ranges, s.log.nth(r.base).ranges),
    },
  }

  // summary-draft.ts stageDecision: an expectedVersion behind the head records a condition and commits nothing.
  action Refuse(c: int): bool = all {
    s.requests.get(c).length() > 0,
    val r = s.requests.get(c).head()
    all {
      editedSince(s.log, r.base, s.log.length()),
      s' = { ...s, tie: false,
        requests: s.requests.set(c, List()),
        log: s.log.append(recordOf(c, r, ConditionRecord, List())),
      },
    },
  }

  action Receive(c: int): bool = {
    val cl = s.clients.get(c)
    all {
      cl.rev < s.log.length(),
      val r = s.log.nth(cl.rev)
      s' = { ...s,
        clients: s.clients.set(c, receive(c, cl, r)),
        tie: r.client != c and cl.local.length() > 0 and hasTie(cl.local.head().ranges, r.ranges),
      },
    }
  }

  action step = {
    nondet c = Clients.oneOf()
    any {
      {
        nondet start = 0.to(MaxLength).oneOf()
        nondet remove = 0.to(MaxRemove).oneOf()
        nondet ins = Set(true, false).oneOf()
        Type(c, start, remove, ins)
      },
      Send(c), Absorb(c), Commit(c), Refuse(c), Receive(c),
    }
  }

  def ownRecords(c: int): Set[int] = s.log.indices().filter(i => s.log.nth(i).client == c)
  def unacked(c: int): Set[int] = ownRecords(c).filter(i => i >= s.clients.get(c).rev)
  val quiescent = Clients.forall(c => and {
    s.clients.get(c).rev == s.log.length(), s.clients.get(c).local == List(),
    not(s.clients.get(c).waiting), s.requests.get(c) == List(),
  })

  pure def rangeOK(r: Range): bool = and {
    r.start >= 0, r.remove.in(0.to(MaxLength)), r.insert.length() <= 1, nonEmpty(r),
  }
  pure def batchOK(b: Batch): bool = b.indices().forall(i => rangeOK(b.nth(i)))
  val TypeOK = and {
    s.clients.keys() == Clients, s.requests.keys() == Clients,
    s.log.indices().forall(i => and {
      s.log.nth(i).client.in(Clients), s.log.nth(i).base.in(0.to(i)), batchOK(s.log.nth(i).ranges),
      s.log.nth(i).id.in(0.to(Edits.get(s.log.nth(i).client) - 1)), s.log.nth(i).seq >= 0,
    }),
    Clients.forall(c => {
      val cl = s.clients.get(c)
      and {
        cl.rev.in(0.to(s.log.length())), cl.made.in(0.to(Edits.get(c))), cl.nextSeq >= 0,
        cl.absorbed.subseteq(0.to(cl.made - 1)), s.requests.get(c).length() <= 1,
        cl.local.indices().forall(j => cl.local.nth(j).id.in(0.to(cl.made - 1)) and batchOK(cl.local.nth(j).ranges)),
        s.requests.get(c).indices().forall(j => batchOK(s.requests.get(c).nth(j).ranges)),
      }
    }),
  }

  // Every range starts and ends inside the text it applies to, and ranges in a batch do not overlap.
  pure def localValid(t: Text, local: List[Local]): bool =
    local.foldl({ ok: true, t: t }, (a, b) => { ok: a.ok and validBatch(a.t, b.ranges), t: applyRanges(a.t, b.ranges) }).ok
  val InBounds = and {
    s.log.indices().forall(i => validBatch(textAt(s.log, i), s.log.nth(i).ranges)),
    Clients.forall(c => and {
      localValid(textAt(s.log, s.clients.get(c).rev), s.clients.get(c).local),
      s.requests.get(c).indices().forall(j => {
        val r = s.requests.get(c).nth(j)
        r.base <= s.log.length() and validBatch(textAt(s.log, r.base), r.ranges)
      }),
    }),
  }

  // Each typed edit is pending, absorbed or in the log, never two of these and never twice.
  // A committed edit stays pending only until its own record reaches the client.
  val ExactlyOnce = Clients.forall(c => {
    val cl = s.clients.get(c)
    0.to(Edits.get(c) - 1).forall(k => {
      val logged = ownRecords(c).filter(i => s.log.nth(i).id == k and s.log.nth(i).kind == EditRecord)
      val pending = cl.local.indices().filter(j => cl.local.nth(j).id == k).size()
      val absorbed = if (cl.absorbed.contains(k)) 1 else 0
      if (k >= cl.made) logged.size() + pending + absorbed == 0
      else if (logged.exists(i => i < cl.rev)) logged.size() == 1 and pending + absorbed == 0
      else if (logged.size() == 1) pending == 1 and absorbed == 0
      else logged.size() == 0 and pending + absorbed == 1
    })
  })

  // Sequence numbers count each client's records without gaps, plus the request in flight.
  val Gapless = Clients.forall(c => and {
    ownRecords(c).forall(i => s.log.nth(i).seq == ownRecords(c).filter(j => j < i).size()),
    s.clients.get(c).nextSeq == ownRecords(c).size() + s.requests.get(c).length(),
  })

  // At most one request per client is unanswered: in the channel or its record not yet read.
  // It always covers the oldest local batch.
  val OneInFlight = Clients.forall(c => {
    val cl = s.clients.get(c)
    val open = s.requests.get(c).length() + unacked(c).size()
    and {
      open == (if (cl.waiting) 1 else 0),
      s.requests.get(c).indices().forall(j => cl.local.length() > 0 and cl.local.head().id == s.requests.get(c).nth(j).id),
      unacked(c).forall(i => cl.local.length() > 0 and cl.local.head().id == s.log.nth(i).id),
    }
  })

  // The text a client shows equals the server text it has read with its local batches on top.
  // followSummary recomputes the visible text this way, so this also says the view never jumps.
  val ClientView = Clients.forall(c =>
    s.clients.get(c).text == applyAll(textAt(s.log, s.clients.get(c).rev), s.clients.get(c).local))

  // rebaseLocal accepts the own record only when the in-flight batch gives the text the record gives.
  val OwnRecordMatches = Clients.forall(c => {
    val cl = s.clients.get(c)
    if (cl.rev < s.log.length() and s.log.nth(cl.rev).client == c and s.log.nth(cl.rev).kind == EditRecord)
      cl.local.length() > 0 and applyRanges(textAt(s.log, cl.rev), cl.local.head().ranges) == textAt(s.log, cl.rev + 1)
    else true
  })

  val Converged = quiescent implies Clients.forall(c => s.clients.get(c).text == serverText)

  // Witnesses.
  val concurrent = Clients.exists(a => Clients.exists(b =>
    a != b and s.clients.get(a).local != List() and s.clients.get(b).local != List()))
  val transformedOnServer = s.log.indices().exists(i =>
    s.log.nth(i).kind == EditRecord and editedSince(s.log, s.log.nth(i).base, i))
  val refused = s.log.indices().exists(i => s.log.nth(i).kind == ConditionRecord)
  pure def deletes(b: Batch): int = b.indices().filter(i => b.nth(i).remove > 0).size()
  // Typed batches hold one range, so two deletes in one batch mean a delete was split around an insertion.
  val splitDelete = or {
    s.log.indices().exists(i => deletes(s.log.nth(i).ranges) >= 2),
    Clients.exists(c => s.clients.get(c).local.indices().exists(j => deletes(s.clients.get(c).local.nth(j).ranges) >= 2)),
  }
  val acknowledged = Clients.exists(c =>
    ownRecords(c).exists(i => i < s.clients.get(c).rev and s.log.nth(i).kind == EditRecord))
  val absorbedEdit = Clients.exists(c => s.clients.get(c).absorbed != Set())
  val convergedAfterConcurrency = quiescent and transformedOnServer and Clients.forall(c => s.clients.get(c).made > 0)
}

module Jupiter {
  import JupiterModel(Edits = Map(1 -> 2, 2 -> 1), Mutant = "none").*

  observation concurrentEdits = concurrent
  observation serverTransformed = transformedOnServer
  observation conditionRefused = refused
  observation tieBreak = s.tie
  observation deleteAroundInsert = splitDelete
  observation acked = acknowledged
  observation absorbed = absorbedEdit
  observation converged = convergedAfterConcurrency
}
