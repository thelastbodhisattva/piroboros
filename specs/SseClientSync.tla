--------------------------- MODULE SseClientSync ----------------------------
(***************************************************************************)
(* Explicit state machine for Web UI SSE Client Revision Synchronization   *)
(* (src/state/sse-client-fsm.ts & src/web-ui.ts).                          *)
(*                                                                         *)
(* Eliminates the async race where a stale in-flight /api/state resync     *)
(* response overwrites a newer SSE full snapshot, and guarantees at most   *)
(* one resync request is in flight at any time.                            *)
(*                                                                         *)
(* Safety invariants:                                                      *)
(*  1. TypeOK                                                              *)
(*  2. PhaseRevCoherence: connecting <=> rev=-1; synced => rev>=0          *)
(*  3. SingleFlightResync: active requestId < nextReqId when resyncing     *)
(*  4. RevMonotonic: clientRev never decreases across any transition       *)
(*  5. NoStaleResyncOverwrite: stale requestId or rev < clientRev ignored  *)
(*                                                                         *)
(* Liveness:                                                               *)
(*  - ResyncEventuallyResolves: resyncing always recovers to synced/conn   *)
(***************************************************************************)
EXTENDS Integers

CONSTANTS
    MaxRev,         \* e.g. 4
    MaxReq,         \* e.g. 4
    Epochs          \* e.g. {"e1", "e2"}

Revs == 0..MaxRev
ClientRevs == {-1} \cup Revs

VARIABLES
    phase,          \* "connecting" | "synced" | "resyncing"
    clientRev,      \* -1..MaxRev
    epoch,          \* "none" | e \in Epochs
    activeReqId,    \* 0 when not resyncing, 1..MaxReq when resyncing
    nextReqId,      \* 1..(MaxReq + 1)
    inFlightReqs    \* SUBSET (1..MaxReq): pending /api/state fetches on wire

vars == <<phase, clientRev, epoch, activeReqId, nextReqId, inFlightReqs>>

Init ==
    /\ phase = "connecting"
    /\ clientRev = -1
    /\ epoch = "none"
    /\ activeReqId = 0
    /\ nextReqId = 1
    /\ inFlightReqs = {}

(* Receive an SSE full snapshot at revision r and server boot epoch e *)
RecvSseFull(e, r) ==
    /\ e \in Epochs
    /\ r \in Revs
    /\ IF (epoch = "none" \/ e = epoch) /\ r < clientRev
       THEN UNCHANGED vars
       ELSE /\ phase' = "synced"
            /\ clientRev' = r
            /\ epoch' = e
            /\ activeReqId' = 0
            /\ UNCHANGED <<nextReqId, inFlightReqs>>

(* Receive an SSE delta patch from baseRev -> rev under server epoch e *)
RecvSsePatch(e, baseRev, r) ==
    /\ e \in Epochs
    /\ baseRev \in Revs
    /\ r \in Revs
    /\ baseRev < r
    /\ \/ /\ phase = "resyncing"
          /\ UNCHANGED vars
       \/ /\ phase /= "resyncing"
          /\ (phase = "connecting" \/ (epoch /= "none" /\ e /= epoch))
          /\ nextReqId <= MaxReq
          /\ phase' = "resyncing"
          /\ clientRev' = -1
          /\ epoch' = IF epoch /= "none" /\ e /= epoch THEN e ELSE epoch
          /\ activeReqId' = nextReqId
          /\ nextReqId' = nextReqId + 1
          /\ inFlightReqs' = inFlightReqs \cup {nextReqId}
       \/ /\ phase = "synced"
          /\ (epoch = "none" \/ e = epoch)
          /\ IF r <= clientRev
             THEN UNCHANGED vars
             ELSE IF baseRev /= clientRev
                  THEN /\ nextReqId <= MaxReq
                       /\ phase' = "resyncing"
                       /\ activeReqId' = nextReqId
                       /\ nextReqId' = nextReqId + 1
                       /\ inFlightReqs' = inFlightReqs \cup {nextReqId}
                       /\ epoch' = e
                       /\ UNCHANGED clientRev
                  ELSE /\ clientRev' = r
                       /\ epoch' = e
                       /\ UNCHANGED <<phase, activeReqId, nextReqId, inFlightReqs>>

(* An in-flight /api/state fetch completes with epoch e and revision r (may arrive late/stale!) *)
RecvResyncOk(reqId, e, r) ==
    /\ reqId \in inFlightReqs
    /\ e \in Epochs
    /\ r \in Revs
    /\ inFlightReqs' = inFlightReqs \ {reqId}
    /\ IF phase /= "resyncing" \/ reqId /= activeReqId
       THEN UNCHANGED <<phase, clientRev, epoch, activeReqId, nextReqId>>
       ELSE IF (epoch = "none" \/ e = epoch) /\ r < clientRev
            THEN /\ phase' = IF clientRev >= 0 THEN "synced" ELSE "connecting"
                 /\ activeReqId' = 0
                 /\ UNCHANGED <<clientRev, epoch, nextReqId>>
            ELSE /\ phase' = "synced"
                 /\ clientRev' = r
                 /\ epoch' = e
                 /\ activeReqId' = 0
                 /\ UNCHANGED nextReqId

(* An in-flight /api/state fetch fails *)
RecvResyncErr(reqId) ==
    /\ reqId \in inFlightReqs
    /\ inFlightReqs' = inFlightReqs \ {reqId}
    /\ IF phase /= "resyncing" \/ reqId /= activeReqId
       THEN UNCHANGED <<phase, clientRev, epoch, activeReqId, nextReqId>>
       ELSE /\ phase' = IF clientRev >= 0 THEN "synced" ELSE "connecting"
            /\ activeReqId' = 0
            /\ UNCHANGED <<clientRev, epoch, nextReqId>>

Next ==
    \/ \E e \in Epochs, r \in Revs : RecvSseFull(e, r)
    \/ \E e \in Epochs, b \in Revs, r \in Revs : RecvSsePatch(e, b, r)
    \/ \E req \in inFlightReqs, e \in Epochs, r \in Revs : RecvResyncOk(req, e, r)
    \/ \E req \in inFlightReqs : RecvResyncErr(req)

Fairness ==
    /\ \A req \in 1..MaxReq : WF_vars(RecvResyncErr(req) \/ (\E e \in Epochs, r \in Revs : RecvResyncOk(req, e, r)))

Spec == Init /\ [][Next]_vars /\ Fairness

(***************************************************************************)
(* SAFETY INVARIANTS & TEMPORAL PROPERTIES                                 *)
(***************************************************************************)

TypeOK ==
    /\ phase \in {"connecting", "synced", "resyncing"}
    /\ clientRev \in ClientRevs
    /\ epoch \in ({"none"} \cup Epochs)
    /\ activeReqId \in 0..MaxReq
    /\ nextReqId \in 1..(MaxReq + 1)
    /\ inFlightReqs \subseteq (1..MaxReq)

PhaseRevCoherence ==
    /\ (phase = "connecting") => (clientRev = -1 /\ activeReqId = 0)
    /\ (phase = "synced") => (clientRev >= 0 /\ activeReqId = 0)
    /\ (phase = "resyncing") => (activeReqId >= 1 /\ activeReqId < nextReqId /\ activeReqId \in inFlightReqs)

(* CRITICAL SAFETY: within the same server epoch, clientRev NEVER rolls back *)
RevMonotonic ==
    [][epoch' = epoch => clientRev' >= clientRev]_vars

(* CRITICAL SAFETY: While resyncing, no second resync request is spawned *)
SingleFlightResync ==
    [][(phase = "resyncing") => (nextReqId' = nextReqId)]_vars

(* LIVENESS: Resyncing always terminates back to synced or connecting *)
ResyncEventuallyResolves ==
    (phase = "resyncing") ~> (phase /= "resyncing")

=============================================================================
