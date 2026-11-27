--------------------------- MODULE ConclavePipeline ---------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Tasks, Reviewers

VARIABLES phase, activeRunId, writerAuthorized, reviewerTasks, verifiedCount, consolidated

vars == <<phase, activeRunId, writerAuthorized, reviewerTasks, verifiedCount, consolidated>>

Phases == {"idle", "review", "awaiting_approve", "executing", "verifying", "consolidated", "cancelled", "failed"}

TypeOK ==
    /\ phase \in Phases
    /\ activeRunId \in {0, 1, 2}
    /\ writerAuthorized \in BOOLEAN
    /\ reviewerTasks \in 0..Cardinality(Tasks)
    /\ verifiedCount \in 0..Cardinality(Reviewers)
    /\ consolidated \in BOOLEAN

SingleActivePipeline == (phase = "idle") => (activeRunId = 0 /\ ~writerAuthorized)
WriterAuthorityBound == writerAuthorized => (phase = "executing")
WorkspaceTaskCoherence == reviewerTasks <= Cardinality(Tasks)
ConsolidationFailClosed == consolidated => (verifiedCount = Cardinality(Reviewers))

Init ==
    /\ phase = "idle"
    /\ activeRunId = 0
    /\ writerAuthorized = FALSE
    /\ reviewerTasks = 0
    /\ verifiedCount = 0
    /\ consolidated = FALSE

StartReview ==
    /\ phase = "idle"
    /\ phase' = "review"
    /\ activeRunId' = 1
    /\ writerAuthorized' = FALSE
    /\ reviewerTasks' = Cardinality(Tasks)
    /\ verifiedCount' = 0
    /\ consolidated' = FALSE

CompleteReview ==
    /\ phase = "review"
    /\ phase' = "awaiting_approve"
    /\ UNCHANGED <<activeRunId, writerAuthorized, reviewerTasks, verifiedCount, consolidated>>

ApproveAndExecute ==
    /\ phase = "awaiting_approve"
    /\ phase' = "executing"
    /\ writerAuthorized' = TRUE
    /\ UNCHANGED <<activeRunId, reviewerTasks, verifiedCount, consolidated>>

FinishExecute ==
    /\ phase = "executing"
    /\ phase' = "verifying"
    /\ writerAuthorized' = FALSE
    /\ UNCHANGED <<activeRunId, reviewerTasks, verifiedCount, consolidated>>

StepVerify ==
    /\ phase = "verifying"
    /\ verifiedCount < Cardinality(Reviewers)
    /\ verifiedCount' = verifiedCount + 1
    /\ UNCHANGED <<phase, activeRunId, writerAuthorized, reviewerTasks, consolidated>>

Consolidate ==
    /\ phase = "verifying"
    /\ verifiedCount = Cardinality(Reviewers)
    /\ phase' = "consolidated"
    /\ consolidated' = TRUE
    /\ reviewerTasks' = 0
    /\ UNCHANGED <<activeRunId, writerAuthorized, verifiedCount>>

Cancel ==
    /\ phase \in {"review", "awaiting_approve", "executing", "verifying"}
    /\ phase' = "cancelled"
    /\ writerAuthorized' = FALSE
    /\ reviewerTasks' = 0
    /\ UNCHANGED <<activeRunId, verifiedCount, consolidated>>

ResetToIdle ==
    /\ phase \in {"consolidated", "cancelled", "failed"}
    /\ phase' = "idle"
    /\ activeRunId' = 0
    /\ writerAuthorized' = FALSE
    /\ reviewerTasks' = 0
    /\ verifiedCount' = 0
    /\ consolidated' = FALSE

TerminalStutter ==
    /\ phase = "idle"
    /\ UNCHANGED vars

Next ==
    \/ StartReview
    \/ CompleteReview
    \/ ApproveAndExecute
    \/ FinishExecute
    \/ StepVerify
    \/ Consolidate
    \/ Cancel
    \/ ResetToIdle
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars /\ WF_vars(CompleteReview \/ ApproveAndExecute \/ FinishExecute \/ StepVerify \/ Consolidate \/ ResetToIdle)

EventualPipelineTermination ==
    (phase /= "idle") ~> (phase \in {"consolidated", "cancelled", "failed", "idle"})
===============================================================================
