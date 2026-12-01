---------------------------- MODULE CodemodeExecution ---------------------------
EXTENDS Naturals

CONSTANTS MaxConc, MaxCalls, MaxS1Calls

VARIABLES phase, inFlightCalls, totalCalls, inFlightS1, s1Calls, committedStore, settlements, lastErrorKind

vars == <<phase, inFlightCalls, totalCalls, inFlightS1, s1Calls, committedStore, settlements, lastErrorKind>>

Phases == {"idle", "running", "ok", "errored", "aborted"}

TypeOK ==
    /\ phase \in Phases
    /\ inFlightCalls \in 0..MaxConc
    /\ totalCalls \in 0..MaxCalls
    /\ inFlightS1 \in 0..MaxConc
    /\ s1Calls \in 0..MaxS1Calls
    /\ committedStore \in BOOLEAN
    /\ settlements \in 0..1
    /\ lastErrorKind \in {"none", "range", "timeout", "script", "s1_limit"}

BoundedCallConcurrency == inFlightCalls <= MaxConc
BoundedS1Calls ==
    /\ s1Calls <= MaxS1Calls
    /\ inFlightS1 <= MaxConc
    /\ (MaxS1Calls = 0 => (s1Calls = 0 /\ inFlightS1 = 0))
TransactionalStoreSafety == committedStore => (phase = "ok" /\ inFlightCalls = 0 /\ inFlightS1 = 0)
SingleSettlement == (phase \in {"ok", "errored", "aborted"}) <=> (settlements = 1)
RecoverableRangeError == (lastErrorKind = "range") => (phase = "errored")
RecoverableS1Limit == (lastErrorKind = "s1_limit") => (s1Calls = MaxS1Calls)

Init ==
    /\ phase = "idle"
    /\ inFlightCalls = 0
    /\ totalCalls = 0
    /\ inFlightS1 = 0
    /\ s1Calls = 0
    /\ committedStore = FALSE
    /\ settlements = 0
    /\ lastErrorKind = "none"

StartExec ==
    /\ phase = "idle"
    /\ phase' = "running"
    /\ UNCHANGED <<inFlightCalls, totalCalls, inFlightS1, s1Calls, committedStore, settlements, lastErrorKind>>

BeginNestedCall ==
    /\ phase = "running"
    /\ inFlightCalls < MaxConc
    /\ totalCalls < MaxCalls
    /\ inFlightCalls' = inFlightCalls + 1
    /\ totalCalls' = totalCalls + 1
    /\ UNCHANGED <<phase, inFlightS1, s1Calls, committedStore, settlements, lastErrorKind>>

FinishNestedCall ==
    /\ phase = "running"
    /\ inFlightCalls > 0
    /\ inFlightCalls' = inFlightCalls - 1
    /\ UNCHANGED <<phase, totalCalls, inFlightS1, s1Calls, committedStore, settlements, lastErrorKind>>

BeginS1Call ==
    /\ phase = "running"
    /\ inFlightS1 < MaxConc
    /\ s1Calls < MaxS1Calls
    /\ inFlightS1' = inFlightS1 + 1
    /\ s1Calls' = s1Calls + 1
    /\ UNCHANGED <<phase, inFlightCalls, totalCalls, committedStore, settlements, lastErrorKind>>

FinishS1Call ==
    /\ phase = "running"
    /\ inFlightS1 > 0
    /\ inFlightS1' = inFlightS1 - 1
    /\ UNCHANGED <<phase, inFlightCalls, totalCalls, s1Calls, committedStore, settlements, lastErrorKind>>

RejectS1Limit ==
    /\ phase = "running"
    /\ s1Calls = MaxS1Calls
    /\ lastErrorKind' = "s1_limit"
    /\ UNCHANGED <<phase, inFlightCalls, totalCalls, inFlightS1, s1Calls, committedStore, settlements>>

SettleOk ==
    /\ phase = "running"
    /\ inFlightCalls = 0
    /\ inFlightS1 = 0
    /\ settlements = 0
    /\ phase' = "ok"
    /\ committedStore' = TRUE
    /\ settlements' = 1
    /\ UNCHANGED <<inFlightCalls, totalCalls, inFlightS1, s1Calls, lastErrorKind>>

SettleRangeError ==
    /\ phase = "running"
    /\ settlements = 0
    /\ phase' = "errored"
    /\ inFlightCalls' = 0
    /\ inFlightS1' = 0
    /\ committedStore' = FALSE
    /\ settlements' = 1
    /\ lastErrorKind' = "range"
    /\ UNCHANGED <<totalCalls, s1Calls>>

SettleS1LimitError ==
    /\ phase = "running"
    /\ s1Calls = MaxS1Calls
    /\ settlements = 0
    /\ phase' = "errored"
    /\ inFlightCalls' = 0
    /\ inFlightS1' = 0
    /\ committedStore' = FALSE
    /\ settlements' = 1
    /\ lastErrorKind' = "s1_limit"
    /\ UNCHANGED <<totalCalls, s1Calls>>

SettleAbort ==
    /\ phase = "running"
    /\ settlements = 0
    /\ phase' = "aborted"
    /\ inFlightCalls' = 0
    /\ inFlightS1' = 0
    /\ committedStore' = FALSE
    /\ settlements' = 1
    /\ UNCHANGED <<totalCalls, s1Calls, lastErrorKind>>

TerminalStutter ==
    /\ phase \in {"ok", "errored", "aborted"}
    /\ UNCHANGED vars

Next ==
    \/ StartExec
    \/ BeginNestedCall
    \/ FinishNestedCall
    \/ BeginS1Call
    \/ FinishS1Call
    \/ RejectS1Limit
    \/ SettleOk
    \/ SettleRangeError
    \/ SettleS1LimitError
    \/ SettleAbort
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
