// -*- mode: Bluespec; -*-
// Each config replaces one operator with its counterpart in tla/EditLogMutant.tla.

module EditLogMutantClearHistory {
  import EditLogModel(MaxEdits = 4, MaxOps = 6, Capacity = 3,
    Mutant = "ClearHistoryOnRestart").* from "./EditLog"
}

module EditLogMutantCorruptFloor {
  import EditLogModel(MaxEdits = 4, MaxOps = 6, Capacity = 3,
    Mutant = "CorruptFloorOrder").* from "./EditLog"
}

module EditLogMutantDropLostAck {
  import EditLogModel(MaxEdits = 4, MaxOps = 6, Capacity = 3,
    Mutant = "DropOnLostAck").* from "./EditLog"
}

module EditLogMutantDuplicateDelta {
  import EditLogModel(MaxEdits = 4, MaxOps = 6, Capacity = 3,
    Mutant = "AdmitAgain").* from "./EditLog"
}

module EditLogMutantPresenceOrder {
  import EditLogModel(MaxEdits = 4, MaxOps = 6, Capacity = 3,
    Mutant = "CountPresenceAsEdit").* from "./EditLog"
}

module EditLogMutantPresenceVersion {
  import EditLogModel(MaxEdits = 4, MaxOps = 6, Capacity = 3,
    Mutant = "BumpVersionOnPresence").* from "./EditLog"
}

module EditLogMutantRegressHead {
  import EditLogModel(MaxEdits = 4, MaxOps = 6, Capacity = 3,
    Mutant = "RegressHead").* from "./EditLog"
}
