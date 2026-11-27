------------------------------ MODULE AgentTree ------------------------------
(***************************************************************************)
(* Explicit state machine for the Single-Writer Hierarchical Agent Tree    *)
(* (src/state/agent-tree-fsm.ts, integrated into src/runtime.ts,           *)
(* src/guard.ts, src/conclave/pipeline.ts, and src/chat/tools.ts).         *)
(*                                                                         *)
(* Models:                                                                 *)
(*  - Root lifecycle: idle -> running -> (aborting | error | idle)         *)
(*  - Depth-1 subagent spawning with bounded fan-out and per-turn budgets  *)
(*  - Explicit modes & prefix isolation:                                   *)
(*      scout (same-model)  -> prefixMode = "forked"   (root prefix key)   *)
(*      scout (diff-model)  -> prefixMode = "isolated" (distinct key)      *)
(*      verifier            -> prefixMode = "clean"    (distinct key)      *)
(*      writer              -> prefixMode = "isolated" | "forked"          *)
(*  - Single-writer exclusive branch/workspace lease enforcement           *)
(*  - Deterministic root abort/error/end cancellation with zero orphans    *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS
    ChildIds,           \* Finite set of subagent ids, e.g. {c1, c2, c3}
    Branches,           \* Finite set of LayerStore/workspace branch keys, e.g. {"main", "ws1"}
    MaxDepth,           \* Must be 1
    MaxFanOut,          \* Concurrent active children cap, e.g. 2
    MaxSpawns,          \* Per-turn spawn budget, e.g. 3
    MaxSteps,           \* Per-turn step budget, e.g. 4
    MaxTokens           \* Per-turn token unit budget, e.g. 4

VARIABLES
    rootStatus,         \* "idle" | "running" | "aborting" | "error"
    rootWriteBranch,    \* "none" \cup Branches
    childStatus,        \* [c \in ChildIds |-> "unspawned" | "running" | "completed" | "failed" | "cancelled"]
    childDepth,         \* [c \in ChildIds |-> 0..MaxDepth]
    childMode,          \* [c \in ChildIds |-> "none" | "scout" | "verifier" | "writer"]
    childSameModel,     \* [c \in ChildIds |-> BOOLEAN]
    childPrefixMode,    \* [c \in ChildIds |-> "none" | "forked" | "clean" | "isolated"]
    childPrefixKey,     \* [c \in ChildIds |-> "none" | "root_key" | "clean_key" | "iso_key"]
    childBranch,        \* [c \in ChildIds |-> "none" \cup Branches]
    childSteps,         \* [c \in ChildIds |-> 0..MaxSteps]
    childTokens,        \* [c \in ChildIds |-> 0..MaxTokens]
    writeLease,         \* [b \in Branches |-> "none" | "root" \cup ChildIds]
    spawnsUsed,         \* 0..MaxSpawns
    stepsUsed,          \* 0..MaxSteps
    tokensUsed          \* 0..MaxTokens

vars == <<
    rootStatus, rootWriteBranch, childStatus, childDepth, childMode,
    childSameModel, childPrefixMode, childPrefixKey, childBranch,
    childSteps, childTokens, writeLease, spawnsUsed, stepsUsed, tokensUsed
>>

RootStatuses == {"idle", "running", "aborting", "error"}
ChildStatuses == {"unspawned", "running", "completed", "failed", "cancelled"}
TerminalChildStatuses == {"completed", "failed", "cancelled"}
Modes == {"none", "scout", "verifier", "writer"}
PrefixModes == {"none", "forked", "clean", "isolated"}
PrefixKeys == {"none", "root_key", "clean_key", "iso_key"}

RunningChildren == {c \in ChildIds : childStatus[c] = "running"}
SpawnedChildren == {c \in ChildIds : childStatus[c] # "unspawned"}

IsPrefixOrSame(a, b) ==
    \/ a = b
    \/ (a = "main" /\ b = "main/sub")

BranchesOverlap(b1, b2) ==
    IsPrefixOrSame(b1, b2) \/ IsPrefixOrSame(b2, b1)

ValidPrefixFor(m, sameModel, pMode, pKey) ==
    \/ (m = "scout" /\ sameModel /\ pMode = "forked" /\ pKey = "root_key")
    \/ (m = "scout" /\ ~sameModel /\ pMode = "isolated" /\ pKey = "iso_key")
    \/ (m = "verifier" /\ pMode = "clean" /\ pKey = "clean_key")
    \/ (m = "writer" /\ sameModel /\ pMode = "forked" /\ pKey = "root_key")
    \/ (m = "writer" /\ pMode = "isolated" /\ pKey = "iso_key")

Init ==
    /\ rootStatus = "idle"
    /\ rootWriteBranch = "none"
    /\ childStatus = [c \in ChildIds |-> "unspawned"]
    /\ childDepth = [c \in ChildIds |-> 0]
    /\ childMode = [c \in ChildIds |-> "none"]
    /\ childSameModel = [c \in ChildIds |-> TRUE]
    /\ childPrefixMode = [c \in ChildIds |-> "none"]
    /\ childPrefixKey = [c \in ChildIds |-> "none"]
    /\ childBranch = [c \in ChildIds |-> "none"]
    /\ childSteps = [c \in ChildIds |-> 0]
    /\ childTokens = [c \in ChildIds |-> 0]
    /\ writeLease = [b \in Branches |-> "none"]
    /\ spawnsUsed = 0
    /\ stepsUsed = 0
    /\ tokensUsed = 0

(* 1. Start a new root turn (resets per-turn spawn/step/token budgets) *)
StartRootTurn ==
    /\ rootStatus = "idle"
    /\ RunningChildren = {}
    /\ rootStatus' = "running"
    /\ rootWriteBranch' = "none"
    /\ childStatus' = [c \in ChildIds |-> "unspawned"]
    /\ childDepth' = [c \in ChildIds |-> 0]
    /\ childMode' = [c \in ChildIds |-> "none"]
    /\ childSameModel' = [c \in ChildIds |-> TRUE]
    /\ childPrefixMode' = [c \in ChildIds |-> "none"]
    /\ childPrefixKey' = [c \in ChildIds |-> "none"]
    /\ childBranch' = [c \in ChildIds |-> "none"]
    /\ childSteps' = [c \in ChildIds |-> 0]
    /\ childTokens' = [c \in ChildIds |-> 0]
    /\ writeLease' = [b \in Branches |-> "none"]
    /\ spawnsUsed' = 0
    /\ stepsUsed' = 0
    /\ tokensUsed' = 0

(* 2. Root acquires exclusive write lease on an unlocked non-overlapping branch *)
RootAcquireLease(b) ==
    /\ b \in Branches
    /\ rootStatus = "running"
    /\ \A x \in Branches : BranchesOverlap(x, b) => writeLease[x] \in {"none", "root"}
    /\ rootWriteBranch' = b
    /\ writeLease' = [x \in Branches |->
        IF x = b THEN "root"
        ELSE IF x = rootWriteBranch /\ writeLease[x] = "root" THEN "none"
        ELSE writeLease[x]]
    /\ UNCHANGED <<rootStatus, childStatus, childDepth, childMode, childSameModel,
                   childPrefixMode, childPrefixKey, childBranch, childSteps,
                   childTokens, spawnsUsed, stepsUsed, tokensUsed>>

(* 3. Root releases its current write lease *)
RootReleaseLease(b) ==
    /\ b \in Branches
    /\ writeLease[b] = "root"
    /\ rootWriteBranch' = IF rootWriteBranch = b THEN "none" ELSE rootWriteBranch
    /\ writeLease' = [writeLease EXCEPT ![b] = "none"]
    /\ UNCHANGED <<rootStatus, childStatus, childDepth, childMode, childSameModel,
                   childPrefixMode, childPrefixKey, childBranch, childSteps,
                   childTokens, spawnsUsed, stepsUsed, tokensUsed>>

(* 4. Spawn a read-only scout or clean-context verifier at depth 1 (0 write leases) *)
SpawnReadOnly(c, m, sameModel, pMode, pKey) ==
    /\ c \in ChildIds
    /\ m \in {"scout", "verifier"}
    /\ rootStatus = "running"
    /\ childStatus[c] = "unspawned"
    /\ MaxDepth >= 1
    /\ Cardinality(RunningChildren) < MaxFanOut
    /\ spawnsUsed + 1 <= MaxSpawns
    /\ ValidPrefixFor(m, sameModel, pMode, pKey)
    /\ childStatus' = [childStatus EXCEPT ![c] = "running"]
    /\ childDepth' = [childDepth EXCEPT ![c] = 1]
    /\ childMode' = [childMode EXCEPT ![c] = m]
    /\ childSameModel' = [childSameModel EXCEPT ![c] = sameModel]
    /\ childPrefixMode' = [childPrefixMode EXCEPT ![c] = pMode]
    /\ childPrefixKey' = [childPrefixKey EXCEPT ![c] = pKey]
    /\ childBranch' = [childBranch EXCEPT ![c] = "none"]
    /\ spawnsUsed' = spawnsUsed + 1
    /\ UNCHANGED <<rootStatus, rootWriteBranch, childSteps, childTokens, writeLease, stepsUsed, tokensUsed>>

(* 5. Spawn a write-capable subagent holding an exclusive branch write lease *)
SpawnWriter(c, b, sameModel, pMode, pKey) ==
    /\ c \in ChildIds
    /\ b \in Branches
    /\ rootStatus = "running"
    /\ childStatus[c] = "unspawned"
    /\ MaxDepth >= 1
    /\ Cardinality(RunningChildren) < MaxFanOut
    /\ spawnsUsed + 1 <= MaxSpawns
    /\ \A x \in Branches : BranchesOverlap(x, b) => writeLease[x] = "none"
    /\ ValidPrefixFor("writer", sameModel, pMode, pKey)
    /\ childStatus' = [childStatus EXCEPT ![c] = "running"]
    /\ childDepth' = [childDepth EXCEPT ![c] = 1]
    /\ childMode' = [childMode EXCEPT ![c] = "writer"]
    /\ childSameModel' = [childSameModel EXCEPT ![c] = sameModel]
    /\ childPrefixMode' = [childPrefixMode EXCEPT ![c] = pMode]
    /\ childPrefixKey' = [childPrefixKey EXCEPT ![c] = pKey]
    /\ childBranch' = [childBranch EXCEPT ![c] = b]
    /\ writeLease' = [writeLease EXCEPT ![b] = c]
    /\ spawnsUsed' = spawnsUsed + 1
    /\ UNCHANGED <<rootStatus, rootWriteBranch, childSteps, childTokens, stepsUsed, tokensUsed>>

(* 6. Charge 1 step + 1 token unit to a running child; cancel & release lease if budget exceeded *)
RecordUsage(c) ==
    /\ c \in ChildIds
    /\ childStatus[c] = "running"
    /\ IF stepsUsed + 1 <= MaxSteps /\ tokensUsed + 1 <= MaxTokens
       THEN /\ stepsUsed' = stepsUsed + 1
            /\ tokensUsed' = tokensUsed + 1
            /\ childSteps' = [childSteps EXCEPT ![c] = childSteps[c] + 1]
            /\ childTokens' = [childTokens EXCEPT ![c] = childTokens[c] + 1]
            /\ UNCHANGED <<rootStatus, rootWriteBranch, childStatus, childDepth, childMode,
                           childSameModel, childPrefixMode, childPrefixKey, childBranch,
                           writeLease, spawnsUsed>>
       ELSE /\ childStatus' = [childStatus EXCEPT ![c] = "cancelled"]
            /\ childBranch' = [childBranch EXCEPT ![c] = "none"]
            /\ writeLease' = [b \in Branches |-> IF writeLease[b] = c THEN "none" ELSE writeLease[b]]
            /\ UNCHANGED <<rootStatus, rootWriteBranch, childDepth, childMode, childSameModel,
                           childPrefixMode, childPrefixKey, childSteps, childTokens,
                           spawnsUsed, stepsUsed, tokensUsed>>

(* 7. Settle a running child to completed | failed | cancelled and atomically release any lease *)
SettleChild(c, targetStatus) ==
    /\ c \in ChildIds
    /\ targetStatus \in TerminalChildStatuses
    /\ childStatus[c] = "running"
    /\ childStatus' = [childStatus EXCEPT ![c] = targetStatus]
    /\ childBranch' = [childBranch EXCEPT ![c] = "none"]
    /\ writeLease' = [b \in Branches |-> IF writeLease[b] = c THEN "none" ELSE writeLease[b]]
    /\ UNCHANGED <<rootStatus, rootWriteBranch, childDepth, childMode, childSameModel,
                   childPrefixMode, childPrefixKey, childSteps, childTokens,
                   spawnsUsed, stepsUsed, tokensUsed>>

(* 8. Root abort / error / end turn: deterministically cancel all active children & release all leases *)
RootTerminate(nextStatus) ==
    /\ rootStatus = "running"
    /\ nextStatus \in {"aborting", "error", "idle"}
    /\ rootStatus' = nextStatus
    /\ rootWriteBranch' = "none"
    /\ childStatus' = [c \in ChildIds |-> IF childStatus[c] = "running" THEN "cancelled" ELSE childStatus[c]]
    /\ childBranch' = [c \in ChildIds |-> "none"]
    /\ writeLease' = [b \in Branches |-> "none"]
    /\ UNCHANGED <<childDepth, childMode, childSameModel, childPrefixMode, childPrefixKey,
                   childSteps, childTokens, spawnsUsed, stepsUsed, tokensUsed>>

(* 9. Settle aborting/error root back to idle *)
FinishRootAbort ==
    /\ rootStatus \in {"aborting", "error"}
    /\ rootStatus' = "idle"
    /\ rootWriteBranch' = "none"
    /\ writeLease' = [b \in Branches |-> "none"]
    /\ UNCHANGED <<childStatus, childDepth, childMode, childSameModel, childPrefixMode,
                   childPrefixKey, childBranch, childSteps, childTokens,
                   spawnsUsed, stepsUsed, tokensUsed>>

Next ==
    \/ StartRootTurn
    \/ \E b \in Branches : RootAcquireLease(b)
    \/ \E b \in Branches : RootReleaseLease(b)
    \/ \E c \in ChildIds, m \in {"scout", "verifier"}, sm \in BOOLEAN, pm \in PrefixModes, pk \in PrefixKeys :
        SpawnReadOnly(c, m, sm, pm, pk)
    \/ \E c \in ChildIds, b \in Branches, sm \in BOOLEAN, pm \in PrefixModes, pk \in PrefixKeys :
        SpawnWriter(c, b, sm, pm, pk)
    \/ \E c \in ChildIds : RecordUsage(c)
    \/ \E c \in ChildIds, s \in TerminalChildStatuses : SettleChild(c, s)
    \/ \E ns \in {"aborting", "error", "idle"} : RootTerminate(ns)
    \/ FinishRootAbort

Spec ==
    /\ Init
    /\ [][Next]_vars
    /\ \A c \in ChildIds : WF_vars(SettleChild(c, "completed") \/ SettleChild(c, "failed") \/ SettleChild(c, "cancelled"))
    /\ WF_vars(FinishRootAbort)

(***************************************************************************)
(* 6 SAFETY INVARIANTS + 1 LIVENESS PROPERTY                               *)
(***************************************************************************)

TypeOK ==
    /\ rootStatus \in RootStatuses
    /\ rootWriteBranch \in ({"none"} \cup Branches)
    /\ \A c \in ChildIds : childStatus[c] \in ChildStatuses
    /\ \A c \in ChildIds : childDepth[c] \in 0..MaxDepth
    /\ \A c \in ChildIds : childMode[c] \in Modes
    /\ \A c \in ChildIds : childSameModel[c] \in BOOLEAN
    /\ \A c \in ChildIds : childPrefixMode[c] \in PrefixModes
    /\ \A c \in ChildIds : childPrefixKey[c] \in PrefixKeys
    /\ \A c \in ChildIds : childBranch[c] \in ({"none"} \cup Branches)
    /\ \A c \in ChildIds : childSteps[c] \in 0..MaxSteps
    /\ \A c \in ChildIds : childTokens[c] \in 0..MaxTokens
    /\ \A b \in Branches : writeLease[b] \in ({"none", "root"} \cup ChildIds)
    /\ spawnsUsed \in 0..MaxSpawns
    /\ stepsUsed \in 0..MaxSteps
    /\ tokensUsed \in 0..MaxTokens

(* 1. MaxDepthBounded: depth never exceeds 1 *)
MaxDepthBounded ==
    /\ MaxDepth <= 1
    /\ \A c \in ChildIds : childDepth[c] <= 1

(* 2. MaxFanOutBounded: concurrent running children never exceed MaxFanOut *)
MaxFanOutBounded ==
    Cardinality(RunningChildren) <= MaxFanOut

(* 3. SingleWriterPerBranch: <= 1 exclusive writer per non-overlapping subtree; read-only modes hold 0 leases *)
SingleWriterPerBranch ==
    /\ \A b1, b2 \in Branches :
        (b1 # b2 /\ BranchesOverlap(b1, b2)) => (writeLease[b1] = "none" \/ writeLease[b2] = "none")
    /\ \A b \in Branches :
        (writeLease[b] = "root") => (rootStatus = "running" /\ rootWriteBranch = b)
    /\ \A b \in Branches, c \in ChildIds :
        (writeLease[b] = c) => (childStatus[c] = "running" /\ childMode[c] = "writer" /\ childBranch[c] = b)
    /\ \A c \in ChildIds :
        (childMode[c] \in {"scout", "verifier"}) => (childBranch[c] = "none")
    /\ \A c \in ChildIds :
        (childStatus[c] = "running" /\ childMode[c] = "writer") =>
            (childBranch[c] \in Branches /\ writeLease[childBranch[c]] = c)
    /\ \A c \in ChildIds :
        (childStatus[c] # "running") => (childBranch[c] = "none")

(* 4. BudgetBounded: per-turn spawns, steps, and tokens never exceed caps *)
BudgetBounded ==
    /\ spawnsUsed <= MaxSpawns
    /\ stepsUsed <= MaxSteps
    /\ tokensUsed <= MaxTokens
    /\ \A c \in ChildIds : childSteps[c] <= MaxSteps /\ childTokens[c] <= MaxTokens

(* 5. PrefixModeCoherence: forked scouts share root_key; verifiers use clean_key; no key collision *)
PrefixModeCoherence ==
    \A c \in ChildIds :
        (childStatus[c] # "unspawned") =>
            ValidPrefixFor(childMode[c], childSameModel[c], childPrefixMode[c], childPrefixKey[c])

(* 6. NoOrphanSubagents: root non-running implies 0 running children and 0 held write leases *)
NoOrphanSubagents ==
    (rootStatus # "running") =>
        (RunningChildren = {} /\ \A b \in Branches : writeLease[b] = "none")

(* 7. EventualTermination (Liveness): every running child eventually reaches a terminal state *)
EventualTermination ==
    \A c \in ChildIds : (childStatus[c] = "running") ~> (childStatus[c] \in TerminalChildStatuses)

=============================================================================
