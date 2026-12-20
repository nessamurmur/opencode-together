// -*- mode: Bluespec; -*-
// Each instance injects one protocol bug into RoomModel to verify its invariant catches it.
module RoomMutant {
  import RoomModel(Rooms = Set("r1", "r2"), Cap = 3, MaxJoins = 2, MaxSaid = 1,
    StopRaces = true, ShowChat = false, Mutant = "RosterWithoutExpiry").* from "./Room"
}

module RoomMutantGiveBack {
  import RoomModel(Rooms = Set("r1", "r2"), Cap = 3, MaxJoins = 2, MaxSaid = 1,
    StopRaces = true, ShowChat = false, Mutant = "KeepWonSeat").* from "./Room"
}

module RoomMutantRepeats {
  import RoomModel(Rooms = Set("r1"), Cap = 2, MaxJoins = 1, MaxSaid = 3,
    StopRaces = false, ShowChat = true, Mutant = "MergeKeepingRepeats").* from "./Room"
}

module RoomMutantOrder {
  import RoomModel(Rooms = Set("r1"), Cap = 2, MaxJoins = 1, MaxSaid = 3,
    StopRaces = false, ShowChat = true, Mutant = "MergeInArrivalOrder").* from "./Room"
}
