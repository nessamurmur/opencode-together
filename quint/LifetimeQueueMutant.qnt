// -*- mode: Bluespec; -*-
// Each instance selects one replacement from tla/LifetimeQueueMutant.tla.
module LifetimeQueueMutantForget {
  import LifetimeQueueModel(Steps = 9, Mutant = "NeverRecords").* from "./LifetimeQueue"
}

module LifetimeQueueMutantStale {
  import LifetimeQueueModel(Steps = 9, Mutant = "NeverClears").* from "./LifetimeQueue"
}
