# State Machines and Formal Verification

[Back to the README](../README.md)

Critical lifecycle, synchronization, UI focus, and storage workflows in piroboros are implemented as explicit discriminated-union state machines in `src/state/` with pure transition functions. Each machine has a 1:1 TLA+ specification in `specs/` (`*.tla` + `*.cfg`) defining its safety invariants, action properties, and temporal liveness properties.

## Specification-to-Code Mapping

| Machine | TypeScript Module | Runtime Consumers | TLA+ Spec & Config | TS Verification Suite |
| --- | --- | --- | --- | --- |
| `ChatSearch` | `src/state/chat-search-fsm.ts` | `src/tui/app.ts`, `src/web-ui.ts` | `specs/ChatSearch.tla` / `.cfg` | `src/state/phase2-fsm.test.ts` |
| `SseClientSync` | `src/state/sse-client-fsm.ts` | `src/web-ui.ts` | `specs/SseClientSync.tla` / `.cfg` | `src/state/phase2-fsm.test.ts` |
| `LayerLifecycle` | `src/state/layer-fsm.ts` | `src/ws/layers.ts` | `specs/LayerLifecycle.tla` / `.cfg` | `src/state/phase2-fsm.test.ts` |
| `InputOwner` | `src/state/input-fsm.ts` | `src/tui/history.ts`, `src/tui/keys.ts`, `src/web-ui.ts` | `specs/InputOwner.tla` / `.cfg` | `src/state/state-machines.test.ts`, `src/state/phase2-fsm.test.ts` |
| `TurnLoop` | `src/state/turn-loop.ts` | `src/chat/turn.ts`, `src/chat/compactloop.ts` | `specs/TurnLoop.tla` / `.cfg` | `src/state/state-machines.test.ts` |
| `CompactorQueue` | `src/state/compactor-fsm.ts` | `src/chat/compactor.ts` | `specs/CompactorQueue.tla` / `.cfg` | `src/state/state-machines.test.ts`, `src/state/phase2-fsm.test.ts` |
| `SetupOverlay` | `src/state/overlay.ts` | `src/tui/setup.ts`, `src/web-server.ts` | `specs/SetupOverlay.tla` / `.cfg` | `src/state/state-machines.test.ts` |
| `BroadcastCoordinator` | `src/state/broadcast.ts` | `src/web-server.ts` | `specs/BroadcastCoordinator.tla` / `.cfg` | `src/state/state-machines.test.ts` |
| `AgentTree` | `src/state/agent-tree-fsm.ts` | `src/conclave/pipeline.ts`, `src/guard.ts`, `src/chat/tools.ts`, `src/runtime.ts`, `src/tui/app.ts`, `src/web-server.ts` | `specs/AgentTree.tla` / `.cfg` | `src/state/phase2-fsm.test.ts`, `src/conclave/agent-tree.test.ts` |
| `ConclavePipeline` | `src/state/conclave-fsm.ts` | `src/conclave/pipeline.ts` | `specs/ConclavePipeline.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer1.test.ts` |
| `LearnPipeline` | `src/state/learn-fsm.ts` | `src/learn.ts` | `specs/LearnPipeline.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer1.test.ts` |
| `InPlaceUndo` | `src/state/undo-fsm.ts` | `src/undo.ts`, `src/tui/app.ts` | `specs/InPlaceUndo.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer1.test.ts` |
| `SkillTrust` | `src/state/skill-trust-fsm.ts` | `src/skills.ts`, `src/guard.ts` | `specs/SkillTrust.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer1.test.ts` |
| `MemoryLifecycle` | `src/state/memory-lifecycle-fsm.ts` | `src/memory/akashic/{store,api,tools}.ts` | `specs/MemoryLifecycle.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer2.test.ts` |
| `VaultSync` | `src/state/vault-sync-fsm.ts` | `src/memory/akashic/vault.ts` | `specs/VaultSync.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer2.test.ts` |
| `ConfigIntegrity` | `src/state/config-integrity-fsm.ts` | `src/config.ts`, `src/runtime.ts` | `specs/ConfigIntegrity.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer3.test.ts` |
| `WebFetchLifecycle` | `src/state/web-fetch-fsm.ts` | `src/web.ts` | `specs/WebFetchLifecycle.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer3.test.ts` |
| `SetupWizard` | `src/state/setup-wizard-fsm.ts` | `src/setup.ts`, `src/tui/setup.ts` | `specs/SetupWizard.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer3.test.ts` |
| `WorkspaceLifecycle` | `src/state/workspace-fsm.ts` | `src/ws/workspace.ts` | `specs/WorkspaceLifecycle.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer4.test.ts` |
| `CodemodeExecution` | `src/state/codemode-fsm.ts` | `src/codemode/{sandbox,tool}.ts` | `specs/CodemodeExecution.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer4.test.ts` |
| `SearchIndexLifecycle` | `src/state/search-index-fsm.ts` | `src/search.ts` | `specs/SearchIndexLifecycle.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer4.test.ts` |
| `StuckDetector` | `src/state/stuck-fsm.ts` | `src/chat/stuck.ts`, `src/runtime.ts`, `src/chat/turn.ts` | `specs/StuckDetector.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer5.test.ts` |
| `PrefixGate` | `src/state/prefix-gate-fsm.ts` | `src/chat/prefix-gate.ts` | `specs/PrefixGate.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer5.test.ts` |
| `ThinkingStreamCache` | `src/state/thinking-cache-fsm.ts` | `src/tui/thinking/state.ts` | `specs/ThinkingStreamCache.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer6.test.ts` |
| `UiDrawerSync` | `src/state/ui-drawer-fsm.ts` | `src/web-ui.ts` | `specs/UiDrawerSync.tla` / `.cfg` | `src/state/phase3-fsm.test.ts`, `src/audit-layer6.test.ts` |

## Machine Summaries and Invariants

### 1. `ChatSearch` (`src/state/chat-search-fsm.ts`, `specs/ChatSearch.tla`)

Replaces ad-hoc search booleans (`open`, `query`, `activeIndex`, `filterOnly`) with a 4-variant discriminated union:

- **States:** `closed` | `empty` | `no_matches` | `matched(query, matchKeys, activeIndex)`
- **Transitions:** `open`, `close`, `set-query`, `sync-matches`, `step(next | prev)`, `select-key`, `toggle-filter`, `set-filter`
- **Safety invariants:**
  - `ClosedIsClean` / `EmptyQueryClean`: closed and empty states carry zero stale query text, zero matches, and `activeIndex = 0`.
  - `NoMatchesClean`: `no_matches` requires a non-empty query and empty match list.
  - `ActiveIndexInBounds`: `matched` guarantees `0 <= activeIndex < matchKeys.length` (1-indexed `1..Len(matchSeq)` in TLA+).
  - `StableKeyPreserved`: when `sync-matches` updates the match list mid-search under the same query, the currently focused message key remains selected whenever it is still present.
- **Liveness:** `CanAlwaysClose` — under weak fairness of `Close`, any open search state can always reach `closed`.

### 2. `SseClientSync` (`src/state/sse-client-fsm.ts`, `specs/SseClientSync.tla`)

Synchronizes browser SSE state patches with full `/api/state` snapshots and eliminates an async race where a slow `/api/state` resync response could overwrite a newer SSE full frame that arrived while the fetch was in flight.

- **States:** `connecting(rev = -1)` | `synced(rev >= 0)` | `resyncing(rev >= -1, requestId, nextRequestId)`
- **Transitions:** `sse_full(rev)`, `sse_patch(rev, baseRev)`, `resync_ok(requestId, rev)`, `resync_err(requestId)`
- **Effects returned to caller:** `none` | `apply_full(rev)` | `apply_patch(rev)` | `start_resync(requestId)`
- **Safety invariants & action properties:**
  - `PhaseRevCoherence`: `connecting => rev = -1`; `synced => rev >= 0`; `resyncing => 1 <= activeReqId < nextReqId` and `activeReqId \in inFlightReqs`.
  - `RevMonotonic`: `clientRev` never decreases across any interleaving of SSE frames and out-of-order HTTP responses.
  - `SingleFlightResync`: at most one `/api/state` resync is in flight; revision gaps arriving while `resyncing` are dropped rather than spawning duplicate requests.
  - Stale `resync_ok` or `resync_err` completions whose `requestId !== activeReqId` (for instance, superseded by a newer `sse_full`) or whose `rev < clientRev` are ignored safely.
- **Liveness:** `ResyncEventuallyResolves` — `(phase = "resyncing") ~> (phase /= "resyncing")`.

### 3. `LayerLifecycle` (`src/state/layer-fsm.ts`, `specs/LayerLifecycle.tla`)

Models the branch, commit, working-tree, and non-destructive merge safety guarantees implemented by `src/ws/layers.ts`.

- **States:** `branches: Record<string, commitId | null>`, `activeBranch`, `workingTree: "unborn" | "clean" | "dirty"`, `nextCommitId`, `safetyCommits`, `phase: idle | mutating(op)`
- **Transitions:** `edit_file`, `checkpoint`, `create_branch(name, switchTo)`, `switch_branch(name)`, `delete_branch(name)`, `rewind(targetCommitId)`, `merge(sourceBranch, hasConflict)`
- **Safety invariants & action properties:**
  - `MainAlwaysExists` & `ActiveBranchValid`: `"main"` and `activeBranch` always exist and cannot be deleted.
  - `WorkingTreeCoherent`: an active branch with head `null` (`NullCommit`) is always `"unborn"`, and all non-null heads satisfy `1 <= head < nextCommitId`.
  - `NoDataLossOnSwitch`: switching branches while `workingTree = "dirty"` always writes a safety checkpoint on the previous branch before materializing the target branch.
  - `AppendOnlyHistory`: `nextCommitId` is strictly non-decreasing (even rewinds record a new commit so rewinds are reversible).
  - Non-destructive merge refusal: a conflicting merge never mutates `activeBranch` head or disk state.
- **Liveness:** `DirtyCanAlwaysClean` — `(workingTree = "dirty" /\ nextCommitId <= MaxCommits) ~> (workingTree = "clean")`.

### 4. `InputOwner` (`src/state/input-fsm.ts`, `specs/InputOwner.tla`)

Unifies keyboard focus priority, drawer mutual exclusion, Escape dispatch, and command-history browsing across the TUI and Web UI.

- **Priority order (highest to lowest):** `layers-drawer > drawer > overlay > search > picker > running > idle`
- **Drawer exclusion:** `activeDrawer \in {"none", "appearance", "layers"}` ensures the Appearance and Layers drawers never overlap.
- **History mode:** discriminated union `{ mode: "drafting" } | { mode: "browsing"; cursor: number; draft: string }`.
- **Safety invariants & action properties:**
  - `OverlaySuppressesPicker`: `overlayOpen => ~pickerOpen`.
  - `HistoryInvariants`: `drafting <=> (cursor = 0 /\ ~hasDraft)` and `browsing <=> (1 <= cursor <= histLen /\ hasDraft)`.
  - `EscapeSingleLayerOnly`, `EscapeOverlayNeverAbortsTurn`, `EscapeSearchNeverAbortsTurn`, `EscapePickerNeverAbortsTurn`: pressing Escape consumes at most one UI layer and never leaks through to abort a running turn.

### 5. `TurnLoop` (`src/state/turn-loop.ts`, `specs/TurnLoop.tla`)

Controls the durable turn and compactor drain loops (`stopped`, `idle`, `running`, `running_dirty`, `stopping`, `stopping_restart`), preventing start-while-stopping concurrent drain races and double-unsubscribe leaks.

- **Safety:** `AtMostOnePass`, `SubscriptionInvariant`, `HaltSignalInvariant`, `IdleMeansDrained`.
- **Liveness:** `DirtyEventuallyDrains`, `StoppingEventuallyCompletes`.

### 6. `CompactorQueue` (`src/state/compactor-fsm.ts`, `specs/CompactorQueue.tla`)

Models per-node compactor work (`unqueued -> queued -> running -> completed | failed | tombstoned`), per-node failure counts (`failCount \in 0..MaxNodeFailures`), and the 3-state circuit breaker (`closed`, `open_streak`, `open_timeout`). Guards both success and error settlement on liveness so a stale duplicate callback cannot corrupt a completed/tombstoned node or trip the breaker, and deterministically tombstones poison-pill nodes after `MAX_NODE_FAILURES = 3` so a permanently unrecoverable message cannot loop infinitely or wedge the queue.

- **Safety:** `ConcurrencyBounded`, `RunningTracked`, `BoundedNodeFailures`, `BreakerConsistent`, `TerminalNodesNeverRetry`.
- **Liveness:** `RunningEventuallySettles`.

### 7. `SetupOverlay` (`src/state/overlay.ts`, `specs/SetupOverlay.tla`)

Controls modal question overlays (`choose`, `text`, `secret`, `confirm`) and the two-step Escape rule for filtered `choose` lists. Superseding an open request explicitly rejects the previous one, and pre-aborted signals reject immediately without replacing an active overlay.

- **Safety:** `AtMostOneActive`, `NoOrphanedRequests`, `FilterOnlyOnChoose`, `NoDoubleSettlement`.
- **Liveness:** `EventualSettlement`.

### 8. `BroadcastCoordinator` (`src/state/broadcast.ts`, `specs/BroadcastCoordinator.tla`)

Models the web server's monotone dirty lattice (`clean < meta < durable`), single-flight snapshot flush phases (`idle`, `microtask`, `timer`, `flushing`, `flushing_pending`), and per-client revision tracking so connecting a new SSE client never advances the baseline past lagging existing clients.

- **Safety:** `SingleFlightFlush`, `CleanMeansFresh`, `ClientsHaveValidRev`, `BroadcastBounded`, `MonotonicClientRev`.
- **Liveness:** `NoLostUpdates`, `FlushEventuallyCompletes`.

### 9. `AgentTree` (`src/state/agent-tree-fsm.ts`, `specs/AgentTree.tla`)

Enforces Single-Writer Hierarchical Agent Tree invariants across the existing `Conclave` runtime, `guard.ts` tool dispatch, `SingleFlightPrefixGate`, and `zoom` tool without duplicating orchestration:

- **States:** `rootPhase` (`idle` | `running` | `aborting`), `agents` map (`role`: `scout` | `verifier` | `writer`, `prefixMode`: `forked` | `clean`, `depth <= 1`, `phase`: `queued` | `running` | `completed` | `failed` | `aborted`, `stepsUsed`, `tokensUsed`, `writeBranch`), `writeLeases: Record<branchKey, ownerId>`, `spawnCountThisTurn`, `rootPrefixKey`.
- **Transitions:** `start_root_turn`, `spawn_agent`, `start_agent`, `acquire_write_lease`, `release_write_lease`, `record_usage`, `complete_agent`, `fail_agent`, `abort_agent`, `abort_root`, `end_root_turn`.
- **Fail-Closed Runtime Capability Firewall (`READ_ONLY_TOOLS` / `checkAgentToolCapability` in `src/state/agent-tree-fsm.ts`, enforced in `src/guard.ts`):** Read-only roles (`scout`, `verifier`) execute ONLY explicitly allow-listed read-only tools (`read`, `find`, `grep`, `zoom`, `date`, `mnemosia_brief`, `web_fetch`, `web_search`, `layer_status`, `layer_diff`, `layer_log`); any unknown, future, or MCP tool defaults to DENIED at dispatch while keeping `tools` JSON byte-identical on forked-prefix scouts so they ride the root's warm prompt cache. Recursive `SPAWN_TOOLS` remain hard-blocked for all child conversations (`depth >= 1`).
- **Safety invariants:**
  - `MaxDepthBounded`: every child agent satisfies `depth <= maxDepth` (`1`, flat tree — children cannot spawn grandchildren).
  - `MaxFanOutBounded`: concurrently active (`queued` / `running`) children never exceed `maxFanOut`.
  - `SingleWriterPerBranch`: at most one active writer (or `ROOT`) holds a write lease per symlink-canonicalized physical directory/branch key (`canonicalizeBranchKey` via `fs.realpathSync.native` with nearest-existing-ancestor fallback).
  - `BudgetBounded`: `spawnCountThisTurn <= maxSpawnsPerTurn`, `stepsUsed <= maxSteps`, and `tokensUsed <= maxTokens` for every agent.
  - `PrefixModeCoherence`: `scout` uses `forked` prefix mode (byte-identical `system + tools + chat_tree` riding root's warm cache) and `verifier` uses `clean` prefix mode (zero parent CoT, distinct cache key).
  - `NoOrphanSubagents`: when `rootPhase \in {"idle", "aborting"}`, zero children remain active (`queued` / `running`), zero child write leases or tracked timers remain live, and any temporary worker sandbox registered via `registerSandbox` is deterministically deleted from disk without touching the protected primary project root.
- **Liveness:** `EventualTermination` — every spawned agent reaches a terminal state (`completed` | `failed` | `aborted`) and releases all leases.
- **Trace Continuity (`zoomTrace`):** Bounded LRU child traces (`maxTraces = 64`) persist atomically to `${home}/agent-traces.json` alongside evicted IDs so traces survive restarts and evicted/expired handles return explicit non-retryable guidance listing valid live agents.
- **TypeScript BFS & Fuzzing (`npm run test:fsm`):** Exhaustive bounded BFS verified **2,478 distinct states**, **61,950 transitions**, and **8,595 adversarial rejections** with **0 invariant violations**; randomized fuzzing verified **1,000 traces** (**35,000 adversarial steps**, **0 violations**).

## Verification Workflows

### Running TypeScript BFS & Property-Based Suites

Every TLA+ invariant and action property is mirrored in TypeScript using exhaustive bounded BFS state-space exploration and randomized interleaving fuzz tests:

```bash
npm run test:fsm
```

This runs both `src/state/state-machines.test.ts` and `src/state/phase2-fsm.test.ts` via Node's built-in test runner (`node:test`).

### Running TLC Against All TLA+ Specs

A single-command verification script runs TLC (`tlc2.TLC`) against every `specs/*.tla` + `specs/*.cfg` pair:

```bash
npm run verify:tla
```

`scripts/verify-tla.sh` locates `tla2tools.jar` in this order:
1. `$TLA2TOOLS_JAR` environment variable
2. `./tools/tla2tools.jar`
3. `/usr/local/lib/tla2tools.jar`
4. `/opt/tla/tla2tools.jar`
5. `$HOME/tla2tools.jar`

You can also check a subset of specs by name:

```bash
TLA2TOOLS_JAR=/path/to/tla2tools.jar bash scripts/verify-tla.sh ChatSearch SseClientSync
```

### Verification Environment Status

All 25 `specs/*.tla` + `specs/*.cfg` specifications are verified directly with real **TLC (`tla2tools.jar v1.8.0`, Java 20.0.1, `0` errors)** as well as CI automation in `.github/workflows/ci.yml` (`verify-tla` job with Java 21 and pinned `tla2tools.jar v1.8.0` SHA-256 verification):

| Specification | States Generated | Distinct States | Outcome |
| --- | ---: | ---: | --- |
| `AgentTree` | 203,817 | 30,565 | Pass (0 errors) |
| `BroadcastCoordinator` | 13,434 | 3,446 | Pass (0 errors) |
| `ChatSearch` | 5,421 | 140 | Pass (0 errors) |
| `CodemodeExecution` | 46 | 22 | Pass (0 errors) |
| `CompactorQueue` | 7,964 | 1,473 | Pass (0 errors) |
| `ConclavePipeline` | 19 | 11 | Pass (0 errors) |
| `ConfigIntegrity` | 29 | 13 | Pass (0 errors) |
| `InPlaceUndo` | 67 | 41 | Pass (0 errors) |
| `InputOwner` | 5,479 | 1,080 | Pass (0 errors) |
| `LayerLifecycle` | 3,135 | 651 | Pass (0 errors) |
| `LearnPipeline` | 81 | 28 | Pass (0 errors) |
| `MemoryLifecycle` | 26 | 11 | Pass (0 errors) |
| `PrefixGate` | 183 | 61 | Pass (0 errors) |
| `SearchIndexLifecycle` | 25 | 8 | Pass (0 errors) |
| `SetupOverlay` | 575 | 70 | Pass (0 errors) |
| `SetupWizard` | 21 | 11 | Pass (0 errors) |
| `SkillTrust` | 81 | 36 | Pass (0 errors) |
| `SseClientSync` | 5,562 | 197 | Pass (0 errors) |
| `StuckDetector` | 33 | 12 | Pass (0 errors) |
| `ThinkingStreamCache` | 1,609 | 224 | Pass (0 errors) |
| `TurnLoop` | 138 | 64 | Pass (0 errors) |
| `UiDrawerSync` | 129 | 31 | Pass (0 errors) |
| `VaultSync` | 14 | 6 | Pass (0 errors) |
| `WebFetchLifecycle` | 92 | 56 | Pass (0 errors) |
| `WorkspaceLifecycle` | 20 | 8 | Pass (0 errors) |

All 25 state machines are executed on every test run via `npm run test:fsm` and wired directly into runtime modules (`src/web-ui.ts` embeds `src/state/sse-client-fsm.ts`, `src/state/input-fsm.ts`, `src/state/chat-search-fsm.ts`, and `src/state/ui-drawer-fsm.ts` directly with zero hand-copied shadow FSMs).
