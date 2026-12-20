// -*- mode: Bluespec; -*-
// Each instance injects one OT or acknowledgement bug into JupiterModel.

// Clients put their own insertion before a peer insertion at the same position.
module JupiterMutantFlipTie {
  import JupiterModel(Edits = Map(1 -> 2, 2 -> 1), Mutant = "FlipTie").* from "./Jupiter"
}

// A peer deletion no longer shifts the positions after it.
module JupiterMutantWrongShift {
  import JupiterModel(Edits = Map(1 -> 2, 2 -> 1), Mutant = "WrongShift").* from "./Jupiter"
}

// The server applies a stale request without transforming it over the edits its client had not seen.
module JupiterMutantSkipServerTransform {
  import JupiterModel(Edits = Map(1 -> 2, 2 -> 1), Mutant = "SkipServerTransform").* from "./Jupiter"
}

// The client keeps its acknowledged batch pending and sends it again.
module JupiterMutantKeepAcked {
  import JupiterModel(Edits = Map(1 -> 2, 2 -> 1), Mutant = "KeepAcked").* from "./Jupiter"
}

// The client reads a condition record as success and drops the refused batch.
module JupiterMutantDropOnCondition {
  import JupiterModel(Edits = Map(1 -> 2, 2 -> 1), Mutant = "DropOnCondition").* from "./Jupiter"
}

// The acknowledgement evicts the newest local batch instead of the one the request covered.
module JupiterMutantEvictLast {
  import JupiterModel(Edits = Map(1 -> 2, 2 -> 1), Mutant = "EvictLast").* from "./Jupiter"
}

// The client sends a second request before the first one is answered.
module JupiterMutantSendTwice {
  import JupiterModel(Edits = Map(1 -> 2, 2 -> 1), Mutant = "SendTwice").* from "./Jupiter"
}

// The client sends every request with the same sequence number.
module JupiterMutantReuseSeq {
  import JupiterModel(Edits = Map(1 -> 2, 2 -> 1), Mutant = "ReuseSeq").* from "./Jupiter"
}
