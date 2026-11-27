--------------------------- MODULE WorkspaceLifecycle ---------------------------
EXTENDS Naturals

CONSTANTS Keys, Projects

VARIABLES phase, activeProject, settleKey, containerParked, cacheDbCount

vars == <<phase, activeProject, settleKey, containerParked, cacheDbCount>>

Phases == {"idle", "active", "settling", "parked", "destroyed"}

TypeOK ==
    /\ phase \in Phases
    /\ activeProject \in {"none"} \cup Projects
    /\ settleKey \in {"none"} \cup Keys
    /\ containerParked \in BOOLEAN
    /\ cacheDbCount \in 0..2

SingleActiveWorkspacePerProject == (phase = "idle") => (activeProject = "none")
KeyBoundSettlement == (phase = "settling") => (settleKey \in Keys)
ParkedContainerRetained == (phase = "parked") => containerParked
CacheDbCoherence == cacheDbCount <= 1

Init ==
    /\ phase = "idle"
    /\ activeProject = "none"
    /\ settleKey = "none"
    /\ containerParked = FALSE
    /\ cacheDbCount = 0

OpenWorkspace(p, k) ==
    /\ phase = "idle"
    /\ p \in Projects
    /\ k \in Keys
    /\ phase' = "active"
    /\ activeProject' = p
    /\ settleKey' = k
    /\ containerParked' = FALSE
    /\ cacheDbCount' = 1

BeginSettle(k) ==
    /\ phase = "active"
    /\ k = settleKey
    /\ phase' = "settling"
    /\ UNCHANGED <<activeProject, settleKey, containerParked, cacheDbCount>>

ParkWorkspace ==
    /\ phase = "settling"
    /\ phase' = "parked"
    /\ containerParked' = TRUE
    /\ UNCHANGED <<activeProject, settleKey, cacheDbCount>>

DestroyWorkspace ==
    /\ phase \in {"settling", "parked"}
    /\ phase' = "destroyed"
    /\ containerParked' = FALSE
    /\ cacheDbCount' = 0
    /\ activeProject' = "none"
    /\ settleKey' = "none"

ResetToIdle ==
    /\ phase = "destroyed"
    /\ phase' = "idle"
    /\ UNCHANGED <<activeProject, settleKey, containerParked, cacheDbCount>>

TerminalStutter == UNCHANGED vars

Next ==
    \/ \E p \in Projects, k \in Keys : OpenWorkspace(p, k)
    \/ \E k \in Keys : BeginSettle(k)
    \/ ParkWorkspace
    \/ DestroyWorkspace
    \/ ResetToIdle
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
