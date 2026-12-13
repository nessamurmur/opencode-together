--------------------------- MODULE EditLogMutant ---------------------------
EXTENDS EditLog

\* Drop a saved op when its save acknowledgement is lost. The durable write
\* should commit even without an ack, so this loses an edit that the server
\* accepted.
DropOnLostAck(currentView, currentLog) == currentLog

\* Count a presence record as an edit by advancing its order. Order should
\* advance only for edits.
CountPresenceAsEdit(currentOrder, kind) == currentOrder + 1

\* Clear the whole in-memory log on restart instead of replaying from durable
\* storage.
ClearHistoryOnRestart(currentLog) == <<>>

\* Regress the head on restart by dropping the newest durable record.
RegressHead(currentLog) ==
  IF Len(currentLog) > 0 THEN SubSeq(currentLog, 1, Len(currentLog) - 1)
  ELSE currentLog

\* Corrupt the checkpoint order at the floor so replay no longer matches.
CorruptFloorOrder(order) == order + 1
=============================================================================
