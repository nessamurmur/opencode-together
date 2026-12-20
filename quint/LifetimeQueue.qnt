// -*- mode: Bluespec; -*-
// Lifetime queue anchor model: the seat map and the queue tail can each hold
// the cursor of an empty room. A zero cursor means that anchor holds none.
module LifetimeQueueModel {
  const Steps: int
  const Mutant: str
  pure val ClearsTail = Mutant != "NeverClears"
  pure val RecordsMap = Mutant != "NeverRecords"

  type State = {
    live: bool, mapOn: bool, q: int, mapCur: int, tailCur: int, lives: int,
    seenE: int, past: Set[int], carried: bool, dropped: int, kept: bool, steps: int,
  }
  var s: State

  action init = s' = {
    live: true, mapOn: true, q: 0, mapCur: 0, tailCur: 0, lives: 0,
    seenE: 0, past: Set(), carried: true, dropped: 0, kept: false, steps: 0,
  }

  type Stamp = { l: int, lives: int, mapCur: int, tailCur: int, carried: bool }

  // Prefer the map cursor, then the tail cursor, then a fresh lifetime.
  pure def EmptyStamp(st: State, on: bool, mc: int, pending: int, tc: int): Stamp = {
    val found = if (on and mc != 0) mc else if (pending > 0) tc else 0
    val l = if (found != 0) found else st.lives + 1
    {
      l: l,
      lives: if (found != 0) st.lives else st.lives + 1,
      mapCur: if (on and RecordsMap) l else if (on) mc else 0,
      tailCur: if (pending > 0) l else tc,
      carried: st.seenE == 0 or l == st.seenE or not(on or pending > 0),
    }
  }

  // The last leave deletes the map immediately. Expiry waits for a sweep.
  action Leave = {
    val stamp = EmptyStamp(s, false, 0, s.q + 1, s.tailCur)
    all {
      s.steps < Steps, s.live, s.q < 2,
      s' = { ...s, steps: s.steps + 1, q: s.q + 1, live: false, mapOn: false,
        lives: stamp.lives, mapCur: stamp.mapCur, tailCur: stamp.tailCur,
        carried: stamp.carried, seenE: if (s.seenE == 0) stamp.l else s.seenE,
      },
    }
  }

  action Expire = all {
    s.steps < Steps, s.live,
    s' = { ...s, steps: s.steps + 1, live: false },
  }

  action Sweep = {
    val stamp = EmptyStamp(s, false, 0, s.q + 1, s.tailCur)
    val kept = s.tailCur != 0
    all {
      s.steps < Steps, not(s.live), s.mapOn, s.q < 2,
      s' = { ...s, steps: s.steps + 1, q: s.q + 1, live: false, mapOn: false,
        lives: stamp.lives, mapCur: stamp.mapCur, tailCur: stamp.tailCur,
        dropped: s.mapCur, kept: kept, seenE: stamp.l,
        past: if (s.seenE == 0 or s.seenE == stamp.l) s.past else s.past.union(Set(s.seenE)),
        carried: s.carried and (kept or s.mapCur == 0 or stamp.l != s.mapCur),
      },
    }
  }

  action Join = all {
    s.steps < Steps, not(s.live), s.q < 2,
    s' = { ...s, steps: s.steps + 1, q: s.q + 1, live: true, mapOn: true, mapCur: 0,
      tailCur: if (s.q == 0 or ClearsTail) 0 else s.tailCur,
      seenE: 0, past: if (s.seenE == 0) s.past else s.past.union(Set(s.seenE)),
    },
  }

  action Enqueue = all {
    s.steps < Steps, s.q < 2,
    s' = { ...s, steps: s.steps + 1, q: s.q + 1 },
  }

  // Drain costs no step. Only the final job removes the tail anchor.
  action Drain = all {
    s.q > 0,
    s' = if (s.live) {
      { ...s, q: s.q - 1, tailCur: if (s.q == 1 or ClearsTail) 0 else s.tailCur }
    } else {
      val stamp = EmptyStamp(s, s.mapOn, s.mapCur, s.q, s.tailCur)
      val gone = s.q == 1 and not(s.mapOn)
      { ...s, q: s.q - 1, lives: stamp.lives, mapCur: stamp.mapCur, carried: stamp.carried,
        tailCur: if (s.q == 1) 0 else stamp.tailCur,
        seenE: if (gone) 0 else if (s.seenE == 0) stamp.l else s.seenE,
        past: if (gone and s.seenE != 0) s.past.union(Set(s.seenE)) else s.past,
      }
    },
  }

  action step = any { Leave, Expire, Sweep, Join, Enqueue, Drain, s' = s }

  val I7EmptyAnchored = s.carried and (s.dropped == 0 or s.kept or s.tailCur != s.dropped)
  val I8NoReuse = s.seenE == 0 or not(s.past.contains(s.seenE))
}

module LifetimeQueue {
  import LifetimeQueueModel(Steps = 9, Mutant = "none").*

  observation expired = not(s.live) and s.mapOn
  observation fullQueue = s.q == 2
  observation mapAlone = s.mapCur != 0 and s.q == 0
  observation tailAlone = s.tailCur != 0 and not(s.mapOn)
  observation sweptAfterDrain = s.dropped != 0 and not(s.kept)
  observation rejoined = s.live and s.past != Set()

  run drainedSweepTest = init.then(Expire).then(Enqueue).then(Drain)
    .expect(mapAlone and s.mapCur == 1).then(Sweep)
    .expect(sweptAfterDrain and s.tailCur == 2)
  run rejoinTest = init.then(Leave).expect(tailAlone).then(Join)
    .expect(rejoined and s.tailCur == 0).then(Expire).then(Drain)
    .expect(s.seenE == 2 and I8NoReuse)
}
