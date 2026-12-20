// -*- mode: Bluespec; -*-
// Trace generation for replaying LifetimeOwner through the room server. Every
// trace of replayStep is a trace of LifetimeOwner. The guards leave out two
// interleavings where the code and the model disagree. The formal-verify-room
// skill describes both, and replaying with step instead shows them.
module LifetimeOwnerReplay {
  import LifetimeOwnerModel(Steps = 8, Mutant = "none", Constraint = "none").* from "./LifetimeOwner"

  action replayStep = any {
    Join, Leave, Expire, Announce, Cleanup, AdmitEdit, ReleaseSave, CatchUp, Snapshot,
    {
      nondet c = Copies.oneOf()
      any {
        // The code keeps the owner while unswept seats remain, so home announces.
        all { c == home or s.owner != "none", Sweep(c) },
        // The code drops a stopped copy's queued announcement or cleanup.
        all { s.job != c, s.clean != c, Stop(c) },
        Setup(c),
      }
    },
    s' = s,
  }
}
