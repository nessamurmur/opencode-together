// -*- mode: Bluespec; -*-
// Three restricted lifetime models reproducing queued expiry, reload and cross-project bugs.
module LifetimeCurrentQueue {
  import LifetimeModel(Changes = 2, Mutant = "none") as room from "./Lifetime"
  var cached: room::CursorValue
  action init = all { room::Start(Set("A")), cached' = room::Cursor(1, 5) }

  // QueueSpec authenticates at dequeue, before the empty-roster snapshot path.
  action OldDequeue = all {
    room::s.phase == "queued", room::s.saving == 0,
    if (room::s.seats.contains("A")) room::Dequeue
    else room::s' = { ...room::Emit(room::s, room::s.method, "not_member", room::s.life), phase: "done" },
  }
  action QueueNext = any {
    room::DelaySave,
    all { room::s.saving != 0, room::Request("catchUp") },
    room::Authenticate,
    all { room::s.phase == "queued", room::s.saving != 0, room::Heartbeat },
    all { room::s.saving != 0, room::s.fresh.contains("A"), room::Expire },
    all { room::s.saving != 0, room::s' = room::ReleaseSave(room::s) },
    OldDequeue, room::ReadRoster, room::EmitReply, room::s' = room::s,
  }
  action step = all { QueueNext, cached' = cached }
  val I4RosterStatus = room::I4RosterStatus
}

module LifetimeCurrentJoin {
  import LifetimeModel(Changes = 2, Mutant = "none") as room from "./Lifetime"
  var cached: room::CursorValue
  action init = all { room::Start(Set("A", "B")), cached' = room::Cursor(1, 5) }

  // JoinSpec stamps presence with the old cursor, then loads the rebuilt draft.
  action OldReload = all {
    room::s.joining.stage == "idle", room::Reload,
    cached' = room::Cursor(room::s.life, room::s.order),
  }
  action OldPresence = {
    val st = room::s
    val at = room::Cursor(cached.lifetime, cached.order + 1)
    all {
      st.pending, cached' = cached,
      room::s' = { ...st, pending: false, order: at.order, issued: st.issued + 1,
        output: { kind: "presence", at: at, status: "event", source: cached.lifetime,
          members: st.seats, version: st.version, ops: [] },
        joining: { stage: "reply", expected: st.life, sent: at.lifetime } },
    }
  }
  action LoadCached = all {
    room::s.joining.stage == "reply", cached.lifetime != room::s.life,
    cached' = room::Cursor(room::s.life, 0),
    room::s' = { ...room::s, order: 0, output: room::NoOutput },
  }
  action step = any {
    OldReload, all { room::Join, cached' = cached }, OldPresence, LoadCached,
    all { cached.lifetime == room::s.life, room::JoinReply, cached' = cached },
    all { room::s' = room::s, cached' = cached },
  }
  val I3OneLifetime = room::I3OneLifetime
}

module LifetimeCurrentCopy {
  import LifetimeModel(Changes = 1, Mutant = "RecognizesDocument") as room from "./Lifetime"
  var cached: room::CursorValue
  action init = all { room::Start(Set("A", "B")), cached' = room::Cursor(1, 5) }

  // CopySpec filters AdvanceModel by its successor. Only DelaySave can start
  // an idle save, LoadCopy advances the implementation and Join admits C.
  action CopyNext = any {
    room::DelaySave,
    all { room::s.saving != 0, room::s.cache == "live", room::Uncache },
    all { room::s.cache == "uncached", room::s.implementation == 1, room::LoadCopy },
    all { room::s.implementation == 2, not(room::s.pending), room::Join },
    all { room::s.cache == "uncached", room::s.pending, room::Restore },
    all { room::s.cache == "restored", room::Publish },
    room::s' = room::s,
  }
  action step = all { CopyNext, cached' = cached }
  val I5StableOwner = room::I5StableOwner
}
