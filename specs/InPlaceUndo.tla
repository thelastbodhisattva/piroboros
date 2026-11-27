----------------------------- MODULE InPlaceUndo ------------------------------
EXTENDS Naturals

CONSTANTS Runs, Projects

VARIABLES phase, boundCwd, remainingEntries, expectedHashMatch, mutatedFiles, retriesRemaining

vars == <<phase, boundCwd, remainingEntries, expectedHashMatch, mutatedFiles, retriesRemaining>>

Phases == {"idle", "prepared", "applying", "retry", "committed", "aborted"}

TypeOK ==
    /\ phase \in Phases
    /\ boundCwd \in {"none"} \cup Projects
    /\ remainingEntries \in 0..2
    /\ expectedHashMatch \in BOOLEAN
    /\ mutatedFiles \in 0..2
    /\ retriesRemaining \in 0..2

RunCwdBinding == (phase /= "idle") => (boundCwd /= "none")
NoSilentBackupLoss == (remainingEntries > 0) => (phase \in {"prepared", "applying", "retry", "aborted"})
HashGuardedMutation == (mutatedFiles > 0) => expectedHashMatch
RetryProgress == (phase = "retry") => (remainingEntries > 0)

Init ==
    /\ phase = "idle"
    /\ boundCwd = "none"
    /\ remainingEntries = 0
    /\ expectedHashMatch = FALSE
    /\ mutatedFiles = 0
    /\ retriesRemaining = 2

BeginUndo(proj) ==
    /\ phase = "idle"
    /\ proj \in Projects
    /\ phase' = "prepared"
    /\ boundCwd' = proj
    /\ remainingEntries' = 2
    /\ expectedHashMatch' = TRUE
    /\ mutatedFiles' = 0
    /\ retriesRemaining' = 2

ApplyStep ==
    /\ phase \in {"prepared", "applying", "retry"}
    /\ remainingEntries > 0
    /\ expectedHashMatch
    /\ phase' = "applying"
    /\ remainingEntries' = remainingEntries - 1
    /\ mutatedFiles' = IF mutatedFiles < 2 THEN mutatedFiles + 1 ELSE mutatedFiles
    /\ UNCHANGED <<boundCwd, expectedHashMatch, retriesRemaining>>

ConflictSkip ==
    /\ phase \in {"prepared", "applying"}
    /\ remainingEntries > 0
    /\ retriesRemaining > 0
    /\ phase' = "retry"
    /\ retriesRemaining' = retriesRemaining - 1
    /\ UNCHANGED <<boundCwd, remainingEntries, expectedHashMatch, mutatedFiles>>

Commit ==
    /\ phase = "applying"
    /\ remainingEntries = 0
    /\ phase' = "committed"
    /\ UNCHANGED <<boundCwd, remainingEntries, expectedHashMatch, mutatedFiles, retriesRemaining>>

Abort ==
    /\ phase \in {"prepared", "applying", "retry"}
    /\ phase' = "aborted"
    /\ UNCHANGED <<boundCwd, remainingEntries, expectedHashMatch, mutatedFiles, retriesRemaining>>

TerminalStutter ==
    /\ phase \in {"committed", "aborted"}
    /\ UNCHANGED vars

Next ==
    \/ \E p \in Projects : BeginUndo(p)
    \/ ApplyStep
    \/ ConflictSkip
    \/ Commit
    \/ Abort
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
