------------------------------- MODULE PrefixGate -------------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Keys, MaxWarm

VARIABLES epoch, keyState, inFlightEpoch, warmCount

vars == <<epoch, keyState, inFlightEpoch, warmCount>>

States == {"cold", "warming", "warm"}

TypeOK ==
    /\ epoch \in 0..2
    /\ keyState \in [Keys -> States]
    /\ inFlightEpoch \in [Keys -> 0..2]
    /\ warmCount \in 0..Cardinality(Keys)

DisjointStates == \A k \in Keys : keyState[k] \in {"cold", "warming", "warm"}
SingleLeaderPerColdKey == \A k \in Keys : (keyState[k] = "warming") => (inFlightEpoch[k] <= epoch)
ClearEpochFence == \A k \in Keys : (keyState[k] = "warm") => (inFlightEpoch[k] <= epoch)
BoundedWarmSize == warmCount <= MaxWarm

Init ==
    /\ epoch = 0
    /\ keyState = [k \in Keys |-> "cold"]
    /\ inFlightEpoch = [k \in Keys |-> 0]
    /\ warmCount = 0

BeginWarm(k) ==
    /\ k \in Keys
    /\ keyState[k] = "cold"
    /\ keyState' = [keyState EXCEPT ![k] = "warming"]
    /\ inFlightEpoch' = [inFlightEpoch EXCEPT ![k] = epoch]
    /\ UNCHANGED <<epoch, warmCount>>

CompleteWarmOk(k) ==
    /\ k \in Keys
    /\ keyState[k] = "warming"
    /\ IF inFlightEpoch[k] = epoch /\ warmCount < MaxWarm
       THEN /\ keyState' = [keyState EXCEPT ![k] = "warm"]
            /\ warmCount' = warmCount + 1
       ELSE /\ keyState' = [keyState EXCEPT ![k] = "cold"]
            /\ UNCHANGED warmCount
    /\ UNCHANGED <<epoch, inFlightEpoch>>

ClearGate ==
    /\ epoch < 2
    /\ epoch' = epoch + 1
    /\ keyState' = [k \in Keys |-> IF keyState[k] = "warm" THEN "cold" ELSE keyState[k]]
    /\ warmCount' = 0
    /\ UNCHANGED inFlightEpoch

TerminalStutter == UNCHANGED vars

Next ==
    \/ \E k \in Keys : BeginWarm(k) \/ CompleteWarmOk(k)
    \/ ClearGate
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
