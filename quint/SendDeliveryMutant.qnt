// -*- mode: Bluespec; -*-
// Each instance injects one Send-delivery bug into SendDeliveryModel.

module SendDeliveryMutantAbsentReview {
  // CanReview <- ReviewWhileAbsent
  import SendDeliveryModel(Mutant = "AbsentReview").* from "./SendDelivery"
}

module SendDeliveryMutantBlockRoom {
  // ScheduleRoom <- WaitForPrompt
  import SendDeliveryModel(Mutant = "BlockRoom").* from "./SendDelivery"
}

module SendDeliveryMutantChangeVersion {
  // CanEdit <- CanEditFrozen, EditFreeze <- MutateFreezeVersion
  import SendDeliveryModel(Mutant = "ChangeVersion").* from "./SendDelivery"
}

module SendDeliveryMutantDeliverOnReconcile {
  // ReconcileKind <- DeliverOnReconcile
  import SendDeliveryModel(Mutant = "DeliverOnReconcile").* from "./SendDelivery"
}

module SendDeliveryMutantDropRetainedText {
  // ReconcileRetainedText <- DropRetainedText
  import SendDeliveryModel(Mutant = "DropRetainedText").* from "./SendDelivery"
}

module SendDeliveryMutantDuplicateClose {
  // CheckCloseOnRetry <- SkipCloseCheckOnRetry
  import SendDeliveryModel(Mutant = "DuplicateClose").* from "./SendDelivery"
}

module SendDeliveryMutantEarlySentBy {
  // CanPublishSentBy <- PublishBeforeClose
  import SendDeliveryModel(Mutant = "EarlySentBy").* from "./SendDelivery"
}

module SendDeliveryMutantEraseAcceptOnRevert {
  // AcceptedAfterCancel <- EraseAcceptOnRevert
  import SendDeliveryModel(Mutant = "EraseAcceptOnRevert").* from "./SendDelivery"
}

module SendDeliveryMutantLeaveWaitsPrompt {
  // CanLeave <- WaitForPrompt
  import SendDeliveryModel(Mutant = "LeaveWaitsPrompt").* from "./SendDelivery"
}

module SendDeliveryMutantLostClaimAckPrompt {
  // ClaimWorkerOnLostAck <- PromptOnLostClaimAck
  import SendDeliveryModel(Mutant = "LostClaimAckPrompt").* from "./SendDelivery"
}

module SendDeliveryMutantPromptLegacy {
  // CanClaim <- CanClaimLegacy
  import SendDeliveryModel(Mutant = "PromptLegacy").* from "./SendDelivery"
}

module SendDeliveryMutantReconcileClearsWorker {
  // CanReconcile <- ReconcileWhileActive, ReconcileNextWorker <- ClearWorkerOnReconcile
  import SendDeliveryModel(Mutant = "ReconcileClearsWorker").* from "./SendDelivery"
}

module SendDeliveryMutantReconcileEarly {
  // CanReconcile <- ReconcileWhileActive
  import SendDeliveryModel(Mutant = "ReconcileEarly").* from "./SendDelivery"
}

module SendDeliveryMutantReconcileUnclaimed {
  // CanReconcile <- ReconcileUnclaimed
  import SendDeliveryModel(Mutant = "ReconcileUnclaimed").* from "./SendDelivery"
}

module SendDeliveryMutantReconcileWrongSeat {
  // ReconciledBy <- WrongReconciler
  import SendDeliveryModel(Mutant = "ReconcileWrongSeat").* from "./SendDelivery"
}

module SendDeliveryMutantRecoverClaimPrompt {
  // ReloadPrompts <- PromptClaimedOnReload
  import SendDeliveryModel(Mutant = "RecoverClaimPrompt").* from "./SendDelivery"
}

module SendDeliveryMutantReplaceEarly {
  // CanReplace <- ReplaceWhileFrozen
  import SendDeliveryModel(Mutant = "ReplaceEarly").* from "./SendDelivery"
}

module SendDeliveryMutantReplacementCaller {
  // Caller <- ReplacementCaller
  import SendDeliveryModel(Mutant = "ReplacementCaller").* from "./SendDelivery"
}

module SendDeliveryMutantRepromptCancel {
  // CanClaim <- CanClaimAfterCancel
  import SendDeliveryModel(Mutant = "RepromptCancel").* from "./SendDelivery"
}

module SendDeliveryMutantRepromptCrash {
  // CanClaim <- CanClaimAfterCrash
  import SendDeliveryModel(Mutant = "RepromptCrash").* from "./SendDelivery"
}

module SendDeliveryMutantRepromptLostClose {
  // RetryCloseNextWorker <- RepromptOnLostClose
  import SendDeliveryModel(Mutant = "RepromptLostClose").* from "./SendDelivery"
}

module SendDeliveryMutantSkipReview {
  // ReplacementVersion <- CarryVersionOnReplace
  import SendDeliveryModel(Mutant = "SkipReview").* from "./SendDelivery"
}

module SendDeliveryMutantStaleFreeze {
  // FreezeVersion <- FreezeStaleVersion
  import SendDeliveryModel(Mutant = "StaleFreeze").* from "./SendDelivery"
}

module SendDeliveryMutantSweepPrompts {
  // SweepCallsPrompt <- SweepPromptsFrozen
  import SendDeliveryModel(Mutant = "SweepPrompts").* from "./SendDelivery"
}

module SendDeliveryMutantUnknownSentBy {
  // CanPublishSentBy <- PublishOnUnknown
  import SendDeliveryModel(Mutant = "UnknownSentBy").* from "./SendDelivery"
}

module SendDeliveryMutantUnreviewedFreeze {
  // CanFreeze <- FreezeWithoutReview
  import SendDeliveryModel(Mutant = "UnreviewedFreeze").* from "./SendDelivery"
}

module SendDeliveryMutantReconcileLegacyOnly {
  // CanReconcile closes only imported legacy Sends, so a claimed Send whose worker stopped stays frozen.
  import SendDeliveryModel(Mutant = "ReconcileLegacyOnly").* from "./SendDelivery"
}
