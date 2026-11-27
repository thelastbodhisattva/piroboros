---------------------------- MODULE SetupOverlay ----------------------------
(***************************************************************************)
(* Explicit state machine for SetupOverlay driver                          *)
(* (src/state/overlay.ts, used by src/tui/setup.ts & src/web-server.ts).   *)
(*                                                                         *)
(* Prevents:                                                               *)
(*  - Orphaned/leaked Promises when a new request supersedes an open one   *)
(*  - Hanging forever when opened with an already-aborted AbortSignal      *)
(*  - Double settlement or stale abort clobbering a newer request          *)
(*  - Losing the two-step Escape rule on filtered Choose overlays          *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    MaxRequests     \* Maximum number of requests opened in bounded check

VARIABLES
    nextId,         \* 1..(MaxRequests+1): monotonic request id allocator
    active,         \* 0 if idle, else reqId of the currently active request
    kind,           \* "none" | "choose" | "text" | "secret" | "confirm"
    hasFilter,      \* BOOLEAN: whether active choose request has non-empty filter
    reqStatus       \* [id \in 1..MaxRequests |-> "unborn" | "active" | "resolved" | "rejected"]

vars == <<nextId, active, kind, hasFilter, reqStatus>>

ReqIds == 1..MaxRequests
Kinds == {"none", "choose", "text", "secret", "confirm"}
Statuses == {"unborn", "active", "resolved", "rejected"}

Init ==
    /\ nextId = 1
    /\ active = 0
    /\ kind = "none"
    /\ hasFilter = FALSE
    /\ reqStatus = [id \in ReqIds |-> "unborn"]

(* Open a new request (with preAborted = TRUE or FALSE).
   - If preAborted = TRUE: immediately rejected; does NOT replace active request.
   - If preAborted = FALSE and another request is active: explicitly rejects
     the superseded request before activating the new one (NO ORPHANS!). *)
Open(k, preAborted) ==
    /\ nextId <= MaxRequests
    /\ k \in {"choose", "text", "secret", "confirm"}
    /\ nextId' = nextId + 1
    /\ IF preAborted
       THEN /\ reqStatus' = [reqStatus EXCEPT ![nextId] = "rejected"]
            /\ UNCHANGED <<active, kind, hasFilter>>
       ELSE /\ active' = nextId
            /\ kind' = k
            /\ hasFilter' = FALSE
            /\ reqStatus' =
                IF active # 0
                THEN [reqStatus EXCEPT ![active] = "rejected", ![nextId] = "active"]
                ELSE [reqStatus EXCEPT ![nextId] = "active"]

(* Typing into a Choose overlay sets non-empty filter *)
TypeChooseFilter ==
    /\ active # 0
    /\ kind = "choose"
    /\ hasFilter = FALSE
    /\ hasFilter' = TRUE
    /\ UNCHANGED <<nextId, active, kind, reqStatus>>

(* Submit resolves the currently active request *)
Submit ==
    /\ active # 0
    /\ reqStatus' = [reqStatus EXCEPT ![active] = "resolved"]
    /\ active' = 0
    /\ kind' = "none"
    /\ hasFilter' = FALSE
    /\ UNCHANGED <<nextId>>

(* Escape: on Choose with filter, clears filter first; otherwise rejects active *)
Escape ==
    /\ active # 0
    /\ IF kind = "choose" /\ hasFilter
       THEN /\ hasFilter' = FALSE
            /\ UNCHANGED <<nextId, active, kind, reqStatus>>
       ELSE /\ reqStatus' = [reqStatus EXCEPT ![active] = "rejected"]
            /\ active' = 0
            /\ kind' = "none"
            /\ hasFilter' = FALSE
            /\ UNCHANGED <<nextId>>

(* Abort fires for a specific reqId: only settles if that reqId is still active *)
AbortSignal(id) ==
    /\ id \in ReqIds
    /\ reqStatus[id] \in {"active", "resolved", "rejected"}
    /\ IF active = id
       THEN /\ reqStatus' = [reqStatus EXCEPT ![id] = "rejected"]
            /\ active' = 0
            /\ kind' = "none"
            /\ hasFilter' = FALSE
       ELSE UNCHANGED <<active, kind, hasFilter, reqStatus>>
    /\ UNCHANGED <<nextId>>

(* CancelAll rejects active request if any *)
CancelAll ==
    /\ active # 0
    /\ reqStatus' = [reqStatus EXCEPT ![active] = "rejected"]
    /\ active' = 0
    /\ kind' = "none"
    /\ hasFilter' = FALSE
    /\ UNCHANGED <<nextId>>

(* Explicit stutter when all requests are exhausted and idle (no deadlock) *)
Done ==
    /\ nextId > MaxRequests
    /\ active = 0
    /\ UNCHANGED vars

Next ==
    \/ \E k \in {"choose", "text", "secret", "confirm"}, pa \in BOOLEAN : Open(k, pa)
    \/ TypeChooseFilter
    \/ Submit
    \/ Escape
    \/ \E id \in ReqIds : AbortSignal(id)
    \/ CancelAll
    \/ Done

(* Fairness: a user/caller eventually triggers a settling action (Submit, CancelAll, or Escape on unfiltered overlay) *)
Spec == Init /\ [][Next]_vars /\ WF_vars(Submit \/ CancelAll)

(***************************************************************************)
(* SAFETY INVARIANTS                                                       *)
(***************************************************************************)

TypeOK ==
    /\ nextId \in 1..(MaxRequests + 1)
    /\ active \in 0..MaxRequests
    /\ kind \in Kinds
    /\ hasFilter \in BOOLEAN
    /\ \A id \in ReqIds : reqStatus[id] \in Statuses

(* At most one request is active at any instant *)
AtMostOneActive ==
    Cardinality({id \in ReqIds : reqStatus[id] = "active"}) <= 1

(* Active pointer matches reqStatus exactly: NO ORPHANED REQUESTS *)
NoOrphanedRequests ==
    /\ (active = 0) <=> (\A id \in ReqIds : reqStatus[id] # "active")
    /\ (active # 0) => (reqStatus[active] = "active" /\ kind # "none")
    /\ (active = 0) => (kind = "none" /\ hasFilter = FALSE)
    /\ \A id \in ReqIds : (id < nextId) => (reqStatus[id] # "unborn")
    /\ \A id \in ReqIds : (id >= nextId) => (reqStatus[id] = "unborn")

(* Filter flag can only be true on Choose *)
FilterOnlyOnChoose ==
    hasFilter => (kind = "choose" /\ active # 0)

(* Once settled (resolved or rejected), a request NEVER changes status again *)
NoDoubleSettlement ==
    [][\A id \in ReqIds :
        (reqStatus[id] \in {"resolved", "rejected"}) => (reqStatus'[id] = reqStatus[id])]_vars

(***************************************************************************)
(* TEMPORAL LIVENESS PROPERTIES                                            *)
(***************************************************************************)

(* Every opened request eventually settles *)
EventualSettlement ==
    \A id \in ReqIds : (reqStatus[id] = "active") ~> (reqStatus[id] \in {"resolved", "rejected"})

=============================================================================
