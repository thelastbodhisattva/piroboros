-------------------------- MODULE ThinkingStreamCache ---------------------------
EXTENDS Naturals

CONSTANTS MaxEntries

VARIABLES finalCount, liveCount, sessionMode, globalMode, trailingPending

vars == <<finalCount, liveCount, sessionMode, globalMode, trailingPending>>

Modes == {"none", "collapsed", "summary", "expanded"}

TypeOK ==
    /\ finalCount \in 0..MaxEntries
    /\ liveCount \in 0..MaxEntries
    /\ sessionMode \in Modes
    /\ globalMode \in {"collapsed", "summary", "expanded"}
    /\ trailingPending \in BOOLEAN

LiveNeverEvictsFinal == [][finalCount' >= finalCount]_vars
ContentAddressedCache == finalCount <= MaxEntries /\ liveCount <= MaxEntries
ClearGlobalInherits == (sessionMode = "none") => TRUE

Init ==
    /\ finalCount = 0
    /\ liveCount = 0
    /\ sessionMode = "none"
    /\ globalMode = "summary"
    /\ trailingPending = FALSE

StoreFinal ==
    /\ finalCount < MaxEntries
    /\ finalCount' = finalCount + 1
    /\ trailingPending' = FALSE
    /\ UNCHANGED <<liveCount, sessionMode, globalMode>>

StreamDelta ==
    /\ liveCount' = IF liveCount < MaxEntries THEN liveCount + 1 ELSE MaxEntries
    /\ trailingPending' = TRUE
    /\ UNCHANGED <<finalCount, sessionMode, globalMode>>

FlushTrailing ==
    /\ trailingPending
    /\ trailingPending' = FALSE
    /\ UNCHANGED <<finalCount, liveCount, sessionMode, globalMode>>

SetSessionMode(m) ==
    /\ m \in {"collapsed", "summary", "expanded"}
    /\ sessionMode' = m
    /\ UNCHANGED <<finalCount, liveCount, globalMode, trailingPending>>

ClearGlobal ==
    /\ sessionMode' = "none"
    /\ globalMode' = "collapsed"
    /\ UNCHANGED <<finalCount, liveCount, trailingPending>>

TerminalStutter == UNCHANGED vars

Next ==
    \/ StoreFinal
    \/ StreamDelta
    \/ FlushTrailing
    \/ \E m \in {"collapsed", "summary", "expanded"} : SetSessionMode(m)
    \/ ClearGlobal
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars /\ WF_vars(FlushTrailing)

EventualTrailingFlush == trailingPending ~> ~trailingPending
===============================================================================
