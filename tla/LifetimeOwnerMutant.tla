-------------------------- MODULE LifetimeOwnerMutant --------------------------
EXTENDS LifetimeOwnerCurrent

\* A teardown that works from its own copy's view deletes the position of every
\* room it can see, whoever owns it.
AnyStop(c) == pos.life # 0

\* A sweep that changes the roster and then emits nothing.
Silent == FALSE

\* An announcer that reads the room's position, not the recorded owner. After
\* the owner's teardown deleted the position, a sweep announces nothing.
PositionAnnounces(c) == IF pos.life # 0 /\ pos.owner \in up THEN pos.owner ELSE "none"

\* A teardown that clears the recorded owner when home stops. The server keeps
\* the owner so a later sweep can announce through it.
MutantForgetOwner(c) == IF c = home THEN "none" ELSE owner
=============================================================================
