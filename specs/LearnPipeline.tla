---------------------------- MODULE LearnPipeline -----------------------------
EXTENDS Naturals, Sequences

CONSTANTS MaxVersion

VARIABLES consented, watermark, activeProposalOwner, version, lastUndoTarget

vars == <<consented, watermark, activeProposalOwner, version, lastUndoTarget>>

TypeOK ==
    /\ consented \in BOOLEAN
    /\ watermark \in 0..MaxVersion
    /\ activeProposalOwner \in {"none", "auto", "manual"}
    /\ version \in 0..MaxVersion
    /\ lastUndoTarget \in 0..MaxVersion

ConsentBoundary == (activeProposalOwner /= "none") => consented
WatermarkMonotonic == [][watermark' >= watermark]_vars
ProposalOwnershipExclusion == activeProposalOwner \in {"none", "auto", "manual"}
UndoWellFounded == lastUndoTarget <= version

Init ==
    /\ consented = FALSE
    /\ watermark = 0
    /\ activeProposalOwner = "none"
    /\ version = 0
    /\ lastUndoTarget = 0

GrantConsent ==
    /\ ~consented
    /\ consented' = TRUE
    /\ UNCHANGED <<watermark, activeProposalOwner, version, lastUndoTarget>>

RevokeConsent ==
    /\ consented
    /\ activeProposalOwner = "none"
    /\ consented' = FALSE
    /\ UNCHANGED <<watermark, activeProposalOwner, version, lastUndoTarget>>

ClaimProposal(owner) ==
    /\ consented
    /\ activeProposalOwner = "none"
    /\ owner \in {"auto", "manual"}
    /\ activeProposalOwner' = owner
    /\ UNCHANGED <<consented, watermark, version, lastUndoTarget>>

ApplyProposal ==
    /\ consented
    /\ activeProposalOwner /= "none"
    /\ version < MaxVersion
    /\ version' = version + 1
    /\ watermark' = IF watermark < version + 1 THEN version + 1 ELSE watermark
    /\ lastUndoTarget' = version
    /\ activeProposalOwner' = "none"
    /\ UNCHANGED consented

UndoVersion ==
    /\ lastUndoTarget < version
    /\ version' = lastUndoTarget
    /\ UNCHANGED <<consented, watermark, activeProposalOwner, lastUndoTarget>>

DoneStutter == UNCHANGED vars

Next ==
    \/ GrantConsent
    \/ RevokeConsent
    \/ ClaimProposal("auto")
    \/ ClaimProposal("manual")
    \/ ApplyProposal
    \/ UndoVersion
    \/ DoneStutter

Spec == Init /\ [][Next]_vars
===============================================================================
