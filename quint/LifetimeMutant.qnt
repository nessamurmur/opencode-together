// -*- mode: Bluespec; -*-
// Each instance injects one lifetime bug into LifetimeModel.
module LifetimeMutantStamp {
  import LifetimeModel(Changes = 3, Mutant = "PreviousOrder").* from "./Lifetime"
}

module LifetimeMutantOrder {
  import LifetimeModel(Changes = 3, Mutant = "KeepOrder").* from "./Lifetime"
}

module LifetimeMutantHistory {
  import LifetimeModel(Changes = 3, Mutant = "KeepHistory").* from "./Lifetime"
}

module LifetimeMutantStatus {
  import LifetimeModel(Changes = 3, Mutant = "RequireSeat").* from "./Lifetime"
}

module LifetimeMutantCopy {
  import LifetimeModel(Changes = 1, Mutant = "OwnerIsImplementation").* from "./Lifetime"
}
