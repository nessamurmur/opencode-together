// -*- mode: Bluespec; -*-
// Each config selects one replacement from tla/SummaryMutant.tla.
module SummaryMutantSend {
  import SummaryModel(Mutant = "Resend").* from "./Summary"
}

module SummaryMutantText {
  import SummaryModel(Mutant = "StaleText").* from "./Summary"
}

module SummaryMutantSender {
  import SummaryModel(Mutant = "OnlySender").* from "./Summary"
}

module SummaryMutantLate {
  import SummaryModel(Mutant = "Ignore").* from "./Summary"
}

module SummaryMutantOpen {
  import SummaryModel(Mutant = "AlwaysOpen").* from "./Summary"
}
