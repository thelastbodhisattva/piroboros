--------------------------- MODULE LayerLifecycle ---------------------------
(***************************************************************************)
(* Explicit state machine for LayerFS Branch & Working-Tree Lifecycle      *)
(* (src/state/layer-fsm.ts & src/ws/layers.ts).                            *)
(*                                                                         *)
(* Models:                                                                 *)
(*  - Branch set ("main" + bounded optional branches) with head commit IDs *)
(*  - Working tree status ("unborn" | "clean" | "dirty")                   *)
(*  - Automatic safety checkpoints before dirty switch/rewind/merge        *)
(*  - Non-destructive conflict refusal on merge                            *)
(*  - Protection of "main" and the active branch from deletion             *)
(***************************************************************************)
EXTENDS Integers

CONSTANTS
    BranchNames,    \* e.g. {"main", "exp", "alt"}
    MaxCommits      \* e.g. 6

NullCommit == 0

VARIABLES
    branches,       \* [BranchNames -> {-1} \cup (0..MaxCommits)] (-1 = absent, 0 = unborn)
    activeBranch,   \* BranchNames
    workingTree,    \* "unborn" | "clean" | "dirty"
    nextCommitId,   \* 1..(MaxCommits + 1)
    safetyCommits   \* 0..MaxCommits

vars == <<branches, activeBranch, workingTree, nextCommitId, safetyCommits>>

BranchExists(b) == branches[b] /= -1

Init ==
    /\ branches = [b \in BranchNames |-> IF b = "main" THEN NullCommit ELSE -1]
    /\ activeBranch = "main"
    /\ workingTree = "unborn"
    /\ nextCommitId = 1
    /\ safetyCommits = 0

EditFile ==
    /\ workingTree /= "unborn"
    /\ workingTree' = "dirty"
    /\ UNCHANGED <<branches, activeBranch, nextCommitId, safetyCommits>>

Checkpoint ==
    /\ workingTree \in {"unborn", "dirty"}
    /\ nextCommitId <= MaxCommits
    /\ branches' = [branches EXCEPT ![activeBranch] = nextCommitId]
    /\ workingTree' = "clean"
    /\ nextCommitId' = nextCommitId + 1
    /\ UNCHANGED <<activeBranch, safetyCommits>>

CreateBranch(b, switchTo) ==
    /\ b \in BranchNames
    /\ ~BranchExists(b)
    /\ switchTo \in BOOLEAN
    /\ IF branches[activeBranch] = NullCommit
       THEN /\ nextCommitId <= MaxCommits
            /\ branches' = [branches EXCEPT ![activeBranch] = nextCommitId, ![b] = nextCommitId]
            /\ workingTree' = "clean"
            /\ nextCommitId' = nextCommitId + 1
            /\ UNCHANGED safetyCommits
       ELSE IF switchTo /\ workingTree = "dirty"
            THEN /\ nextCommitId <= MaxCommits
                 /\ safetyCommits < MaxCommits
                 /\ branches' = [branches EXCEPT ![activeBranch] = nextCommitId, ![b] = nextCommitId]
                 /\ workingTree' = "clean"
                 /\ nextCommitId' = nextCommitId + 1
                 /\ safetyCommits' = safetyCommits + 1
            ELSE /\ branches' = [branches EXCEPT ![b] = branches[activeBranch]]
                 /\ UNCHANGED <<workingTree, nextCommitId, safetyCommits>>
    /\ activeBranch' = IF switchTo THEN b ELSE activeBranch

SwitchBranch(b) ==
    /\ b \in BranchNames
    /\ BranchExists(b)
    /\ b /= activeBranch
    /\ IF workingTree = "dirty"
       THEN /\ nextCommitId <= MaxCommits
            /\ safetyCommits < MaxCommits
            /\ branches' = [branches EXCEPT ![activeBranch] = nextCommitId]
            /\ nextCommitId' = nextCommitId + 1
            /\ safetyCommits' = safetyCommits + 1
            /\ activeBranch' = b
            /\ workingTree' = IF branches[b] = NullCommit THEN "unborn" ELSE "clean"
       ELSE /\ activeBranch' = b
            /\ workingTree' = IF branches[b] = NullCommit THEN "unborn" ELSE "clean"
            /\ UNCHANGED <<branches, nextCommitId, safetyCommits>>

DeleteBranch(b) ==
    /\ b \in BranchNames
    /\ b /= "main"
    /\ b /= activeBranch
    /\ BranchExists(b)
    /\ branches' = [branches EXCEPT ![b] = -1]
    /\ UNCHANGED <<activeBranch, workingTree, nextCommitId, safetyCommits>>

Rewind(target) ==
    /\ target >= 1 /\ target < nextCommitId
    /\ IF workingTree = "dirty"
       THEN /\ nextCommitId + 1 <= MaxCommits
            /\ safetyCommits < MaxCommits
            /\ branches' = [branches EXCEPT ![activeBranch] = nextCommitId + 1]
            /\ nextCommitId' = nextCommitId + 2
            /\ safetyCommits' = safetyCommits + 1
            /\ workingTree' = "clean"
       ELSE /\ nextCommitId <= MaxCommits
            /\ branches' = [branches EXCEPT ![activeBranch] = nextCommitId]
            /\ nextCommitId' = nextCommitId + 1
            /\ workingTree' = "clean"
            /\ UNCHANGED safetyCommits
    /\ UNCHANGED activeBranch

MergeClean(src) ==
    /\ src \in BranchNames
    /\ src /= activeBranch
    /\ BranchExists(src)
    /\ branches[src] /= NullCommit
    /\ IF workingTree = "dirty"
       THEN /\ nextCommitId + 1 <= MaxCommits
            /\ safetyCommits < MaxCommits
            /\ branches' = [branches EXCEPT ![activeBranch] = nextCommitId + 1]
            /\ nextCommitId' = nextCommitId + 2
            /\ safetyCommits' = safetyCommits + 1
            /\ workingTree' = "clean"
       ELSE IF branches[activeBranch] = branches[src]
            THEN /\ workingTree' = "clean"
                 /\ UNCHANGED <<branches, nextCommitId, safetyCommits>>
            ELSE /\ nextCommitId <= MaxCommits
                 /\ branches' = [branches EXCEPT ![activeBranch] = nextCommitId]
                 /\ nextCommitId' = nextCommitId + 1
                 /\ workingTree' = "clean"
                 /\ UNCHANGED safetyCommits
    /\ UNCHANGED activeBranch

MergeConflict(src) ==
    /\ src \in BranchNames
    /\ src /= activeBranch
    /\ BranchExists(src)
    /\ branches[src] /= NullCommit
    /\ IF workingTree = "dirty"
       THEN /\ nextCommitId <= MaxCommits
            /\ safetyCommits < MaxCommits
            /\ branches' = [branches EXCEPT ![activeBranch] = nextCommitId]
            /\ nextCommitId' = nextCommitId + 1
            /\ safetyCommits' = safetyCommits + 1
            /\ workingTree' = "clean"
       ELSE UNCHANGED <<branches, workingTree, nextCommitId, safetyCommits>>
    /\ UNCHANGED activeBranch

Next ==
    \/ EditFile
    \/ Checkpoint
    \/ \E b \in BranchNames, sw \in BOOLEAN : CreateBranch(b, sw)
    \/ \E b \in BranchNames : SwitchBranch(b)
    \/ \E b \in BranchNames : DeleteBranch(b)
    \/ \E t \in 1..MaxCommits : Rewind(t)
    \/ \E src \in BranchNames : MergeClean(src)
    \/ \E src \in BranchNames : MergeConflict(src)

Spec == Init /\ [][Next]_vars /\ WF_vars(Checkpoint)

(***************************************************************************)
(* SAFETY INVARIANTS & ACTION PROPERTIES                                   *)
(***************************************************************************)

TypeOK ==
    /\ branches \in [BranchNames -> {-1} \cup (0..MaxCommits)]
    /\ activeBranch \in BranchNames
    /\ workingTree \in {"unborn", "clean", "dirty"}
    /\ nextCommitId \in 1..(MaxCommits + 1)
    /\ safetyCommits \in 0..MaxCommits

MainAlwaysExists ==
    BranchExists("main")

ActiveBranchValid ==
    BranchExists(activeBranch)

WorkingTreeCoherent ==
    /\ (branches[activeBranch] = NullCommit) <=> (workingTree = "unborn")
    /\ \A b \in BranchNames : branches[b] > 0 => branches[b] < nextCommitId

(* CRITICAL SAFETY: Switching branches while dirty ALWAYS creates a safety commit! *)
NoDataLossOnSwitch ==
    [][
        (workingTree = "dirty" /\ activeBranch' /= activeBranch)
        => (safetyCommits' = safetyCommits + 1 /\ branches'[activeBranch] = nextCommitId)
    ]_vars

(* CRITICAL SAFETY: Commit IDs are strictly monotonic (history is append-only) *)
AppendOnlyHistory ==
    [][nextCommitId' >= nextCommitId]_vars

(* LIVENESS: Dirty working trees within the finite commit bound always reach clean state via Checkpoint *)
DirtyCanAlwaysClean ==
    (workingTree = "dirty" /\ nextCommitId <= MaxCommits) ~> (workingTree = "clean")

=============================================================================
