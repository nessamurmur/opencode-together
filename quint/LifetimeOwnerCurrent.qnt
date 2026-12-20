// -*- mode: Bluespec; -*-
module LifetimeOwnerCurrentBroadcast {
  import LifetimeOwnerModel(Steps = 8, Mutant = "SweeperAnnounces",
    Constraint = "HomeStays").* from "./LifetimeOwner"
}

module LifetimeOwnerCurrentHistory {
  import LifetimeOwnerModel(Steps = 8, Mutant = "SweeperAnnounces",
    Constraint = "OtherStays").* from "./LifetimeOwner"
}
