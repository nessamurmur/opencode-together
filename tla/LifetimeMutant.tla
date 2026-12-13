--------------------------- MODULE LifetimeMutant ---------------------------
EXTENDS Lifetime

PreviousOrder(kind, n) == Cursor(life, order)
KeepOrder == order
KeepHistory == history
RequireSeat(kind) == IF "A" \notin seats THEN "not_member" ELSE LiveStatus(kind)
OwnerIsImplementation == document = implementation
=============================================================================
