------------------------ MODULE BroadcastCoordinator ------------------------
(***************************************************************************)
(* Explicit state machine for Piroboros Web Server Snapshot & SSE          *)
(* Broadcast Coordinator (src/state/broadcast.ts).                         *)
(*                                                                         *)
(* Models:                                                                 *)
(*  - Monotone dirty lattice: Clean < MetaDirty < DurableDirty             *)
(*  - Single-flight flush phases:                                          *)
(*      Idle, ScheduledMicrotask, ScheduledTimer, Flushing,                *)
(*      FlushingPending                                                    *)
(*  - Per-client delivered revision tracking so connecting a new SSE       *)
(*    client NEVER overwrites the baseline for already-connected clients   *)
(*  - Patch baseRev validation so clients never apply a delta with a gap   *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Clients,        \* Finite set of possible SSE clients, e.g. {c1, c2}
    MaxVersion      \* Bound on server state mutations for finite model check

VARIABLES
    serverVer,      \* Monotonic ground-truth version of server state (0..MaxVersion)
    durableVer,     \* Ground-truth version of durable SQLite slice
    cachedDurVer,   \* Durable version reflected in cachedDurable
    cachedRev,      \* Monotonic revision number of cachedSnapshot
    cachedVer,      \* Server version captured in cachedSnapshot
    dirty,          \* "clean" | "meta" | "durable"
    phase,          \* "idle" | "microtask" | "timer" | "flushing" | "flushing_pending"
    flushBaseRev,   \* Revision at which current flush started (0 when not flushing)
    flushTargetVer, \* Server version snapshotted during an active flush
    broadcastRev,   \* Last revision broadcast to connected clients
    connected,      \* Subset of Clients currently connected via SSE
    clientRev,      \* [c \in Clients |-> rev last observed by client c, 0 if disconnected]
    clientVer,      \* [c \in Clients |-> serverVer reflected in client c's state]
    activeFlushes   \* Count of concurrent flush operations (must stay <= 1)

vars == <<serverVer, durableVer, cachedDurVer, cachedRev, cachedVer, dirty,
          phase, flushBaseRev, flushTargetVer, broadcastRev, connected,
          clientRev, clientVer, activeFlushes>>

DirtyLevels == {"clean", "meta", "durable"}
Phases == {"idle", "microtask", "timer", "flushing", "flushing_pending"}

DirtyRank(d) ==
    CASE d = "clean"   -> 0
      [] d = "meta"    -> 1
      [] d = "durable" -> 2

MaxDirty(a, b) == IF DirtyRank(a) >= DirtyRank(b) THEN a ELSE b

Init ==
    /\ serverVer = 0
    /\ durableVer = 0
    /\ cachedDurVer = 0
    /\ cachedRev = 1
    /\ cachedVer = 0
    /\ dirty = "clean"
    /\ phase = "idle"
    /\ flushBaseRev = 0
    /\ flushTargetVer = 0
    /\ broadcastRev = 1
    /\ connected = {}
    /\ clientRev = [c \in Clients |-> 0]
    /\ clientVer = [c \in Clients |-> 0]
    /\ activeFlushes = 0

(* Schedule transition helper *)
SchedulePhase(p, immediate) ==
    CASE p = "idle"             -> IF immediate THEN "microtask" ELSE "timer"
      [] p = "timer"            -> IF immediate THEN "microtask" ELSE "timer"
      [] p = "microtask"        -> "microtask"
      [] p = "flushing"         -> "flushing_pending"
      [] p = "flushing_pending" -> "flushing_pending"

(* 1. In-memory metadata mutation (e.g. /theme, /status, appearance) *)
MutateMeta ==
    /\ serverVer < MaxVersion
    /\ serverVer' = serverVer + 1
    /\ dirty' = MaxDirty(dirty, "meta")
    /\ phase' = IF connected = {} THEN phase ELSE SchedulePhase(phase, TRUE)
    /\ UNCHANGED <<durableVer, cachedDurVer, cachedRev, cachedVer,
                   flushBaseRev, flushTargetVer, broadcastRev, connected,
                   clientRev, clientVer, activeFlushes>>

(* 2. Durable SQLite commit (e.g. chat turn, pending item, conclave progress) *)
MutateDurable ==
    /\ serverVer < MaxVersion
    /\ serverVer' = serverVer + 1
    /\ durableVer' = serverVer + 1
    /\ dirty' = "durable"
    /\ phase' = IF connected = {} THEN phase ELSE SchedulePhase(phase, FALSE)
    /\ UNCHANGED <<cachedDurVer, cachedRev, cachedVer,
                   flushBaseRev, flushTargetVer, broadcastRev, connected,
                   clientRev, clientVer, activeFlushes>>

(* 3. New SSE client connects: gets full snapshot, NEVER advances broadcastRev
      past existing clients that are still behind! *)
ClientConnect(c) ==
    /\ c \notin connected
    /\ connected' = connected \cup {c}
    /\ IF dirty = "clean"
       THEN \* Serve warm cachedSnapshot directly
            /\ clientRev' = [clientRev EXCEPT ![c] = cachedRev]
            /\ clientVer' = [clientVer EXCEPT ![c] = cachedVer]
            /\ broadcastRev' = IF connected = {} /\ phase = "idle"
                               THEN cachedRev ELSE broadcastRev
            /\ UNCHANGED <<cachedDurVer, cachedRev, cachedVer, dirty, phase>>
       ELSE \* Build fresh snapshot for the joining client, but do NOT clobber
            \* broadcastRev for older connected clients! Instead ensure a flush
            \* is scheduled so older clients receive the update too.
            /\ cachedDurVer' = IF dirty = "durable" THEN durableVer ELSE cachedDurVer
            /\ cachedRev' = cachedRev + 1
            /\ cachedVer' = serverVer
            /\ dirty' = "clean"
            /\ clientRev' = [clientRev EXCEPT ![c] = cachedRev + 1]
            /\ clientVer' = [clientVer EXCEPT ![c] = serverVer]
            /\ broadcastRev' = IF connected = {} /\ phase = "idle"
                               THEN cachedRev + 1 ELSE broadcastRev
            /\ phase' = IF connected # {}
                        THEN SchedulePhase(phase, TRUE)
                        ELSE phase
    /\ UNCHANGED <<serverVer, durableVer, flushBaseRev, flushTargetVer, activeFlushes>>

(* 4. SSE client disconnects *)
ClientDisconnect(c) ==
    /\ c \in connected
    /\ connected' = connected \ {c}
    /\ clientRev' = [clientRev EXCEPT ![c] = 0]
    /\ clientVer' = [clientVer EXCEPT ![c] = 0]
    /\ UNCHANGED <<serverVer, durableVer, cachedDurVer, cachedRev, cachedVer,
                   dirty, phase, flushBaseRev, flushTargetVer, broadcastRev, activeFlushes>>

(* 5. Scheduled flush begins (single-flight guard: only from microtask or timer) *)
StartFlush ==
    /\ phase \in {"microtask", "timer"}
    /\ IF connected = {}
       THEN /\ phase' = "idle"
            /\ UNCHANGED <<flushBaseRev, flushTargetVer, activeFlushes,
                           cachedDurVer, cachedRev, cachedVer, dirty>>
       ELSE /\ activeFlushes = 0
            /\ activeFlushes' = 1
            /\ phase' = "flushing"
            /\ flushBaseRev' = broadcastRev
            /\ IF dirty = "clean"
               THEN /\ flushTargetVer' = cachedVer
                    /\ UNCHANGED <<cachedDurVer, cachedRev, cachedVer, dirty>>
               ELSE /\ cachedDurVer' = IF dirty = "durable" THEN durableVer ELSE cachedDurVer
                    /\ cachedRev' = cachedRev + 1
                    /\ cachedVer' = serverVer
                    /\ flushTargetVer' = serverVer
                    /\ dirty' = "clean"
    /\ UNCHANGED <<serverVer, durableVer, broadcastRev, connected, clientRev, clientVer>>

(* FinishFlushOk models successful delivery or an invariant-preserving no-op diff. *)
FinishFlushOk ==
    /\ phase \in {"flushing", "flushing_pending"}
    /\ activeFlushes = 1
    /\ activeFlushes' = 0
    /\ \/ /\ broadcastRev' = cachedRev
          /\ clientRev' = [c \in Clients |->
                              IF c \in connected /\ clientRev[c] < cachedRev
                              THEN cachedRev
                              ELSE clientRev[c]]
          /\ clientVer' = [c \in Clients |->
                              IF c \in connected /\ clientRev[c] < cachedRev
                              THEN cachedVer
                              ELSE clientVer[c]]
          /\ phase' = IF (phase = "flushing_pending" \/ dirty # "clean") /\ connected # {}
                      THEN "microtask"
                      ELSE "idle"
       \/ \* No-op diff: every connected client already reflects cachedVer
          /\ \A c \in connected : clientVer[c] = cachedVer
          /\ UNCHANGED <<broadcastRev, clientRev, clientVer>>
          /\ phase' = IF (phase = "flushing_pending" \/ dirty # "clean") /\ connected # {}
                      THEN "microtask"
                      ELSE "idle"
    /\ flushBaseRev' = 0
    /\ flushTargetVer' = 0
    /\ UNCHANGED <<serverVer, durableVer, cachedDurVer, cachedRev, cachedVer, dirty, connected>>

(* FinishFlushError models transient flush failure -> bounded timer backoff without mutating cachedRev. *)
FinishFlushError ==
    /\ phase \in {"flushing", "flushing_pending"}
    /\ activeFlushes = 1
    /\ activeFlushes' = 0
    /\ phase' = IF connected # {} THEN "timer" ELSE "idle"
    /\ flushBaseRev' = 0
    /\ flushTargetVer' = 0
    /\ UNCHANGED <<serverVer, durableVer, cachedDurVer, cachedRev, cachedVer, dirty,
                   broadcastRev, connected, clientRev, clientVer>>

Next ==
    \/ MutateMeta
    \/ MutateDurable
    \/ \E c \in Clients : ClientConnect(c)
    \/ \E c \in Clients : ClientDisconnect(c)
    \/ StartFlush
    \/ FinishFlushOk
    \/ FinishFlushError

(* Fairness: scheduled flushes eventually run and succeed *)
Fairness ==
    /\ WF_vars(StartFlush)
    /\ SF_vars(FinishFlushOk)

Spec == Init /\ [][Next]_vars /\ Fairness

(***************************************************************************)
(* SAFETY INVARIANTS                                                       *)
(***************************************************************************)

TypeOK ==
    /\ serverVer \in 0..MaxVersion
    /\ durableVer \in 0..MaxVersion
    /\ cachedDurVer \in 0..MaxVersion
    /\ cachedRev \in Nat
    /\ cachedVer \in 0..MaxVersion
    /\ dirty \in DirtyLevels
    /\ phase \in Phases
    /\ broadcastRev \in Nat
    /\ connected \subseteq Clients
    /\ activeFlushes \in 0..1

(* Never more than one concurrent flush *)
SingleFlightFlush ==
    /\ activeFlushes <= 1
    /\ (activeFlushes = 1) <=> (phase \in {"flushing", "flushing_pending"})

(* A clean cache must reflect the latest durable and server versions *)
CleanMeansFresh ==
    dirty = "clean" => (cachedVer = serverVer /\ cachedDurVer = durableVer)

(* No connected client ever observes a revision higher than cachedRev or 0 *)
ClientsHaveValidRev ==
    \A c \in connected : clientRev[c] >= 1 /\ clientRev[c] <= cachedRev

(* Broadcast rev never exceeds cachedRev *)
BroadcastBounded == broadcastRev <= cachedRev

(* Safety: once a client is connected, its revision never decreases *)
MonotonicClientRev ==
    [][\A c \in Clients : (c \in connected /\ c \in connected') => clientRev'[c] >= clientRev[c]]_vars

(***************************************************************************)
(* TEMPORAL LIVENESS PROPERTIES                                            *)
(***************************************************************************)

(* Every connected client eventually converges to the latest server version
   (unless it disconnects) — proves NO LOST UPDATES! *)
NoLostUpdates ==
    \A c \in Clients :
        \A v \in 0..MaxVersion :
            (c \in connected /\ serverVer = v) ~> (c \notin connected \/ clientVer[c] >= v)

(* An active flush eventually completes *)
FlushEventuallyCompletes ==
    (phase \in {"flushing", "flushing_pending"}) ~> (activeFlushes = 0)

=============================================================================
