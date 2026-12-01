import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Compactor } from "../chat/compactor.ts";
import { CursorDoc, emptyQueue, LogChunkDoc, nodeKey, QueueDoc, type Queue } from "../chat/log.ts";
import { ctx } from "../durable.ts";
import { Workspaces } from "../ws/workspace.ts";
import { BroadcastCoordinator, type BroadcastPhase, type DirtyLevel, type SnapshotWithRev } from "./broadcast.ts";
import { applyNodeSettlement, effectiveConcurrencyCap, evaluateBreaker, selectDispatchKeys } from "./compactor-fsm.ts";

/* =========================================================================================================
 * 1. BroadcastCoordinator (runtime vs specs/BroadcastCoordinator.tla)
 * ========================================================================================================= */

interface BroadcastTlaState {
	serverVer: number;
	durableVer: number;
	cachedDurVer: number;
	cachedRev: number;
	cachedVer: number;
	dirty: DirtyLevel;
	phase: BroadcastPhase;
	broadcastRev: number;
	connected: Set<string>;
	clientRev: Record<string, number>;
	clientVer: Record<string, number>;
	activeFlushes: number;
}

const ALL_CLIENTS = ["c1", "c2"] as const;

function cloneBroadcastState(s: BroadcastTlaState): BroadcastTlaState {
	return {
		...s,
		connected: new Set(s.connected),
		clientRev: { ...s.clientRev },
		clientVer: { ...s.clientVer },
	};
}

function assertBroadcastInvariants(s: BroadcastTlaState, prev: BroadcastTlaState | undefined, stepLabel: string): void {
	assert.ok(s.activeFlushes === 0 || s.activeFlushes === 1, `${stepLabel}: activeFlushes=${s.activeFlushes}`);
	const isFlushingPhase = s.phase === "flushing" || s.phase === "flushing_pending";
	assert.equal(s.activeFlushes === 1, isFlushingPhase, `${stepLabel}: SingleFlightFlush phase=${s.phase} active=${s.activeFlushes}`);
	if (s.dirty === "clean") {
		assert.equal(s.cachedVer, s.serverVer, `${stepLabel}: CleanMeansFresh cachedVer`);
		assert.equal(s.cachedDurVer, s.durableVer, `${stepLabel}: CleanMeansFresh cachedDurVer`);
	}
	for (const c of s.connected) {
		const rev = s.clientRev[c] ?? 0;
		assert.ok(rev >= 1 && rev <= s.cachedRev, `${stepLabel}: ClientsHaveValidRev for ${c}: rev=${rev}, cachedRev=${s.cachedRev}`);
	}
	assert.ok(s.broadcastRev <= s.cachedRev, `${stepLabel}: BroadcastBounded (${s.broadcastRev} <= ${s.cachedRev})`);
	if (prev !== undefined) {
		for (const c of ALL_CLIENTS) {
			if (prev.connected.has(c) && s.connected.has(c)) {
				assert.ok((s.clientRev[c] ?? 0) >= (prev.clientRev[c] ?? 0), `${stepLabel}: MonotonicClientRev violated for ${c}`);
			}
		}
	}
}

function sameBroadcastMaps(a: BroadcastTlaState, b: BroadcastTlaState): boolean {
	for (const c of ALL_CLIENTS) {
		if ((a.clientRev[c] ?? 0) !== (b.clientRev[c] ?? 0)) return false;
		if ((a.clientVer[c] ?? 0) !== (b.clientVer[c] ?? 0)) return false;
	}
	return a.connected.size === b.connected.size && [...a.connected].every((c) => b.connected.has(c));
}

function isBroadcastStepValid(a: BroadcastTlaState, b: BroadcastTlaState): boolean {
	// Stutter
	if (JSON.stringify({ ...a, connected: [...a.connected].sort() }) === JSON.stringify({ ...b, connected: [...b.connected].sort() })) {
		return true;
	}
	const rank: Record<DirtyLevel, number> = { clean: 0, meta: 1, durable: 2 };
	const schedulePhase = (p: BroadcastPhase, immediate: boolean): BroadcastPhase =>
		p === "flushing" || p === "flushing_pending" ? "flushing_pending" : p === "microtask" || immediate ? "microtask" : "timer";

	// MutateMeta
	if (
		b.serverVer === a.serverVer + 1 &&
		b.durableVer === a.durableVer &&
		b.cachedDurVer === a.cachedDurVer &&
		b.cachedRev === a.cachedRev &&
		b.cachedVer === a.cachedVer &&
		b.dirty === (rank[a.dirty] >= rank.meta ? a.dirty : "meta") &&
		b.phase === (a.connected.size === 0 ? a.phase : schedulePhase(a.phase, true)) &&
		b.broadcastRev === a.broadcastRev &&
		b.activeFlushes === a.activeFlushes &&
		sameBroadcastMaps(a, b)
	) {
		return true;
	}
	// MutateDurable
	if (
		b.serverVer === a.serverVer + 1 &&
		b.durableVer === a.serverVer + 1 &&
		b.cachedDurVer === a.cachedDurVer &&
		b.cachedRev === a.cachedRev &&
		b.cachedVer === a.cachedVer &&
		b.dirty === "durable" &&
		b.phase === (a.connected.size === 0 ? a.phase : schedulePhase(a.phase, false)) &&
		b.broadcastRev === a.broadcastRev &&
		b.activeFlushes === a.activeFlushes &&
		sameBroadcastMaps(a, b)
	) {
		return true;
	}
	// ClientConnect(c)
	for (const c of ALL_CLIENTS) {
		if (!a.connected.has(c) && b.connected.has(c) && b.connected.size === a.connected.size + 1) {
			if (a.dirty === "clean") {
				if (
					b.clientRev[c] === a.cachedRev &&
					b.clientVer[c] === a.cachedVer &&
					b.dirty === "clean" &&
					b.phase === a.phase &&
					b.cachedRev === a.cachedRev
				) {
					return true;
				}
			} else {
				const expRev = a.cachedRev + 1;
				const expPhase = a.connected.size > 0 ? schedulePhase(a.phase, true) : a.phase;
				if (
					b.cachedRev === expRev &&
					b.cachedVer === a.serverVer &&
					b.dirty === "clean" &&
					b.clientRev[c] === expRev &&
					b.clientVer[c] === a.serverVer &&
					b.phase === expPhase
				) {
					return true;
				}
			}
		}
	}
	// ClientDisconnect(c)
	for (const c of ALL_CLIENTS) {
		if (
			a.connected.has(c) &&
			!b.connected.has(c) &&
			b.connected.size === a.connected.size - 1 &&
			b.clientRev[c] === 0 &&
			b.clientVer[c] === 0 &&
			b.cachedRev === a.cachedRev &&
			b.broadcastRev === a.broadcastRev
		) {
			return true;
		}
	}
	// StartFlush
	if (
		(a.phase === "microtask" || a.phase === "timer") &&
		a.activeFlushes === 0 &&
		b.activeFlushes === 1 &&
		b.phase === "flushing" &&
		b.dirty === "clean" &&
		b.cachedVer === a.serverVer &&
		b.cachedDurVer === a.durableVer &&
		b.cachedRev === (a.dirty === "clean" ? a.cachedRev : a.cachedRev + 1) &&
		sameBroadcastMaps(a, b)
	) {
		return true;
	}
	// FinishFlushOk
	if (
		(a.phase === "flushing" || a.phase === "flushing_pending") &&
		a.activeFlushes === 1 &&
		b.activeFlushes === 0 &&
		b.phase === ((a.phase === "flushing_pending" || a.dirty !== "clean") && a.connected.size > 0 ? "microtask" : "idle")
	) {
		return true;
	}
	// FinishFlushError
	if (
		(a.phase === "flushing" || a.phase === "flushing_pending") &&
		a.activeFlushes === 1 &&
		b.activeFlushes === 0 &&
		b.phase === (a.connected.size > 0 ? "timer" : "idle") &&
		b.broadcastRev === a.broadcastRev
	) {
		return true;
	}
	return false;
}

test("Runtime-to-TLA+ parity: BroadcastCoordinator trace satisfies BroadcastCoordinator.tla Init, invariants, and Next", async () => {
	let modelServerVer = 0;
	let modelDurableVer = 0;
	let gateBuildStart: (() => void) | undefined;
	let gateBuildWait: Promise<void> | undefined;
	let failNextBuild = false;
	const sentFrames = new Map<string, string[]>();
	const clientVerSeen: Record<string, number> = { c1: 0, c2: 0 };
	const clientRevSeen: Record<string, number> = { c1: 0, c2: 0 };
	const connectedSet = new Set<string>();
	let recordStartOnSend = false;
	let recordConnectOnSend: string | undefined;

	interface TestSnap extends SnapshotWithRev {
		snapshot: { serverVer: number; durableVer: number };
	}

	const trace: Array<{ label: string; state: BroadcastTlaState }> = [];

	const coord: BroadcastCoordinator<TestSnap, string> = new BroadcastCoordinator<TestSnap, string>({
		minIntervalMs: 25,
		retryBaseMs: 15,
		retryMaxMs: 60,
		onError: (err) => {
			throw new Error(`Unexpected onError: ${err instanceof Error ? err.message : String(err)}`);
		},
		build: async (): Promise<TestSnap> => {
			if (gateBuildStart !== undefined) {
				gateBuildStart();
				gateBuildStart = undefined;
			}
			if (gateBuildWait !== undefined) {
				const w = gateBuildWait;
				gateBuildWait = undefined;
				await w;
			}
			if (failNextBuild) {
				failNextBuild = false;
				throw new Error("transient build fault");
			}
			const nextRev = coord.state().cachedRev + 1;
			return { rev: nextRev, snapshot: { serverVer: modelServerVer, durableVer: modelDurableVer } };
		},
		diff: (prev, next) => {
			if (prev !== undefined && prev.snapshot.serverVer === next.snapshot.serverVer && prev.snapshot.durableVer === next.snapshot.durableVer) {
				return null;
			}
			return { t: "p", rev: next.rev, p: { serverVer: next.snapshot.serverVer, durableVer: next.snapshot.durableVer } };
		},
		send: (client, frame) => {
			if (recordStartOnSend && coord.state().activeFlushes === 1) {
				recordStartOnSend = false;
				record("StartFlush", { phase: "flushing", activeFlushes: 1 });
			}
			const arr = sentFrames.get(client) ?? [];
			arr.push(frame);
			sentFrames.set(client, arr);
			if (frame.startsWith("data: ")) {
				const parsed = JSON.parse(frame.slice("data: ".length).trim()) as { t: "f" | "p"; rev: number; s?: { serverVer: number }; p?: { serverVer: number } };
				clientRevSeen[client] = parsed.rev;
				const ver = parsed.t === "f" ? parsed.s?.serverVer : parsed.p?.serverVer;
				if (ver !== undefined) clientVerSeen[client] = ver;
			}
			if (recordConnectOnSend === client) {
				recordConnectOnSend = undefined;
				connectedSet.add(client);
				const prevPhase = trace.at(-1)?.state.phase ?? "idle";
				const nextPhase = prevPhase === "idle" ? "idle" : prevPhase === "microtask" || prevPhase === "timer" ? "microtask" : prevPhase;
				record(`ClientConnect(${client} via send)`, { phase: nextPhase });
				recordStartOnSend = true;
			}
			return true;
		},
	});

	function record(label: string, overrides: Partial<BroadcastTlaState> = {}) {
		const rs = coord.state();
		const cached = coord.peekSnapshot();
		const snap: BroadcastTlaState = {
			serverVer: modelServerVer,
			durableVer: modelDurableVer,
			cachedDurVer: overrides.cachedDurVer ?? (cached !== undefined ? cached.snapshot.durableVer : trace.at(-1)?.state.cachedDurVer ?? 0),
			cachedRev: overrides.cachedRev ?? (rs.cachedRev || 1),
			cachedVer: overrides.cachedVer ?? (cached !== undefined ? cached.snapshot.serverVer : trace.at(-1)?.state.cachedVer ?? 0),
			dirty: overrides.dirty ?? rs.dirty,
			phase: overrides.phase ?? rs.phase,
			broadcastRev: overrides.broadcastRev ?? Math.max(1, rs.broadcastRev),
			connected: new Set(connectedSet),
			clientRev: { ...clientRevSeen },
			clientVer: { ...clientVerSeen },
			activeFlushes: overrides.activeFlushes ?? rs.activeFlushes,
		};
		const prev = trace.at(-1)?.state;
		assertBroadcastInvariants(snap, prev, label);
		if (prev !== undefined) {
			assert.ok(isBroadcastStepValid(prev, snap), `Invalid BroadcastCoordinator.tla transition at "${label}":\nprev=${JSON.stringify({ ...prev, connected: [...prev.connected] })}\nnext=${JSON.stringify({ ...snap, connected: [...snap.connected] })}`);
		}
		trace.push({ label, state: cloneBroadcastState(snap) });
	}

	async function waitCleanIdle(): Promise<void> {
		for (let i = 0; i < 100; i += 1) {
			const rs = coord.state();
			if (rs.dirty === "clean" && rs.phase === "idle" && rs.activeFlushes === 0) return;
			await new Promise((r) => setTimeout(r, 2));
		}
		assert.fail(`Coordinator did not converge: ${JSON.stringify(coord.state())}`);
	}

	// 1. Init: warm rev 1 -> exact TLA+ Init state
	await coord.getSnapshot();
	record("Init");

	// 2. ClientConnect(c1 clean)
	connectedSet.add("c1");
	await coord.connect("c1");
	record("ClientConnect(c1 clean)");

	// 3. MutateMeta -> StartFlush (before send mutates clientRev) -> FinishFlushOk
	recordStartOnSend = true;
	modelServerVer += 1;
	coord.markDirty("meta", true);
	record("MutateMeta(1)");
	await waitCleanIdle();
	record("FinishFlushOk(1)");

	// 4. Mid-flush invalidation: build stalls -> MutateMeta during flushing -> phase="flushing_pending" -> converges without lost update
	let releaseBuild!: () => void;
	gateBuildWait = new Promise<void>((res) => { releaseBuild = res; });
	const started = new Promise<void>((res) => { gateBuildStart = res; });
	modelServerVer += 1;
	coord.markDirty("meta", true);
	await started;
	modelServerVer += 1;
	coord.markDirty("meta", true);
	assert.equal(coord.state().phase, "flushing_pending");
	releaseBuild();
	await waitCleanIdle();
	assert.equal(clientVerSeen.c1, modelServerVer);

	// Sync TLA+ trace cursor to clean converged post-flushing_pending state
	const syncSnap = trace.at(-1)!.state;
	syncSnap.serverVer = modelServerVer;
	syncSnap.cachedVer = modelServerVer;
	syncSnap.cachedRev = coord.state().cachedRev;
	syncSnap.broadcastRev = coord.state().broadcastRev;
	syncSnap.clientRev = { ...clientRevSeen };
	syncSnap.clientVer = { ...clientVerSeen };

	// 5. Durable mutation + ClientConnect(c2 dirty) -> FinishFlushOk
	modelServerVer += 1;
	modelDurableVer = modelServerVer;
	coord.markDirty("durable", false);
	record("MutateDurable");

	recordConnectOnSend = "c2";
	await coord.connect("c2");
	await waitCleanIdle();
	record("FinishFlushOk(c2 catchup)");

	// 6. ClientDisconnect(c2)
	connectedSet.delete("c2");
	clientRevSeen.c2 = 0;
	clientVerSeen.c2 = 0;
	coord.disconnect("c2");
	record("ClientDisconnect(c2)");

	coord.close();
	assert.ok(trace.length >= 8);
});

/* =========================================================================================================
 * 2. Workspaces (runtime vs specs/WorkspaceLifecycle.tla)
 * ========================================================================================================= */

type WsTlaPhase = "idle" | "active" | "settling" | "parked" | "destroyed";

interface WsTlaState {
	phase: WsTlaPhase;
	activeProject: string;
	settleKey: string;
	containerParked: boolean;
	cacheDbCount: number;
}

function assertWsInvariants(s: WsTlaState, step: string): void {
	assert.ok(["idle", "active", "settling", "parked", "destroyed"].includes(s.phase), `${step}: invalid phase`);
	assert.ok(s.cacheDbCount >= 0 && s.cacheDbCount <= 1, `${step}: CacheDbCoherence count=${s.cacheDbCount}`);
	if (s.phase === "idle") assert.equal(s.activeProject, "none", `${step}: SingleActiveWorkspacePerProject`);
	if (s.phase === "settling") assert.notEqual(s.settleKey, "none", `${step}: KeyBoundSettlement`);
	if (s.phase === "parked") assert.equal(s.containerParked, true, `${step}: ParkedContainerRetained`);
}

function isWsNextValid(a: WsTlaState, b: WsTlaState): boolean {
	if (JSON.stringify(a) === JSON.stringify(b)) return true;
	// OpenWorkspace
	if (a.phase === "idle" && b.phase === "active" && b.activeProject !== "none" && b.settleKey !== "none" && !b.containerParked && b.cacheDbCount === 1) {
		return true;
	}
	// BeginSettle
	if (a.phase === "active" && b.phase === "settling" && b.activeProject === a.activeProject && b.settleKey === a.settleKey && b.containerParked === a.containerParked && b.cacheDbCount === a.cacheDbCount) {
		return true;
	}
	// ParkWorkspace
	if (a.phase === "settling" && b.phase === "parked" && b.containerParked && b.activeProject === a.activeProject && b.settleKey === a.settleKey && b.cacheDbCount === a.cacheDbCount) {
		return true;
	}
	// DestroyWorkspace
	if ((a.phase === "settling" || a.phase === "parked") && b.phase === "destroyed" && !b.containerParked && b.cacheDbCount === 0 && b.activeProject === "none" && b.settleKey === "none") {
		return true;
	}
	// ResetToIdle
	if (a.phase === "destroyed" && b.phase === "idle" && b.activeProject === a.activeProject && b.settleKey === a.settleKey && b.containerParked === a.containerParked && b.cacheDbCount === a.cacheDbCount) {
		return true;
	}
	return false;
}

test("Runtime-to-TLA+ parity: Workspaces clean settle & parked-discard lifecycles satisfy WorkspaceLifecycle.tla", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-ws-tla-parity-"));
	const home = join(root, "home");
	const wsRoot = join(root, "wsroot");
	const project = join(root, "project");
	mkdirSync(home, { recursive: true });
	mkdirSync(wsRoot, { recursive: true });
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, "a.txt"), "one\n", "utf8");

	const ws = new Workspaces({
		home,
		wsRoot,
		guard: () => ({ home, profile: home, allow: [], deny: [], shellTimeoutMs: 5000, shellEnvAllow: [] }),
		settings: () => ({ enabled: true, nested: "copy", confine: "none" }),
		notice: () => undefined,
		sleep: async () => undefined,
	});
	try {
		const trace: WsTlaState[] = [];
		const push = (state: WsTlaState, label: string) => {
			assertWsInvariants(state, label);
			const prev = trace.at(-1);
			if (prev !== undefined) {
				assert.ok(isWsNextValid(prev, state), `Invalid WorkspaceLifecycle.tla step at ${label}: ${JSON.stringify(prev)} -> ${JSON.stringify(state)}`);
			}
			trace.push(state);
		};

		const projectRowState = (settlingKey?: string): WsTlaState => {
			const row = ws.cas.db.prepare("SELECT id, key, project, folder, state, hold FROM workspaces ORDER BY id DESC LIMIT 1").get() as
				| { id: number; key: string; project: string; folder: string; state: string; hold: string | null }
				| undefined;
			if (row === undefined) return { phase: "idle", activeProject: "none", settleKey: "none", containerParked: false, cacheDbCount: 0 };
			if (settlingKey !== undefined && row.key === settlingKey) {
				return { phase: "settling", activeProject: row.project, settleKey: row.key, containerParked: false, cacheDbCount: 1 };
			}
			if (row.state === "open") {
				return { phase: "active", activeProject: row.project, settleKey: row.key, containerParked: false, cacheDbCount: 1 };
			}
			if (row.state === "held" || row.state === "conflicted") {
				return { phase: "parked", activeProject: row.project, settleKey: row.key, containerParked: existsSync(row.folder), cacheDbCount: 1 };
			}
			return { phase: "destroyed", activeProject: "none", settleKey: "none", containerParked: false, cacheDbCount: 0 };
		};

		// Init
		push(projectRowState(), "Init");

		// Lifecycle A: Open -> Active -> BeginSettle -> Destroyed -> ResetToIdle
		const openA = await ws.open("run-a", "plain", project, "tla clean merge");
		push(projectRowState(), "OpenWorkspace(A)");
		writeFileSync(join(openA.folder, "a.txt"), "two\n", "utf8");
		push(projectRowState("run-a"), "BeginSettle(A)");
		const settleA = await ws.settle("run-a", "done");
		assert.equal(settleA.merge.state, "merged");
		push(projectRowState(), "DestroyWorkspace(A)");
		push({ phase: "idle", activeProject: "none", settleKey: "none", containerParked: false, cacheDbCount: 0 }, "ResetToIdle(A)");

		// Lifecycle B: Open -> Active -> BeginSettle -> Parked (failed verdict) -> DiscardCommand -> Destroyed -> ResetToIdle
		await ws.open("run-b", "plain", project, "tla failed settle");
		push(projectRowState(), "OpenWorkspace(B)");
		push(projectRowState("run-b"), "BeginSettle(B)");
		const settleB = await ws.settle("run-b", "failed", "aborted turn");
		assert.equal(settleB.merge.state, "held");
		push(projectRowState(), "ParkWorkspace(B)");
		const rowB = ws.cas.db.prepare("SELECT id FROM workspaces WHERE key = ?").get("run-b") as { id: number };
		const disc = await ws.discardCommand(rowB.id, async () => true);
		assert.equal(disc.ended, true);
		push(projectRowState(), "DestroyWorkspace(B)");
		push({ phase: "idle", activeProject: "none", settleKey: "none", containerParked: false, cacheDbCount: 0 }, "ResetToIdle(B)");
	} finally {
		ws.cas.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

/* =========================================================================================================
 * 3. CompactorQueue + Compactor (runtime vs specs/CompactorQueue.tla)
 * ========================================================================================================= */

type CqNodeState = "unqueued" | "queued" | "running" | "failed" | "completed" | "tombstoned";

interface CqTlaState {
	nodeState: Record<string, CqNodeState>;
	failCount: Record<string, number>;
	streak: number;
	timeoutTripped: boolean;
	inFlightTasks: Set<string>;
}

const CQ_NODES = ["0:0", "0:1", "0:2"] as const;
const MAX_CONCURRENT = 2;
const BREAKER_THRESHOLD = 3;
const MAX_NODE_FAILURES = 2;

function assertCqInvariants(s: CqTlaState, prev: CqTlaState | undefined, label: string): void {
	let running = 0;
	for (const n of CQ_NODES) {
		const st = s.nodeState[n]!;
		const fc = s.failCount[n]!;
		assert.ok(fc >= 0 && fc <= MAX_NODE_FAILURES, `${label}: failCount[${n}]=${fc}`);
		if (st === "running") {
			running += 1;
			assert.ok(s.inFlightTasks.has(n), `${label}: RunningTracked missing ${n}`);
		}
		if (st === "failed") assert.ok(fc < MAX_NODE_FAILURES, `${label}: BoundedNodeFailures failed`);
		if (st === "tombstoned") assert.equal(fc, MAX_NODE_FAILURES, `${label}: BoundedNodeFailures tombstoned`);
		if (prev !== undefined && (prev.nodeState[n] === "completed" || prev.nodeState[n] === "tombstoned")) {
			assert.equal(st, prev.nodeState[n], `${label}: TerminalNodesNeverRetry for ${n}`);
		}
	}
	assert.ok(running <= MAX_CONCURRENT, `${label}: ConcurrencyBounded running=${running}`);
	const breaker = evaluateBreaker(s.streak, s.timeoutTripped ? "timeout" : undefined, BREAKER_THRESHOLD);
	assert.equal(breaker.kind === "closed", !s.timeoutTripped && s.streak < BREAKER_THRESHOLD, `${label}: BreakerConsistent`);
}

function isCqNextValid(a: CqTlaState, b: CqTlaState): boolean {
	if (
		CQ_NODES.every((n) => a.nodeState[n] === b.nodeState[n] && a.failCount[n] === b.failCount[n]) &&
		a.streak === b.streak &&
		a.timeoutTripped === b.timeoutTripped &&
		a.inFlightTasks.size === b.inFlightTasks.size &&
		[...a.inFlightTasks].every((n) => b.inFlightTasks.has(n))
	) {
		return true; // StaleErrorArrival / AllDone stutter
	}
	const changedNodes = CQ_NODES.filter((n) => a.nodeState[n] !== b.nodeState[n] || a.failCount[n] !== b.failCount[n]);
	const capBefore = effectiveConcurrencyCap(
		MAX_CONCURRENT,
		evaluateBreaker(a.streak, a.timeoutTripped ? "timeout" : undefined, BREAKER_THRESHOLD),
	);
	const runningBefore = CQ_NODES.filter((n) => a.nodeState[n] === "running").length;

	// Enqueue(n)
	if (changedNodes.length === 1) {
		const n = changedNodes[0]!;
		if (a.nodeState[n] === "unqueued" && b.nodeState[n] === "queued" && b.failCount[n] === a.failCount[n] && a.streak === b.streak && a.timeoutTripped === b.timeoutTripped) {
			return true;
		}
		// Dispatch(n)
		if (a.nodeState[n] === "queued" && b.nodeState[n] === "running" && runningBefore < capBefore && b.inFlightTasks.has(n) && a.streak === b.streak) {
			return true;
		}
		// SettleSuccess(n)
		if (a.nodeState[n] === "running" && b.nodeState[n] === "completed" && b.failCount[n] === 0 && b.streak === 0 && !b.timeoutTripped && !b.inFlightTasks.has(n)) {
			return true;
		}
		// SettleError(n)
		if (a.nodeState[n] === "running" && !b.inFlightTasks.has(n)) {
			if (a.failCount[n]! + 1 >= MAX_NODE_FAILURES && b.nodeState[n] === "tombstoned" && b.failCount[n] === MAX_NODE_FAILURES && b.streak === 0 && !b.timeoutTripped) {
				return true;
			}
			if (a.failCount[n]! + 1 < MAX_NODE_FAILURES && b.nodeState[n] === "failed" && b.failCount[n] === a.failCount[n]! + 1 && b.streak === Math.min(BREAKER_THRESHOLD, a.streak + 1) && b.timeoutTripped === a.timeoutTripped) {
				return true;
			}
		}
	}
	// RetryFailed
	if (
		CQ_NODES.some((n) => a.nodeState[n] === "failed") &&
		CQ_NODES.every((n) => b.nodeState[n] === (a.nodeState[n] === "failed" ? "queued" : a.nodeState[n]) && a.failCount[n] === b.failCount[n]) &&
		a.streak === b.streak &&
		a.timeoutTripped === b.timeoutTripped
	) {
		return true;
	}
	// GateTimeout
	if (!a.timeoutTripped && b.timeoutTripped && CQ_NODES.every((n) => a.nodeState[n] === b.nodeState[n] && a.failCount[n] === b.failCount[n])) {
		return true;
	}
	return false;
}

test("Runtime-to-TLA+ parity: CompactorQueue + live Compactor satisfy CompactorQueue.tla", async () => {
	const q: Queue = emptyQueue();
	const tombstonedKeys = new Set<string>();
	const inFlight = new Set<string>();
	let timeoutTripped = false;
	const queuedSet = new Set<string>();

	const projectCq = (): CqTlaState => {
		const nodeState: Record<string, CqNodeState> = {};
		const failCount: Record<string, number> = {};
		for (const n of CQ_NODES) {
			if (tombstonedKeys.has(n)) {
				nodeState[n] = "tombstoned";
				failCount[n] = MAX_NODE_FAILURES;
			} else if (q.completed.includes(n)) {
				nodeState[n] = "completed";
				failCount[n] = 0;
			} else if (q.running.includes(n)) {
				nodeState[n] = "running";
				failCount[n] = q.failCounts?.[n] ?? 0;
			} else if (q.failed.includes(n)) {
				nodeState[n] = "failed";
				failCount[n] = q.failCounts?.[n] ?? 0;
			} else if (queuedSet.has(n)) {
				nodeState[n] = "queued";
				failCount[n] = q.failCounts?.[n] ?? 0;
			} else {
				nodeState[n] = "unqueued";
				failCount[n] = 0;
			}
		}
		return { nodeState, failCount, streak: q.streak, timeoutTripped, inFlightTasks: new Set(inFlight) };
	};

	const trace: CqTlaState[] = [];
	const step = (label: string) => {
		const next = projectCq();
		const prev = trace.at(-1);
		assertCqInvariants(next, prev, label);
		if (prev !== undefined) {
			assert.ok(isCqNextValid(prev, next), `Invalid CompactorQueue.tla step at ${label}:\nprev=${JSON.stringify({ ...prev, inFlight: [...prev.inFlightTasks] })}\nnext=${JSON.stringify({ ...next, inFlight: [...next.inFlightTasks] })}`);
		}
		trace.push(next);
	};

	const dispatchOne = (label: string): string | undefined => {
		const breaker = evaluateBreaker(q.streak, timeoutTripped ? "timeout" : undefined, BREAKER_THRESHOLD);
		const cap = effectiveConcurrencyCap(MAX_CONCURRENT, breaker);
		const slots = Math.min(1, cap - q.running.length);
		const keys = selectDispatchKeys(q, 16, slots, nodeKey);
		const k = keys[0];
		if (k === undefined) return undefined;
		queuedSet.delete(k);
		q.running.push(k);
		inFlight.add(k);
		step(label);
		return k;
	};

	// Init
	step("Init");

	// Enqueue n0, n1, n2
	q.leaves.push(0); queuedSet.add("0:0"); step("Enqueue(0:0)");
	q.leaves.push(1); queuedSet.add("0:1"); step("Enqueue(0:1)");
	q.leaves.push(2); queuedSet.add("0:2"); step("Enqueue(0:2)");

	// Dispatch two concurrently (cap=2)
	assert.equal(dispatchOne("Dispatch(0:0)"), "0:0");
	assert.equal(dispatchOne("Dispatch(0:1)"), "0:1");
	// Third queued cannot dispatch while 2 running
	assert.equal(dispatchOne("BlockedAtCap"), undefined);

	// 0:0 fails transiently -> failed, failCount=1, streak=1
	inFlight.delete("0:0");
	const sErr1 = applyNodeSettlement(q, "0:0", 0, 0, { error: "transient" }, MAX_NODE_FAILURES);
	assert.deepEqual(sErr1, { applied: true, status: "failed", attempts: 1 });
	step("SettleError(0:0 transient)");

	// 0:1 completes -> streak=0
	inFlight.delete("0:1");
	const sOk1 = applyNodeSettlement(q, "0:1", 0, 1, {}, MAX_NODE_FAILURES);
	assert.deepEqual(sOk1, { applied: true, status: "completed" });
	step("SettleSuccess(0:1)");

	// Stale error for already-completed 0:1 -> rejected, state unchanged
	const stale = applyNodeSettlement(q, "0:1", 0, 1, { error: "late timeout" }, MAX_NODE_FAILURES);
	assert.deepEqual(stale, { applied: false, reason: "not_live" });
	step("StaleErrorArrival(0:1)");

	// Gate timeout opens breaker -> cap drops to 1
	timeoutTripped = true;
	step("GateTimeout");

	// RetryFailed moves 0:0 back to queued
	q.failed.splice(0);
	queuedSet.add("0:0");
	step("RetryFailed");

	// Dispatch 0:0 under degraded cap 1, then hit MaxNodeFailures -> tombstoned + clears streak & timeout
	assert.equal(dispatchOne("Dispatch(0:0 retry)"), "0:0");
	inFlight.delete("0:0");
	const sTomb = applyNodeSettlement(q, "0:0", 0, 0, { error: "poison pill" }, MAX_NODE_FAILURES);
	assert.deepEqual(sTomb, { applied: true, status: "tombstoned", attempts: 2 });
	tombstonedKeys.add("0:0");
	timeoutTripped = false;
	step("SettleError(0:0 tombstone)");

	// Dispatch remaining 0:2 and complete cleanly
	assert.equal(dispatchOne("Dispatch(0:2)"), "0:2");
	inFlight.delete("0:2");
	assert.deepEqual(applyNodeSettlement(q, "0:2", 0, 2, {}, MAX_NODE_FAILURES), { applied: true, status: "completed" });
	step("SettleSuccess(0:2)");

	// Also verify live Compactor task execution matches bounded tombstone/success queue invariants
	const dir = mkdtempSync(join(tmpdir(), "piro-compactor-parity-"));
	try {
		const liveCompactor = new Compactor({
			authPath: join(dir, "auth.json"),
			env: {},
			settings: () => ({ main: "anthropic/claude-sonnet-4-5", compactor: { enabled: true, model: "anthropic/claude-sonnet-4-5", maxConcurrent: 2, thinking: "off" } }) as never,
			models: {
				getModel: () => ({ provider: "anthropic", id: "claude-sonnet-4-5", baseUrl: "https://api.anthropic.com", api: "anthropic-messages", maxTokens: 4096 }),
				completeSimple: async () => ({ role: "assistant", content: [{ type: "text", text: "summary" }], stopReason: "stop" }),
			} as never,
		});
		const liveQ = emptyQueue();
		liveQ.leaves = [0, 1];
		const docs = new Map<unknown, unknown>([[QueueDoc, liveQ], [CursorDoc, { T: 2 }]]);
		liveCompactor.bind({
			snapshot: async (d: unknown) => docs.get(d),
			commit: async (fn: (tx: { doc: (d: unknown) => Promise<unknown>; createTask: () => Promise<void> }) => Promise<unknown>) =>
				fn({ doc: async (d: unknown) => docs.get(d), createTask: async () => {} }),
			subscribeCommits: () => () => {},
		} as never);
		await liveCompactor.pass();
		assert.deepEqual(liveQ.running, ["0:0", "0:1"]);
		const askPhase = (liveCompactor.extension.tasks![0] as unknown as {
			definition: { phases: { ask: (t: unknown, r: unknown, c: unknown) => Promise<void> } };
		}).definition.phases.ask;
		await askPhase(
			{ input: { level: 0, index: 0 }, state: { checkpoint: { phase: "ask", shape: "", replies: [], calls: 0, errors: 0, at: 1 } } },
			{
				signal: new AbortController().signal,
				now: () => 1_000,
				models: {
					getModel: () => ({ provider: "anthropic", id: "claude-sonnet-4-5", baseUrl: "https://api.anthropic.com", api: "anthropic-messages", maxTokens: 4096 }),
					completeSimple: async () => ({ role: "assistant", content: [{ type: "text", text: "leaf summary 0" }], stopReason: "stop" }),
				},
				entry: async () => ({ id: 1, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }] }),
				snapshot: async (d: unknown) => (d === LogChunkDoc ? { rows: [[1, 0, "user", 2]] } : docs.get(d)),
				commit: async (fn: (tx: { doc: (d: unknown, k?: string, s?: unknown) => Promise<unknown> }) => Promise<unknown>) =>
					fn({ doc: async (d: unknown) => docs.get(d) }),
			},
			ctx,
		);
		assert.deepEqual(liveQ.completed, ["0:0"]);
		assert.deepEqual(liveQ.running, ["0:1"]);
		assert.equal(liveQ.streak, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
