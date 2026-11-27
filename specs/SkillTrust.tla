------------------------------ MODULE SkillTrust -------------------------------
EXTENDS Naturals

CONSTANTS Projects, Hashes

VARIABLES manifestValid, approvedProject, approvedHash, readHash, insideProject, state

vars == <<manifestValid, approvedProject, approvedHash, readHash, insideProject, state>>

States == {"untrusted", "trusted", "tampered", "revoked"}

TypeOK ==
    /\ manifestValid \in BOOLEAN
    /\ approvedProject \in {"none"} \cup Projects
    /\ approvedHash \in {"none"} \cup Hashes
    /\ readHash \in {"none"} \cup Hashes
    /\ insideProject \in BOOLEAN
    /\ state \in States

IntegrityVerifiedTrust == (state = "trusted") => manifestValid
ProjectContainment == (state = "trusted") => insideProject
ReadHashMatchesApproved == (state = "trusted" /\ readHash /= "none") => (readHash = approvedHash)

Init ==
    /\ manifestValid = TRUE
    /\ approvedProject = "none"
    /\ approvedHash = "none"
    /\ readHash = "none"
    /\ insideProject = TRUE
    /\ state = "untrusted"

Approve(p, h) ==
    /\ manifestValid
    /\ insideProject
    /\ p \in Projects
    /\ h \in Hashes
    /\ state \in {"untrusted", "revoked"}
    /\ approvedProject' = p
    /\ approvedHash' = h
    /\ readHash' = h
    /\ state' = "trusted"
    /\ UNCHANGED <<manifestValid, insideProject>>

DetectTamper(h) ==
    /\ h \in Hashes
    /\ state = "trusted"
    /\ h /= approvedHash
    /\ readHash' = h
    /\ state' = "tampered"
    /\ UNCHANGED <<manifestValid, approvedProject, approvedHash, insideProject>>

CorruptManifest ==
    /\ manifestValid
    /\ manifestValid' = FALSE
    /\ state' = "revoked"
    /\ UNCHANGED <<approvedProject, approvedHash, readHash, insideProject>>

EscapeProject ==
    /\ insideProject
    /\ insideProject' = FALSE
    /\ state' = "revoked"
    /\ UNCHANGED <<manifestValid, approvedProject, approvedHash, readHash>>

TerminalStutter == UNCHANGED vars

Next ==
    \/ \E p \in Projects, h \in Hashes : Approve(p, h)
    \/ \E h \in Hashes : DetectTamper(h)
    \/ CorruptManifest
    \/ EscapeProject
    \/ TerminalStutter

Spec == Init /\ [][Next]_vars
===============================================================================
