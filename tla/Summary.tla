------------------------------ MODULE Summary ------------------------------
EXTENDS Naturals, FiniteSets, Sequences

\* One room. Each client can issue one edit per draft. Both wire formats
\* merge by set union here. The property tests check the actual Yjs merge.
Clients == {"a", "b"}
Drafts == 1..2
VARIABLES opened, pending, delivered, acked, refused, text, sent, shown
vars == <<opened, pending, delivered, acked, refused, text, sent, shown>>

Init ==
    /\ opened = {} /\ pending = {} /\ delivered = {}
    /\ acked = {} /\ refused = {} /\ text = {}
    /\ sent = <<>> /\ shown = [c \in Clients |-> <<>>]

Sends(d) == {i \in DOMAIN sent : sent[i].draft = d}
Live == {d \in opened : Sends(d) = {}}
CanOpen == Live = {}
CanSend(d) == d \in Live
Refuse(e) == refused \cup {e}
Edits(d, ids) == {e \in ids : e[1] = d}
Freeze(d) == Edits(d, text)
Show(reader, msg) == <<msg.draft, msg.by>>

Open(d) ==
    /\ CanOpen /\ d \notin opened
    /\ opened' = opened \cup {d}
    /\ UNCHANGED <<pending, delivered, acked, refused, text, sent, shown>>

Edit(d, c) ==
    /\ d \in Live /\ <<d, c>> \notin pending \cup acked
    /\ pending' = pending \cup {<<d, c>>}
    /\ UNCHANGED <<opened, delivered, acked, refused, text, sent, shown>>

Deliver(e) ==
    /\ pending' = pending \ {e}
    /\ delivered' = delivered \cup {[id |-> e, late |-> Sends(e[1]) # {}]}
    /\ IF e[1] \in Live
          THEN /\ text' = text \cup {e} /\ acked' = acked \cup {e}
               /\ UNCHANGED refused
          ELSE /\ refused' = Refuse(e) /\ UNCHANGED <<text, acked>>
    /\ UNCHANGED <<opened, sent, shown>>

\* Model a successful freeze, prompt and broadcast as one step.
Send(d, c) ==
    /\ CanSend(d) /\ Edits(d, text) # {}
    /\ LET msg == [draft |-> d, by |-> c, text |-> Freeze(d)]
       IN /\ sent' = Append(sent, msg)
          /\ shown' = [reader \in Clients |-> Show(reader, msg)]
    /\ UNCHANGED <<opened, pending, delivered, acked, refused, text>>

Snapshot(c) ==
    /\ Live = {} /\ Len(sent) > 0
    /\ shown' = [shown EXCEPT ![c] = Show(c, sent[Len(sent)])]
    /\ UNCHANGED <<opened, pending, delivered, acked, refused, text, sent>>

Next ==
    \/ \E d \in Drafts : Open(d)
    \/ \E d \in Drafts, c \in Clients : Edit(d, c) \/ Send(d, c)
    \/ \E e \in pending : Deliver(e)
    \/ \E c \in Clients : Snapshot(c)

Spec == Init /\ [][Next]_vars

AtMostOneSendPerDraft == \A d \in Drafts : Cardinality(Sends(d)) <= 1
SentTextHasEveryAckedEdit ==
    \A i \in DOMAIN sent : Edits(sent[i].draft, acked) \subseteq sent[i].text
SenderShownToEveryClient ==
    Len(sent) > 0 => LET last == sent[Len(sent)]
                     IN \A c \in Clients : shown[c] = <<last.draft, last.by>>
NoEditLostSilently ==
    \A r \in delivered : IF r.late THEN r.id \in refused ELSE r.id \in acked \cap text
OneLiveDraftPerRoom == Cardinality(Live) <= 1
=============================================================================
