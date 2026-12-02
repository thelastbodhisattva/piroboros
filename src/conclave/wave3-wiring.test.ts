import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { bindZoomAgentTree, zoomTool } from "../chat/tools.ts";
import { CONCLAVE_MEMBERS } from "../config.ts";
import { SingleFlightPrefixGate } from "../chat/prefix-gate.ts";
import { ctx, MemoryStorage, ROOT } from "../durable.ts";
import { createGuard } from "../guard.ts";
import { createAppModels, contextCheck, type Models } from "../models.ts";
import { openRuntime } from "../runtime.ts";
import { AgentTreeController, canonicalizeBranchKey } from "../state/agent-tree-fsm.ts";
import { TurnStateDoc, ViewDoc } from "../chat/tree.ts";
import { loadDefinitions, type AgentDef, type Definitions } from "./agents.ts";
import { Conclave, ConclaveDoc, REVIEW_ORDER, type PipelineInput } from "./pipeline.ts";

function makeAssistant(text: string, modelId: string) {
	return {
		role: "assistant" as const,
		api: "anthropic-messages" as const,
		provider: "anthropic",
		model: modelId,
		content: [{ type: "text" as const, text }],
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

async function makeMockModels(handler: (req: { messages: unknown[] }) => Promise<string>): Promise<{ models: Models; mainRef: string }> {
	const credStore = new InMemoryCredentialStore();
	await credStore.modify("anthropic", async () => ({ type: "api_key", key: "sk-ant-mock-test" }) as never);
	const models = createAppModels(credStore);
	const ant = models.getProvider("anthropic")!;
	const chosen = ant.getModels().find((m) => contextCheck(m, "main").ok)!;
	const streamSimple = ((_model: unknown, context: { messages: unknown[] }) => {
		const resultPromise = handler({ messages: context.messages }).then((text) => makeAssistant(text, chosen.id));
		return {
			async *[Symbol.asyncIterator]() {
				await resultPromise;
			},
			result: () => resultPromise,
		};
	}) as unknown as typeof ant.streamSimple;
	models.setProvider({ ...ant, stream: streamSimple as never, streamSimple });
	return { models, mainRef: `anthropic/${chosen.id}` };
}

function makeTestDefinitions(): Definitions {
	const agents = new Map<string, AgentDef>();
	for (const name of CONCLAVE_MEMBERS) {
		const isVesperia = name === "vesperia";
		agents.set(name, {
			name,
			displayName: name[0]!.toUpperCase() + name.slice(1),
			description: `${name} test seat`,
			tools: isVesperia
				? ["read", "write", "edit", "bash", "find", "grep", "zoom", "date", "akashic_memory", "mnemosia_brief", "mnemosia_submit_feedback"]
				: ["read", "find", "grep", "zoom", "date", "mnemosia_brief"],
			body: `You are ${name}.`,
			file: `${name}.md`,
		});
	}
	return { agents, skill: "Conclave test skill" };
}

function waitUntil(pred: () => Promise<boolean> | boolean, timeoutMs = 4_000): Promise<void> {
	const start = Date.now();
	return new Promise((resolve, reject) => {
		const tick = async () => {
			try {
				if (await pred()) {
					resolve();
					return;
				}
			} catch (err) {
				reject(err);
				return;
			}
			if (Date.now() - start > timeoutMs) {
				reject(new Error(`waitUntil timed out after ${timeoutMs}ms`));
				return;
			}
			setTimeout(() => { void tick(); }, 10);
		};
		void tick();
	});
}

test("F-06.1: openRuntime and Conclave makeTask wire AgentTree root & child enforcement, usage tracking, and clean settlement/abort", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-w3-wiring-"));
	const home = join(root, "home");
	const project = join(root, "project");
	mkdirSync(home, { recursive: true });
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, "app.ts"), "export const x = 1;\n", "utf8");

	let pauseNext = false;
	let enteredPaused!: () => void;
	let pausedEntered = new Promise<void>((res) => { enteredPaused = res; });
	let releasePaused: (() => void) | undefined;

	const { models, mainRef } = await makeMockModels(async () => {
		if (pauseNext) {
			pauseNext = false;
			enteredPaused();
			await new Promise<void>((res) => {
				releasePaused = res;
			});
		}
		return "Verdict: proceed\nAll checks verified cleanly.";
	});

	const rt = await openRuntime({
		home,
		cwd: project,
		persistent: false,
		storage: new MemoryStorage(),
		models,
		main: mainRef,
		noCodemode: true,
		autostart: false,
		conclave: { definitions: makeTestDefinitions },
	});

	try {
		const beforeToolHook = (
			rt.guard.extension.hooks![0]!.handlers as {
				beforeTool: (call: { name: string; arguments: unknown }, api: unknown, context?: unknown) => Promise<{ block?: string } | undefined>;
			}
		).beforeTool;

		// 1. Live root turn starts and ends rootTurn in AgentTree
		rt.loop.start();
		pauseNext = true;
		const itemId = await rt.send("ping root turn");
		await pausedEntered;
		assert.equal(rt.agentTree.state().rootStatus, "running", "rootStatus MUST be running during live root turn");
		releasePaused?.();
		await waitUntil(() => rt.loop.whenSettled(itemId) !== undefined);
		await rt.loop.whenSettled(itemId);
		await waitUntil(() => rt.agentTree.state().rootStatus === "idle");

		// 2. Live Conclave child spawned via makeTask() is registered, bound in AgentTree, firewall-checked, and settled cleanly
		pausedEntered = new Promise<void>((res) => { enteredPaused = res; });
		pauseNext = true;
		const startRes = await rt.conclave.start("audit module");
		assert.equal(startRes.ok, true, `conclave.start failed: ${startRes.ok ? "" : startRes.error}`);
		await pausedEntered;

		const doc = await rt.harness.snapshot(ConclaveDoc, ctx);
		const firstConv = doc?.runs?.[Object.keys(doc.runs ?? {})[0]!];
		assert.ok(firstConv !== undefined && firstConv !== (ROOT as number), "Expected active child conversation id");
		const boundAgentId = rt.agentTree.agentIdForConversation(firstConv);
		assert.ok(boundAgentId !== undefined, "makeTask MUST bind running child conversation in agentTree");
		assert.equal(rt.agentTree.state().nodes[boundAgentId]?.status, "running");

		// Read-only reviewer child MUST be blocked by guard.beforeTool on mutating, unknown, and spawn tools
		const childApi = { conversationId: firstConv, snapshot: async () => ({ cwd: project }) };
		const mutBlock = await beforeToolHook({ name: "write", arguments: { path: join(project, "evil.ts"), content: "x" } }, childApi);
		assert.ok(mutBlock?.block?.includes("CapabilityFirewall"), `Expected CapabilityFirewall block for write, got: ${mutBlock?.block}`);
		const unknownBlock = await beforeToolHook({ name: "custom_mcp_tool", arguments: {} }, childApi);
		assert.ok(unknownBlock?.block?.includes("fail-closed"), `Expected fail-closed block for unknown tool, got: ${unknownBlock?.block}`);
		const spawnBlock = await beforeToolHook({ name: "spawn_agent", arguments: {} }, childApi);
		assert.ok(spawnBlock?.block?.includes("MaxDepthBounded"), `Expected MaxDepthBounded block for spawn tool, got: ${spawnBlock?.block}`);

		releasePaused?.();
		await waitUntil(async () => !(await rt.conclave.live()));
		assert.equal(rt.agentTree.agentIdForConversation(firstConv), undefined, "Child binding MUST clear on completion");
		assert.equal(Object.values(rt.agentTree.state().nodes).filter((n) => n.status === "running").length, 0);
		assert.deepEqual(rt.agentTree.state().writeLeases, {});

		// 3. Aborting Conclave mid-task cancels and unbinds child cleanly
		pausedEntered = new Promise<void>((res) => { enteredPaused = res; });
		pauseNext = true;
		const cancelRun = await rt.conclave.start("audit to cancel");
		assert.equal(cancelRun.ok, true);
		await pausedEntered;
		await rt.conclave.cancel();
		releasePaused?.();
		await waitUntil(async () => !(await rt.conclave.live()));
		assert.equal(Object.values(rt.agentTree.state().nodes).filter((n) => n.status === "running").length, 0);
		assert.deepEqual(rt.agentTree.state().writeLeases, {});
	} finally {
		releasePaused?.();
		await rt.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-06.2: AgentTree & guard enforce boundary-safe ancestor/descendant overlap leases, args.path resolution, and signal abort checks", async () => {
	const rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), "piro-w3-overlap-")));
	try {
		const home = join(rootDir, "home");
		const repo = join(rootDir, "repo");
		const wt1 = join(repo, "worktrees", "w1");
		const wt10 = join(repo, "worktrees", "w10");
		mkdirSync(home, { recursive: true });
		mkdirSync(join(repo, "sub"), { recursive: true });
		mkdirSync(wt1, { recursive: true });
		mkdirSync(wt10, { recursive: true });

		const tree = new AgentTreeController();
		const guard = createGuard({
			config: () => ({ home, allow: [], deny: [], shellTimeoutMs: 5_000, shellEnvAllow: [] }),
			pipeline: async () => ({ vesperia: 301 }),
			agentTree: tree,
			branchKeyFor: (d) => d ?? repo,
		});
		const beforeToolHook = (
			guard.extension.hooks![0]!.handlers as {
				beforeTool: (call: { name: string; arguments: unknown }, api: unknown, context?: unknown) => Promise<{ block?: string } | undefined>;
			}
		).beforeTool;

		tree.startRootTurn("root-overlap");

		// Spawn writer holding worktrees/w1
		const w1 = tree.spawn({
			id: "writer-wt1",
			mode: "writer",
			prefixMode: "isolated",
			sameModelAsRoot: false,
			prefixKey: "iso-w1",
			branchKey: wt1,
			conversationId: 301,
		});
		assert.equal(w1.ok, true);
		if (!w1.ok) return;

		// 1. Overlapping lease acquisition (ancestor repo OR deeper child under w1) MUST be rejected
		const overlapAncestor = tree.spawn({
			id: "writer-repo-bad",
			mode: "writer",
			prefixMode: "isolated",
			sameModelAsRoot: false,
			prefixKey: "iso-repo",
			branchKey: repo,
		});
		assert.equal(overlapAncestor.ok, false, "Spawning ancestor lease MUST fail when descendant lease is active");

		const overlapDescendant = tree.spawn({
			id: "writer-nested-bad",
			mode: "writer",
			prefixMode: "isolated",
			sameModelAsRoot: false,
			prefixKey: "iso-nested",
			branchKey: join(wt1, "deep"),
		});
		assert.equal(overlapDescendant.ok, false, "Spawning descendant lease MUST fail when ancestor lease is active");

		// 2. Sibling boundary w10 MUST be allowed
		const w10 = tree.spawn({
			id: "writer-wt10",
			mode: "writer",
			prefixMode: "isolated",
			sameModelAsRoot: false,
			prefixKey: "iso-w10",
			branchKey: wt10,
		});
		assert.equal(w10.ok, true, "Non-overlapping sibling /worktrees/w10 MUST be allowed alongside /worktrees/w1");
		if (w10.ok) w10.handle.settle("completed");

		// 3. Root with cwd=repo writing args.path inside worktrees/w1 MUST be blocked
		const rootBlocked = await beforeToolHook(
			{ name: "write", arguments: { path: join(wt1, "a.ts"), content: "hi" } },
			{ conversationId: ROOT, snapshot: async () => ({ cwd: repo }) },
		);
		assert.ok(rootBlocked?.block?.includes("SingleWriterPerBranch"), `Root write inside child lease w1 MUST be blocked, got: ${rootBlocked?.block}`);

		// 4. Root writing sibling worktrees/w10/a.ts MUST be allowed
		const siblingAllowed = await beforeToolHook(
			{ name: "write", arguments: { path: join(wt10, "a.ts"), content: "hi" } },
			{ conversationId: ROOT, snapshot: async () => ({ cwd: repo }) },
		);
		assert.equal(siblingAllowed, undefined, "Root write in non-overlapping sibling w10 MUST be allowed");

		// 5. Writer holding w1 can write w1/nested/b.ts, MUST be blocked from repo/sub/outside.ts
		const writerOwn = await beforeToolHook(
			{ name: "write", arguments: { path: join(wt1, "nested", "b.ts"), content: "ok" } },
			{ conversationId: 301, snapshot: async () => ({ cwd: wt1 }) },
		);
		assert.equal(writerOwn, undefined, "Writer MUST be permitted to write inside its leased descendant path");

		const writerEscape = await beforeToolHook(
			{ name: "write", arguments: { path: join(repo, "sub", "outside.ts"), content: "nope" } },
			{ conversationId: 301, snapshot: async () => ({ cwd: repo }) },
		);
		assert.ok(writerEscape?.block?.includes("SingleWriterPerBranch"), "Writer writing outside its leased subtree MUST be blocked");

		w1.handle.settle("completed");

		// 6. Reverse overlap: child leases repo, root writes repo/sub/a.ts -> blocked
		const wRepo = tree.spawn({
			id: "writer-repo",
			mode: "writer",
			prefixMode: "isolated",
			sameModelAsRoot: false,
			prefixKey: "iso-repo",
			branchKey: repo,
		});
		assert.equal(wRepo.ok, true);
		const reverseBlocked = await beforeToolHook(
			{ name: "write", arguments: { path: join(repo, "sub", "a.ts"), content: "hi" } },
			{ conversationId: ROOT, snapshot: async () => ({ cwd: repo }) },
		);
		assert.ok(reverseBlocked?.block?.includes("SingleWriterPerBranch"), "Root write under ancestor child lease MUST be blocked");
		if (wRepo.ok) wRepo.handle.settle("completed");

		// 7. Explicitly check signal.throwIfAborted() on aborted context after snapshot(AgentDoc) returns without throwing
		const ac = new AbortController();
		await assert.rejects(
			() =>
				beforeToolHook(
					{ name: "write", arguments: { path: join(repo, "sub", "aborted.ts"), content: "x" } },
					{
						conversationId: ROOT,
						snapshot: async () => {
							ac.abort(new Error("mid-snapshot abort"));
							return { cwd: repo };
						},
					},
					{ abortSignal: ac.signal },
				),
			/abort/i,
		);

		tree.endRootTurn();
	} finally {
		rmSync(rootDir, { recursive: true, force: true });
	}
});

test("F-18.1: Stale Turn 1 SpawnHandle closures never settle, release lease, alter trace, or remove Turn 2 child sandbox", () => {
	const root = mkdtempSync(join(tmpdir(), "piro-w3-stale-"));
	try {
		const wt = join(root, "wt");
		const sandbox = join(root, "sandbox");
		mkdirSync(wt, { recursive: true });
		mkdirSync(sandbox, { recursive: true });
		writeFileSync(join(sandbox, "keep.txt"), "turn2\n", "utf8");

		const tree = new AgentTreeController();
		tree.startRootTurn("turn-1");
		const s1 = tree.spawn({
			id: "scout-1",
			mode: "scout",
			prefixMode: "forked",
			sameModelAsRoot: true,
			prefixKey: "turn-1",
		});
		assert.equal(s1.ok, true);
		if (!s1.ok) return;
		const staleHandle = s1.handle;
		tree.abortRoot("turn 1 cancelled");

		tree.startRootTurn("turn-2");
		const s2 = tree.spawn({
			id: "scout-1",
			mode: "writer",
			prefixMode: "isolated",
			sameModelAsRoot: false,
			prefixKey: "iso-turn-2",
			branchKey: wt,
		});
		assert.equal(s2.ok, true);
		if (!s2.ok) return;
		s2.handle.registerSandbox(sandbox, { protectedRoot: wt });
		s2.handle.recordTrace("assistant", "Turn2", "active turn 2 progress");

		// Fire Turn 1 stale handle methods against Turn 2's reused "scout-1"
		staleHandle.settle("completed", { summary: "stale turn 1 hijack" });
		staleHandle.recordUsage(5, 500);
		staleHandle.keepSandbox();
		staleHandle.recordTrace("error", "StaleTurn1", "stale error");

		const t2Node = tree.state().nodes["scout-1"];
		assert.equal(t2Node?.status, "running", "Stale Turn 1 settle() MUST NOT terminate Turn 2 child");
		assert.equal(tree.state().writeLeases[canonicalizeBranchKey(wt)], "scout-1", "Turn 2 write lease MUST hold");
		assert.equal(tree.state().stepsUsed, 0, "Stale recordUsage() MUST NOT charge Turn 2");
		assert.equal(existsSync(sandbox), true, "Turn 2 sandbox MUST remain on disk");
		assert.equal(tree.getTrace("scout-1")?.nodes.length, 1, "Stale recordTrace() MUST NOT append to Turn 2 trace");

		s2.handle.settle("completed", { summary: "turn 2 ok" });
		tree.endRootTurn();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-18.2: AgentTreeController redacts displayName/summary, writes agent-traces.json with 0o600, and cleans failed .tmp files", () => {
	const root = mkdtempSync(join(tmpdir(), "piro-w3-trace-sec-"));
	try {
		const traceFile = join(root, "agent-traces.json");
		const tree = new AgentTreeController({ traceFile });
		tree.startRootTurn("root-sec");

		const s = tree.spawn({
			id: "sec-1",
			displayName: 'Bot Authorization: Basic dXNlcjpwYXNz {"DB_PASSWORD": "my-db-secret"}',
			mode: "scout",
			prefixMode: "forked",
			sameModelAsRoot: true,
			prefixKey: "root-sec",
		});
		assert.equal(s.ok, true);
		if (!s.ok) return;
		s.handle.recordTrace("tool_result", 'Header Authorization: Basic dXNlcjpwYXNz', '{"DB_PASSWORD": "my-db-secret"}');
		s.handle.settle("completed", {
			summary: 'Result Authorization: Basic dXNlcjpwYXNz and {"DB_PASSWORD": "my-db-secret"}',
		});

		const rawDisk = readFileSync(traceFile, "utf8");
		assert.equal(rawDisk.includes("dXNlcjpwYXNz"), false, "Basic auth secret MUST NOT be persisted to disk");
		assert.equal(rawDisk.includes("my-db-secret"), false, "DB_PASSWORD value MUST NOT be persisted to disk");

		const zNode = tree.zoomTrace("sec-1", { nodeId: 0 }) ?? "";
		assert.equal(zNode.includes("dXNlcjpwYXNz"), false, "zoomTrace(nodeId) MUST redact Basic token in label");
		assert.equal(zNode.includes("my-db-secret"), false, "zoomTrace(nodeId) MUST redact JSON secret");

		// Empty-node summary trace branch
		const s2 = tree.spawn({
			id: "sec-2",
			displayName: "AgentSec",
			mode: "scout",
			prefixMode: "forked",
			sameModelAsRoot: true,
			prefixKey: "root-sec",
		});
		assert.equal(s2.ok, true);
		if (!s2.ok) return;
		s2.handle.settle("completed", { summary: "Authorization: Basic dXNlcjpwYXNz" });
		const zSummary = tree.zoomTrace("sec-2") ?? "";
		assert.equal(zSummary.includes("dXNlcjpwYXNz"), false, "zoomTrace() summary branch MUST redact secrets");

		if (process.platform !== "win32") {
			assert.equal(statSync(traceFile).mode & 0o777, 0o600, "agent-traces.json mode MUST be 0o600 on POSIX");
		}
		tree.endRootTurn();

		// Simulated rename failure when traceFile points to an existing directory -> ZERO leftover .tmp-* files!
		const blockedDir = join(root, "blocked-trace-dir");
		mkdirSync(blockedDir, { recursive: true });
		const treeBad = new AgentTreeController({ traceFile: blockedDir });
		treeBad.startRootTurn("root-bad");
		const s3 = treeBad.spawn({ id: "sec-3", mode: "scout", prefixMode: "forked", sameModelAsRoot: true, prefixKey: "root-bad" });
		if (s3.ok) s3.handle.settle("completed", { summary: "ok" });
		treeBad.endRootTurn();
		const leftover = readdirSync(root).filter((n) => n.startsWith("blocked-trace-dir.tmp-"));
		assert.deepEqual(leftover, [], `Failed persistTraces MUST clean .tmp files, found: ${leftover.join(", ")}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-18.3: record_usage deterministically rejects NaN, Infinity, and negative inputs while enforcing BudgetBounded", () => {
	const tree = new AgentTreeController({ budgets: { maxStepsPerTurn: 2, maxTokensPerTurn: 100 } });
	tree.startRootTurn("root-budget");
	const s = tree.spawn({ id: "budget-c", mode: "scout", prefixMode: "forked", sameModelAsRoot: true, prefixKey: "root-budget" });
	assert.equal(s.ok, true);
	if (!s.ok) return;

	assert.equal(s.handle.recordUsage(Number.NaN, 0), false);
	assert.equal(s.handle.recordUsage(0, Number.POSITIVE_INFINITY), false);
	assert.equal(s.handle.recordUsage(-1, 0), false);
	assert.equal(tree.state().stepsUsed, 0);
	assert.equal(tree.state().tokensUsed, 0);
	assert.equal(tree.state().nodes["budget-c"]?.status, "running", "Rejected NaN/Infinity usage must not silently corrupt budgets");

	assert.equal(s.handle.recordUsage(3, 10), false, "Valid over-budget call MUST trigger BudgetBounded cancellation");
	assert.equal(tree.state().nodes["budget-c"]?.status, "cancelled");
	tree.endRootTurn();
});

test("F-18.4: Conclave runners pair implicit startRootTurn() with endRootTurn() in finally across sequential calls", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-w3-runners-"));
	try {
		const tree = new AgentTreeController();
		const conclave = new Conclave({
			settings: () => ({ main: "anthropic/claude-sonnet-5-5" }),
			models: {} as never,
			registry: { snapshot: () => ({ tools: () => [], extension: () => undefined }) } as never,
			cwd: root,
			agentTree: tree,
			prefixGate: new SingleFlightPrefixGate(),
		});

		const basePrefix = { provider: "anthropic", modelId: "claude-sonnet-5-5", tools: [{ name: "read" }] };

		// 1. Two sequential runForkedScouts calls with distinct prefixes from idle
		const r1 = await conclave.runForkedScouts({
			rootPrefix: { ...basePrefix, prefix: "prefix-a" },
			scouts: [{ id: "sc-a", question: "q1", run: async () => ({ summary: "Verdict: proceed\nok" }) }],
		});
		assert.equal(r1[0]?.status, "completed");
		assert.equal(tree.state().rootStatus, "idle");

		const r2 = await conclave.runForkedScouts({
			rootPrefix: { ...basePrefix, prefix: "prefix-b" },
			scouts: [{ id: "sc-b", question: "q2", run: async () => ({ summary: "Verdict: proceed\nok" }) }],
		});
		assert.equal(r2[0]?.status, "completed");
		assert.equal(tree.state().rootStatus, "idle");

		// 2. Two sequential runCleanVerifier calls from idle
		const v1 = await conclave.runCleanVerifier({
			id: "ver-1",
			provider: "anthropic",
			modelId: "claude-sonnet-5-5",
			task: "t1",
			rawDiff: "diff1",
			run: async () => ({ summary: "Verdict: proceed\nv1" }),
		});
		assert.equal(v1.status, "completed");
		assert.equal(tree.state().rootStatus, "idle");

		const v2 = await conclave.runCleanVerifier({
			id: "ver-2",
			provider: "openai",
			modelId: "gpt-5",
			task: "t2",
			rawDiff: "diff2",
			run: async () => ({ summary: "Verdict: proceed\nv2" }),
		});
		assert.equal(v2.status, "completed");
		assert.equal(tree.state().rootStatus, "idle");

		// 3. Two sequential runIsolatedWriter calls from idle without pre-calling startRootTurn
		const w1 = await conclave.runIsolatedWriter({
			id: "iw-1",
			branchKey: join(root, "b1"),
			prefixKey: "iw-p1",
			run: async () => ({ summary: "Verdict: done\nw1" }),
		});
		assert.equal(w1.status, "completed");
		assert.equal(tree.state().rootStatus, "idle");

		const w2 = await conclave.runIsolatedWriter({
			id: "iw-2",
			branchKey: join(root, "b2"),
			prefixKey: "iw-p2",
			run: async () => ({ summary: "Verdict: done\nw2" }),
		});
		assert.equal(w2.status, "completed");
		assert.equal(tree.state().rootStatus, "idle");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-18.5: openRuntime() startup failure after bindZoomAgentTree() releases the global zoom binding and cleans handles", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-w3-zoomleak-"));
	let testErr: unknown;
	try {
		const home = join(root, "home");
		mkdirSync(join(home, "akashic"), { recursive: true });
		// Seed a valid persisted trace so any leaked boundAgentTree would resolve this trace via zoomTool!
		writeFileSync(
			join(home, "agent-traces.json"),
			JSON.stringify({
				version: 1,
				evictedIds: [],
				traces: [
					{
						agentId: "leaked-trace-probe",
						displayName: "Leaked Probe",
						mode: "scout",
						prefixMode: "forked",
						status: "completed",
						summary: "leaked summary",
						nodes: [],
						createdAt: 1,
					},
				],
			}),
			"utf8",
		);
		// Force openRuntime to fail AFTER bindZoomAgentTree() (during new MemoryHost())
		writeFileSync(join(home, "akashic", "vault.json"), "{broken-json", "utf8");

		const unbindPrev = bindZoomAgentTree(undefined);
		try {
			await assert.rejects(() => openRuntime({ home, cwd: root, persistent: true, autostart: false }));
			const probeRes = await zoomTool.execute(
				{ id: "leaked-trace-probe" },
				{ snapshot: async () => undefined, commit: async () => undefined } as never,
				ctx,
			);
			const outText = (probeRes.output![0] as { text: string }).text;
			assert.equal(outText.includes("leaked summary"), false, `Failed openRuntime MUST release zoom binding, got: ${outText}`);
			assert.ok(outText.includes("Valid live subagents: none"), `Expected empty boundAgentTree, got: ${outText}`);
		} finally {
			unbindPrev();
		}
	} catch (err) {
		testErr = err;
		throw err;
	} finally {
		try {
			rmSync(root, { recursive: true, force: true });
		} catch (cleanErr) {
			if (!testErr) throw cleanErr;
		}
	}
});

test("Conclave role tails explicitly prohibit bash for read-only seats without busting shared KV prefix", async () => {
	const defs = loadDefinitions();
	assert.match(defs.skill, /Only Vesperia can write or edit files and run shell commands\./u);
	assert.match(defs.skill, /Observed means you saw it in the code, or \(for Vesperia only\) in a command result\./u);

	for (const seat of REVIEW_ORDER) {
		const def = defs.agents.get(seat);
		assert.ok(def !== undefined, `Expected definition for read-only seat ${seat}`);
		assert.equal(def.tools.includes("bash"), false, `${seat} must not list bash`);
		assert.equal(def.tools.includes("write"), false, `${seat} must not list write`);
		assert.equal(def.tools.includes("edit"), false, `${seat} must not list edit`);
		assert.match(
			def.body,
			/read and search tools only.*must never call\s+`bash`/iu,
			`${seat}.md role tail must explicitly prohibit calling bash`,
		);
	}

	const vesperiaDef = defs.agents.get("vesperia");
	assert.ok(vesperiaDef !== undefined);
	assert.equal(vesperiaDef.tools.includes("bash"), true);
	assert.doesNotMatch(vesperiaDef.body, /must never call\s+`?bash`?/iu);

	const { models } = await makeMockModels(async () => "ok");
	const conclave = new Conclave({
		settings: () => ({}),
		models,
		registry: {} as never,
		cwd: process.cwd(),
	});

	const input: PipelineInput = {
		mode: "review",
		members: ["samaela", "nytheria", "elaria"],
		task: "Review read-only prompt framing",
		models: { samaela: "m", nytheria: "m", elaria: "m" },
		thinking: { samaela: "high", nytheria: "medium", elaria: "medium" },
		limits: {
			samaela: { maxTurns: 10, idleTimeoutMs: 60_000 },
			nytheria: { maxTurns: 10, idleTimeoutMs: 60_000 },
			elaria: { maxTurns: 10, idleTimeoutMs: 60_000 },
		},
		agents: {
			samaela: { display: "Samaela", instructions: defs.skill, role: defs.agents.get("samaela")!.body, tools: defs.agents.get("samaela")!.tools },
			nytheria: { display: "Nytheria", instructions: defs.skill, role: defs.agents.get("nytheria")!.body, tools: defs.agents.get("nytheria")!.tools },
			// Custom role omitting explicit bash prohibition tests fallback tail guard without altering shared prefix
			elaria: { display: "Elaria", instructions: defs.skill, role: "Custom logic check role without bash line.", tools: defs.agents.get("elaria")!.tools },
		},
		cwd: process.cwd(),
		reportMax: 4_000,
		prior: [],
	};

	const fakeRt = {
		snapshot: async (doc: unknown) => {
			if (doc === ConclaveDoc) {
				return { review: { complete: false, reports: [{ name: "Samaela", text: "Verdict: plan ready\nSteps: 1", failed: false }] } };
			}
			if (doc === ViewDoc) return { lines: [{ key: "1", role: "user", text: "Shared chat line" }], bytes: 32 };
			if (doc === TurnStateDoc) return { windowStart: 0, compactor: "configured" };
			return undefined;
		},
	} as never;

	const textBlocks = (blocks: Awaited<ReturnType<Conclave["brief"]>>) => {
		assert.ok(Array.isArray(blocks), "Expected array UserInput blocks from conclave.brief()");
		return blocks.map((b) => (b.type === "text" ? b.text : ""));
	};

	const nytheriaBlocks = textBlocks(await conclave.brief(fakeRt, ctx, input, 1));
	const elariaBlocks = textBlocks(await conclave.brief(fakeRt, ctx, input, 2));

	// Shared KV-cache prefix blocks (everything before the final role tail block) must stay byte-for-byte identical
	assert.deepEqual(
		nytheriaBlocks.slice(0, -1),
		elariaBlocks.slice(0, -1),
		"Read-only guard must live in tail so shared KV prefix stays byte-identical across seats",
	);

	const nythTail = nytheriaBlocks.at(-1)!;
	const elariaTail = elariaBlocks.at(-1)!;
	assert.equal((nythTail.match(/must never call\s+`bash`/giu) ?? []).length, 1, "Shipped seat role tail must not duplicate the bash prohibition");
	assert.equal((elariaTail.match(/must never call\s+`bash`/giu) ?? []).length, 1, "Custom role omitting bash prohibition gets fallback tail guard");

	const execInput: PipelineInput = {
		mode: "execute",
		members: ["vesperia"],
		task: "Execute plan",
		models: { vesperia: "m" },
		thinking: { vesperia: "medium" },
		limits: { vesperia: { maxTurns: 10, idleTimeoutMs: 60_000 } },
		agents: {
			vesperia: { display: "Vesperia", instructions: defs.skill, role: vesperiaDef.body, tools: vesperiaDef.tools },
		},
		cwd: process.cwd(),
		reportMax: 4_000,
		prior: [{ name: "Samaela", text: "Verdict: plan ready", failed: false }],
	};
	const vespBlocks = textBlocks(await conclave.brief(fakeRt, ctx, execInput, 0));
	assert.doesNotMatch(vespBlocks.at(-1)!, /must never call\s+`?bash`?/iu);
});

test("Wave3-Group3: LayerStore imports and executes transitionLayerModel from layer-fsm.ts as single source of truth", async () => {
	const layersSrc = readFileSync(new URL("../ws/layers.ts", import.meta.url), "utf8");
	assert.match(layersSrc, /from\s+"\.\.\/state\/layer-fsm\.ts"/u, "layers.ts MUST import layer-fsm.ts");
	assert.match(layersSrc, /transitionLayerModel\(/u, "layers.ts MUST delegate mutations to transitionLayerModel()");
	const { Cas } = await import("../ws/cas.ts");
	const { LayerStore } = await import("../ws/layers.ts");
	const root = mkdtempSync(join(tmpdir(), "piro-w3-layerfsm-"));
	const home = join(root, "home");
	const project = join(root, "proj");
	mkdirSync(home, { recursive: true });
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, "a.txt"), "v1\n", "utf8");
	const cas = new Cas(join(root, "cas.sqlite"));
	try {
		const store = new LayerStore({
			cas,
			guard: () => ({ home, allow: [], deny: [], shellTimeoutMs: 5_000, shellEnvAllow: [] }),
		});
		await store.checkpoint(project, "base");
		await store.createBranch(project, "feat", { switchTo: true });
		await assert.rejects(() => store.deleteBranch(project, "main"), /Cannot delete the default/);
		await assert.rejects(() => store.deleteBranch(project, "feat"), /Cannot delete the active branch/);
	} finally {
		cas.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("Wave3-Bug2: settling durable Conclave seat after interactive root turn ends transitions rootStatus to idle and resets Turn 2 budgets", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-w3-budget-reset-"));
	try {
		const { models } = await makeMockModels(async () => "ok");
		const tree = new AgentTreeController({
			budgets: { maxSpawnsPerTurn: 1, maxStepsPerTurn: 5, maxTokensPerTurn: 100 },
		});
		const conclave = new Conclave({
			settings: () => ({}),
			models,
			registry: {} as never,
			cwd: root,
			scrub: () => ({ scrub: (t: string) => t, placeholders: () => [] }) as never,
			webKey: () => undefined,
			agentTree: tree,
		});
		conclave.bind({ subscribeCommits: () => () => {} } as never);

		// Turn 1: interactive root turn is active when durable Conclave seat spawns (startedRoot = false)
		assert.equal(tree.startInteractiveRootTurn("root:turn-1").ok, true);
		const h1 = conclave.startTaskChild({
			conv: 501,
			taskId: "t1",
			seat: 0,
			name: "samaela",
			label: "Samaela",
			model: "m",
			cwd: root,
		});
		assert.equal(h1.recordUsage(4, 80), true);
		assert.equal(tree.state().spawnsUsed, 1);
		assert.equal(tree.state().stepsUsed, 4);
		assert.equal(tree.state().tokensUsed, 80);

		// Interactive root turn ends while durable seat is still running
		tree.endInteractiveRootTurn();
		assert.equal(tree.state().nodes[h1.id]?.status, "running", "Durable seat must stay running when interactive root turn ends");
		assert.equal(tree.state().rootStatus, "running");

		// Durable seat finishes -> rootStatus MUST return to idle so next turn resets budgets
		conclave.settleTaskChild(501, "completed", { summary: "Verdict: proceed\nDone." });
		assert.equal(tree.state().rootStatus, "idle", "rootStatus MUST return to idle once pending interactive end + last durable seat settle");

		// Turn 2: root turn starts fresh with reset budgets
		assert.equal(tree.startInteractiveRootTurn("root:turn-2").ok, true);
		assert.equal(tree.state().spawnsUsed, 0, "Turn 2 spawnsUsed MUST reset to 0");
		assert.equal(tree.state().stepsUsed, 0, "Turn 2 stepsUsed MUST reset to 0");
		assert.equal(tree.state().tokensUsed, 0, "Turn 2 tokensUsed MUST reset to 0");

		const h2 = conclave.startTaskChild({
			conv: 502,
			taskId: "t2",
			seat: 0,
			name: "samaela",
			label: "Samaela",
			model: "m",
			cwd: root,
		});
		assert.equal(h2.recordUsage(4, 80), true, "Turn 2 child MUST not trip Turn 1 budget caps");
		// Case 3: if interactive root turn is still active when durable seat settles, rootStatus stays running until endInteractiveRootTurn()
		conclave.settleTaskChild(502, "completed", { summary: "Verdict: proceed\nDone 2." });
		assert.equal(tree.state().rootStatus, "running", "Active interactive root turn must stay running after durable seat settles");
		tree.endInteractiveRootTurn();
		assert.equal(tree.state().rootStatus, "idle");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
