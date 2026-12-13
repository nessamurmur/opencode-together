------------------------- MODULE LifetimeOwnerCurrent -------------------------
EXTENDS LifetimeOwner

\* Before a per-room owner, every copy sweeps the shared roster and announces
\* the rooms it changed, so the copy whose timer fires stamps first and claims
\* the room.
SweeperAnnounces(c) == c

\* The lost-broadcast trace reloads the other project while a save is held.
\* Home may reload only when no save is waiting.
HomeStays == held => "home" \in up
\* The stale-history trace reloads home. The other project's setup stays up.
OtherStays == "other" \in up
=============================================================================
