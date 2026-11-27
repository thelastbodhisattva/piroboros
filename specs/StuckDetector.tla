----------------------------- MODULE StuckDetector ------------------------------
EXTENDS Naturals

CONSTANTS MaxConvs, MaxRounds, StopAt

VARIABLES epoch, rounds, streakCount, phase, steerStoleStop, postStopMutated

vars == <<epoch, rounds, streakCount, phase, steerStoleStop, postStopMutated>>

Phases == {"running", "stop_pending"}

TypeOK ==
    /\ epoch \in 0..3
    /\ rounds \in 0..MaxRounds
    /\ streakCount \in 0..StopAt
    /\ phase \in Phases
    /\ steerStoleStop \in BOOLEAN
    /\ postStopMutated \in BOOLEAN

EpochIsolation == [][(epoch' > epoch) => (rounds' = 0 /\ streakCount' = 0 /\ phase' = "running")]_vars
NoSteerStopTheft == ~steerStoleStop
BoundedLoops == (rounds <= MaxRounds) /\ (streakCount <= StopAt)
NoPostStopStreakMutation == ~postStopMutated

Init ==
    /\ epoch = 0
    /\ rounds = 0
    /\ streakCount = 0
    /\ phase = "running"
    /\ steerStoleStop = FALSE
    /\ postStopMutated = FALSE

ToolCallStep ==
    /\ phase = "running"
    /\ rounds < MaxRounds
    /\ IF streakCount + 1 >= StopAt
       THEN /\ streakCount' = 0
            /\ phase' = "stop_pending"
       ELSE /\ streakCount' = streakCount + 1
            /\ phase' = "running"
    /\ rounds' = rounds + 1
    /\ UNCHANGED <<epoch, steerStoleStop, postStopMutated>>

AfterToolsStop ==
    /\ phase = "stop_pending"
    /\ epoch < 3
    /\ epoch' = epoch + 1
    /\ rounds' = 0
    /\ streakCount' = 0
    /\ phase' = "running"
    /\ UNCHANGED <<steerStoleStop, postStopMutated>>

EndRun ==
    /\ epoch < 3
    /\ epoch' = epoch + 1
    /\ rounds' = 0
    /\ streakCount' = 0
    /\ phase' = "running"
    /\ UNCHANGED <<steerStoleStop, postStopMutated>>

TerminalStutter == UNCHANGED vars

Next ==
    \/ ToolCallStep
    \/ AfterToolsStop
    \/ EndRun
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
