----------------------------- MODULE UiDrawerSync -------------------------------
EXTENDS Naturals

CONSTANTS MaxSeq

VARIABLES activeDrawer, layersSeq, activeReqSeq, diffValid, mutationSeq, dragging, dirty, acceptServerApp, layersStatus

vars == <<activeDrawer, layersSeq, activeReqSeq, diffValid, mutationSeq, dragging, dirty, acceptServerApp, layersStatus>>

Drawers == {"none", "appearance", "layers"}
Statuses == {"idle", "loading", "ready", "error"}

TypeOK ==
    /\ activeDrawer \in Drawers
    /\ layersSeq \in 0..MaxSeq
    /\ activeReqSeq \in 0..MaxSeq
    /\ diffValid \in BOOLEAN
    /\ mutationSeq \in 0..MaxSeq
    /\ dragging \in BOOLEAN
    /\ dirty \in BOOLEAN
    /\ acceptServerApp \in BOOLEAN
    /\ layersStatus \in Statuses

MonotonicDrawerSeq == [][layersSeq' >= layersSeq]_vars
DiffCoherentWithMutation == diffValid => (layersStatus /= "loading")
DragPreserved == (dragging \/ dirty) => ~acceptServerApp

Init ==
    /\ activeDrawer = "none"
    /\ layersSeq = 0
    /\ activeReqSeq = 0
    /\ diffValid = FALSE
    /\ mutationSeq = 0
    /\ dragging = FALSE
    /\ dirty = FALSE
    /\ acceptServerApp = TRUE
    /\ layersStatus = "idle"

OpenLayers ==
    /\ activeDrawer' = "layers"
    /\ dragging' = FALSE
    /\ dirty' = FALSE
    /\ acceptServerApp' = TRUE
    /\ diffValid' = FALSE
    /\ UNCHANGED <<layersSeq, activeReqSeq, mutationSeq, layersStatus>>

StartLayersFetch ==
    /\ activeDrawer = "layers"
    /\ layersSeq < MaxSeq
    /\ layersSeq' = layersSeq + 1
    /\ activeReqSeq' = layersSeq + 1
    /\ layersStatus' = "loading"
    /\ diffValid' = FALSE
    /\ UNCHANGED <<activeDrawer, mutationSeq, dragging, dirty, acceptServerApp>>

FinishLayersOk ==
    /\ layersStatus = "loading"
    /\ layersStatus' = "ready"
    /\ UNCHANGED <<activeDrawer, layersSeq, activeReqSeq, diffValid, mutationSeq, dragging, dirty, acceptServerApp>>

FinishLayersErr ==
    /\ layersStatus = "loading"
    /\ layersStatus' = "error"
    /\ UNCHANGED <<activeDrawer, layersSeq, activeReqSeq, diffValid, mutationSeq, dragging, dirty, acceptServerApp>>

StartDrag ==
    /\ activeDrawer' = "appearance"
    /\ dragging' = TRUE
    /\ dirty' = TRUE
    /\ acceptServerApp' = FALSE
    /\ UNCHANGED <<layersSeq, activeReqSeq, diffValid, mutationSeq, layersStatus>>

CommitDrag ==
    /\ dragging
    /\ dragging' = FALSE
    /\ dirty' = FALSE
    /\ acceptServerApp' = TRUE
    /\ UNCHANGED <<activeDrawer, layersSeq, activeReqSeq, diffValid, mutationSeq, layersStatus>>

TerminalStutter == UNCHANGED vars

Next ==
    \/ OpenLayers
    \/ StartLayersFetch
    \/ FinishLayersOk
    \/ FinishLayersErr
    \/ StartDrag
    \/ CommitDrag
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars /\ WF_vars(FinishLayersOk \/ FinishLayersErr)

ResyncEventuallyRecovers == (layersStatus = "loading") ~> (layersStatus \in {"ready", "error"})
===============================================================================
