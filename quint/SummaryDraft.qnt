// -*- mode: Bluespec; -*-
// Shared summary draft model across client pending edits and the server draft:
// lost replies and acks with client retry, reconnect/rejoin after a dropped
// connection or seat expiry, and Send freezing and delivering reviewed text.
module SummaryDraftModel {
  const MaxDrafts: int
  const MaxSeats: int
  const Mutant: str

  pure val Clients = Set(1, 2)
  pure val Drafts = 1.to(MaxDrafts)
  pure val SeatGens = 1.to(MaxSeats)

  type Phase = Open | Frozen | Delivered
  type Conn = Connected | Disconnected | Expired
  type EditId = { draft: int, author: int }
  type RequestKey = { draft: int, client: int, seat: int }
  type Pending =
    | NoPending
    | PendingEdit({ edit: EditId, seat: int, replyLost: bool })
  type EventKind =
    | EvNone | EvRetryAck | EvReconnect | EvRejoin | EvRejoinDedup | EvStaleSend

  type ClientState = {
    conn: Conn,
    seat: int,
    knownDraft: int,
    knownLog: List[EditId],
    knownPhase: Phase,
    pending: Pending,
    reviewed: bool,
    authoredDraft: int,
  }

  type ServerState = {
    draft: int,
    phase: Phase,
    log: List[EditId],
    frozenText: List[EditId],
    deliveredText: List[EditId],
    sentBy: int,
    liveSeats: int -> int,
    editors: Set[int],
    seenKeys: Set[RequestKey],
  }

  type Oracle = {
    acked: Set[EditId],
    delivered: int -> List[EditId],
    frozenBy: int -> int,
    reviewedAtFreeze: int -> List[EditId],
    wasReviewedAtFreeze: int -> bool,
    rejoinMatched: bool,
    lastEvent: EventKind,
  }

  type State = {
    server: ServerState,
    clients: int -> ClientState,
    oracle: Oracle,
  }

  var s: State

  pure val initialClient: ClientState = {
    conn: Connected,
    seat: 1,
    knownDraft: 1,
    knownLog: [],
    knownPhase: Open,
    pending: NoPending,
    reviewed: false,
    authoredDraft: 0,
  }

  action init = s' = {
    server: {
      draft: 1,
      phase: Open,
      log: [],
      frozenText: [],
      deliveredText: [],
      sentBy: 0,
      liveSeats: Clients.mapBy(_ => 1),
      editors: Clients,
      seenKeys: Set(),
    },
    clients: Clients.mapBy(_ => initialClient),
    oracle: {
      acked: Set(),
      delivered: Drafts.mapBy(_ => []),
      frozenBy: Drafts.mapBy(_ => 0),
      reviewedAtFreeze: Drafts.mapBy(_ => []),
      wasReviewedAtFreeze: Drafts.mapBy(_ => false),
      rejoinMatched: true,
      lastEvent: EvNone,
    },
  }

  // Pure helpers for logs, pending edits and reconciliation.
  pure def LogItems(xs: List[EditId]): Set[EditId] =
    xs.indices().map(i => xs.nth(i))

  pure def LogContains(xs: List[EditId], e: EditId): bool =
    xs.indices().exists(i => xs.nth(i) == e)

  pure def LogUnique(xs: List[EditId]): bool =
    xs.indices().forall(i => xs.indices().forall(j =>
      xs.nth(i) == xs.nth(j) implies i == j))

  pure def IsPrefix(xs: List[EditId], ys: List[EditId]): bool =
    xs.length() <= ys.length() and xs.indices().forall(i => xs.nth(i) == ys.nth(i))

  pure def IsReplyLost(p: Pending): bool =
    match p {
      | PendingEdit(pe) => pe.replyLost
      | NoPending => false
    }

  pure def EditApplied(srv: ServerState, deliv: int -> List[EditId], e: EditId): bool =
    if (e.draft == srv.draft) LogContains(srv.log, e)
    else LogContains(deliv.get(e.draft), e)

  pure def ReconcilePending(
    srv: ServerState,
    deliv: int -> List[EditId],
    p: Pending,
    newSeat: int,
    isRejoin: bool,
  ): { pending: Pending, newlyAcked: Set[EditId], deduped: bool } =
    match p {
      | NoPending => { pending: NoPending, newlyAcked: Set(), deduped: false }
      | PendingEdit(pe) =>
        if (pe.edit.draft == srv.draft and srv.phase == Open) {
          if (LogContains(srv.log, pe.edit)) {
            if (isRejoin and Mutant == "DuplicateOnRejoin")
              { pending: PendingEdit({ edit: pe.edit, seat: newSeat, replyLost: false }),
                newlyAcked: Set(), deduped: false }
            else
              { pending: NoPending, newlyAcked: Set(pe.edit), deduped: true }
          } else {
            { pending: PendingEdit({ edit: pe.edit, seat: newSeat, replyLost: false }),
              newlyAcked: Set(), deduped: false }
          }
        } else {
          if (EditApplied(srv, deliv, pe.edit))
            { pending: NoPending, newlyAcked: Set(pe.edit), deduped: true }
          else
            { pending: NoPending, newlyAcked: Set(), deduped: false }
        }
    }

  pure def ReconciledView(cl: ClientState, srv: ServerState, newSeat: int, isRejoin: bool): ClientState =
    if ((isRejoin and Mutant == "StaleViewOnRejoin") or (not(isRejoin) and Mutant == "StaleViewOnReconnect"))
      { ...cl, conn: Connected, seat: newSeat, reviewed: false }
    else
      { ...cl, conn: Connected, seat: newSeat,
        knownDraft: srv.draft, knownLog: srv.log, knownPhase: srv.phase, reviewed: false }

  pure def NextLogOnFreshEdit(srv: ServerState, cl: ClientState, e: EditId, lost: bool): List[EditId] =
    if (Mutant == "OverwriteAcked") cl.knownLog.append(e)
    else if (Mutant == "DropLostReply" and lost) srv.log
    else srv.log.append(e)

  pure def NextLogOnRetry(srv: ServerState, e: EditId): List[EditId] =
    if (Mutant == "DuplicateOnRetry") srv.log.append(e)
    else srv.log

  pure def FreezeLog(srv: ServerState): List[EditId] =
    if (Mutant == "SendStaleText" and srv.log.length() > 0)
      srv.log.slice(0, srv.log.length() - 1)
    else srv.log

  // 1. Client types a local edit on its currently open draft.
  action TypeEdit(c: int): bool = {
    val cl = s.clients.get(c)
    val edit = { draft: cl.knownDraft, author: c }
    all {
      cl.conn == Connected,
      cl.knownPhase == Open,
      cl.pending == NoPending,
      cl.authoredDraft < cl.knownDraft,
      s' = {
        ...s,
        clients: s.clients.set(c, {
          ...cl,
          pending: PendingEdit({ edit: edit, seat: cl.seat, replyLost: false }),
          reviewed: false,
          authoredDraft: cl.knownDraft,
        }),
        oracle: { ...s.oracle, lastEvent: EvNone },
      },
    }
  }

  pure def canSubmitEdit(st: State, c: int, lost: bool): bool = {
    val cl = st.clients.get(c)
    val srv = st.server
    match cl.pending {
      | NoPending => false
      | PendingEdit(pe) => {
          val k = { draft: pe.edit.draft, client: c, seat: pe.seat }
          val isOpenMatch = pe.edit.draft == srv.draft and srv.phase == Open
          and {
            cl.conn == Connected,
            srv.liveSeats.get(c) == cl.seat,
            (not(isOpenMatch) or srv.seenKeys.contains(k)) implies not(lost),
          }
        }
    }
  }

  pure def applySubmitEdit(st: State, c: int, lost: bool): State = {
    val cl = st.clients.get(c)
    val srv = st.server
    match cl.pending {
      | NoPending => st
      | PendingEdit(pe) => {
          val k = { draft: pe.edit.draft, client: c, seat: pe.seat }
          val isOpenMatch = pe.edit.draft == srv.draft and srv.phase == Open
          val allowLateMutant = Mutant == "EditAfterFreeze" and pe.edit.draft == srv.draft and srv.phase == Frozen
          if (isOpenMatch) {
            if (srv.seenKeys.contains(k)) {
              // Retry of an already-applied edit after a lost reply.
              val nextLog = NextLogOnRetry(srv, pe.edit)
              {
                server: { ...srv, log: nextLog },
                clients: st.clients.set(c, {
                  ...cl,
                  knownDraft: srv.draft,
                  knownLog: nextLog,
                  knownPhase: srv.phase,
                  pending: NoPending,
                  reviewed: false,
                }),
                oracle: {
                  ...st.oracle,
                  acked: st.oracle.acked.union(Set(pe.edit)),
                  lastEvent: EvRetryAck,
                },
              }
            } else {
              // First time the server sees this request key.
              val nextLog = NextLogOnFreshEdit(srv, cl, pe.edit, lost)
              val nextSrv = { ...srv, log: nextLog, seenKeys: srv.seenKeys.union(Set(k)) }
              if (lost) {
                {
                  server: nextSrv,
                  clients: st.clients.set(c, {
                    ...cl,
                    pending: PendingEdit({ ...pe, replyLost: true }),
                  }),
                  oracle: { ...st.oracle, lastEvent: EvNone },
                }
              } else {
                {
                  server: nextSrv,
                  clients: st.clients.set(c, {
                    ...cl,
                    knownDraft: srv.draft,
                    knownLog: nextLog,
                    knownPhase: srv.phase,
                    pending: NoPending,
                    reviewed: false,
                  }),
                  oracle: {
                    ...st.oracle,
                    acked: st.oracle.acked.union(Set(pe.edit)),
                    lastEvent: EvNone,
                  },
                }
              }
            }
          } else if (allowLateMutant) {
            val nextLog = srv.log.append(pe.edit)
            {
              server: { ...srv, log: nextLog, seenKeys: srv.seenKeys.union(Set(k)) },
              clients: st.clients.set(c, {
                ...cl,
                knownDraft: srv.draft,
                knownLog: nextLog,
                knownPhase: srv.phase,
                pending: NoPending,
                reviewed: false,
              }),
              oracle: {
                ...st.oracle,
                acked: st.oracle.acked.union(Set(pe.edit)),
                lastEvent: EvNone,
              },
            }
          } else {
            // Late edit against a frozen, delivered, or replaced draft.
            val wasApplied = srv.seenKeys.contains(k) and EditApplied(srv, st.oracle.delivered, pe.edit)
            {
              ...st,
              clients: st.clients.set(c, {
                ...cl,
                knownDraft: srv.draft,
                knownLog: srv.log,
                knownPhase: srv.phase,
                pending: NoPending,
                reviewed: false,
              }),
              oracle: {
                ...st.oracle,
                acked: if (wasApplied) st.oracle.acked.union(Set(pe.edit)) else st.oracle.acked,
                lastEvent: EvNone,
              },
            }
          }
        }
    }
  }

  // 2. Client submits (or retries) its pending edit; the reply may be lost on the wire.
  action SubmitEdit(c: int, lost: bool): bool = all {
    canSubmitEdit(s, c, lost),
    s' = applySubmitEdit(s, c, lost),
  }

  // 3. Connected client catches up to the server's latest draft state.
  action Sync(c: int): bool = {
    val cl = s.clients.get(c)
    val srv = s.server
    val rec = ReconcilePending(srv, s.oracle.delivered, cl.pending, cl.seat, false)
    all {
      cl.conn == Connected,
      srv.liveSeats.get(c) == cl.seat,
      cl.knownDraft != srv.draft or cl.knownPhase != srv.phase
        or (cl.knownLog != srv.log and Mutant != "SyncIgnoresPeerEdits"),
      s' = {
        ...s,
        clients: s.clients.set(c, {
          ...cl,
          knownDraft: srv.draft,
          knownLog: srv.log,
          knownPhase: srv.phase,
          pending: rec.pending,
          reviewed: false,
        }),
        oracle: {
          ...s.oracle,
          acked: s.oracle.acked.union(rec.newlyAcked),
          lastEvent: EvNone,
        },
      },
    }
  }

  // 4. Client connection drops while its seat may still be live.
  action Disconnect(c: int): bool = {
    val cl = s.clients.get(c)
    all {
      cl.conn == Connected,
      s' = {
        ...s,
        clients: s.clients.set(c, { ...cl, conn: Disconnected, reviewed: false }),
        oracle: { ...s.oracle, lastEvent: EvNone },
      },
    }
  }

  // 5. Disconnected client reconnects before its seat expires and catches up.
  action Reconnect(c: int): bool = {
    val cl = s.clients.get(c)
    val srv = s.server
    val rec = ReconcilePending(srv, s.oracle.delivered, cl.pending, cl.seat, false)
    val nextCl = { ...ReconciledView(cl, srv, cl.seat, false), pending: rec.pending }
    val matched = nextCl.knownDraft == srv.draft and nextCl.knownLog == srv.log and nextCl.knownPhase == srv.phase
    all {
      cl.conn == Disconnected,
      srv.liveSeats.get(c) == cl.seat,
      s' = {
        ...s,
        clients: s.clients.set(c, nextCl),
        oracle: {
          ...s.oracle,
          acked: s.oracle.acked.union(rec.newlyAcked),
          rejoinMatched: s.oracle.rejoinMatched and matched,
          lastEvent: EvReconnect,
        },
      },
    }
  }

  // 6. Server expires a client's seat and prunes it from active editors.
  action ExpireSeat(c: int): bool = {
    val cl = s.clients.get(c)
    val srv = s.server
    val nextEditors = if (Mutant == "KeepExpiredEditor") srv.editors else srv.editors.exclude(Set(c))
    all {
      srv.liveSeats.get(c) > 0,
      cl.seat < MaxSeats,
      s' = {
        ...s,
        server: {
          ...srv,
          liveSeats: srv.liveSeats.set(c, 0),
          editors: nextEditors,
        },
        oracle: { ...s.oracle, lastEvent: EvNone },
      },
    }
  }

  // 7. Connected client learns its seat expired (not_member).
  action RejectExpiredSeat(c: int): bool = {
    val cl = s.clients.get(c)
    all {
      cl.conn == Connected,
      s.server.liveSeats.get(c) == 0,
      s' = {
        ...s,
        clients: s.clients.set(c, { ...cl, conn: Expired, reviewed: false }),
        oracle: { ...s.oracle, lastEvent: EvNone },
      },
    }
  }

  // 8. Client rejoins with a fresh seat after seat expiry and reconciles to server state.
  action Rejoin(c: int): bool = {
    val cl = s.clients.get(c)
    val srv = s.server
    val newSeat = cl.seat + 1
    val rec = ReconcilePending(srv, s.oracle.delivered, cl.pending, newSeat, true)
    val nextCl = { ...ReconciledView(cl, srv, newSeat, true), pending: rec.pending }
    val matched = nextCl.knownDraft == srv.draft and nextCl.knownLog == srv.log and nextCl.knownPhase == srv.phase
    val nextEditors = if (srv.phase == Open) srv.editors.union(Set(c)) else srv.editors
    all {
      cl.conn != Connected,
      srv.liveSeats.get(c) == 0,
      cl.seat < MaxSeats,
      s' = {
        server: {
          ...srv,
          liveSeats: srv.liveSeats.set(c, newSeat),
          editors: nextEditors,
        },
        clients: s.clients.set(c, nextCl),
        oracle: {
          ...s.oracle,
          acked: s.oracle.acked.union(rec.newlyAcked),
          rejoinMatched: s.oracle.rejoinMatched and matched,
          lastEvent: if (rec.deduped) EvRejoinDedup else EvRejoin,
        },
      },
    }
  }

  // 9. Client explicitly reviews its current synced non-empty draft before Send.
  action Review(c: int): bool = {
    val cl = s.clients.get(c)
    all {
      cl.conn == Connected,
      cl.knownPhase == Open,
      cl.knownLog.length() > 0,
      cl.pending == NoPending,
      not(cl.reviewed),
      s' = {
        ...s,
        clients: s.clients.set(c, { ...cl, reviewed: true }),
        oracle: { ...s.oracle, lastEvent: EvNone },
      },
    }
  }

  // 10. Client invokes Send with expectedVersion = knownLog.length(); reply may be lost.
  action Send(c: int, lost: bool): bool = {
    val cl = s.clients.get(c)
    val srv = s.server
    val canAttemptSend =
      if (Mutant == "SendWithoutReview") cl.knownLog.length() > 0
      else cl.reviewed
    val versionMatches = cl.knownLog.length() == srv.log.length()
    all {
      cl.conn == Connected,
      srv.liveSeats.get(c) == cl.seat,
      cl.knownDraft == srv.draft,
      cl.knownPhase == Open,
      cl.pending == NoPending,
      canAttemptSend,
      if (srv.phase != Open) {
        // Already frozen or delivered (e.g. peer sent first or retrying after lost Send reply).
        all {
          not(lost),
          s' = {
            ...s,
            clients: s.clients.set(c, {
              ...cl,
              knownLog: srv.log,
              knownPhase: srv.phase,
              reviewed: false,
            }),
            oracle: { ...s.oracle, lastEvent: EvNone },
          },
        }
      } else if (not(versionMatches) and Mutant != "SendUnreviewed") {
        // Server rejects Send because peer edits changed the draft since review.
        all {
          not(lost),
          s' = {
            ...s,
            clients: s.clients.set(c, {
              ...cl,
              knownLog: srv.log,
              knownPhase: srv.phase,
              reviewed: false,
            }),
            oracle: { ...s.oracle, lastEvent: EvStaleSend },
          },
        }
      } else {
        // Freeze the draft on the server.
        val frozen = FreezeLog(srv)
        val nextSrv = {
          ...srv,
          phase: Frozen,
          frozenText: frozen,
          sentBy: c,
          editors: Set(),
        }
        val nextCl =
          if (lost) cl
          else { ...cl, knownLog: frozen, knownPhase: Frozen, reviewed: false }
        all {
          srv.log.length() > 0,
          s' = {
            server: nextSrv,
            clients: s.clients.set(c, nextCl),
            oracle: {
              ...s.oracle,
              frozenBy: s.oracle.frozenBy.set(srv.draft, c),
              reviewedAtFreeze: s.oracle.reviewedAtFreeze.set(srv.draft, cl.knownLog),
              wasReviewedAtFreeze: s.oracle.wasReviewedAtFreeze.set(srv.draft, cl.reviewed and cl.pending == NoPending),
              lastEvent: EvNone,
            },
          },
        }
      },
    }
  }

  // 11. Server delivers the frozen draft text to the session.
  action Deliver: bool = {
    val srv = s.server
    all {
      srv.phase == Frozen,
      s' = {
        ...s,
        server: { ...srv, phase: Delivered, deliveredText: srv.frozenText },
        oracle: {
          ...s.oracle,
          delivered: s.oracle.delivered.set(srv.draft, srv.frozenText),
          lastEvent: EvNone,
        },
      },
    }
  }

  // 12. After delivery, a connected client opens the next draft.
  action OpenNextDraft(c: int): bool = {
    val cl = s.clients.get(c)
    val srv = s.server
    val nextDraft = srv.draft + 1
    val rec = ReconcilePending(srv, s.oracle.delivered, cl.pending, cl.seat, false)
    all {
      srv.phase == Delivered,
      srv.draft < MaxDrafts,
      cl.conn == Connected,
      srv.liveSeats.get(c) == cl.seat,
      s' = {
        server: {
          ...srv,
          draft: nextDraft,
          phase: Open,
          log: [],
          frozenText: [],
          deliveredText: [],
          sentBy: 0,
          editors: Set(c),
        },
        clients: s.clients.set(c, {
          ...cl,
          knownDraft: nextDraft,
          knownLog: [],
          knownPhase: Open,
          pending: rec.pending,
          reviewed: false,
        }),
        oracle: {
          ...s.oracle,
          acked: s.oracle.acked.union(rec.newlyAcked),
          lastEvent: EvNone,
        },
      },
    }
  }

  action step = any {
    {
      nondet c = Clients.oneOf()
      nondet lost = Set(true, false).oneOf()
      any {
        TypeEdit(c),
        SubmitEdit(c, lost),
        Sync(c),
        Disconnect(c),
        Reconnect(c),
        ExpireSeat(c),
        RejectExpiredSeat(c),
        Rejoin(c),
        Review(c),
        Send(c, lost),
        OpenNextDraft(c),
      }
    },
    Deliver,
  }

  // Type and bounds invariant.
  pure def validEdit(e: EditId): bool =
    e.draft.in(Drafts) and e.author.in(Clients)

  pure def validLog(xs: List[EditId]): bool =
    xs.length() <= Clients.size() + 2 and xs.indices().forall(i => validEdit(xs.nth(i)))

  pure def validPending(p: Pending): bool =
    match p {
      | NoPending => true
      | PendingEdit(pe) => validEdit(pe.edit) and pe.seat.in(SeatGens)
    }

  pure def validClient(cl: ClientState): bool = and {
    cl.conn.in(Set(Connected, Disconnected, Expired)),
    cl.seat.in(SeatGens),
    cl.knownDraft.in(Drafts),
    validLog(cl.knownLog),
    cl.knownPhase.in(Set(Open, Frozen, Delivered)),
    validPending(cl.pending),
    cl.authoredDraft.in(0.to(MaxDrafts)),
  }

  val TypeOK = {
    val srv = s.server
    val o = s.oracle
    and {
      srv.draft.in(Drafts),
      srv.phase.in(Set(Open, Frozen, Delivered)),
      validLog(srv.log),
      validLog(srv.frozenText),
      validLog(srv.deliveredText),
      srv.sentBy.in(Clients.union(Set(0))),
      srv.liveSeats.keys() == Clients,
      Clients.forall(c => srv.liveSeats.get(c).in(0.to(MaxSeats))),
      srv.editors.subseteq(Clients),
      srv.seenKeys.forall(k => k.draft.in(Drafts) and k.client.in(Clients) and k.seat.in(SeatGens)),
      s.clients.keys() == Clients,
      Clients.forall(c => validClient(s.clients.get(c))),
      o.acked.forall(validEdit),
      o.delivered.keys() == Drafts,
      Drafts.forall(d => validLog(o.delivered.get(d))),
      o.frozenBy.keys() == Drafts,
      Drafts.forall(d => o.frozenBy.get(d).in(Clients.union(Set(0)))),
      o.reviewedAtFreeze.keys() == Drafts,
      Drafts.forall(d => validLog(o.reviewedAtFreeze.get(d))),
      o.wasReviewedAtFreeze.keys() == Drafts,
    }
  }

  // An acknowledged edit is never lost from the draft (or from frozen/delivered text).
  val AckedEditNeverLost = {
    val srv = s.server
    val o = s.oracle
    and {
      o.acked.forall(e =>
        if (e.draft == srv.draft) and {
          LogContains(srv.log, e),
          srv.phase != Open implies LogContains(srv.frozenText, e),
          srv.phase == Delivered implies LogContains(srv.deliveredText, e),
        } else {
          LogContains(o.delivered.get(e.draft), e)
        }
      ),
    }
  }

  // No edit is ever duplicated in the server draft or delivered text (across retries or rejoins).
  val NoDuplicateEdits = and {
    LogUnique(s.server.log),
    LogUnique(s.server.frozenText),
    LogUnique(s.server.deliveredText),
    Drafts.forall(d => LogUnique(s.oracle.delivered.get(d))),
  }

  // A rejoined or reconnected client reconciles to the server state without duplicating edits.
  val RejoinReconciles = {
    val srv = s.server
    and {
      s.oracle.rejoinMatched,
      NoDuplicateEdits,
      srv.editors.forall(c => srv.liveSeats.get(c) > 0),
      Clients.forall(c => {
        val cl = s.clients.get(c)
        (cl.conn == Connected and srv.liveSeats.get(c) == cl.seat) implies and {
          cl.knownDraft <= srv.draft,
          cl.knownDraft == srv.draft implies IsPrefix(cl.knownLog, srv.log),
        }
      }),
    }
  }

  // Send freezes and delivers exactly the text that the sender reviewed.
  val SendFreezesReviewedText = {
    val srv = s.server
    val o = s.oracle
    and {
      srv.phase != Open implies and {
        srv.frozenText.length() > 0,
        srv.frozenText == srv.log,
        srv.sentBy.in(Clients),
        o.wasReviewedAtFreeze.get(srv.draft),
        srv.frozenText == o.reviewedAtFreeze.get(srv.draft),
      },
      srv.phase == Delivered implies srv.deliveredText == srv.frozenText,
      Drafts.forall(d => o.delivered.get(d) != [] implies and {
        o.frozenBy.get(d).in(Clients),
        o.wasReviewedAtFreeze.get(d),
        o.delivered.get(d) == o.reviewedAtFreeze.get(d),
      }),
    }
  }

  // A client with a live seat shows the server's draft once it has no pending edit
  // and its draft, log and phase match the server's.
  def Live(c: int): bool =
    s.clients.get(c).conn == Connected and s.server.liveSeats.get(c) == s.clients.get(c).seat
  def ShowsServerDraft(c: int): bool = {
    val cl = s.clients.get(c)
    val srv = s.server
    cl.pending == NoPending and cl.knownDraft == srv.draft and cl.knownLog == srv.log and cl.knownPhase == srv.phase
  }
  val Converged = Clients.forall(c => Live(c) implies ShowsServerDraft(c))

  // Fairness, as weak as DraftConverges needs:
  // - Sync is weakly fair: a connected client that stays behind the server
  //   eventually catches up (catchUp or snapshot).
  // - SubmitEdit with a reply that arrives is strongly fair: a client keeps resending
  //   its pending edit while connected, and some send eventually gets an answer.
  //   Weak fairness is not enough, because a connection that keeps dropping is
  //   never continuously able to send (DraftConvergesWeakSubmit fails).
  // Nothing else needs fairness: disconnects, seat expiry, review and Send are
  // the users' and network's choices, and the property holds whatever they do.
  temporal SyncFair = Clients.forall(c => Sync(c).weakFair(Set(s)))
  temporal SubmitFair = Clients.forall(c => SubmitEdit(c, false).strongFair(Set(s)))

  // Once edits stop, every connected client ends up showing the server's draft.
  // Edits stop in every behaviour: TypeEdit allows one edit per client per draft
  // (authoredDraft) and there are at most MaxDrafts drafts.
  temporal DraftConverges = (SyncFair and SubmitFair) implies eventually(always(Converged))
  // Controls that must fail, so DraftConverges does not hold vacuously.
  temporal DraftConvergesWithoutSync = SubmitFair implies eventually(always(Converged))
  temporal DraftConvergesWeakSubmit =
    (SyncFair and Clients.forall(c => SubmitEdit(c, false).weakFair(Set(s)))) implies eventually(always(Converged))
}

module SummaryDraft {
  import SummaryDraftModel(MaxDrafts = 2, MaxSeats = 2, Mutant = "none").*

  observation lostReplyObserved = Clients.exists(c => IsReplyLost(s.clients.get(c).pending))
  observation retriedAckObserved = s.oracle.lastEvent == EvRetryAck
  observation disconnectedObserved = Clients.exists(c => s.clients.get(c).conn == Disconnected)
  observation reconnectedObserved = s.oracle.lastEvent == EvReconnect
  observation seatExpiredObserved = Clients.exists(c => s.server.liveSeats.get(c) == 0)
  observation rejoinedObserved = s.oracle.lastEvent == EvRejoin
  observation rejoinedDedupObserved = s.oracle.lastEvent == EvRejoinDedup
  observation staleSendRefusedObserved = s.oracle.lastEvent == EvStaleSend
  observation lostSendReplyObserved = s.server.phase == Frozen and s.clients.get(s.server.sentBy).knownPhase == Open
  observation frozenObserved = s.server.phase == Frozen
  observation deliveredObserved = s.server.phase == Delivered
  observation secondDraftObserved = s.server.draft == 2

  // Scenario 1: lost edit reply followed by client retry converges without duplicating.
  run lostReplyRetryTest = init
    .then(TypeEdit(1))
    .then(SubmitEdit(1, true))
    .expect(lostReplyObserved and s.server.log == [{ draft: 1, author: 1 }])
    .then(SubmitEdit(1, false))
    .expect(retriedAckObserved and s.server.log == [{ draft: 1, author: 1 }] and s.oracle.acked == Set({ draft: 1, author: 1 }))

  // Scenario 2: lost edit reply, seat expiry, then rejoin reconciles without duplicating.
  run lostReplyRejoinTest = init
    .then(TypeEdit(1))
    .then(SubmitEdit(1, true))
    .then(ExpireSeat(1))
    .then(RejectExpiredSeat(1))
    .then(Rejoin(1))
    .expect(rejoinedDedupObserved and s.clients.get(1).seat == 2 and s.clients.get(1).pending == NoPending
      and s.clients.get(1).knownLog == [{ draft: 1, author: 1 }] and s.server.log == [{ draft: 1, author: 1 }])

  // Scenario 3: Send refuses unreviewed peer edits, then freezes and delivers exact reviewed text.
  run sendReviewedTextTest = init
    .then(TypeEdit(1)).then(SubmitEdit(1, false))
    .then(Review(1))
    .then(TypeEdit(2)).then(SubmitEdit(2, false))
    .then(Send(1, false))
    .expect(staleSendRefusedObserved and s.server.phase == Open and not(s.clients.get(1).reviewed))
    .then(Review(1))
    .then(Send(1, true))
    .expect(lostSendReplyObserved and s.server.phase == Frozen)
    .then(Deliver)
    .expect(deliveredObserved and s.server.deliveredText == [{ draft: 1, author: 1 }, { draft: 1, author: 2 }])
    .then(OpenNextDraft(2))
    .expect(secondDraftObserved and s.server.phase == Open and s.server.log == [])
}

// One draft keeps the DraftConverges check, its controls and its mutant small for TLC.
module SummaryDraftLiveness {
  import SummaryDraftModel(MaxDrafts = 1, MaxSeats = 2, Mutant = "none").*
}
