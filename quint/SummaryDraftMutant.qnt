// -*- mode: Bluespec; -*-
// Each instance injects one summary-draft bug into SummaryDraftModel.

module SummaryDraftMutantDropLostReply {
  // NextLogOnFreshEdit drops an edit when its wire reply is lost while recording seenKeys.
  import SummaryDraftModel(MaxDrafts = 2, MaxSeats = 2, Mutant = "DropLostReply").* from "./SummaryDraft"
}

module SummaryDraftMutantOverwriteAcked {
  // NextLogOnFreshEdit overwrites the server log from a stale client base instead of merging.
  import SummaryDraftModel(MaxDrafts = 2, MaxSeats = 2, Mutant = "OverwriteAcked").* from "./SummaryDraft"
}

module SummaryDraftMutantDuplicateOnRetry {
  // NextLogOnRetry appends the edit again instead of replaying the ack idempotently.
  import SummaryDraftModel(MaxDrafts = 2, MaxSeats = 2, Mutant = "DuplicateOnRetry").* from "./SummaryDraft"
}

module SummaryDraftMutantDuplicateOnRejoin {
  // ReconcilePending skips deduplicating an already-applied edit on seat-expiry rejoin.
  import SummaryDraftModel(MaxDrafts = 2, MaxSeats = 2, Mutant = "DuplicateOnRejoin").* from "./SummaryDraft"
}

module SummaryDraftMutantStaleViewOnRejoin {
  // ReconciledView keeps the stale client view on seat-expiry rejoin.
  import SummaryDraftModel(MaxDrafts = 2, MaxSeats = 2, Mutant = "StaleViewOnRejoin").* from "./SummaryDraft"
}

module SummaryDraftMutantStaleViewOnReconnect {
  // ReconciledView keeps the stale client view on reconnect after a dropped connection.
  import SummaryDraftModel(MaxDrafts = 2, MaxSeats = 2, Mutant = "StaleViewOnReconnect").* from "./SummaryDraft"
}

module SummaryDraftMutantKeepExpiredEditor {
  // ExpireSeat leaves the expired client in the server's active editors set.
  import SummaryDraftModel(MaxDrafts = 2, MaxSeats = 2, Mutant = "KeepExpiredEditor").* from "./SummaryDraft"
}

module SummaryDraftMutantSendUnreviewed {
  // Send ignores expectedVersion and freezes peer edits the sender has not reviewed.
  import SummaryDraftModel(MaxDrafts = 2, MaxSeats = 2, Mutant = "SendUnreviewed").* from "./SummaryDraft"
}

module SummaryDraftMutantSendWithoutReview {
  // Send proceeds without requiring the sender to have reviewed the current draft.
  import SummaryDraftModel(MaxDrafts = 2, MaxSeats = 2, Mutant = "SendWithoutReview").* from "./SummaryDraft"
}

module SummaryDraftMutantEditAfterFreeze {
  // SubmitEdit accepts a late edit against a frozen draft before delivery.
  import SummaryDraftModel(MaxDrafts = 2, MaxSeats = 2, Mutant = "EditAfterFreeze").* from "./SummaryDraft"
}

module SummaryDraftMutantSendStaleText {
  // FreezeLog freezes stale text missing the newest reviewed edit.
  import SummaryDraftModel(MaxDrafts = 2, MaxSeats = 2, Mutant = "SendStaleText").* from "./SummaryDraft"
}

module SummaryDraftMutantSyncIgnoresPeerEdits {
  // Sync only notices a new draft or phase, so a client never fetches a peer's new edit.
  import SummaryDraftModel(MaxDrafts = 1, MaxSeats = 2, Mutant = "SyncIgnoresPeerEdits").* from "./SummaryDraft"
}
