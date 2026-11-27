import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cas } from "../ws/cas.ts";
import {
	checkChatSearchInvariants,
	initialChatSearchState,
	transitionChatSearch,
	type ChatSearchEvent,
	type ChatSearchState,
} from "./chat-search-fsm.ts";
import {
	checkSseClientInvariants,
	initialSseClientState,
	transitionSseClient,
	type SseClientEvent,
	type SseClientState,
} from "./sse-client-fsm.ts";
import {
	checkLayerModelInvariants,
	initialLayerModelState,
	transitionLayerModel,
	type LayerModelEvent,
	type LayerModelState,
} from "./layer-fsm.ts";
import {
	activeUiOwner,
	resolveEscapeAction,
	transitionDrawer,
	type ActiveDrawer,
} from "./input-fsm.ts";
import {
	applyNodeSettlement,
	effectiveConcurrencyCap,
	evaluateBreaker,
	selectDispatchKeys,
	type CompactorQueueView,
} from "./compactor-fsm.ts";
import {
	activeChildren,
	checkAgentTreeInvariants,
	initialAgentTreeState,
	transitionAgentTree,
	type AgentMode,
	type AgentTreeEvent,
	type AgentTreeState,
	type PrefixMode,
} from "./agent-tree-fsm.ts";
import { LayerStore } from "../ws/layers.ts";

// Deterministic PRNG (Mulberry32) for reproducible property-based fuzz testing
function makeRng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

// ============================================================================
// 1. Exhaustive BFS Model Check: specs/ChatSearch.tla (MaxKeys = 3)
// ============================================================================
test("BFS model check: ChatSearch (specs/ChatSearch.tla) satisfies all safety & liveness invariants", () => {
	// Exact DistinctSeqs for Keys = {k1, k2, k3} (1 + 3 + 6 + 6 = 16 sequences -> 72 reachable states)
	const keySets: string[][] = [
		[],
		["k1"], ["k2"], ["k3"],
		["k1", "k2"], ["k1", "k3"], ["k2", "k1"], ["k2", "k3"], ["k3", "k1"], ["k3", "k2"],
		["k1", "k2", "k3"], ["k1", "k3", "k2"], ["k2", "k1", "k3"], ["k2", "k3", "k1"], ["k3", "k1", "k2"], ["k3", "k2", "k1"],
	];

	const serialize = (s: ChatSearchState): string =>
		s.kind === "matched"
			? `${s.kind}|${s.filterOnly}|${s.query}|${s.matchKeys.join(",")}|${s.activeIndex}`
			: s.kind === "no_matches"
				? `${s.kind}|${s.filterOnly}|${s.query}`
				: `${s.kind}|${s.filterOnly}`;

	const init = initialChatSearchState(true);
	const visited = new Map<string, ChatSearchState>([[serialize(init), init]]);
	const queue: ChatSearchState[] = [init];
	let transitionsChecked = 0;

	while (queue.length > 0) {
		const curr = queue.shift()!;
		assert.equal(checkChatSearchInvariants(curr), true, `Invariant violation at ${serialize(curr)}`);

		const events: ChatSearchEvent[] = [
			{ type: "open" },
			{ type: "close" },
			{ type: "set-query", query: "", matchKeys: [] },
			{ type: "set-query", query: "   ", matchKeys: ["k1"] },
			{ type: "step", dir: "next" },
			{ type: "step", dir: "prev" },
			{ type: "toggle-filter" },
			{ type: "select-key", key: "k1" },
			{ type: "select-key", key: "k2" },
			{ type: "select-key", key: "k3" },
		];
		for (const keys of keySets) {
			events.push({ type: "set-query", query: "q", matchKeys: keys });
			events.push({ type: "sync-matches", matchKeys: keys });
		}

		let hasEnabledAction = false;
		for (const ev of events) {
			const next = transitionChatSearch(curr, ev);
			transitionsChecked++;
			assert.equal(checkChatSearchInvariants(next), true, `Post-state invariant failed on ${ev.type}`);
			if (serialize(next) !== serialize(curr)) hasEnabledAction = true;

			// Action invariant: StableKeyPreserved
			if (
				ev.type === "sync-matches" &&
				curr.kind === "matched" &&
				next.kind === "matched"
			) {
				const prevKey = curr.matchKeys[curr.activeIndex]!;
				if (next.matchKeys.includes(prevKey)) {
					assert.equal(
						next.matchKeys[next.activeIndex],
						prevKey,
						"StableKeyPreserved violated: active key drifted during sync-matches",
					);
				}
			}

			// Liveness witness: every open state must immediately close on { type: "close" }
			if (ev.type === "close" && curr.kind !== "closed") {
				assert.equal(next.kind, "closed");
			}

			const sig = serialize(next);
			if (!visited.has(sig)) {
				visited.set(sig, next);
				queue.push(next);
			}
		}
		assert.equal(hasEnabledAction, true, "Deadlock detected in ChatSearch");
	}

	assert.ok(visited.size >= 40, `Expected rich ChatSearch state space, got ${visited.size}`);
	assert.ok(transitionsChecked >= 500, `Expected >= 500 transitions, got ${transitionsChecked}`);
});

// ============================================================================
// 2. Exhaustive BFS Model Check: specs/SseClientSync.tla (MaxRev=3, MaxReq=3)
// ============================================================================
test("BFS model check: SseClientSync (specs/SseClientSync.tla) satisfies RevMonotonic, SingleFlight & Liveness", () => {
	const MAX_REV = 3;
	const MAX_REQ = 3;

	interface ModelNode {
		fsm: SseClientState;
		inFlight: readonly number[];
	}

	const serialize = (n: ModelNode): string =>
		`${n.fsm.phase}|${n.fsm.rev}|${n.fsm.epoch ?? ""}|${n.fsm.phase === "resyncing" ? n.fsm.requestId : 0}|${n.fsm.nextRequestId}|${n.inFlight.join(",")}`;

	const init: ModelNode = { fsm: initialSseClientState(), inFlight: [] };
	const visited = new Map<string, ModelNode>([[serialize(init), init]]);
	const queue: ModelNode[] = [init];
	let transitionsChecked = 0;

	const EPOCHS = ["e1", "e2"];
	while (queue.length > 0) {
		const curr = queue.shift()!;
		assert.equal(checkSseClientInvariants(curr.fsm), true);

		// PhaseRevCoherence
		if (curr.fsm.phase === "resyncing") {
			assert.ok(
				curr.inFlight.includes(curr.fsm.requestId),
				"Active resync requestId must exist in inFlight wire set",
			);
		}

		const steps: Array<{ ev: SseClientEvent; nextInFlight: (eff: ReturnType<typeof transitionSseClient>["effect"]) => number[] | null }> = [];

		for (const ep of EPOCHS) {
			for (let r = 0; r <= MAX_REV; r++) {
				steps.push({
					ev: { type: "sse_full", rev: r, epoch: ep },
					nextInFlight: () => [...curr.inFlight],
				});
			}
			for (let b = 0; b <= MAX_REV; b++) {
				for (let r = b + 1; r <= MAX_REV; r++) {
					steps.push({
						ev: { type: "sse_patch", baseRev: b, rev: r, epoch: ep },
						nextInFlight: (eff) => {
							if (eff.kind === "start_resync") {
								if (eff.requestId > MAX_REQ) return null;
								return [...curr.inFlight, eff.requestId].sort((a, c) => a - c);
							}
							return [...curr.inFlight];
						},
					});
				}
			}
			for (const reqId of curr.inFlight) {
				for (let r = 0; r <= MAX_REV; r++) {
					steps.push({
						ev: { type: "resync_ok", requestId: reqId, rev: r, epoch: ep },
						nextInFlight: () => curr.inFlight.filter((id) => id !== reqId),
					});
				}
			}
		}
		for (const reqId of curr.inFlight) {
			steps.push({
				ev: { type: "resync_err", requestId: reqId },
				nextInFlight: () => curr.inFlight.filter((id) => id !== reqId),
			});
		}

		for (const step of steps) {
			const { state: nextFsm, effect } = transitionSseClient(curr.fsm, step.ev);
			const nextFlight = step.nextInFlight(effect);
			if (nextFlight === null) continue;
			transitionsChecked++;

			// Safety 1: State invariants
			assert.equal(checkSseClientInvariants(nextFsm), true);
			// Safety 2: RevMonotonic within same server epoch
			if (curr.fsm.epoch === nextFsm.epoch) {
				assert.ok(
					nextFsm.rev >= curr.fsm.rev,
					`RevMonotonic violated within epoch ${curr.fsm.epoch}: ${curr.fsm.rev} -> ${nextFsm.rev} on ${JSON.stringify(step.ev)}`,
				);
			}
			// Safety 3: SingleFlightResync (never spawn a second fetch while already resyncing)
			if (curr.fsm.phase === "resyncing") {
				assert.equal(nextFsm.nextRequestId, curr.fsm.nextRequestId, "SingleFlightResync violated");
				assert.notEqual(effect.kind, "start_resync", "Duplicate resync started while resyncing");
			}
			// Safety 4: NoStaleResyncOverwrite
			if (step.ev.type === "resync_ok") {
				const sameEp = step.ev.epoch === undefined || curr.fsm.epoch === null || step.ev.epoch === curr.fsm.epoch;
				if (curr.fsm.phase !== "resyncing" || step.ev.requestId !== curr.fsm.requestId || (sameEp && step.ev.rev < curr.fsm.rev)) {
					assert.equal(effect.kind, "none", "Stale resync_ok must never emit apply_full");
				}
			}

			const nextNode: ModelNode = { fsm: nextFsm, inFlight: nextFlight };
			const sig = serialize(nextNode);
			if (!visited.has(sig)) {
				visited.set(sig, nextNode);
				queue.push(nextNode);
			}
		}

		// Liveness witness: every resyncing state immediately exits resyncing when its active request resolves
		if (curr.fsm.phase === "resyncing") {
			const okRes = transitionSseClient(curr.fsm, {
				type: "resync_ok",
				requestId: curr.fsm.requestId,
				rev: Math.max(0, curr.fsm.rev),
			});
			assert.equal(okRes.state.phase, "synced");
			const errRes = transitionSseClient(curr.fsm, {
				type: "resync_err",
				requestId: curr.fsm.requestId,
			});
			assert.notEqual(errRes.state.phase, "resyncing");
		}
	}

	assert.ok(visited.size >= 80, `Expected rich SseClientSync state space, got ${visited.size}`);
	assert.ok(transitionsChecked >= 1000, `Expected >= 1000 transitions, got ${transitionsChecked}`);
});

test("F-10: SseClientSync resets rev and state cleanly across server restart epochs without dropping rev=1", () => {
	let st = initialSseClientState();
	const boot1 = transitionSseClient(st, { type: "sse_full", epoch: "epoch-1", rev: 5 } as never);
	st = boot1.state;
	assert.equal(boot1.effect.kind, "apply_full");
	assert.equal(st.rev, 5);

	// Server restarts with new epoch and lower rev=1: MUST reset and apply instead of ignoring rev=1 < 5!
	const boot2Full = transitionSseClient(st, { type: "sse_full", epoch: "epoch-2", rev: 1 } as never);
	st = boot2Full.state;
	assert.equal(boot2Full.effect.kind, "apply_full", "New epoch full snapshot with lower rev MUST apply cleanly");
	assert.equal(st.rev, 1);

	// Patch arriving from a third epoch must trigger resync rather than silently merging across epochs
	const boot3Patch = transitionSseClient(st, { type: "sse_patch", epoch: "epoch-3", baseRev: 1, rev: 2 } as never);
	assert.equal(boot3Patch.effect.kind, "start_resync");
	if (boot3Patch.effect.kind === "start_resync") {
		const resync = transitionSseClient(boot3Patch.state, {
			type: "resync_ok",
			requestId: boot3Patch.effect.requestId,
			epoch: "epoch-3",
			rev: 2,
		} as never);
		assert.equal(resync.effect.kind, "apply_full");
		assert.equal(resync.state.rev, 2);
	}
});

// ============================================================================
// 3. Exhaustive BFS Model Check: specs/LayerLifecycle.tla (2 branches, MaxCommits=5)
// ============================================================================
test("BFS model check: LayerLifecycle (specs/LayerLifecycle.tla) satisfies NoDataLoss, AppendOnly & ProtectedBranches", () => {
	const BRANCHES = ["main", "exp"];
	const MAX_COMMITS = 5;

	const serialize = (s: LayerModelState): string => {
		const bs = BRANCHES.map((b) => `${b}:${b in s.branches ? (s.branches[b] ?? "u") : "-"}`).join(",");
		return `${bs}|${s.activeBranch}|${s.workingTree}|${s.nextCommitId}|${s.safetyCommits}`;
	};

	const init = initialLayerModelState();
	const visited = new Map<string, LayerModelState>([[serialize(init), init]]);
	const queue: LayerModelState[] = [init];
	let transitionsChecked = 0;

	while (queue.length > 0) {
		const curr = queue.shift()!;
		assert.equal(checkLayerModelInvariants(curr), true, `Invariant failed at ${serialize(curr)}`);

		const events: LayerModelEvent[] = [{ type: "edit_file" }, { type: "checkpoint" }];
		for (const b of BRANCHES) {
			events.push({ type: "create_branch", name: b, switchTo: true });
			events.push({ type: "create_branch", name: b, switchTo: false });
			events.push({ type: "switch_branch", name: b });
			events.push({ type: "delete_branch", name: b });
			events.push({ type: "merge", sourceBranch: b, hasConflict: false });
			events.push({ type: "merge", sourceBranch: b, hasConflict: true });
		}
		for (let t = 1; t < curr.nextCommitId; t++) {
			events.push({ type: "rewind", targetCommitId: t });
		}

		for (const ev of events) {
			const res = transitionLayerModel(curr, ev);
			if (res.state.nextCommitId > MAX_COMMITS + 1) continue;
			transitionsChecked++;

			assert.equal(checkLayerModelInvariants(res.state), true);

			// AppendOnlyHistory
			assert.ok(res.state.nextCommitId >= curr.nextCommitId);

			// ProtectedBranchesImmutable: main & active branch can NEVER be deleted
			if (ev.type === "delete_branch" && (ev.name === "main" || ev.name === curr.activeBranch)) {
				assert.equal(res.ok, false);
				assert.ok(ev.name in res.state.branches);
			}

			// NoDataLossOnSwitch: ANY activeBranch switch while dirty (switch_branch OR create_branch) ALWAYS creates a safety commit on previous branch
			if (res.ok && curr.workingTree === "dirty" && res.state.activeBranch !== curr.activeBranch) {
				assert.equal(res.safetySaved, true);
				assert.equal(res.state.safetyCommits, curr.safetyCommits + 1);
				assert.equal(res.state.branches[curr.activeBranch], curr.nextCommitId);
			}

			// NoDataLossOnRewind: dirty rewind ALWAYS creates a safety commit before rewinding
			if (ev.type === "rewind" && res.ok && curr.workingTree === "dirty") {
				assert.equal(res.safetySaved, true);
				assert.equal(res.state.safetyCommits, curr.safetyCommits + 1);
			}

			// NonDestructiveConflictMerge: conflict never advances activeBranch to source or switches branch
			if (ev.type === "merge" && ev.hasConflict) {
				assert.equal(res.ok, false);
				assert.equal(res.state.activeBranch, curr.activeBranch);
			}

			const sig = serialize(res.state);
			if (!visited.has(sig)) {
				visited.set(sig, res.state);
				queue.push(res.state);
			}
		}

		// Liveness witness: dirty working tree can always become clean via checkpoint
		if (curr.workingTree === "dirty") {
			const cp = transitionLayerModel(curr, { type: "checkpoint" });
			assert.equal(cp.ok, true);
			assert.equal(cp.state.workingTree, "clean");
		}
	}

	assert.ok(visited.size >= 100, `Expected rich LayerLifecycle state space, got ${visited.size}`);
	assert.ok(transitionsChecked >= 1000, `Expected >= 1000 transitions, got ${transitionsChecked}`);
});

// ============================================================================
// 4. Exhaustive Check: Updated specs/InputOwner.tla (Drawers + Search + Escape)
// ============================================================================
test("Exhaustive check: InputOwner drawer mutual exclusion & strict Escape single-layer priority", () => {
	const drawers: ActiveDrawer[] = ["none", "appearance", "layers"];
	const bools = [false, true];
	let statesChecked = 0;

	for (const activeDrawer of drawers) {
		for (const overlayOpen of bools) {
			for (const searchOpen of bools) {
				for (const pickerOpen of bools) {
					if (overlayOpen && pickerOpen) continue; // OverlaySuppressesPicker
					for (const turnRunning of bools) {
						statesChecked++;
						const flags = {
							drawerOpen: activeDrawer === "appearance",
							layersDrawerOpen: activeDrawer === "layers",
							activeDrawer,
							overlayOpen,
							searchOpen,
							pickerOpen,
							turnRunning,
						};
						const owner = activeUiOwner(flags);
						const esc = resolveEscapeAction(flags);

						// Drawer transitions always maintain mutual exclusion
						assert.equal(transitionDrawer(activeDrawer, "open-appearance"), "appearance");
						assert.equal(transitionDrawer(activeDrawer, "open-layers"), "layers");
						assert.equal(transitionDrawer(activeDrawer, "close"), "none");

						// Strict priority + Escape never aborts turn when any UI surface is open
						if (activeDrawer === "layers") {
							assert.equal(owner, "layers-drawer");
							assert.equal(esc, "close-layers-drawer");
						} else if (activeDrawer === "appearance") {
							assert.equal(owner, "drawer");
							assert.equal(esc, "close-drawer");
						} else if (overlayOpen) {
							assert.equal(owner, "overlay");
							assert.equal(esc, "cancel-overlay");
						} else if (searchOpen) {
							assert.equal(owner, "search");
							assert.equal(esc, "close-search");
						} else if (pickerOpen) {
							assert.equal(owner, "picker");
							assert.equal(esc, "dismiss-picker");
						} else if (turnRunning) {
							assert.equal(owner, "running");
							assert.equal(esc, "abort-turn");
						} else {
							assert.equal(owner, "idle");
							assert.equal(esc, "none");
						}
					}
				}
			}
		}
	}
	assert.equal(statesChecked, 36);
});

// ============================================================================
// 5. Property-Based Randomized Fuzzing (1,000 traces per FSM)
// ============================================================================
test("Property-based fuzzing: 1,000 random traces each for ChatSearch, SseClientSync, LayerLifecycle", () => {
	const rng = makeRng(0x5eed1234);

	// 5a. ChatSearch fuzz (1,000 x 25 steps)
	const keyPool = ["m1", "m2", "m3", "m4", "m5"];
	for (let t = 0; t < 1000; t++) {
		let st = initialChatSearchState(rng() > 0.5);
		for (let step = 0; step < 25; step++) {
			const subset = keyPool.filter(() => rng() > 0.45);
			const r = rng();
			let ev: ChatSearchEvent;
			if (r < 0.12) ev = { type: "open" };
			else if (r < 0.22) ev = { type: "close" };
			else if (r < 0.42) ev = { type: "set-query", query: rng() < 0.25 ? "  " : `q${step}`, matchKeys: subset };
			else if (r < 0.62) ev = { type: "sync-matches", matchKeys: subset };
			else if (r < 0.74) ev = { type: "step", dir: "next" };
			else if (r < 0.86) ev = { type: "step", dir: "prev" };
			else if (r < 0.94) ev = { type: "select-key", key: keyPool[Math.floor(rng() * keyPool.length)]! };
			else ev = { type: "toggle-filter" };

			st = transitionChatSearch(st, ev);
			assert.equal(checkChatSearchInvariants(st), true);
		}
	}

	// 5b. SseClientSync fuzz (1,000 x 30 steps)
	for (let t = 0; t < 1000; t++) {
		let st = initialSseClientState();
		const inFlight: number[] = [];
		for (let step = 0; step < 30; step++) {
			const prevRev = st.rev;
			const r = rng();
			let ev: SseClientEvent;
			if (r < 0.3) {
				ev = { type: "sse_full", rev: Math.floor(rng() * 12) };
			} else if (r < 0.65) {
				const baseRev = Math.floor(rng() * 10);
				ev = { type: "sse_patch", baseRev, rev: baseRev + 1 + Math.floor(rng() * 3) };
			} else if (inFlight.length > 0 && r < 0.88) {
				const idx = Math.floor(rng() * inFlight.length);
				const reqId = inFlight.splice(idx, 1)[0]!;
				ev = { type: "resync_ok", requestId: reqId, rev: Math.floor(rng() * 12) };
			} else if (inFlight.length > 0) {
				const idx = Math.floor(rng() * inFlight.length);
				const reqId = inFlight.splice(idx, 1)[0]!;
				ev = { type: "resync_err", requestId: reqId };
			} else {
				ev = { type: "sse_full", rev: Math.max(0, st.rev + 1) };
			}
			const { state: next, effect } = transitionSseClient(st, ev);
			if (effect.kind === "start_resync") inFlight.push(effect.requestId);
			assert.equal(checkSseClientInvariants(next), true);
			assert.ok(next.rev >= prevRev);
			st = next;
		}
	}

	// 5c. LayerLifecycle fuzz (1,000 x 25 steps)
	const names = ["main", "feat-a", "feat-b", "fix-c"];
	for (let t = 0; t < 1000; t++) {
		let st = initialLayerModelState();
		for (let step = 0; step < 25; step++) {
			const b = names[Math.floor(rng() * names.length)]!;
			const r = rng();
			let ev: LayerModelEvent;
			if (r < 0.2) ev = { type: "edit_file" };
			else if (r < 0.35) ev = { type: "checkpoint" };
			else if (r < 0.52) ev = { type: "create_branch", name: b, switchTo: rng() > 0.3 };
			else if (r < 0.68) ev = { type: "switch_branch", name: b };
			else if (r < 0.78) ev = { type: "delete_branch", name: b };
			else if (r < 0.88) ev = { type: "rewind", targetCommitId: 1 + Math.floor(rng() * Math.max(1, st.nextCommitId - 1)) };
			else ev = { type: "merge", sourceBranch: b, hasConflict: rng() > 0.6 };

			const res = transitionLayerModel(st, ev);
			assert.equal(checkLayerModelInvariants(res.state), true);
			st = res.state;
		}
	}
});

// ============================================================================
// 6. Implementation Parity Test: real LayerStore vs LayerLifecycle FSM
// ============================================================================
test("1:1 Parity: real LayerStore operations match LayerLifecycle FSM transitions", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-layer-parity-"));
	const home = join(root, "home");
	const dir = join(root, "project");
	mkdirSync(home, { recursive: true });
	mkdirSync(dir, { recursive: true });
	const cas = new Cas(join(root, "store.sqlite"));
	const store = new LayerStore({
		cas,
		guard: () => ({
			home,
			profile: home,
			allow: [],
			deny: [],
			shellTimeoutMs: 10_000,
			shellEnvAllow: [],
		}),
	});
	try {
		writeFileSync(join(dir, "app.txt"), "v1\n");
		let model = initialLayerModelState();

		const assertParity = async () => {
			const st = await store.status(dir);
			assert.equal(st.branch, model.activeBranch, "activeBranch mismatch");
			assert.deepEqual(
				st.branches.map((b) => b.name).sort(),
				Object.keys(model.branches).sort(),
				"branch set mismatch",
			);
			const expectedTree = st.headId === null ? "unborn" : st.dirtyCount > 0 ? "dirty" : "clean";
			assert.equal(expectedTree, model.workingTree, "workingTree mismatch");
		};

		await assertParity();

		// 1. Checkpoint initial state
		await store.checkpoint(dir, "init");
		model = transitionLayerModel(model, { type: "checkpoint" }).state;
		await assertParity();

		// 2. Branch to "exp" and edit file (dirty)
		await store.createBranch(dir, "exp", { switchTo: true });
		model = transitionLayerModel(model, { type: "create_branch", name: "exp", switchTo: true }).state;
		await assertParity();

		writeFileSync(join(dir, "app.txt"), "v2-exp-dirty\n");
		model = transitionLayerModel(model, { type: "edit_file" }).state;
		await assertParity();

		// 3. Switch back to "main" while dirty -> MUST auto-save safety checkpoint!
		const sw = await store.switchBranch(dir, "main");
		const mSw = transitionLayerModel(model, { type: "switch_branch", name: "main" });
		assert.equal(Boolean(sw.safetyCommitId), mSw.safetySaved);
		model = mSw.state;
		await assertParity();

		// 4. Protected branch deletion must fail identically
		await assert.rejects(() => store.deleteBranch(dir, "main"));
		assert.equal(transitionLayerModel(model, { type: "delete_branch", name: "main" }).ok, false);

		// 5. Merge "exp" into "main" cleanly
		await store.merge(dir, "exp");
		model = transitionLayerModel(model, { type: "merge", sourceBranch: "exp", hasConflict: false }).state;
		await assertParity();

		// 6. Delete merged branch "exp"
		await store.deleteBranch(dir, "exp");
		model = transitionLayerModel(model, { type: "delete_branch", name: "exp" }).state;
		await assertParity();

		// 7. Dirty createBranch({ switchTo: true }) MUST save safety checkpoint per NoDataLossOnSwitch
		writeFileSync(join(dir, "app.txt"), "v3-dirty-before-create\n");
		model = transitionLayerModel(model, { type: "edit_file" }).state;
		const cbDirty = await store.createBranch(dir, "exp2", { switchTo: true });
		const mCb = transitionLayerModel(model, { type: "create_branch", name: "exp2", switchTo: true });
		assert.equal(Boolean(cbDirty.safetyCommitId), mCb.safetySaved);
		model = mCb.state;
		await assertParity();
	} finally {
		cas.close();
		rmSync(root, { recursive: true, force: true });
	}
});

// ============================================================================
// 7. Exhaustive BFS Model Check: specs/CompactorQueue.tla (BoundedNodeFailures & Tombstones)
// ============================================================================
test("BFS model check: CompactorQueue (specs/CompactorQueue.tla) satisfies BoundedNodeFailures, TerminalNodesNeverRetry & BreakerConsistent", () => {
	const NODES = [0, 1];
	const MAX_CONCURRENT = 2;
	const BREAKER_STREAK = 2;
	const MAX_NODE_FAILURES = 2;

	type NodeStatus = "queued" | "running" | "failed" | "completed" | "tombstoned";
	interface ModelState {
		status: [NodeStatus, NodeStatus];
		failCount: [number, number];
		streak: number;
		gateTripped: boolean;
	}

	const serialize = (s: ModelState): string =>
		`${s.status.join(",")}|${s.failCount.join(",")}|${s.streak}|${s.gateTripped ? 1 : 0}`;

	const toQueueView = (s: ModelState): CompactorQueueView => {
		const q: CompactorQueueView = {
			leaves: [],
			merges: [],
			running: [],
			completed: [],
			failed: [],
			built: 0,
			streak: s.streak,
			lastError: null,
			failCounts: {},
			tombstoned: 0,
		};
		for (const i of NODES) {
			const key = `0:${i}`;
			const st = s.status[i]!;
			if (st === "queued" || st === "running" || st === "failed") q.leaves.push(i);
			if (st === "running") q.running.push(key);
			if (st === "failed") q.failed.push(key);
			if (st === "completed" || st === "tombstoned") q.completed.push(key);
			if (s.failCount[i]! > 0) q.failCounts![key] = s.failCount[i]!;
		}
		return q;
	};

	const init: ModelState = {
		status: ["queued", "queued"],
		failCount: [0, 0],
		streak: 0,
		gateTripped: false,
	};
	const visited = new Map<string, ModelState>([[serialize(init), init]]);
	const bfs: ModelState[] = [init];
	let transitionsChecked = 0;

	while (bfs.length > 0) {
		const curr = bfs.shift()!;
		const runningCount = curr.status.filter((st) => st === "running").length;
		const breaker = evaluateBreaker(curr.streak, curr.gateTripped ? "gate timeout" : undefined, BREAKER_STREAK);
		const cap = effectiveConcurrencyCap(MAX_CONCURRENT, breaker);

		// Safety invariants mirroring specs/CompactorQueue.tla
		assert.ok(runningCount <= MAX_CONCURRENT, `ConcurrencyBounded violated: running=${runningCount}`);
		for (const i of NODES) {
			assert.ok(curr.failCount[i]! >= 0 && curr.failCount[i]! <= MAX_NODE_FAILURES, "BoundedNodeFailures violated");
			if (curr.status[i] === "tombstoned") {
				assert.equal(curr.failCount[i], MAX_NODE_FAILURES, "Tombstoned node must have reached MaxNodeFailures");
			}
		}

		const nextStates: ModelState[] = [];

		// Action 1: Dispatch via real selectDispatchKeys
		const qDispatch = toQueueView(curr);
		const dispatchable = selectDispatchKeys(qDispatch, 8, Math.max(0, cap - runningCount), (l, idx) => `${l}:${idx}`);
		for (const key of dispatchable) {
			const idx = Number(key.split(":")[1]);
			assert.equal(curr.status[idx], "queued", "Only queued nodes may be dispatched");
			const next: ModelState = {
				status: [...curr.status] as [NodeStatus, NodeStatus],
				failCount: [...curr.failCount] as [number, number],
				streak: curr.streak,
				gateTripped: curr.gateTripped,
			};
			next.status[idx] = "running";
			nextStates.push(next);
		}

		// Action 2 & 3: SettleSuccess / SettleError via real applyNodeSettlement
		for (const i of NODES) {
			const key = `0:${i}`;
			// Success on running node
			if (curr.status[i] === "running") {
				const qOk = toQueueView(curr);
				const resOk = applyNodeSettlement(qOk, key, 0, i, {}, MAX_NODE_FAILURES);
				assert.deepEqual(resOk, { applied: true, status: "completed" });
				const nextOk: ModelState = {
					status: [...curr.status] as [NodeStatus, NodeStatus],
					failCount: [...curr.failCount] as [number, number],
					streak: qOk.streak,
					gateTripped: false,
				};
				nextOk.status[i] = "completed";
				nextStates.push(nextOk);

				// Error on running node (either failed or tombstoned!)
				const qErr = toQueueView(curr);
				const resErr = applyNodeSettlement(qErr, key, 0, i, { error: "boom" }, MAX_NODE_FAILURES);
				assert.equal(resErr.applied, true);
				const nextErr: ModelState = {
					status: [...curr.status] as [NodeStatus, NodeStatus],
					failCount: [...curr.failCount] as [number, number],
					streak: Math.min(BREAKER_STREAK, qErr.streak),
					gateTripped: resErr.status === "tombstoned" ? false : curr.gateTripped,
				};
				nextErr.failCount[i] = curr.failCount[i]! + 1;
				nextErr.status[i] = resErr.status === "tombstoned" ? "tombstoned" : "failed";
				nextStates.push(nextErr);
			} else {
				// Stale/late error on non-running node MUST be rejected by applyNodeSettlement
				const qStale = toQueueView(curr);
				const resStale = applyNodeSettlement(qStale, key, 0, i, { error: "late" }, MAX_NODE_FAILURES);
				assert.deepEqual(resStale, { applied: false, reason: "not_live" });
			}
		}

		// Action 4: NewMessageRetry (only failed nodes below MaxNodeFailures return to queued)
		if (curr.status.includes("failed")) {
			const nextRetry: ModelState = {
				status: curr.status.map((st, idx) => (st === "failed" && curr.failCount[idx]! < MAX_NODE_FAILURES ? "queued" : st)) as [NodeStatus, NodeStatus],
				failCount: [...curr.failCount] as [number, number],
				streak: curr.streak,
				gateTripped: curr.gateTripped,
			};
			nextStates.push(nextRetry);
		}

		// Action 5: GateTimeout
		if (!curr.gateTripped && curr.status.some((st) => st === "queued" || st === "running" || st === "failed")) {
			nextStates.push({
				status: [...curr.status] as [NodeStatus, NodeStatus],
				failCount: [...curr.failCount] as [number, number],
				streak: curr.streak,
				gateTripped: true,
			});
		}

		for (const nxt of nextStates) {
			transitionsChecked++;
			// Temporal property: TerminalNodesNeverRetry
			for (const i of NODES) {
				if (curr.status[i] === "completed") assert.equal(nxt.status[i], "completed");
				if (curr.status[i] === "tombstoned") assert.equal(nxt.status[i], "tombstoned");
			}
			const sig = serialize(nxt);
			if (!visited.has(sig)) {
				visited.set(sig, nxt);
				bfs.push(nxt);
			}
		}
	}

	assert.ok(visited.size >= 40, `Expected rich CompactorQueue state space, got ${visited.size}`);
	assert.ok(transitionsChecked >= 150, `Expected >= 150 CompactorQueue transitions, got ${transitionsChecked}`);
});

// ============================================================================
// 8. Exhaustive BFS Model Check: specs/AgentTree.tla (All 7 Properties)
// ============================================================================
test("BFS model check: AgentTree (specs/AgentTree.tla) satisfies all 6 safety invariants + EventualTermination", (t) => {
	const CHILD_IDS = ["c1", "c2"] as const;
	const BRANCHES = ["main", "main/sub", "ws1"] as const;
	const ROOT_KEY = "root_key";
	const budgets = { maxDepth: 1, maxFanOut: 2, maxSpawnsPerTurn: 2, maxStepsPerTurn: 2, maxTokensPerTurn: 2 };

	const serialize = (s: AgentTreeState): string => {
		const children = CHILD_IDS.map((id) => {
			const n = s.nodes[id];
			if (!n) return "-";
			return `${n.mode[0]}${n.prefixMode[0]}${n.sameModelAsRoot ? 1 : 0}:${n.status[0]}:${n.branchKey ?? "-"}:${n.stepsUsed}/${n.tokensUsed}`;
		}).join(",");
		const leases = BRANCHES.map((b) => `${b}=${s.writeLeases[b] ?? "-"}`).join(",");
		return `${s.rootStatus}|${s.rootWriteBranch ?? "-"}|${s.spawnsUsed},${s.stepsUsed},${s.tokensUsed}|${children}|${leases}`;
	};

	const init = initialAgentTreeState(budgets);
	const visited = new Map<string, AgentTreeState>([[serialize(init), init]]);
	const bfs: AgentTreeState[] = [init];
	let transitionsChecked = 0;
	let adversarialRejects = 0;

	while (bfs.length > 0) {
		const curr = bfs.shift()!;
		const inv = checkAgentTreeInvariants(curr);
		assert.equal(inv.ok, true, `Invariant violation at ${serialize(curr)}: ${inv.ok ? "" : inv.violation}`);

		// Verify adversarial illegal events are ALWAYS rejected without mutating state
		if (curr.rootStatus === "running") {
			const illegalEvents: AgentTreeEvent[] = [
				// Depth > 1 attempt
				{ type: "spawn_child", id: "c_nested", parentId: "c1", mode: "scout", prefixMode: "forked", sameModelAsRoot: true, prefixKey: ROOT_KEY },
				// Read-only scout requesting write lease
				{ type: "spawn_child", id: "c_bad_ro", parentId: "root", mode: "scout", prefixMode: "forked", sameModelAsRoot: true, prefixKey: ROOT_KEY, branchKey: "main" },
				// Verifier trying to share root's prefix key (PrefixModeCoherence)
				{ type: "spawn_child", id: "c_bad_ver", parentId: "root", mode: "verifier", prefixMode: "clean", sameModelAsRoot: false, prefixKey: ROOT_KEY },
				// Same-model scout dropping forked prefix
				{ type: "spawn_child", id: "c_bad_pm", parentId: "root", mode: "scout", prefixMode: "clean", sameModelAsRoot: true, prefixKey: "clean_key" },
				// Writer missing branchKey
				{ type: "spawn_child", id: "c_bad_wr", parentId: "root", mode: "writer", prefixMode: "isolated", sameModelAsRoot: false, prefixKey: "iso_key" },
				// Non-finite budget usage MUST be rejected without mutating counters
				{ type: "record_usage", id: "c1", steps: Number.NaN, tokens: 0 },
				{ type: "record_usage", id: "c1", steps: 0, tokens: Number.POSITIVE_INFINITY },
			];
			for (const bad of illegalEvents) {
				const r = transitionAgentTree(curr, bad);
				assert.equal(r.ok, false, `Expected illegal event to be rejected: ${JSON.stringify(bad)}`);
				assert.equal(serialize(r.state), serialize(curr), "Rejected event must never mutate state");
				adversarialRejects++;
			}
		}

		// Enumerate legal & boundary transitions matching specs/AgentTree.tla
		const events: AgentTreeEvent[] = [
			{ type: "start_root_turn", rootPrefixKey: ROOT_KEY },
			{ type: "abort_root", reason: "esc" },
			{ type: "root_error", error: "fault" },
			{ type: "end_root_turn" },
			{ type: "finish_root_abort" },
		];
		for (const b of BRANCHES) {
			events.push({ type: "acquire_root_write_lease", branchKey: b });
			events.push({ type: "release_root_write_lease", branchKey: b });
		}
		for (const id of CHILD_IDS) {
			events.push(
				{ type: "spawn_child", id, parentId: "root", mode: "scout", prefixMode: "forked", sameModelAsRoot: true, prefixKey: ROOT_KEY },
				{ type: "spawn_child", id, parentId: "root", mode: "verifier", prefixMode: "clean", sameModelAsRoot: false, prefixKey: "clean_key" },
				{ type: "spawn_child", id, parentId: "root", mode: "writer", prefixMode: "isolated", sameModelAsRoot: false, prefixKey: "iso_key", branchKey: "main" },
				{ type: "spawn_child", id, parentId: "root", mode: "writer", prefixMode: "isolated", sameModelAsRoot: false, prefixKey: "iso_key", branchKey: "main/sub" },
				{ type: "spawn_child", id, parentId: "root", mode: "writer", prefixMode: "isolated", sameModelAsRoot: false, prefixKey: "iso_key", branchKey: "ws1" },
				{ type: "record_usage", id, steps: 1, tokens: 1 },
				{ type: "settle_child", id, status: "completed" },
				{ type: "settle_child", id, status: "failed", error: "err" },
				{ type: "settle_child", id, status: "cancelled", error: "cancel" },
			);
		}

		for (const ev of events) {
			const res = transitionAgentTree(curr, ev);
			transitionsChecked++;
			const postInv = checkAgentTreeInvariants(res.state);
			assert.equal(postInv.ok, true, `Post-state invariant failed on ${JSON.stringify(ev)}: ${postInv.ok ? "" : postInv.violation}`);

			const sig = serialize(res.state);
			if (!visited.has(sig)) {
				visited.set(sig, res.state);
				bfs.push(res.state);
			}
		}

		// Liveness witness (EventualTermination): from every state with running children,
		// settling each running child (or aborting root) deterministically terminates all children & releases all leases.
		const running = activeChildren(curr);
		if (running.length > 0) {
			let s = curr;
			for (const c of running) {
				const settled = transitionAgentTree(s, { type: "settle_child", id: c.id, status: "completed" });
				assert.equal(settled.ok, true);
				s = settled.state;
			}
			assert.equal(activeChildren(s).length, 0, "EventualTermination witness failed on settle_child");

			const aborted = transitionAgentTree(curr, { type: "abort_root", reason: "liveness-check" });
			assert.equal(activeChildren(aborted.state).length, 0, "NoOrphanSubagents failed on abort_root");
			assert.equal(Object.keys(aborted.state.writeLeases).length, 0, "Leaked write leases on abort_root");
		}
	}

	t.diagnostic(`AgentTree BFS verified ${visited.size} distinct states, ${transitionsChecked} transitions, ${adversarialRejects} adversarial rejections (0 invariant violations)`);
	assert.ok(visited.size >= 500, `Expected rich AgentTree state space, got ${visited.size}`);
	assert.ok(transitionsChecked >= 10_000, `Expected >= 10,000 AgentTree transitions, got ${transitionsChecked}`);
});

// ============================================================================
// 9. Property-Based Randomized Fuzzing: 1,000 Traces for AgentTree FSM
// ============================================================================
test("Property-based fuzzing: 1,000 adversarial random traces for AgentTree (specs/AgentTree.tla)", (t) => {
	const rng = makeRng(0xA6E1773E);
	const childPool = ["c1", "c2", "c3", "c4", "c5", "c6"];
	const branches = ["main", "ws1", "ws2", ""];
	const modes: AgentMode[] = ["scout", "verifier", "writer"];
	const prefixModes: PrefixMode[] = ["forked", "clean", "isolated"];
	const prefixKeys = ["root_key", "clean_key", "iso_key", ""];
	let totalSteps = 0;

	for (let trace = 0; trace < 1000; trace++) {
		let st = initialAgentTreeState({
			maxDepth: 1,
			maxFanOut: 4,
			maxSpawnsPerTurn: 6,
			maxStepsPerTurn: 12,
			maxTokensPerTurn: 20,
		});
		for (let step = 0; step < 35; step++) {
			totalSteps++;
			const r = rng();
			const cid = childPool[Math.floor(rng() * childPool.length)]!;
			const branch = branches[Math.floor(rng() * branches.length)]!;
			let ev: AgentTreeEvent;
			if (r < 0.10) {
				ev = { type: "start_root_turn", rootPrefixKey: "root_key", rootWriteBranch: rng() < 0.3 ? "main" : null };
			} else if (r < 0.18) {
				ev = { type: "acquire_root_write_lease", branchKey: branch };
			} else if (r < 0.24) {
				ev = { type: "release_root_write_lease", branchKey: branch };
			} else if (r < 0.54) {
				const mode = modes[Math.floor(rng() * modes.length)]!;
				const sameModel = rng() > 0.4;
				// Mix valid and adversarial invalid spawn parameters
				const adversarial = rng() < 0.25;
				const pm = adversarial
					? prefixModes[Math.floor(rng() * prefixModes.length)]!
					: mode === "verifier"
						? "clean"
						: mode === "scout"
							? (sameModel ? "forked" : "isolated")
							: (sameModel && rng() > 0.5 ? "forked" : "isolated");
				const pk = adversarial
					? prefixKeys[Math.floor(rng() * prefixKeys.length)]!
					: pm === "forked"
						? "root_key"
						: pm === "clean"
							? "clean_key"
							: "iso_key";
				ev = {
					type: "spawn_child",
					id: cid,
					parentId: adversarial && rng() < 0.5 ? "c1" : "root",
					mode,
					prefixMode: pm,
					sameModelAsRoot: sameModel,
					prefixKey: pk,
					branchKey: mode === "writer" || (adversarial && rng() < 0.5) ? (branch || "main") : null,
				};
			} else if (r < 0.68) {
				ev = { type: "record_usage", id: cid, steps: 1 + Math.floor(rng() * 4), tokens: 1 + Math.floor(rng() * 6) };
			} else if (r < 0.84) {
				const status = rng() < 0.6 ? "completed" : rng() < 0.85 ? "failed" : "cancelled";
				ev = { type: "settle_child", id: cid, status };
			} else if (r < 0.90) {
				ev = { type: "abort_root", reason: "fuzz-abort" };
			} else if (r < 0.94) {
				ev = { type: "root_error", error: "fuzz-error" };
			} else if (r < 0.97) {
				ev = { type: "end_root_turn" };
			} else {
				ev = { type: "finish_root_abort" };
			}

			const res = transitionAgentTree(st, ev);
			const inv = checkAgentTreeInvariants(res.state);
			assert.equal(inv.ok, true, `Trace ${trace} step ${step} failed invariant on ${JSON.stringify(ev)}: ${inv.ok ? "" : inv.violation}`);
			st = res.state;
		}
	}
	t.diagnostic(`AgentTree fuzzing verified 1,000 traces (${totalSteps} adversarial steps, 0 invariant violations)`);
});
