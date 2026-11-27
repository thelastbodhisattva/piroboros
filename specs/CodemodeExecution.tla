---------------------------- MODULE CodemodeExecution ---------------------------
EXTENDS Naturals

CONSTANTS MaxConc, MaxCalls

VARIABLES phase, inFlightCalls, totalCalls, committedStore, settlements, lastErrorKind

vars == <<phase, inFlightCalls, totalCalls, committedStore, settlements, lastErrorKind>>

Phases == {"idle", "running", "ok", "errored", "aborted"}

TypeOK ==
    /\ phase \in Phases
    /\ inFlightCalls \in 0..MaxConc
    /\ totalCalls \in 0..MaxCalls
    /\ committedStore \in BOOLEAN
    /\ settlements \in 0..1
    /\ lastErrorKind \in {"none", "range", "timeout", "script"}

BoundedCallConcurrency == inFlightCalls <= MaxConc
TransactionalStoreSafety == committedStore => (phase = "ok" /\ inFlightCalls = 0)
SingleSettlement == (phase \in {"ok", "errored", "aborted"}) <=> (settlements = 1)
RecoverableRangeError == (lastErrorKind = "range") => (phase = "errored")

Init ==
    /\ phase = "idle"
    /\ inFlightCalls = 0
    /\ totalCalls = 0
    /\ committedStore = FALSE
    /\ settlements = 0
    /\ lastErrorKind = "none"

StartExec ==
    /\ phase = "idle"
    /\ phase' = "running"
    /\ UNCHANGED <<inFlightCalls, totalCalls, committedStore, settlements, lastErrorKind>>

BeginNestedCall ==
    /\ phase = "running"
    /\ inFlightCalls < MaxConc
    /\ totalCalls < MaxCalls
    /\ inFlightCalls' = inFlightCalls + 1
    /\ totalCalls' = totalCalls + 1
    /\ UNCHANGED <<phase, committedStore, settlements, lastErrorKind>>

FinishNestedCall ==
    /\ phase = "running"
    /\ inFlightCalls > 0
    /\ inFlightCalls' = inFlightCalls - 1
    /\ UNCHANGED <<phase, totalCalls, committedStore, settlements, lastErrorKind>>

SettleOk ==
    /\ phase = "running"
    /\ inFlightCalls = 0
    /\ settlements = 0
    /\ phase' = "ok"
    /\ committedStore' = TRUE
    /\ settlements' = 1
    /\ UNCHANGED <<inFlightCalls, totalCalls, lastErrorKind>>

SettleRangeError ==
    /\ phase = "running"
    /\ settlements = 0
    /\ phase' = "errored"
    /\ inFlightCalls' = 0
    /\ committedStore' = FALSE
    /\ settlements' = 1
    /\ lastErrorKind' = "range"
    /\ UNCHANGED totalCalls

SettleAbort ==
    /\ phase = "running"
    /\ settlements = 0
    /\ phase' = "aborted"
    /\ inFlightCalls' = 0
    /\ committedStore' = FALSE
    /\ settlements' = 1
    /\ UNCHANGED <<totalCalls, lastErrorKind>>

TerminalStutter ==
    /\ phase \in {"ok", "errored", "aborted"}
    /\ UNCHANGED vars

Next ==
    \/ StartExec
    \/ BeginNestedCall
    \/ FinishNestedCall
    \/ SettleOk
    \/ SettleRangeError
    \/ SettleAbort
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
