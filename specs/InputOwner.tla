----------------------------- MODULE InputOwner -----------------------------
(***************************************************************************)
(* Explicit state machine for Input Focus Ownership & Command History      *)
(* (src/state/input-fsm.ts, used by src/tui/history.ts & src/web-ui.ts).   *)
(*                                                                         *)
(* Models:                                                                 *)
(*  1. Strict UI owner priority for Escape & key routing:                  *)
(*       layers-drawer > drawer > overlay > search > picker > running      *)
(*     with mutual exclusion between drawers via activeDrawer:             *)
(*       activeDrawer \in {"none", "appearance", "layers"}                 *)
(*     Proves Escape NEVER leaks across layers and drawers never overlap.  *)
(*  2. Explicit Command History mode:                                      *)
(*       drafting <-> browsing(cursor, stashedDraft)                       *)
(*     Proves cursor bounds, draft preservation across Up..Up..Down..Down  *)
(*     round-trips, and clean reset on edit/submit.                        *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    MaxHistory      \* Maximum stored history entries, e.g. 3

VARIABLES
    activeDrawer,   \* "none" | "appearance" | "layers"
    overlayOpen,    \* BOOLEAN
    searchOpen,     \* BOOLEAN
    pickerOpen,     \* BOOLEAN
    turnRunning,    \* BOOLEAN
    abortedCount,   \* Nat: count of turn abort signals emitted
    histLen,        \* 0..MaxHistory: number of recorded history items
    histMode,       \* "drafting" | "browsing"
    cursor,         \* 0..MaxHistory (0 when drafting, 1..histLen when browsing)
    hasDraft        \* BOOLEAN: whether a user draft is currently stashed

vars == <<activeDrawer, overlayOpen, searchOpen, pickerOpen, turnRunning, abortedCount,
          histLen, histMode, cursor, hasDraft>>

(* Highest-priority active UI owner *)
ActiveOwner ==
    IF activeDrawer = "layers" THEN "layers-drawer"
    ELSE IF activeDrawer = "appearance" THEN "drawer"
    ELSE IF overlayOpen THEN "overlay"
    ELSE IF searchOpen THEN "search"
    ELSE IF pickerOpen THEN "picker"
    ELSE IF turnRunning THEN "running"
    ELSE "idle"

Init ==
    /\ activeDrawer = "none"
    /\ overlayOpen = FALSE
    /\ searchOpen = FALSE
    /\ pickerOpen = FALSE
    /\ turnRunning = FALSE
    /\ abortedCount = 0
    /\ histLen = 0
    /\ histMode = "drafting"
    /\ cursor = 0
    /\ hasDraft = FALSE

(* Mutually exclusive drawer transitions *)
OpenAppearanceDrawer ==
    /\ activeDrawer /= "appearance"
    /\ activeDrawer' = "appearance"
    /\ UNCHANGED <<overlayOpen, searchOpen, pickerOpen, turnRunning, abortedCount, histLen, histMode, cursor, hasDraft>>

OpenLayersDrawer ==
    /\ activeDrawer /= "layers"
    /\ activeDrawer' = "layers"
    /\ UNCHANGED <<overlayOpen, searchOpen, pickerOpen, turnRunning, abortedCount, histLen, histMode, cursor, hasDraft>>

OpenOverlay ==
    /\ ~overlayOpen
    /\ overlayOpen' = TRUE
    /\ pickerOpen' = FALSE  \* Opening overlay suppresses picker
    /\ UNCHANGED <<activeDrawer, searchOpen, turnRunning, abortedCount, histLen, histMode, cursor, hasDraft>>

OpenSearch ==
    /\ activeDrawer = "none" /\ ~overlayOpen /\ ~searchOpen
    /\ searchOpen' = TRUE
    /\ UNCHANGED <<activeDrawer, overlayOpen, pickerOpen, turnRunning, abortedCount, histLen, histMode, cursor, hasDraft>>

OpenPicker ==
    /\ activeDrawer = "none" /\ ~overlayOpen /\ ~searchOpen /\ ~pickerOpen
    /\ pickerOpen' = TRUE
    /\ UNCHANGED <<activeDrawer, overlayOpen, searchOpen, turnRunning, abortedCount, histLen, histMode, cursor, hasDraft>>

StartTurn ==
    /\ ~turnRunning
    /\ turnRunning' = TRUE
    /\ UNCHANGED <<activeDrawer, overlayOpen, searchOpen, pickerOpen, abortedCount, histLen, histMode, cursor, hasDraft>>

FinishTurn ==
    /\ turnRunning
    /\ turnRunning' = FALSE
    /\ UNCHANGED <<activeDrawer, overlayOpen, searchOpen, pickerOpen, abortedCount, histLen, histMode, cursor, hasDraft>>

(* Single unified Escape dispatch — consumes at EXACTLY ONE owner level! *)
PressEscape ==
    \/ /\ ActiveOwner \in {"layers-drawer", "drawer"}
       /\ activeDrawer' = "none"
       /\ UNCHANGED <<overlayOpen, searchOpen, pickerOpen, turnRunning, abortedCount, histLen, histMode, cursor, hasDraft>>
    \/ /\ ActiveOwner = "overlay"
       /\ overlayOpen' = FALSE
       /\ UNCHANGED <<activeDrawer, searchOpen, pickerOpen, turnRunning, abortedCount, histLen, histMode, cursor, hasDraft>>
    \/ /\ ActiveOwner = "search"
       /\ searchOpen' = FALSE
       /\ UNCHANGED <<activeDrawer, overlayOpen, pickerOpen, turnRunning, abortedCount, histLen, histMode, cursor, hasDraft>>
    \/ /\ ActiveOwner = "picker"
       /\ pickerOpen' = FALSE
       /\ UNCHANGED <<activeDrawer, overlayOpen, searchOpen, turnRunning, abortedCount, histLen, histMode, cursor, hasDraft>>
    \/ /\ ActiveOwner = "running"
       /\ turnRunning' = FALSE
       /\ abortedCount' = IF abortedCount < 2 THEN abortedCount + 1 ELSE abortedCount
       /\ UNCHANGED <<activeDrawer, overlayOpen, searchOpen, pickerOpen, histLen, histMode, cursor, hasDraft>>
    \/ /\ ActiveOwner = "idle"
       /\ UNCHANGED vars

(* Command History: Submit a non-empty command *)
HistoryRecord ==
    /\ activeDrawer = "none" /\ ~overlayOpen
    /\ histLen' = IF histLen < MaxHistory THEN histLen + 1 ELSE MaxHistory
    /\ histMode' = "drafting"
    /\ cursor' = 0
    /\ hasDraft' = FALSE
    /\ pickerOpen' = FALSE
    /\ UNCHANGED <<activeDrawer, overlayOpen, searchOpen, turnRunning, abortedCount>>

(* Command History: Press ArrowUp when picker/search/overlay/drawer are closed *)
HistoryPrev ==
    /\ ActiveOwner \in {"idle", "running"}
    /\ histLen > 0
    /\ IF histMode = "drafting"
       THEN /\ histMode' = "browsing"
            /\ cursor' = histLen
            /\ hasDraft' = TRUE
       ELSE /\ histMode' = "browsing"
            /\ cursor' = IF cursor > 1 THEN cursor - 1 ELSE 1
            /\ hasDraft' = hasDraft
    /\ UNCHANGED <<activeDrawer, overlayOpen, searchOpen, pickerOpen, turnRunning, abortedCount, histLen>>

(* Command History: Press ArrowDown when browsing *)
HistoryNext ==
    /\ ActiveOwner \in {"idle", "running"}
    /\ histMode = "browsing"
    /\ IF cursor < histLen
       THEN /\ histMode' = "browsing"
            /\ cursor' = cursor + 1
            /\ hasDraft' = hasDraft
       ELSE /\ histMode' = "drafting"
            /\ cursor' = 0
            /\ hasDraft' = FALSE
    /\ UNCHANGED <<activeDrawer, overlayOpen, searchOpen, pickerOpen, turnRunning, abortedCount, histLen>>

(* User types or edits input: exits history browsing *)
HistoryReset ==
    /\ histMode = "browsing"
    /\ histMode' = "drafting"
    /\ cursor' = 0
    /\ hasDraft' = FALSE
    /\ UNCHANGED <<activeDrawer, overlayOpen, searchOpen, pickerOpen, turnRunning, abortedCount, histLen>>

Next ==
    \/ OpenAppearanceDrawer
    \/ OpenLayersDrawer
    \/ OpenOverlay
    \/ OpenSearch
    \/ OpenPicker
    \/ StartTurn
    \/ FinishTurn
    \/ PressEscape
    \/ HistoryRecord
    \/ HistoryPrev
    \/ HistoryNext
    \/ HistoryReset

Spec == Init /\ [][Next]_vars

(***************************************************************************)
(* SAFETY INVARIANTS                                                       *)
(***************************************************************************)

TypeOK ==
    /\ activeDrawer \in {"none", "appearance", "layers"}
    /\ overlayOpen \in BOOLEAN
    /\ searchOpen \in BOOLEAN
    /\ pickerOpen \in BOOLEAN
    /\ turnRunning \in BOOLEAN
    /\ abortedCount \in 0..2
    /\ histLen \in 0..MaxHistory
    /\ histMode \in {"drafting", "browsing"}
    /\ cursor \in 0..MaxHistory
    /\ hasDraft \in BOOLEAN

(* History cursor & draft invariants *)
HistoryInvariants ==
    /\ (histMode = "drafting") <=> (cursor = 0 /\ ~hasDraft)
    /\ (histMode = "browsing") <=> (cursor >= 1 /\ cursor <= histLen /\ hasDraft)

(* Overlay suppresses picker *)
OverlaySuppressesPicker ==
    overlayOpen => ~pickerOpen

(* CRITICAL SAFETY PROPERTY: Pressing Escape while drawer, overlay, search, or picker
   is open NEVER aborts a running turn and NEVER closes two layers at once! *)
EscapeSingleLayerOnly ==
    [][
        (ActiveOwner \in {"layers-drawer", "drawer"} /\ activeDrawer' = "none") =>
            (overlayOpen' = overlayOpen /\ searchOpen' = searchOpen /\ pickerOpen' = pickerOpen /\ turnRunning' = turnRunning /\ abortedCount' = abortedCount)
    ]_vars

EscapeSearchNeverAbortsTurn ==
    [][
        (ActiveOwner = "search" /\ ~searchOpen') =>
            (pickerOpen' = pickerOpen /\ turnRunning' = turnRunning /\ abortedCount' = abortedCount)
    ]_vars

EscapePickerNeverAbortsTurn ==
    [][
        (ActiveOwner = "picker" /\ ~pickerOpen') =>
            (turnRunning' = turnRunning /\ abortedCount' = abortedCount)
    ]_vars

EscapeOverlayNeverAbortsTurn ==
    [][
        (ActiveOwner = "overlay" /\ ~overlayOpen') =>
            (turnRunning' = turnRunning /\ abortedCount' = abortedCount)
    ]_vars

=============================================================================
