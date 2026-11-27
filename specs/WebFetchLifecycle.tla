-------------------------- MODULE WebFetchLifecycle ---------------------------
EXTENDS Naturals

CONSTANTS MaxHops, MaxBytes

VARIABLES phase, hops, bytesRead, peerVerified, settlements, cacheAllowed

vars == <<phase, hops, bytesRead, peerVerified, settlements, cacheAllowed>>

Phases == {"init", "resolving", "streaming", "settled", "failed"}

TypeOK ==
    /\ phase \in Phases
    /\ hops \in 0..MaxHops
    /\ bytesRead \in 0..MaxBytes
    /\ peerVerified \in BOOLEAN
    /\ settlements \in 0..1
    /\ cacheAllowed \in BOOLEAN

SingleSettlement == (phase \in {"settled", "failed"}) <=> (settlements = 1)
PeerVerifiedBeforeBody == (bytesRead > 0) => peerVerified
BoundedHopsAndBytes == (hops <= MaxHops) /\ (bytesRead <= MaxBytes)
CachePolicyConsistency == cacheAllowed => (phase = "settled" /\ bytesRead <= MaxBytes)

Init ==
    /\ phase = "init"
    /\ hops = 0
    /\ bytesRead = 0
    /\ peerVerified = FALSE
    /\ settlements = 0
    /\ cacheAllowed = FALSE

Redirect ==
    /\ phase \in {"init", "resolving"}
    /\ hops < MaxHops
    /\ phase' = "resolving"
    /\ hops' = hops + 1
    /\ UNCHANGED <<bytesRead, peerVerified, settlements, cacheAllowed>>

VerifyPeer ==
    /\ phase \in {"init", "resolving"}
    /\ phase' = "streaming"
    /\ peerVerified' = TRUE
    /\ UNCHANGED <<hops, bytesRead, settlements, cacheAllowed>>

ReadChunk ==
    /\ phase = "streaming"
    /\ peerVerified
    /\ bytesRead < MaxBytes
    /\ bytesRead' = bytesRead + 1
    /\ UNCHANGED <<phase, hops, peerVerified, settlements, cacheAllowed>>

SettleOk ==
    /\ phase = "streaming"
    /\ peerVerified
    /\ settlements = 0
    /\ phase' = "settled"
    /\ settlements' = 1
    /\ cacheAllowed' = TRUE
    /\ UNCHANGED <<hops, bytesRead, peerVerified>>

Fail ==
    /\ phase \in {"init", "resolving", "streaming"}
    /\ settlements = 0
    /\ phase' = "failed"
    /\ settlements' = 1
    /\ cacheAllowed' = FALSE
    /\ UNCHANGED <<hops, bytesRead, peerVerified>>

TerminalStutter ==
    /\ phase \in {"settled", "failed"}
    /\ UNCHANGED vars

Next ==
    \/ Redirect
    \/ VerifyPeer
    \/ ReadChunk
    \/ SettleOk
    \/ Fail
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
