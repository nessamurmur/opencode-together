--------------------------- MODULE SummaryMutant ---------------------------
EXTENDS Summary

Resend(d) == d \in opened
StaleText(d) == {}
OnlySender(reader, msg) == IF reader = msg.by THEN <<msg.draft, msg.by>> ELSE <<>>
Ignore(e) == refused
AlwaysOpen == TRUE
=============================================================================
