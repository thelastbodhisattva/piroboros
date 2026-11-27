--------------------------- MODULE ConfigIntegrity ----------------------------
EXTENDS Naturals

CONSTANTS MaxEpoch

VARIABLES phase, manifestOk, initialized, autoTrustedAfterInit, securityKeyValid, reloadEpoch, snapshotEpoch

vars == <<phase, manifestOk, initialized, autoTrustedAfterInit, securityKeyValid, reloadEpoch, snapshotEpoch>>

Phases == {"boot", "verified", "tampered", "reloading"}

TypeOK ==
    /\ phase \in Phases
    /\ manifestOk \in BOOLEAN
    /\ initialized \in BOOLEAN
    /\ autoTrustedAfterInit \in BOOLEAN
    /\ securityKeyValid \in BOOLEAN
    /\ reloadEpoch \in 0..MaxEpoch
    /\ snapshotEpoch \in 0..MaxEpoch

FailClosedManifest == (~manifestOk) => (phase /= "verified")
NoSilentAutoTrustAfterInit == initialized => ~autoTrustedAfterInit
OwnKeyEquivalence == (phase = "verified") => securityKeyValid
ReloadSnapshotMatch == (phase = "reloading") => (reloadEpoch = snapshotEpoch)

Init ==
    /\ phase = "boot"
    /\ manifestOk = TRUE
    /\ initialized = FALSE
    /\ autoTrustedAfterInit = FALSE
    /\ securityKeyValid = TRUE
    /\ reloadEpoch = 0
    /\ snapshotEpoch = 0

VerifyBoot ==
    /\ phase = "boot"
    /\ manifestOk
    /\ securityKeyValid
    /\ phase' = "verified"
    /\ initialized' = TRUE
    /\ UNCHANGED <<manifestOk, autoTrustedAfterInit, securityKeyValid, reloadEpoch, snapshotEpoch>>

BeginReload ==
    /\ phase = "verified"
    /\ reloadEpoch < MaxEpoch
    /\ phase' = "reloading"
    /\ reloadEpoch' = reloadEpoch + 1
    /\ snapshotEpoch' = reloadEpoch + 1
    /\ UNCHANGED <<manifestOk, initialized, autoTrustedAfterInit, securityKeyValid>>

CommitReload ==
    /\ phase = "reloading"
    /\ reloadEpoch = snapshotEpoch
    /\ manifestOk
    /\ phase' = "verified"
    /\ UNCHANGED <<manifestOk, initialized, autoTrustedAfterInit, securityKeyValid, reloadEpoch, snapshotEpoch>>

DetectTamper ==
    /\ phase \in {"boot", "verified", "reloading"}
    /\ manifestOk' = FALSE
    /\ phase' = "tampered"
    /\ UNCHANGED <<initialized, autoTrustedAfterInit, securityKeyValid, reloadEpoch, snapshotEpoch>>

TerminalStutter == UNCHANGED vars

Next ==
    \/ VerifyBoot
    \/ BeginReload
    \/ CommitReload
    \/ DetectTamper
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
