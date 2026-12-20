// -*- mode: Bluespec; -*-
// Each instance injects one queue-anchor bug into LifetimeQueueModel.
module LifetimeQueueMutantForget {
  import LifetimeQueueModel(Steps = 9, Mutant = "NeverRecords").* from "./LifetimeQueue"
}

module LifetimeQueueMutantStale {
  import LifetimeQueueModel(Steps = 9, Mutant = "NeverClears").* from "./LifetimeQueue"
}
