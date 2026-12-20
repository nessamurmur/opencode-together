// -*- mode: Bluespec; -*-
// Each instance selects one operator replacement from tla/RetryEvidenceMutant.tla.
module RetryEvidenceMutantDecideTwice {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4,
    Mutant = "SkipCeilingCheck").* from "./RetryEvidence"
}

module RetryEvidenceMutantWrongIdentity {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4,
    Mutant = "FlipStoredKey").* from "./RetryEvidence"
}

module RetryEvidenceMutantAliasSeat {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4,
    Mutant = "MatchWithoutSeat").* from "./RetryEvidence"
}

module RetryEvidenceMutantFailedSaveRefusal {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4,
    Mutant = "LeakCeilingOnFail").* from "./RetryEvidence"
}

module RetryEvidenceMutantHorizonRefusal {
  import RetryEvidenceModel(RecordCap = 1, ReplyCap = 2, MaxSeq = 3, MaxSteps = 4,
    Mutant = "EagerHorizon").* from "./RetryEvidence"
}

module RetryEvidenceMutantStaleAtHorizon {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4,
    Mutant = "StaleAtHorizon").* from "./RetryEvidence"
}

module RetryEvidenceMutantDraftSentFirst {
  import RetryEvidenceModel(RecordCap = 1, ReplyCap = 2, MaxSeq = 3, MaxSteps = 4,
    Mutant = "DraftSentFirst").* from "./RetryEvidence"
}

module RetryEvidenceMutantFalseNegativeSuffix {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4,
    Mutant = "IgnoreSuffix").* from "./RetryEvidence"
}

module RetryEvidenceMutantFalseNegativeReply {
  import RetryEvidenceModel(RecordCap = 1, ReplyCap = 2, MaxSeq = 3, MaxSteps = 4,
    Mutant = "IgnoreReplies").* from "./RetryEvidence"
}

module RetryEvidenceMutantAdmitAfterFence {
  import RetryEvidenceModel(RecordCap = 1, ReplyCap = 2, MaxSeq = 3, MaxSteps = 4,
    Mutant = "NoCeilingOnFence").* from "./RetryEvidence"
}

module RetryEvidenceMutantFenceOverSuccess {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4,
    Mutant = "FenceIgnoresCeiling").* from "./RetryEvidence"
}

module RetryEvidenceMutantReloadDropsCeiling {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4,
    Mutant = "DropLostAckReload").* from "./RetryEvidence"
}

module RetryEvidenceMutantIgnoreFingerprint {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4,
    Mutant = "AlwaysSame").* from "./RetryEvidence"
}

module RetryEvidenceMutantReplyUnknown {
  import RetryEvidenceModel(RecordCap = 1, ReplyCap = 2, MaxSeq = 3, MaxSteps = 4,
    Mutant = "ReplyAsUnknown").* from "./RetryEvidence"
}

module RetryEvidenceMutantShortSuffix {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4,
    Mutant = "JustOne").* from "./RetryEvidence"
}

module RetryEvidenceMutantZeroHorizon {
  import RetryEvidenceModel(RecordCap = 1, ReplyCap = 2, MaxSeq = 3, MaxSteps = 4,
    Mutant = "HoldZero").* from "./RetryEvidence"
}

module RetryEvidenceMutantDropLostReply {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4,
    Mutant = "ForgetDecision").* from "./RetryEvidence"
}

module RetryEvidenceMutantWrongResolve {
  import RetryEvidenceModel(RecordCap = 2, ReplyCap = 1, MaxSeq = 3, MaxSteps = 4,
    Mutant = "MissProof").* from "./RetryEvidence"
}
