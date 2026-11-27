-------------------------- MODULE SearchIndexLifecycle --------------------------
EXTENDS Naturals

CONSTANTS Capacity

VARIABLES state, slotCount, activeFinders, destroyedFinderUsed, evictedHealthy

vars == <<state, slotCount, activeFinders, destroyedFinderUsed, evictedHealthy>>

States == {"uninitialized", "warming", "ready", "closed"}

TypeOK ==
    /\ state \in States
    /\ slotCount \in 0..Capacity
    /\ activeFinders \in 0..Capacity
    /\ destroyedFinderUsed \in BOOLEAN
    /\ evictedHealthy \in BOOLEAN

ClosedBlocksAllBackends == (state = "closed") => (activeFinders = 0)
SlotCapacityBounded == slotCount <= Capacity
NoUseAfterDestroy == ~destroyedFinderUsed
NoPrematureEviction == ~evictedHealthy

Init ==
    /\ state = "uninitialized"
    /\ slotCount = 0
    /\ activeFinders = 0
    /\ destroyedFinderUsed = FALSE
    /\ evictedHealthy = FALSE

StartWarm ==
    /\ state = "uninitialized"
    /\ state' = "warming"
    /\ slotCount' = 1
    /\ activeFinders' = 1
    /\ UNCHANGED <<destroyedFinderUsed, evictedHealthy>>

FinishWarm ==
    /\ state = "warming"
    /\ state' = "ready"
    /\ UNCHANGED <<slotCount, activeFinders, destroyedFinderUsed, evictedHealthy>>

AddSlot ==
    /\ state \in {"warming", "ready"}
    /\ slotCount < Capacity
    /\ activeFinders < Capacity
    /\ slotCount' = slotCount + 1
    /\ activeFinders' = activeFinders + 1
    /\ UNCHANGED <<state, destroyedFinderUsed, evictedHealthy>>

EvictOnCap ==
    /\ state = "ready"
    /\ slotCount = Capacity
    /\ slotCount' = Capacity
    /\ UNCHANGED <<state, activeFinders, destroyedFinderUsed, evictedHealthy>>

CloseIndex ==
    /\ state /= "closed"
    /\ state' = "closed"
    /\ activeFinders' = 0
    /\ slotCount' = 0
    /\ UNCHANGED <<destroyedFinderUsed, evictedHealthy>>

TerminalStutter == UNCHANGED vars

Next ==
    \/ StartWarm
    \/ FinishWarm
    \/ AddSlot
    \/ EvictOnCap
    \/ CloseIndex
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
