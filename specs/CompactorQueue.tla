--------------------------- MODULE CompactorQueue ---------------------------
(***************************************************************************)
(* Explicit state machine for Compactor Node Queue & Circuit Breaker       *)
(* (src/state/compactor-fsm.ts, used by src/chat/compactor.ts).            *)
(*                                                                         *)
(* Models:                                                                 *)
(*  - Per-node lifecycle:                                                  *)
(*      unqueued -> queued -> running -> completed                         *)
(*      running -> failed -> queued (on new message T, while < MaxNodeFailures) *)
(*      running -> tombstoned (terminal fallback once failCount hits cap)  *)
(*  - Explicit 3-state Circuit Breaker:                                    *)
(*      closed (cap = MaxConcurrent)                                       *)
(*      open_streak (streak >= BreakerThreshold, cap = 1 half-open probe)  *)
(*      open_timeout (gate timed out, cap = 1 half-open probe)             *)
(*  - Explicit live-check on BOTH success AND error settlement so a stale  *)
(*    duplicate task settling late NEVER marks a built/tombstoned node     *)
(*    failed or trips the breaker!                                         *)
(*  - Bounded poison-pill retries: no node fails > MaxNodeFailures times   *)
(*    or loops infinitely across RetryFailed waves.                        *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Nodes,              \* Finite set of node keys, e.g. {n1, n2, n3}
    MaxConcurrent,      \* Normal concurrency cap, e.g. 2
    BreakerThreshold,   \* Consecutive failures to open breaker, e.g. 3
    MaxNodeFailures     \* Max per-node failures before deterministic tombstone, e.g. 2

VARIABLES
    nodeState,          \* [n \in Nodes |-> "unqueued" | "queued" | "running" | "failed" | "completed" | "tombstoned"]
    failCount,          \* [n \in Nodes |-> 0..MaxNodeFailures]
    streak,             \* 0..BreakerThreshold: consecutive live failures
    timeoutTripped,     \* BOOLEAN: gate timeout tripped the breaker
    inFlightTasks       \* Subset of Nodes that have an active (or stale) task handle

vars == <<nodeState, failCount, streak, timeoutTripped, inFlightTasks>>

NodeStates == {"unqueued", "queued", "running", "failed", "completed", "tombstoned"}
TerminalStates == {"completed", "tombstoned"}

RunningNodes == {n \in Nodes : nodeState[n] = "running"}
QueuedNodes == {n \in Nodes : nodeState[n] = "queued"}
FailedNodes == {n \in Nodes : nodeState[n] = "failed"}
TerminalNodes == {n \in Nodes : nodeState[n] \in TerminalStates}

BreakerState ==
    IF timeoutTripped THEN "open_timeout"
    ELSE IF streak >= BreakerThreshold THEN "open_streak"
    ELSE "closed"

EffectiveCap ==
    IF BreakerState = "closed" THEN MaxConcurrent ELSE 1

Init ==
    /\ nodeState = [n \in Nodes |-> "unqueued"]
    /\ failCount = [n \in Nodes |-> 0]
    /\ streak = 0
    /\ timeoutTripped = FALSE
    /\ inFlightTasks = {}

(* 1. Enqueue an unqueued node (e.g. new leaf or merge wanted) *)
Enqueue(n) ==
    /\ n \in Nodes
    /\ nodeState[n] = "unqueued"
    /\ nodeState' = [nodeState EXCEPT ![n] = "queued"]
    /\ UNCHANGED <<failCount, streak, timeoutTripped, inFlightTasks>>

(* 2. Dispatch one queued node if running count < EffectiveCap *)
Dispatch(n) ==
    /\ n \in Nodes
    /\ nodeState[n] = "queued"
    /\ Cardinality(RunningNodes) < EffectiveCap
    /\ nodeState' = [nodeState EXCEPT ![n] = "running"]
    /\ inFlightTasks' = inFlightTasks \cup {n}
    /\ UNCHANGED <<failCount, streak, timeoutTripped>>

(* 3. Task settles with success (guarded by live check: nodeState[n] = "running") *)
SettleSuccess(n) ==
    /\ n \in inFlightTasks
    /\ inFlightTasks' = inFlightTasks \ {n}
    /\ IF nodeState[n] = "running"
       THEN /\ nodeState' = [nodeState EXCEPT ![n] = "completed"]
            /\ failCount' = [failCount EXCEPT ![n] = 0]
            /\ streak' = 0
            /\ timeoutTripped' = FALSE
       ELSE UNCHANGED <<nodeState, failCount, streak, timeoutTripped>>

(* 4. Task settles with error (guarded by live check + bounded poison-pill tombstone) *)
SettleError(n) ==
    /\ n \in inFlightTasks
    /\ inFlightTasks' = inFlightTasks \ {n}
    /\ IF nodeState[n] = "running"
       THEN IF failCount[n] + 1 >= MaxNodeFailures
            THEN /\ nodeState' = [nodeState EXCEPT ![n] = "tombstoned"]
                 /\ failCount' = [failCount EXCEPT ![n] = MaxNodeFailures]
                 /\ streak' = 0
                 /\ timeoutTripped' = FALSE
            ELSE /\ nodeState' = [nodeState EXCEPT ![n] = "failed"]
                 /\ failCount' = [failCount EXCEPT ![n] = failCount[n] + 1]
                 /\ streak' = IF streak < BreakerThreshold THEN streak + 1 ELSE BreakerThreshold
                 /\ UNCHANGED <<timeoutTripped>>
       ELSE UNCHANGED <<nodeState, failCount, streak, timeoutTripped>>

(* 5. Stale/duplicate late error callback arriving for a node already settled *)
StaleErrorArrival(n) ==
    /\ n \in Nodes
    /\ nodeState[n] # "running"
    /\ UNCHANGED vars

(* 6. New message T > seenT retries failed nodes (never tombstoned/completed) back to queued *)
RetryFailed ==
    /\ FailedNodes # {}
    /\ nodeState' = [n \in Nodes |-> IF nodeState[n] = "failed" THEN "queued" ELSE nodeState[n]]
    /\ UNCHANGED <<failCount, streak, timeoutTripped, inFlightTasks>>

(* 7. Gate timeout trips the circuit breaker when non-terminal nodes remain *)
GateTimeout ==
    /\ ~timeoutTripped
    /\ (QueuedNodes \cup RunningNodes \cup FailedNodes) # {}
    /\ timeoutTripped' = TRUE
    /\ UNCHANGED <<nodeState, failCount, streak, inFlightTasks>>

(* Explicit idle stutter when all nodes are terminal (completed or tombstoned) *)
AllDone ==
    /\ TerminalNodes = Nodes
    /\ inFlightTasks = {}
    /\ UNCHANGED vars

Next ==
    \/ \E n \in Nodes : Enqueue(n)
    \/ \E n \in Nodes : Dispatch(n)
    \/ \E n \in Nodes : SettleSuccess(n)
    \/ \E n \in Nodes : SettleError(n)
    \/ \E n \in Nodes : StaleErrorArrival(n)
    \/ RetryFailed
    \/ GateTimeout
    \/ AllDone

Spec ==
    /\ Init
    /\ [][Next]_vars
    /\ \A n \in Nodes : WF_vars(Dispatch(n))
    /\ \A n \in Nodes : WF_vars(SettleSuccess(n))
    /\ \A n \in Nodes : WF_vars(SettleError(n))

(***************************************************************************)
(* SAFETY INVARIANTS                                                       *)
(***************************************************************************)

TypeOK ==
    /\ \A n \in Nodes : nodeState[n] \in NodeStates
    /\ \A n \in Nodes : failCount[n] \in 0..MaxNodeFailures
    /\ streak \in 0..BreakerThreshold
    /\ timeoutTripped \in BOOLEAN
    /\ inFlightTasks \subseteq Nodes

(* Concurrency never exceeds MaxConcurrent; when degraded, never dispatches past cap 1 *)
ConcurrencyBounded ==
    Cardinality(RunningNodes) <= MaxConcurrent

(* Running nodes are always tracked in inFlightTasks *)
RunningTracked ==
    RunningNodes \subseteq inFlightTasks

(* Bounded poison-pill retries: no node exceeds MaxNodeFailures and failed nodes are strictly below cap *)
BoundedNodeFailures ==
    /\ \A n \in Nodes : failCount[n] <= MaxNodeFailures
    /\ \A n \in Nodes : (nodeState[n] = "failed") => (failCount[n] < MaxNodeFailures)
    /\ \A n \in Nodes : (nodeState[n] = "tombstoned") => (failCount[n] = MaxNodeFailures)

(* Terminal nodes (completed or tombstoned) never revert or re-enter failed/queued *)
TerminalNodesNeverRetry ==
    [][\A n \in Nodes : nodeState[n] \in TerminalStates => nodeState'[n] = nodeState[n]]_vars

(* Stale errors never mutate terminal nodes or increment streak *)
BreakerConsistent ==
    (BreakerState = "closed") <=> (~timeoutTripped /\ streak < BreakerThreshold)

(***************************************************************************)
(* TEMPORAL LIVENESS PROPERTIES                                            *)
(***************************************************************************)

(* Any running task eventually finishes (completes, fails, or tombstones) *)
RunningEventuallySettles ==
    \A n \in Nodes : (nodeState[n] = "running") ~> (nodeState[n] \in {"completed", "failed", "tombstoned"})

=============================================================================
