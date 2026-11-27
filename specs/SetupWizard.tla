------------------------------ MODULE SetupWizard -------------------------------
EXTENDS Naturals

CONSTANTS MaxSignals

VARIABLES phase, confirmed, writeCount, activeSignals, cancelled, bgWorkCount

vars == <<phase, confirmed, writeCount, activeSignals, cancelled, bgWorkCount>>

Phases == {"collect", "confirm", "written", "cancelled"}

TypeOK ==
    /\ phase \in Phases
    /\ confirmed \in BOOLEAN
    /\ writeCount \in 0..1
    /\ activeSignals \in 0..MaxSignals
    /\ cancelled \in BOOLEAN
    /\ bgWorkCount \in 0..1

NoSettingsWriteBeforeConfirm == (writeCount > 0) => confirmed
SingleAtomicSettingsWrite == writeCount <= 1
NoBackgroundWorkAfterCancel == cancelled => (bgWorkCount = 0)
MasterSignalBound == activeSignals <= MaxSignals

Init ==
    /\ phase = "collect"
    /\ confirmed = FALSE
    /\ writeCount = 0
    /\ activeSignals = 1
    /\ cancelled = FALSE
    /\ bgWorkCount = 0

SpawnCheck ==
    /\ phase = "collect"
    /\ ~cancelled
    /\ activeSignals < MaxSignals
    /\ activeSignals' = activeSignals + 1
    /\ bgWorkCount' = 1
    /\ UNCHANGED <<phase, confirmed, writeCount, cancelled>>

FinishCheck ==
    /\ phase = "collect"
    /\ bgWorkCount = 1
    /\ bgWorkCount' = 0
    /\ activeSignals' = IF activeSignals > 1 THEN activeSignals - 1 ELSE 1
    /\ UNCHANGED <<phase, confirmed, writeCount, cancelled>>

ProceedConfirm ==
    /\ phase = "collect"
    /\ ~cancelled
    /\ bgWorkCount = 0
    /\ phase' = "confirm"
    /\ UNCHANGED <<confirmed, writeCount, activeSignals, cancelled, bgWorkCount>>

ConfirmWrite ==
    /\ phase = "confirm"
    /\ ~cancelled
    /\ writeCount = 0
    /\ confirmed' = TRUE
    /\ writeCount' = 1
    /\ phase' = "written"
    /\ UNCHANGED <<activeSignals, cancelled, bgWorkCount>>

CancelWizard ==
    /\ phase \in {"collect", "confirm"}
    /\ phase' = "cancelled"
    /\ cancelled' = TRUE
    /\ bgWorkCount' = 0
    /\ UNCHANGED <<confirmed, writeCount, activeSignals>>

TerminalStutter ==
    /\ phase \in {"written", "cancelled"}
    /\ UNCHANGED vars

Next ==
    \/ SpawnCheck
    \/ FinishCheck
    \/ ProceedConfirm
    \/ ConfirmWrite
    \/ CancelWizard
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
