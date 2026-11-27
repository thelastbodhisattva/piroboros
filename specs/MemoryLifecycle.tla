--------------------------- MODULE MemoryLifecycle ----------------------------
EXTENDS Naturals

CONSTANTS Actors, Groups

VARIABLES recordState, ledgerCount, recordCount, destructiveActor, groupCoherent

vars == <<recordState, ledgerCount, recordCount, destructiveActor, groupCoherent>>

States == {"active", "superseded", "quarantined", "deleted"}
TerminalStates == {"quarantined", "deleted"}

TypeOK ==
    /\ recordState \in States
    /\ ledgerCount \in 0..5
    /\ recordCount \in 0..1
    /\ destructiveActor \in {"none"} \cup Actors
    /\ groupCoherent \in BOOLEAN

TerminalAbsorbing == [][(recordState \in TerminalStates) => (recordState' = recordState)]_vars
LedgerBijection == ledgerCount >= 1
DestructiveActor == (recordState \in {"superseded", "quarantined", "deleted"}) => (destructiveActor \in Actors)
GroupCoherence == groupCoherent

Init ==
    /\ recordState = "active"
    /\ ledgerCount = 1
    /\ recordCount = 1
    /\ destructiveActor = "none"
    /\ groupCoherent = TRUE

Supersede(a) ==
    /\ a \in Actors
    /\ recordState = "active"
    /\ recordState' = "superseded"
    /\ ledgerCount' = ledgerCount + 1
    /\ destructiveActor' = a
    /\ UNCHANGED <<recordCount, groupCoherent>>

Quarantine(a) ==
    /\ a \in Actors
    /\ recordState \in {"active", "superseded"}
    /\ recordState' = "quarantined"
    /\ ledgerCount' = ledgerCount + 1
    /\ destructiveActor' = a
    /\ UNCHANGED <<recordCount, groupCoherent>>

Delete(a) ==
    /\ a \in Actors
    /\ recordState \in {"active", "superseded"}
    /\ recordState' = "deleted"
    /\ ledgerCount' = ledgerCount + 1
    /\ recordCount' = 0
    /\ destructiveActor' = a
    /\ UNCHANGED groupCoherent

TerminalStutter == UNCHANGED vars

Next ==
    \/ \E a \in Actors : Supersede(a) \/ Quarantine(a) \/ Delete(a)
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
