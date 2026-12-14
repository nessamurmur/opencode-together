--------------------------- MODULE EditLogMutant ---------------------------
EXTENDS EditLog

\* After a lost save acknowledgement, reload the server's pre-save view
\* instead of storage, so the saved edit is dropped on restart.
DropOnLostAck(currentLog, currentView, lostAck) ==
  IF lostAck THEN currentView ELSE currentLog

\* Count a presence record as an edit by advancing its order. Order should
\* advance only for edits.
CountPresenceAsEdit(currentOrder, kind) == currentOrder + 1

\* Let a presence record advance the version. Version should advance only
\* for edits, so the checkpoint no longer matches the records after it.
BumpVersionOnPresence(prev, kind) == prev + 1

\* Append a delta the server already holds instead of answering the retry
\* from the log.
AdmitAgain(d, committed) == TRUE

\* Clear the whole in-memory log on restart instead of replaying from durable
\* storage.
ClearHistoryOnRestart(currentLog, currentView, lostAck) == <<>>

\* Regress the head on restart by dropping the newest durable record.
RegressHead(currentLog, currentView, lostAck) ==
  IF Len(currentLog) > 0 THEN SubSeq(currentLog, 1, Len(currentLog) - 1)
  ELSE currentLog

\* Corrupt the checkpoint order at the floor so replay no longer matches.
CorruptFloorOrder(order) == order + 1
=============================================================================
