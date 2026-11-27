------------------------------ MODULE VaultSync -------------------------------
EXTENDS Naturals

CONSTANTS TaggedGated

VARIABLES status, gitBusy, hasValidOrigin, configValid, vaultLeakBlocked

vars == <<status, gitBusy, hasValidOrigin, configValid, vaultLeakBlocked>>

Statuses == {"unconfigured", "idle", "syncing", "ready", "closed"}

TypeOK ==
    /\ status \in Statuses
    /\ gitBusy \in BOOLEAN
    /\ hasValidOrigin \in BOOLEAN
    /\ configValid \in BOOLEAN
    /\ vaultLeakBlocked \in BOOLEAN

GitMutualExclusion == gitBusy => (status = "syncing")
ConfigPersistence == (status = "ready") => configValid
ClosedAbsorbing == [][status = "closed" => status' = "closed"]_vars
VaultBoundaryR1 == vaultLeakBlocked

Init ==
    /\ status = "unconfigured"
    /\ gitBusy = FALSE
    /\ hasValidOrigin = TRUE
    /\ configValid = FALSE
    /\ vaultLeakBlocked = TRUE

Configure ==
    /\ status = "unconfigured"
    /\ hasValidOrigin
    /\ status' = "idle"
    /\ configValid' = TRUE
    /\ UNCHANGED <<gitBusy, hasValidOrigin, vaultLeakBlocked>>

StartSync ==
    /\ status \in {"idle", "ready"}
    /\ ~gitBusy
    /\ hasValidOrigin
    /\ configValid
    /\ status' = "syncing"
    /\ gitBusy' = TRUE
    /\ UNCHANGED <<hasValidOrigin, configValid, vaultLeakBlocked>>

FinishSync ==
    /\ status = "syncing"
    /\ gitBusy
    /\ status' = "ready"
    /\ gitBusy' = FALSE
    /\ UNCHANGED <<hasValidOrigin, configValid, vaultLeakBlocked>>

CloseVault ==
    /\ status /= "closed"
    /\ ~gitBusy
    /\ status' = "closed"
    /\ UNCHANGED <<gitBusy, hasValidOrigin, configValid, vaultLeakBlocked>>

TerminalStutter == UNCHANGED vars

Next ==
    \/ Configure
    \/ StartSync
    \/ FinishSync
    \/ CloseVault
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
