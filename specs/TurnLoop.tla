----------------------------- MODULE TurnLoop -----------------------------
(***************************************************************************)
(* Explicit state machine for TurnLoop lifecycle & drain scheduler         *)
(* (src/state/turn-loop.ts, used by src/chat/turn.ts & compactloop.ts).    *)
(*                                                                         *)
(* Eliminates start-while-stopping concurrent drain races and              *)
(* double-unsubscribe leaks by modeling explicit lifecycle phases:         *)
(*   stopped -> idle <-> running <-> running_dirty                         *)
(*   running | running_dirty -> stopping -> stopped                        *)
(*   stopping -> stopping_restart -> running                               *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS MaxEvents

VARIABLES
    state,          \* "stopped" | "idle" | "running" | "running_dirty" | "stopping" | "stopping_restart"
    subscribed,     \* BOOLEAN: whether harness commit subscription is active
    activePasses,   \* 0..1: number of concurrently executing pass() calls
    eventsEmitted,  \* 0..MaxEvents: total wake events emitted while active
    eventsDrained,  \* 0..MaxEvents: events observed by start of a pass
    haltAborted     \* BOOLEAN: current AbortController signal state

vars == <<state, subscribed, activePasses, eventsEmitted, eventsDrained, haltAborted>>

States == {
    "stopped", "idle", "running", "running_dirty",
    "stopping", "stopping_restart", "exclusive_stopped", "exclusive_starting"
}

Init ==
    /\ state = "stopped"
    /\ subscribed = FALSE
    /\ activePasses = 0
    /\ eventsEmitted = 0
    /\ eventsDrained = 0
    /\ haltAborted = TRUE

(* Start the loop *)
Start ==
    \/ /\ state = "stopped"
       /\ state' = "running"
       /\ subscribed' = TRUE
       /\ activePasses' = 1
       /\ haltAborted' = FALSE
       /\ eventsDrained' = eventsEmitted
       /\ UNCHANGED <<eventsEmitted>>
    \/ /\ state = "stopping"
       \* Explicit restart-after-stop: wait for current pass to exit,
       \* do NOT launch a second concurrent pass!
       /\ state' = "stopping_restart"
       /\ UNCHANGED <<subscribed, activePasses, eventsEmitted, eventsDrained, haltAborted>>
    \/ /\ state = "exclusive_stopped"
       \* Queued start during runExclusive() from stopped: wait for gate to release!
       /\ state' = "exclusive_starting"
       /\ UNCHANGED <<subscribed, activePasses, eventsEmitted, eventsDrained, haltAborted>>

(* Stop the loop (idempotent when already stopped/stopping) *)
Stop ==
    \/ /\ state = "idle"
       /\ state' = "stopped"
       /\ subscribed' = FALSE
       /\ haltAborted' = TRUE
       /\ UNCHANGED <<activePasses, eventsEmitted, eventsDrained>>
    \/ /\ state \in {"running", "running_dirty"}
       /\ state' = "stopping"
       /\ subscribed' = FALSE
       /\ haltAborted' = TRUE
       /\ UNCHANGED <<activePasses, eventsEmitted, eventsDrained>>
    \/ /\ state = "stopping_restart"
       /\ state' = "stopping"
       /\ UNCHANGED <<subscribed, activePasses, eventsEmitted, eventsDrained, haltAborted>>
    \/ /\ state = "exclusive_starting"
       /\ state' = "exclusive_stopped"
       /\ UNCHANGED <<subscribed, activePasses, eventsEmitted, eventsDrained, haltAborted>>

(* Enter imperative runExclusive() section *)
ExclusiveEnter ==
    /\ activePasses = 0
    /\ \/ /\ state = "idle"
          /\ state' = "running"
          /\ activePasses' = 1
          /\ UNCHANGED <<subscribed, eventsEmitted, eventsDrained, haltAborted>>
       \/ /\ state = "stopped"
          /\ state' = "exclusive_stopped"
          /\ activePasses' = 1
          /\ UNCHANGED <<subscribed, eventsEmitted, eventsDrained, haltAborted>>

(* Commit / external wake arrives while active *)
Wake ==
    /\ eventsEmitted < MaxEvents
    /\ state \in {"idle", "running", "running_dirty"}
    /\ eventsEmitted' = eventsEmitted + 1
    /\ IF state = "idle"
       THEN /\ state' = "running"
            /\ activePasses' = 1
            /\ eventsDrained' = eventsEmitted + 1
       ELSE /\ state' = "running_dirty"
            /\ UNCHANGED <<activePasses, eventsDrained>>
    /\ UNCHANGED <<subscribed, haltAborted>>

(* Active pass() or runExclusive() finishes *)
PassComplete ==
    /\ activePasses = 1
    /\ \/ /\ state = "running"
          /\ state' = "idle"
          /\ activePasses' = 0
          /\ UNCHANGED <<subscribed, eventsEmitted, eventsDrained, haltAborted>>
       \/ /\ state = "running_dirty"
          \* Immediately begin next serial pass; activePasses stays 1
          /\ state' = "running"
          /\ activePasses' = 1
          /\ eventsDrained' = eventsEmitted
          /\ UNCHANGED <<subscribed, eventsEmitted, haltAborted>>
       \/ /\ state \in {"stopping", "exclusive_stopped"}
          /\ state' = "stopped"
          /\ activePasses' = 0
          /\ UNCHANGED <<subscribed, eventsEmitted, eventsDrained, haltAborted>>
       \/ /\ state \in {"stopping_restart", "exclusive_starting"}
          \* Cleanly re-subscribe with fresh AbortController and start one pass
          /\ state' = "running"
          /\ subscribed' = TRUE
          /\ activePasses' = 1
          /\ haltAborted' = FALSE
          /\ eventsDrained' = eventsEmitted
          /\ UNCHANGED <<eventsEmitted>>

Next ==
    \/ Start
    \/ Stop
    \/ ExclusiveEnter
    \/ Wake
    \/ PassComplete

Spec == Init /\ [][Next]_vars /\ WF_vars(PassComplete)

(***************************************************************************)
(* SAFETY INVARIANTS                                                       *)
(***************************************************************************)

TypeOK ==
    /\ state \in States
    /\ subscribed \in BOOLEAN
    /\ activePasses \in 0..1
    /\ eventsEmitted \in 0..MaxEvents
    /\ eventsDrained \in 0..MaxEvents
    /\ haltAborted \in BOOLEAN

(* Never two concurrent pass() or runExclusive() executions *)
AtMostOnePass ==
    /\ activePasses <= 1
    /\ (activePasses = 1) <=> (state \in {"running", "running_dirty", "stopping", "stopping_restart", "exclusive_stopped", "exclusive_starting"})

(* Subscription is live iff loop is in an active state *)
SubscriptionInvariant ==
    subscribed <=> (state \in {"idle", "running", "running_dirty"})

(* Halt signal is aborted iff loop is stopped or stopping *)
HaltSignalInvariant ==
    haltAborted <=> (state \in {"stopped", "stopping", "stopping_restart", "exclusive_stopped", "exclusive_starting"})

(* Whenever idle, all emitted events have been drained *)
IdleMeansDrained ==
    state = "idle" => eventsDrained = eventsEmitted

(***************************************************************************)
(* TEMPORAL LIVENESS PROPERTIES                                            *)
(***************************************************************************)

(* A dirty running loop eventually drains or stops *)
DirtyEventuallyDrains ==
    (state = "running_dirty") ~> (state \in {"idle", "stopped", "stopping", "running"})

(* Stopping eventually completes (never hangs) *)
StoppingEventuallyCompletes ==
    (state = "stopping") ~> (state \in {"stopped", "running"})

=============================================================================
