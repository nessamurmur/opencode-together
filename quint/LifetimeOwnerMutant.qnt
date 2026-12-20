// -*- mode: Bluespec; -*-
module LifetimeOwnerMutantDeleted {
  import LifetimeOwnerModel(Steps = 8, Mutant = "PositionAnnounces",
    Constraint = "none").* from "./LifetimeOwner"
}

module LifetimeOwnerMutantForgetOwner {
  import LifetimeOwnerModel(Steps = 8, Mutant = "MutantForgetOwner",
    Constraint = "none").* from "./LifetimeOwner"
}

module LifetimeOwnerMutantSilent {
  import LifetimeOwnerModel(Steps = 8, Mutant = "Silent",
    Constraint = "none").* from "./LifetimeOwner"
}

module LifetimeOwnerMutantStop {
  import LifetimeOwnerModel(Steps = 8, Mutant = "AnyStop",
    Constraint = "none").* from "./LifetimeOwner"
}

module LifetimeOwnerMutantSweep {
  import LifetimeOwnerModel(Steps = 8, Mutant = "SweeperAnnounces",
    Constraint = "none").* from "./LifetimeOwner"
}
