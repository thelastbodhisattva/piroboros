----------------------------- MODULE ChatSearch -----------------------------
(***************************************************************************)
(* Explicit state machine for Chat Search (src/state/chat-search-fsm.ts,   *)
(* used by src/tui/app.ts & src/web-ui.ts).                                *)
(*                                                                         *)
(* Models:                                                                 *)
(*  - Discriminated states: "closed" | "empty" | "no_matches" | "matched"  *)
(*  - Bounded match set (Keys = 1..MaxKeys) with activeIndex tracking and  *)
(*    stable key preservation across live chat updates (SyncMatches).      *)
(*                                                                         *)
(* Safety invariants:                                                      *)
(*  1. TypeOK                                                              *)
(*  2. ClosedIsClean: closed => empty query, empty matches, activeIndex=0  *)
(*  3. EmptyQueryClean: empty => empty query, empty matches, activeIndex=0 *)
(*  4. ActiveIndexInBounds: matched => 1 <= activeIndex <= Len(matchSeq)   *)
(*  5. NonEmptyQueryWhenSearching: no_matches/matched => hasQuery = TRUE   *)
(*                                                                         *)
(* Liveness properties:                                                    *)
(*  - AlwaysCanClose: from any open state, Close eventually reaches closed *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    MaxKeys         \* e.g. 3

Keys == 1..MaxKeys

VARIABLES
    kind,           \* "closed" | "empty" | "no_matches" | "matched"
    queryId,        \* 0 when empty/closed; 1..2 for distinct non-empty queries
    filterOnly,     \* BOOLEAN
    matchSeq,       \* Seq(Keys) of distinct matched message keys (1-indexed)
    activeIndex     \* 0 when not matched, 1..Len(matchSeq) when matched

vars == <<kind, queryId, filterOnly, matchSeq, activeIndex>>

(* All ordered sequences of distinct keys of length 0..MaxKeys *)
DistinctSeqs ==
    { s \in UNION { [1..n -> Keys] : n \in 0..MaxKeys } :
        \A i, j \in 1..Len(s) : i /= j => s[i] /= s[j] }

IndexOf(seq, key) ==
    IF \E i \in 1..Len(seq) : seq[i] = key
    THEN CHOOSE i \in 1..Len(seq) : seq[i] = key
    ELSE 0

Init ==
    /\ kind = "closed"
    /\ queryId = 0
    /\ filterOnly = TRUE
    /\ matchSeq = <<>>
    /\ activeIndex = 0

Open ==
    /\ kind = "closed"
    /\ kind' = "empty"
    /\ queryId' = 0
    /\ matchSeq' = <<>>
    /\ activeIndex' = 0
    /\ UNCHANGED filterOnly

Close ==
    /\ kind /= "closed"
    /\ kind' = "closed"
    /\ queryId' = 0
    /\ matchSeq' = <<>>
    /\ activeIndex' = 0
    /\ UNCHANGED filterOnly

SetEmptyQuery ==
    /\ kind /= "closed"
    /\ kind' = "empty"
    /\ queryId' = 0
    /\ matchSeq' = <<>>
    /\ activeIndex' = 0
    /\ UNCHANGED filterOnly

SetNonEmptyQuery(q, matches) ==
    /\ kind /= "closed"
    /\ q \in 1..2
    /\ q /= queryId
    /\ matches \in DistinctSeqs
    /\ queryId' = q
    /\ IF Len(matches) = 0
       THEN /\ kind' = "no_matches"
            /\ matchSeq' = <<>>
            /\ activeIndex' = 0
       ELSE /\ kind' = "matched"
            /\ matchSeq' = matches
            /\ activeIndex' = 1
    /\ UNCHANGED filterOnly

SyncMatches(matches) ==
    /\ kind \in {"no_matches", "matched"}
    /\ matches \in DistinctSeqs
    /\ IF Len(matches) = 0
       THEN /\ kind' = "no_matches"
            /\ matchSeq' = <<>>
            /\ activeIndex' = 0
       ELSE /\ kind' = "matched"
            /\ matchSeq' = matches
            /\ LET prevKey == IF kind = "matched" THEN matchSeq[activeIndex] ELSE 0
                   preserved == IF prevKey /= 0 THEN IndexOf(matches, prevKey) ELSE 0
                   fallback == IF activeIndex >= 1 /\ activeIndex <= Len(matches) THEN activeIndex ELSE 1
               IN activeIndex' = IF preserved /= 0 THEN preserved ELSE fallback
    /\ UNCHANGED <<queryId, filterOnly>>

StepNext ==
    /\ kind = "matched"
    /\ activeIndex' = IF activeIndex < Len(matchSeq) THEN activeIndex + 1 ELSE 1
    /\ UNCHANGED <<kind, queryId, filterOnly, matchSeq>>

StepPrev ==
    /\ kind = "matched"
    /\ activeIndex' = IF activeIndex > 1 THEN activeIndex - 1 ELSE Len(matchSeq)
    /\ UNCHANGED <<kind, queryId, filterOnly, matchSeq>>

SelectKey(k) ==
    /\ kind = "matched"
    /\ k \in Keys
    /\ LET idx == IndexOf(matchSeq, k)
       IN /\ idx /= 0
          /\ activeIndex' = idx
    /\ UNCHANGED <<kind, queryId, filterOnly, matchSeq>>

ToggleFilter ==
    /\ kind /= "closed"
    /\ filterOnly' = ~filterOnly
    /\ UNCHANGED <<kind, queryId, matchSeq, activeIndex>>

Next ==
    \/ Open
    \/ Close
    \/ SetEmptyQuery
    \/ \E q \in 1..2, m \in DistinctSeqs : SetNonEmptyQuery(q, m)
    \/ \E m \in DistinctSeqs : SyncMatches(m)
    \/ StepNext
    \/ StepPrev
    \/ \E k \in Keys : SelectKey(k)
    \/ ToggleFilter

Spec == Init /\ [][Next]_vars /\ WF_vars(Close)

(***************************************************************************)
(* SAFETY INVARIANTS                                                       *)
(***************************************************************************)

TypeOK ==
    /\ kind \in {"closed", "empty", "no_matches", "matched"}
    /\ queryId \in 0..2
    /\ filterOnly \in BOOLEAN
    /\ matchSeq \in DistinctSeqs
    /\ activeIndex \in 0..MaxKeys

ClosedIsClean ==
    (kind = "closed") => (queryId = 0 /\ matchSeq = <<>> /\ activeIndex = 0)

EmptyQueryClean ==
    (kind = "empty") => (queryId = 0 /\ matchSeq = <<>> /\ activeIndex = 0)

NoMatchesClean ==
    (kind = "no_matches") => (queryId /= 0 /\ matchSeq = <<>> /\ activeIndex = 0)

ActiveIndexInBounds ==
    (kind = "matched") => (queryId /= 0 /\ Len(matchSeq) >= 1 /\ activeIndex >= 1 /\ activeIndex <= Len(matchSeq))

(* Action invariant: SyncMatches (same queryId) preserves active key whenever it stays matched *)
StableKeyPreserved ==
    [][
        (kind = "matched" /\ kind' = "matched" /\ queryId = queryId' /\
         IndexOf(matchSeq', matchSeq[activeIndex]) /= 0 /\
         matchSeq' /= matchSeq)
        => (matchSeq'[activeIndex'] = matchSeq[activeIndex])
    ]_vars

(* Liveness: under weak fairness of Close, any open search can always cleanly close *)
CanAlwaysClose == (kind /= "closed") ~> (kind = "closed")

=============================================================================
