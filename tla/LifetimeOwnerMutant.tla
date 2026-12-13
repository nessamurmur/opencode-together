-------------------------- MODULE LifetimeOwnerMutant --------------------------
EXTENDS LifetimeOwnerCurrent

\* A teardown that works from its own copy's view deletes the position of every
\* room it can see, whoever owns it.
AnyStop(c) == pos.life # 0

\* A sweep that changes the roster and then emits nothing.
Silent == FALSE
=============================================================================
