import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { canonicalize } from "../paths.ts";
import { ConclavePipelineController, initialConclavePipelineState, transitionConclavePipeline } from "./conclave-fsm.ts";
import { initialConfigIntegrityState, transitionConfigIntegrity } from "./config-integrity-fsm.ts";
import { initialCodemodeExecState, transitionCodemodeExec } from "./codemode-fsm.ts";
import { buildMonotoneVersionStack, initialLearnPipelineState, nextUndoTargetHash, transitionLearnPipeline } from "./learn-fsm.ts";
import { initialVaultSyncState, transitionVaultSync } from "./vault-sync-fsm.ts";
import { isRetrievableMemoryState, isTerminalMemoryState, transitionMemoryRecord } from "./memory-lifecycle-fsm.ts";
import { beginWarmingFlight, clearPrefixGateState, createPrefixGateState, finishWarmingFlight, keyPhaseOf } from "./prefix-gate-fsm.ts";
import { initialSearchIndexState, MAX_SEARCH_SLOTS, transitionSearchIndex } from "./search-index-fsm.ts";
import { initialSetupWizardState, transitionSetupWizard } from "./setup-wizard-fsm.ts";
import { evaluateSkillDecision, initialSkillTrustState, skillTrustKey, transitionSkillTrust, verifySkillReadHash } from "./skill-trust-fsm.ts";
import { shouldConsumeStop, StuckDetectorController } from "./stuck-fsm.ts";
import { cacheLookupSteps, cacheStoreSteps, createThinkingCacheState, effectiveThinkingMode, hashThinkingText, transitionThinkingGlobalMode } from "./thinking-cache-fsm.ts";
import { initialUiDrawerState, transitionUiDrawer } from "./ui-drawer-fsm.ts";
import { initialUndoTransactionState, transitionUndoTransaction } from "./undo-fsm.ts";
import { initialWebFetchLifecycleState, isWebFetchTerminal, transitionWebFetchLifecycle } from "./web-fetch-fsm.ts";
import { initialMergeJournalState, initialWorkspaceFsmState, isWorkspaceSweepKeepContainer, isWorkspaceSweepKeepDir, transitionMergeJournal, transitionWorkspace } from "./workspace-fsm.ts";

describe("Phase 3 Explicit State Machines (All 16 New Audit FSMs)", () => {
	it("1. ConclavePipeline enforces SingleActivePipeline, WriterAuthorityBound, and FailClosed Consolidation", () => {
		const ctrl = new ConclavePipelineController();
		assert.equal(ctrl.dispatch({ type: "start_review", taskId: "t1", totalSeats: 3 }).ok, true);
		assert.equal(ctrl.dispatch({ type: "start_review", taskId: "t2", totalSeats: 3 }).ok, false);
		ctrl.dispatch({ type: "advance_seat", needsConsolidation: true });
		assert.equal(ctrl.dispatch({ type: "start_consolidate" }).ok, true);
		ctrl.dispatch({ type: "complete" });

		let st = initialConclavePipelineState();
		st = transitionConclavePipeline(st, { type: "start_exec", taskId: "exec1", workspaceKey: "ws1" }).state;
		assert.equal(st.writerSeatActive, true);
		const bad = transitionConclavePipeline(st, { type: "reset" });
		assert.equal(bad.ok, false);
		st = transitionConclavePipeline(st, { type: "complete" }).state;
		assert.equal(st.writerSeatActive, false);
	});

	it("2. LearnPipeline enforces ConsentBoundary, WatermarkMonotonic, and UndoWellFounded", () => {
		let st = initialLearnPipelineState(3);
		const denied = transitionLearnPipeline(st, { type: "start_pass", fromEntry: 0, toEntry: 5 });
		assert.equal(denied.ok, false);
		st = transitionLearnPipeline(st, { type: "set_permission", permitted: true, chatEnd: 10 }).state;
		st = transitionLearnPipeline(st, { type: "start_pass", fromEntry: 10, toEntry: 15 }).state;
		st = transitionLearnPipeline(st, { type: "enter_apply" }).state;
		st = transitionLearnPipeline(st, { type: "finish", advanceWatermark: true, ok: true }).state;
		assert.equal(st.watermark, 15);

		const stack = buildMonotoneVersionStack(
			[
				{ at: 1, pass: "p1", name: "s1", op: "create", before: null, after: "h1" },
				{ at: 2, pass: "p2", name: "s1", op: "patch", before: "h1", after: "h2" },
				{ at: 3, pass: "p3", name: "s1", op: "undo", before: "h2", after: "h1" },
			],
			"s1",
		);
		assert.deepEqual(stack, ["h1"]);
		assert.equal(nextUndoTargetHash([{ at: 1, pass: "p1", name: "s1", op: "create", before: null, after: "h1" }], "s1", "h1"), null);
	});

	it("3. InPlaceUndo enforces RunCwdBinding, NoSilentBackupLoss, and Confirm rechecks", () => {
		let st = initialUndoTransactionState();
		st = transitionUndoTransaction(st, { type: "begin_preview", runId: 1, cwd: "/proj", blocked: false }).state;
		st = transitionUndoTransaction(st, { type: "enter_confirm" }).state;
		const blocked = transitionUndoTransaction(st, { type: "confirm", approved: true, stillBlocked: true });
		assert.equal(blocked.ok, false);
		st = transitionUndoTransaction(initialUndoTransactionState(), { type: "begin_preview", runId: 2, cwd: "/proj", blocked: false }).state;
		st = transitionUndoTransaction(st, { type: "enter_confirm" }).state;
		st = transitionUndoTransaction(st, { type: "confirm", approved: true, stillBlocked: false }).state;
		st = transitionUndoTransaction(st, { type: "finish_restore", unresolvedCount: 1, failedCount: 0, deleteDir: true }).state;
		assert.equal(st.dirDeleted, false, "Backup dir must never be deleted when unresolved files remain");
	});

	it("4. SkillTrust enforces IntegrityVerifiedTrust, ProjectContainment, and ReadHashMatchesApproved", () => {
		const projCwd = resolve(process.cwd(), "skills-test-cwd");
		const outsideFile = resolve(process.cwd(), "outside.md");
		let st = initialSkillTrustState();
		st = transitionSkillTrust(st, { type: "load_store", integrityValid: false, entries: {} }).state;
		assert.equal(st.phase, "integrity_blocked");
		assert.equal(evaluateSkillDecision(st, projCwd, join(projCwd, "skills", "a.md"), "abc").decision, "integrity_blocked");

		st = transitionSkillTrust(st, { type: "load_store", integrityValid: true, entries: {} }).state;
		const outside = transitionSkillTrust(st, { type: "record_answer", cwd: projCwd, file: outsideFile, sha256: "abc", trusted: true });
		assert.equal(outside.ok, false);
		const relEscape = transitionSkillTrust(st, { type: "record_answer", cwd: projCwd, file: "../outside.md", sha256: "abc", trusted: true });
		assert.equal(relEscape.ok, false);

		assert.notEqual(skillTrustKey("/repoA", "/shared/SKILL.md"), skillTrustKey("/repoB", "/shared/SKILL.md"));
		assert.equal(verifySkillReadHash([{ file: "/proj/SKILL.md", hash: "aaa" }], canonicalize("/proj/SKILL.md"), "bbb").allowed, false);
	});

	it("5. MemoryLifecycle enforces TerminalAbsorbing and Retrievable Filtering", () => {
		assert.equal(isRetrievableMemoryState("ACTIVE"), true);
		assert.equal(isRetrievableMemoryState("QUARANTINED"), false);
		assert.equal(isTerminalMemoryState("DELETED"), true);
		const del = transitionMemoryRecord(
			{ status: "ACTIVE", version: 1, seenIdempotencyKeys: [] },
			{ type: "mutate", toState: "DELETED", actor: "user", idempotencyKey: "k1", expectedVersion: 1 },
		);
		assert.equal(del.ok, true);
		const postDel = transitionMemoryRecord(del.state, { type: "update_content", actor: "user" });
		assert.equal(postDel.ok, false);
	});

	it("6. VaultSync enforces GitMutualExclusion and ClosedAbsorbing", () => {
		let st = initialVaultSyncState(true);
		st = transitionVaultSync(st, { type: "begin_op", op: "sync" }).state;
		assert.equal(transitionVaultSync(st, { type: "begin_op", op: "push" }).ok, false);
		st = transitionVaultSync(st, { type: "finish_op", op: "sync" }).state;
		st = transitionVaultSync(st, { type: "close" }).state;
		assert.equal(transitionVaultSync(st, { type: "begin_op", op: "status" }).ok, false);
	});

	it("7. ConfigIntegrity enforces FailClosedManifest and ReloadSnapshotMatch", () => {
		let st = initialConfigIntegrityState();
		const corrupt = transitionConfigIntegrity(st, { type: "startup_verify", manifestPresent: false, manifestCorrupt: false, existingFileCount: 2, mismatches: 0 });
		assert.equal(corrupt.ok, false);
		st = transitionConfigIntegrity(st, { type: "startup_verify", manifestPresent: true, manifestCorrupt: false, existingFileCount: 1, mismatches: 0 }).state;
		st = transitionConfigIntegrity(st, { type: "begin_reload", snapshotHash: "h1", tampered: false }).state;
		const toctou = transitionConfigIntegrity(st, { type: "complete_reload", approved: true, postConfirmSnapshotHash: "h2" });
		assert.equal(toctou.ok, false);
	});

	it("8. WebFetchLifecycle enforces PeerVerifiedBeforeBody, BoundedHopsAndBytes, and SingleSettlement", () => {
		let st = initialWebFetchLifecycleState(2, 100);
		assert.equal(transitionWebFetchLifecycle(st, { type: "stream_chunk", bytes: 10 }).ok, false);
		st = transitionWebFetchLifecycle(st, { type: "begin_request" }).state;
		st = transitionWebFetchLifecycle(st, { type: "url_valid" }).state;
		st = transitionWebFetchLifecycle(st, { type: "peer_verified" }).state;
		st = transitionWebFetchLifecycle(st, { type: "stream_chunk", bytes: 50 }).state;
		assert.equal(transitionWebFetchLifecycle(st, { type: "stream_chunk", bytes: 60 }).ok, false);
		st = transitionWebFetchLifecycle(st, { type: "complete_ok" }).state;
		assert.equal(isWebFetchTerminal(st.phase), true);
		assert.equal(transitionWebFetchLifecycle(st, { type: "fail" }).ok, false);
	});

	it("9. SetupWizard enforces NoSettingsWriteBeforeConfirm and SingleAtomicSettingsWrite", () => {
		let st = initialSetupWizardState();
		st = transitionSetupWizard(st, { type: "start" }).state;
		assert.equal(transitionSetupWizard(st, { type: "write_committed" }).ok, false);
		st = transitionSetupWizard(st, { type: "ready_to_confirm" }).state;
		st = transitionSetupWizard(st, { type: "confirm", approved: true }).state;
		st = transitionSetupWizard(st, { type: "write_committed" }).state;
		assert.equal(st.writeCount, 1);
		assert.equal(transitionSetupWizard(st, { type: "write_committed" }).ok, false);
	});

	it("10. WorkspaceLifecycle & MergeJournal enforce KeyBoundSettlement and Container Retention", () => {
		let ws = initialWorkspaceFsmState();
		ws = transitionWorkspace(ws, { type: "begin_open", runKey: "rk1" }).state;
		ws = transitionWorkspace(ws, { type: "commit_open", convId: 5, hasContainer: true }).state;
		ws = transitionWorkspace(ws, { type: "park" }).state;
		assert.equal(isWorkspaceSweepKeepDir(ws.phase), true);
		assert.equal(isWorkspaceSweepKeepContainer(ws.phase, null), true);
		let mj = initialMergeJournalState();
		mj = transitionMergeJournal(mj, { type: "start_write" }).state;
		mj = transitionMergeJournal(mj, { type: "begin_rollback" }).state;
		mj = transitionMergeJournal(mj, { type: "finish_rollback", clean: true }).state;
		assert.equal(mj.phase, "rolled_back");
	});

	it("11. CodemodeExecution enforces BoundedCallConcurrency, BoundedS1Calls, TransactionalStoreSafety, and SingleSettlement", () => {
		// Disabled S1 (maxS1Calls = 0) rejects dispatch_s1 while permitting tool dispatch
		let st = initialCodemodeExecState(2, 1, 0);
		st = transitionCodemodeExec(st, { type: "start_worker" }).state;
		assert.equal(transitionCodemodeExec(st, { type: "dispatch_s1" }).ok, false, "S1 disabled when maxS1Calls = 0");
		st = transitionCodemodeExec(st, { type: "dispatch_call" }).state;
		assert.equal(transitionCodemodeExec(st, { type: "dispatch_call" }).ok, false, "Concurrency > 1 rejected");
		st = transitionCodemodeExec(st, { type: "begin_finish", ok: true, hasStoreWrites: true, aborted: false }).state;
		st = transitionCodemodeExec(st, { type: "finish_drain", remainingUnsettled: 1 }).state;
		assert.equal(transitionCodemodeExec(st, { type: "commit_store" }).ok, false, "Store commit blocked with unsettled call");

		// Independent S1 & tool call caps + unsettled S1 call blocks store commit
		let s1St = initialCodemodeExecState(2, 2, 2);
		s1St = transitionCodemodeExec(s1St, { type: "start_worker" }).state;
		assert.equal(transitionCodemodeExec(s1St, { type: "dispatch_s1" }).ok, true);
		s1St = transitionCodemodeExec(s1St, { type: "dispatch_s1" }).state;
		assert.equal(transitionCodemodeExec(s1St, { type: "settle_s1" }).ok, true);
		s1St = transitionCodemodeExec(s1St, { type: "settle_s1" }).state;
		assert.equal(transitionCodemodeExec(s1St, { type: "dispatch_s1" }).ok, true);
		s1St = transitionCodemodeExec(s1St, { type: "dispatch_s1" }).state;
		assert.equal(transitionCodemodeExec(s1St, { type: "dispatch_s1" }).ok, false, "S1 cap = 2 rejects 3rd S1 call");
		// Normal tool calls remain independently available up to maxToolCalls
		const toolTry = transitionCodemodeExec(s1St, { type: "dispatch_call" });
		assert.equal(toolTry.ok, true, "Normal tool calls stay independent of S1 cap");
		s1St = toolTry.state;
		s1St = transitionCodemodeExec(s1St, { type: "settle_call" }).state;
		s1St = transitionCodemodeExec(s1St, { type: "begin_finish", ok: true, hasStoreWrites: true, aborted: false }).state;
		assert.equal(s1St.phase, "draining");
		if (s1St.phase === "draining") assert.equal(s1St.unsettledCalls, 1, "Unsettled S1 call counted in drain");
		s1St = transitionCodemodeExec(s1St, { type: "finish_drain", remainingUnsettled: 1 }).state;
		assert.equal(transitionCodemodeExec(s1St, { type: "commit_store" }).ok, false, "Store commit blocked with unsettled S1 call");
	});

	it("12. SearchIndexLifecycle enforces SlotCapacityBounded, NoUseAfterDestroy, and ClosedBlocksAllBackends", () => {
		let st = initialSearchIndexState();
		for (let i = 0; i < MAX_SEARCH_SLOTS + 1; i += 1) {
			st = transitionSearchIndex(st, { type: "begin_build", cwd: `/p${i}` }).state;
			st = transitionSearchIndex(st, { type: "build_ok", cwd: `/p${i}` }).state;
		}
		assert.ok(Object.keys(st.slots).length <= MAX_SEARCH_SLOTS);
		st = transitionSearchIndex(st, { type: "begin_close" }).state;
		assert.equal(transitionSearchIndex(st, { type: "begin_build", cwd: "/pNew" }).ok, false);
	});

	it("13. StuckDetector enforces EpochIsolation, NoSteerStopTheft, and Nested Exclusion", () => {
		const ctrl = new StuckDetectorController(
			1,
			{ remindAt: 2, stopAt: 3, nonErrorStopAt: 6, maxConversations: 4, maxRounds: 10 },
			(n, c) => `stopped ${n}x${c}`,
			(r) => `rounds ${r}`,
		);
		ctrl.enterNested(1);
		assert.equal(ctrl.afterTool({ conversationId: 1, signature: "s", toolName: "read", isError: true, isBlocked: false, nestedDepth: 0 }).kind, "noop");
		ctrl.exitNested(1);
		ctrl.afterTool({ conversationId: 1, signature: "s", toolName: "read", isError: true, isBlocked: false, nestedDepth: 0 });
		ctrl.endRun();
		assert.equal(ctrl.currentEpoch(1), 1);
		assert.equal(shouldConsumeStop({ status: "done" }), false);
		assert.equal(shouldConsumeStop({ status: "unanswered", reason: "aborted" }), true);
	});

	it("14. PrefixGate enforces DisjointStates, SingleLeaderPerColdKey, and ClearEpochFence", () => {
		const gate = createPrefixGateState<string>(10_000, 4);
		const a = beginWarmingFlight(gate, "k1", "f1");
		assert.equal(a.started, true);
		assert.equal(beginWarmingFlight(gate, "k1", "f2").started, false);
		clearPrefixGateState(gate);
		assert.equal(finishWarmingFlight(gate, "k1", "f1", (a as { epoch: number }).epoch, true, 100), false);
		assert.equal(keyPhaseOf(gate, "k1", 100), "cold");
	});

	it("15. ThinkingStreamCache enforces LiveNeverEvictsFinal, ContentAddressedCache, and ClearGlobalInherits", () => {
		const cache = createThinkingCacheState(2, 100);
		const hA = hashThinkingText("alpha");
		const hB = hashThinkingText("omega");
		assert.notEqual(hA, hB);
		cacheStoreSteps(cache, `1|e1|0|${hA}`, "live|1|e1|0", hA, [], false, 100);
		for (let i = 0; i < 5; i += 1) {
			cacheStoreSteps(cache, `1|l${i}|0|h`, `live|1|l${i}|0`, "h", [], true, 300 + i * 200);
		}
		assert.ok(cacheLookupSteps(cache, `1|e1|0|${hA}`, "live|1|e1|0", hA, false, 2000) !== undefined);
		assert.equal(effectiveThinkingMode(transitionThinkingGlobalMode("clear"), "collapsed", "summary"), "collapsed");
	});

	it("16. UiDrawerSync enforces MonotonicDrawerSeq, DiffCoherentWithMutation, DragPreserved, and ResyncRecovery", () => {
		let st = initialUiDrawerState();
		st = transitionUiDrawer(st, { type: "drag-start" });
		st = transitionUiDrawer(st, { type: "server-appearance" });
		assert.equal(st.acceptServerAppearance, false);
		st = transitionUiDrawer(st, { type: "open-layers" });
		st = transitionUiDrawer(st, { type: "layers-fetch-start" });
		const seq1 = st.activeLayersReqSeq;
		st = transitionUiDrawer(st, { type: "layers-fetch-start" });
		st = transitionUiDrawer(st, { type: "layers-fetch-ok", reqSeq: seq1 });
		assert.equal(st.layersBusy, true, "Stale older layers response must be ignored");
		st = transitionUiDrawer(st, { type: "layers-fetch-err", reqSeq: st.activeLayersReqSeq });
		assert.equal(st.layersBusy, false);
		assert.equal(st.layersStatus, "error");
	});
});
