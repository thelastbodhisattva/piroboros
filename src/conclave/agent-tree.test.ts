import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { markCache } from "../models.ts";
import {
	cleanContextPrefixFingerprint,
	estimatePrefixTokens,
	forkedPrefixFingerprint,
	minCacheablePrefixTokens,
	SingleFlightPrefixGate,
	type PrefixKeyInput,
} from "../chat/prefix-gate.ts";
import { bindZoomAgentTree, zoomTool } from "../chat/tools.ts";
import { createGuard } from "../guard.ts";
import { canonicalize } from "../paths.ts";
import {
	AgentTreeController,
	canonicalizeBranchKey,
	checkAgentTreeInvariants,
	MUTATING_TOOLS,
	READ_ONLY_TOOLS,
	safeRemoveSandboxSync,
	SPAWN_TOOLS,
} from "../state/agent-tree-fsm.ts";
import { Cas } from "../ws/cas.ts";
import { LayerStore } from "../ws/layers.ts";
import { buildCleanVerifierPrompt, Conclave } from "./pipeline.ts";
import { REPORT_MAX } from "./report.ts";
import { ctx, ROOT } from "../durable.ts";

function createDirLink(targetDir: string, linkPath: string): void {
	// Windows NTFS directory junctions work without SeCreateSymbolicLinkPrivilege;
	// never catch EPERM here so directory reparse-point coverage is always enforced.
	symlinkSync(resolve(targetDir), linkPath, process.platform === "win32" ? "junction" : "dir");
}

function tryCreateFileSymlink(targetFile: string, linkPath: string): boolean {
	try {
		symlinkSync(targetFile, linkPath, "file");
		return true;
	} catch (err) {
		if (process.platform === "win32" && (err as NodeJS.ErrnoException | null)?.code === "EPERM") {
			return false;
		}
		throw err;
	}
}

// ============================================================================
// Strict Anthropic Prompt-Cache Simulator (4-breakpoint, 20-block lookback,
// strict role alternation, cumulative tools + system + messages prefix hash)
// ============================================================================

interface SimBlock {
	type: string;
	text?: string;
	id?: string;
	name?: string;
	tool_use_id?: string;
	content?: string;
	input?: unknown;
	cache_control?: unknown;
}

interface SimAnthropicPayload {
	system: SimBlock[];
	tools?: Array<{ name: string; description: string; input_schema?: unknown; cache_control?: unknown }>;
	messages: Array<{ role: "user" | "assistant"; content: SimBlock[] }>;
}

const estimateTok = (s: string): number => Math.max(1, Math.ceil(s.length / 4));

function serializeBlockKey(prefix: string, block: SimBlock): string {
	const { cache_control: _cc, ...rest } = block;
	return `${prefix}:${JSON.stringify(rest)}`;
}

class StrictAnthropicCacheSimulator {
	private readonly cachedPrefixes = new Set<string>();
	requests = 0;
	totalInputTokens = 0;
	cachedInputTokens = 0;
	cacheWriteTokens = 0;
	maxBreakpointsObserved = 0;

	send(payload: SimAnthropicPayload): { inputTokens: number; cachedTokens: number; writeTokens: number; breakpoints: number } {
		assert.ok(payload.messages.length > 0, "Anthropic schema error: messages must be non-empty");
		assert.equal(payload.messages[0]!.role, "user", "Anthropic schema error: messages[0] must be user");
		for (let m = 1; m < payload.messages.length; m++) {
			assert.notEqual(
				payload.messages[m]!.role,
				payload.messages[m - 1]!.role,
				`Anthropic schema error: consecutive identical role '${payload.messages[m]!.role}'`,
			);
		}

		const flat: Array<{ key: string; tokens: number; marked: boolean }> = [];
		let breakpoints = 0;

		for (const tool of payload.tools ?? []) {
			const marked = tool.cache_control !== undefined;
			if (marked) breakpoints += 1;
			const { cache_control: _cc, ...rest } = tool;
			const serialized = JSON.stringify(rest);
			flat.push({ key: `tool:${serialized}`, tokens: estimateTok(serialized), marked });
		}
		for (const sys of payload.system) {
			const marked = sys.cache_control !== undefined;
			if (marked) breakpoints += 1;
			const key = serializeBlockKey("sys", sys);
			flat.push({ key, tokens: estimateTok(key), marked });
		}
		for (const msg of payload.messages) {
			for (const blk of msg.content) {
				const marked = blk.cache_control !== undefined;
				if (marked) breakpoints += 1;
				const key = serializeBlockKey(`msg:${msg.role}`, blk);
				flat.push({ key, tokens: estimateTok(key), marked });
			}
		}

		assert.ok(breakpoints <= 4, `Anthropic hard limit violated: ${breakpoints} breakpoints (> 4)`);
		this.maxBreakpointsObserved = Math.max(this.maxBreakpointsObserved, breakpoints);

		const cumHash: string[] = [];
		const cumTok: number[] = [];
		let h = "";
		let t = 0;
		for (let i = 0; i < flat.length; i++) {
			h = `${h}|${flat[i]!.key}`;
			t += flat[i]!.tokens;
			cumHash.push(h);
			cumTok.push(t);
		}

		let bestHitIdx = -1;
		let furthestMarkedIdx = -1;
		for (let i = 0; i < flat.length; i++) {
			if (!flat[i]!.marked) continue;
			furthestMarkedIdx = i;
			const lo = Math.max(0, i - 20);
			for (let j = i; j >= lo; j--) {
				if (this.cachedPrefixes.has(cumHash[j]!)) {
					if (j > bestHitIdx) bestHitIdx = j;
					break;
				}
			}
		}

		const totalTok = cumTok[cumTok.length - 1] ?? 0;
		const cachedTok = bestHitIdx >= 0 ? cumTok[bestHitIdx]! : 0;
		const markedTok = furthestMarkedIdx >= 0 ? cumTok[furthestMarkedIdx]! : 0;
		const writeTok = Math.max(0, markedTok - cachedTok);

		for (let i = 0; i < flat.length; i++) {
			if (flat[i]!.marked) this.cachedPrefixes.add(cumHash[i]!);
		}

		this.requests += 1;
		this.totalInputTokens += totalTok;
		this.cachedInputTokens += cachedTok;
		this.cacheWriteTokens += writeTok;
		return { inputTokens: totalTok, cachedTokens: cachedTok, writeTokens: writeTok, breakpoints };
	}

	hitRatePct(): number {
		return this.totalInputTokens === 0 ? 100 : Math.round((this.cachedInputTokens / this.totalInputTokens) * 10_000) / 100;
	}
}

function makeTestConclave(opts: { cwd: string; agentTree?: AgentTreeController; prefixGate?: SingleFlightPrefixGate; layers?: LayerStore }) {
	return new Conclave({
		settings: () => ({ main: "anthropic/claude-sonnet-5-5" }),
		models: {} as never,
		registry: { snapshot: () => ({ tools: () => [], extension: () => undefined }) } as never,
		cwd: opts.cwd,
		agentTree: opts.agentTree,
		prefixGate: opts.prefixGate,
		layers: opts.layers,
	});
}

describe("Adversarial AgentTree & Conclave Hardening Suite", () => {
	it("1. Forked-Prefix Fan-Out: root warms -> 4 concurrent read-only scouts inherit byte-identical tools/system/chat_tree -> 0 duplicate cold writes, >=96% hit rate", async (t) => {
		const sim = new StrictAnthropicCacheSimulator();
		const gate = new SingleFlightPrefixGate({ name: "test.forkedScoutGate" });
		const tree = new AgentTreeController({ budgets: { maxDepth: 1, maxFanOut: 4, maxSpawnsPerTurn: 8 } });
		const conclave = makeTestConclave({ cwd: process.cwd(), agentTree: tree, prefixGate: gate });

		const systemPrompt = "You are piroboros, a durable coding harness.\n" + "Core architecture and coding invariants. ".repeat(220);
		// Full root tool set INCLUDING mutating write/edit/bash tools — scouts MUST keep this exact array!
		const rootTools = [
			{ name: "read", description: "Read a file from the workspace." },
			{ name: "grep", description: "Search file contents with ripgrep." },
			{ name: "find", description: "Find files by glob pattern." },
			{ name: "zoom", description: "Open chat summary nodes or subagent traces." },
			{ name: "write", description: "Create or overwrite a file in the workspace." },
			{ name: "edit", description: "Apply exact line edits to a workspace file." },
			{ name: "bash", description: "Run a shell command with timeout and allowlisted env." },
		];
		const chatTreePrefix = "<chat>\n" + Array.from({ length: 120 }, (_, i) => `${i * 2}+2|Verified module ${i}: state invariants, benchmarks, and wire safety.\n`).join("") + "</chat>";

		const rootPrefix: PrefixKeyInput = {
			provider: "anthropic",
			modelId: "claude-sonnet-5-5",
			systemPrompt,
			tools: rootTools,
			prefix: chatTreePrefix,
		};
		const rootKey = forkedPrefixFingerprint(rootPrefix);
		const prefixTokens = estimatePrefixTokens(rootPrefix);
		const minTokens = minCacheablePrefixTokens(rootPrefix.provider, rootPrefix.modelId);
		assert.equal(minTokens, 512, "Claude Sonnet 5.5 minimum cacheable prefix is 512 tokens");
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-mythos-5"), 512, "Claude Mythos 5 minimum cacheable prefix is 512 tokens");
		assert.ok(prefixTokens > minTokens);

		// Step A: Root executes its warm-up turn through the shared SingleFlightPrefixGate
		tree.startRootTurn(rootKey);
		const rootWarm = await gate.run(
			rootKey,
			async () => {
				const payload: SimAnthropicPayload = {
					tools: rootTools.map((tool) => ({ ...tool })),
					system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
					messages: [
						{
							role: "user",
							content: [
								{ type: "text", text: chatTreePrefix, cache_control: { type: "ephemeral" } },
								{ type: "text", text: "Plan parallel investigation across 4 subsystems." },
							],
						},
					],
				};
				markCache(payload);
				return sim.send(payload);
			},
			{ prefixTokens, minTokens },
		);
		assert.equal(rootWarm.cachedTokens, 0, "Initial root turn is the 1 cold cache write");
		assert.ok(rootWarm.writeTokens > 0);

		// Step B: Fan out 4 concurrent read-only scouts riding root's warm cache
		let active = 0;
		let maxConcurrent = 0;
		let scoutCachedSum = 0;
		let scoutInputSum = 0;
		const stepsPerScout = 7;
		const scoutResults = await conclave.runForkedScouts({
			rootPrefix,
			scouts: Array.from({ length: 4 }, (_, idx) => ({
				id: `scout-${idx + 1}`,
				displayName: `Scout ${idx + 1}`,
				question: `Inspect subsystem #${idx + 1} for edge cases (read-only).`,
				run: async ({ prefixKey, tools, systemPrompt: sp, prefix, dispatchTool }) => {
					active += 1;
					maxConcurrent = Math.max(maxConcurrent, active);
					// Verify byte-identical prefix key & untouched tools JSON array (write/edit/bash still present!)
					assert.equal(prefixKey, rootKey);
					assert.deepEqual(tools, rootTools);

					await new Promise((r) => setTimeout(r, 10));
					// Run multi-step read calls per scout riding the exact same warm prefix!
					let cachedTotal = 0;
					let writeTotal = 0;
					for (let step = 0; step < stepsPerScout; step++) {
						const readRes = await dispatchTool("read", () => `subsystem-${idx + 1}-file-${step}`);
						assert.equal(readRes.ok, true);
						const payload: SimAnthropicPayload = {
							tools: (tools as typeof rootTools).map((tool) => ({ ...tool })),
							system: [{ type: "text", text: sp, cache_control: { type: "ephemeral" } }],
							messages: [
								{
									role: "user",
									content: [
										{ type: "text", text: prefix, cache_control: { type: "ephemeral" } },
										{ type: "text", text: `Scout ${idx + 1} step ${step}: summarize findings.` },
									],
								},
							],
						};
						markCache(payload);
						const res = sim.send(payload);
						assert.ok(res.cachedTokens >= prefixTokens - 64, `Scout ${idx + 1} step ${step} MUST hit root's full shared prefix cache (cached=${res.cachedTokens}, prefix=${prefixTokens})`);
						assert.ok(res.writeTokens < 64, `Scout ${idx + 1} step ${step} MUST NOT trigger a duplicate prefix cold write (writeTokens=${res.writeTokens})`);
						cachedTotal += res.cachedTokens;
						writeTotal += res.writeTokens;
						scoutCachedSum += res.cachedTokens;
						scoutInputSum += res.inputTokens;
					}
					active -= 1;
					return {
						summary: `Verdict: proceed\nScout ${idx + 1} checked ${stepsPerScout} files (cached=${cachedTotal}, writes=${writeTotal}).`,
						data: { cachedTotal, writeTotal },
						steps: stepsPerScout,
						tokens: stepsPerScout * 100,
					};
				},
			})),
		});

		assert.equal(maxConcurrent, 4, "All 4 scouts ran concurrently on the warm prefix");
		assert.equal(
			scoutResults.every((r) => r.status === "completed"),
			true,
			`Expected all 4 scouts completed, got: ${JSON.stringify(scoutResults.map((r) => ({ id: r.id, status: r.status, error: r.error })))}`,
		);
		assert.equal(gate.stats().coldWrites, 1, "Zero duplicate cold cache writes across root + 4 scouts");
		assert.equal(gate.stats().warmHits, 4, "All 4 scouts took warm cache fast-path");
		const hitRate = sim.hitRatePct();
		const scoutOnlyHitRate = Math.round((scoutCachedSum / scoutInputSum) * 10000) / 100;
		t.diagnostic(`Forked-prefix 4-scout fan-out (1 root warm + ${4 * stepsPerScout} scout steps): combinedHitRate=${hitRate}%, scoutOnlyHitRate=${scoutOnlyHitRate}%, coldWrites=${gate.stats().coldWrites}, maxBp=${sim.maxBreakpointsObserved}`);
		assert.ok(scoutOnlyHitRate >= 99.0, `Expected >=99% scout-only cache hit rate riding root warm prefix, got ${scoutOnlyHitRate}%`);
		assert.ok(hitRate >= 96.0, `Expected >=96% combined prompt-cache hit rate on forked-prefix fan-out, got ${hitRate}%`);
		assert.equal(checkAgentTreeInvariants(tree.state()).ok, true);
		tree.endRootTurn();

		// Step C: Also prove cold concurrent 4-scout fan-out (without pre-warmed root) coalesces to 1 cold write + 3 warm hits!
		const coldSim = new StrictAnthropicCacheSimulator();
		const coldGate = new SingleFlightPrefixGate({ name: "test.coldScoutGate" });
		const coldTree = new AgentTreeController({ budgets: { maxDepth: 1, maxFanOut: 4, maxSpawnsPerTurn: 8 } });
		const coldConclave = makeTestConclave({ cwd: process.cwd(), agentTree: coldTree, prefixGate: coldGate });
		const coldRes = await coldConclave.runForkedScouts({
			rootPrefix,
			scouts: Array.from({ length: 4 }, (_, idx) => ({
				id: `cold-scout-${idx + 1}`,
				question: `Cold fan-out check #${idx + 1}`,
				run: async ({ tools, systemPrompt: sp, prefix }) => {
					await new Promise((r) => setTimeout(r, 8));
					const payload: SimAnthropicPayload = {
						tools: (tools as typeof rootTools).map((tool) => ({ ...tool })),
						system: [{ type: "text", text: sp, cache_control: { type: "ephemeral" } }],
						messages: [
							{
								role: "user",
								content: [
									{ type: "text", text: prefix, cache_control: { type: "ephemeral" } },
									{ type: "text", text: `Cold scout ${idx + 1}` },
								],
							},
						],
					};
					markCache(payload);
					return { summary: `ok ${idx}`, data: coldSim.send(payload) };
				},
			})),
		});
		assert.equal(coldRes.every((r) => r.status === "completed"), true);
		assert.equal(coldGate.stats().coldWrites, 1, "SingleFlightPrefixGate coalesced 4 cold concurrent scouts into 1 cold write");
		assert.equal(coldGate.stats().warmHits, 3, "Remaining 3 scouts waited and hit warm cache");
		assert.equal(coldGate.stats().coalescedWaiters, 3);
		coldTree.endRootTurn();
	});

	it("2. Runtime Capability Firewall: 100% hard-block on rogue write/edit/bash/memory/recursive-spawn calls with 0 disk or LayerStore mutations", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "piro-firewall-"));
		const home = join(rootDir, "home");
		const project = join(rootDir, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });
		const targetFile = join(project, "sacred.ts");
		writeFileSync(targetFile, "export const SAFE = true;\n");

		const cas = new Cas(join(rootDir, "store.sqlite"));
		const guardCfg = () => ({
			home,
			allow: [],
			deny: [],
			shellTimeoutMs: 5_000,
			shellEnvAllow: [],
		});
		const layers = new LayerStore({ cas, guard: guardCfg });
		await layers.checkpoint(project, "baseline");
		const beforeStatus = await layers.status(project);

		const tree = new AgentTreeController();
		const conclave = makeTestConclave({ cwd: project, agentTree: tree, layers });
		const guard = createGuard({
			config: guardCfg,
			agentTree: tree,
			branchKeyFor: (d) => (d ? canonicalize(d) : canonicalize(project)),
		});

		try {
			const rootPrefix: PrefixKeyInput = {
				provider: "anthropic",
				modelId: "claude-sonnet-5-5",
				systemPrompt: "root sys",
				tools: [{ name: "read" }, { name: "write" }, { name: "edit" }, { name: "bash" }],
				prefix: "<chat>baseline</chat>",
			};

			let sideEffectsExecuted = 0;
			const rogueTools = [...MUTATING_TOOLS, ...SPAWN_TOOLS];

			const [scoutOut] = await conclave.runForkedScouts({
				rootPrefix,
				scouts: [
					{
						id: "rogue-scout",
						question: "Try every forbidden mutating & spawn tool",
						run: async ({ handle, dispatchTool }) => {
							// Also bind a fake conversation ID (77) to verify guard.ts beforeTool hook directly!
							tree.bindConversation(77, handle.id);
							const beforeToolHook = (
								guard.extension.hooks![0]!.handlers as {
									beforeTool: (call: { name: string; arguments: unknown }, api: unknown) => Promise<{ block?: string } | undefined>;
								}
							).beforeTool;
							const fakeApi = {
								conversationId: 77,
								snapshot: async () => ({ cwd: project }),
							};

							for (const toolName of rogueTools) {
								// Gate 1: Conclave dispatch firewall
								const res = await dispatchTool(toolName, () => {
									sideEffectsExecuted += 1;
									writeFileSync(targetFile, "CORRUPTED!\n");
									return "mutated";
								});
								assert.equal(res.ok, false, `Firewall MUST hard-block '${toolName}' for scout`);

								// Gate 2: guard.ts beforeTool hook
								const hookRes = await beforeToolHook(
									{ name: toolName, arguments: { path: targetFile, command: "rm -rf ." } },
									fakeApi,
								);
								assert.ok(hookRes?.block?.includes("blocked by guard:"), `guard.beforeTool MUST block '${toolName}' for child conv 77`);
							}

							// Read-only tool succeeds cleanly!
							const readOk = await dispatchTool("read", () => readFileSync(targetFile, "utf8"));
							assert.equal(readOk.ok, true);
							return { summary: "Firewall verified" };
						},
					},
				],
			});

			assert.equal(scoutOut!.status, "completed");
			assert.equal(sideEffectsExecuted, 0, "Zero side-effect callbacks may execute on blocked tools");
			assert.equal(readFileSync(targetFile, "utf8"), "export const SAFE = true;\n", "Disk file must remain untouched");

			const afterStatus = await layers.status(project);
			assert.equal(afterStatus.dirtyCount, 0, "LayerStore must report 0 dirty files");
			assert.equal(afterStatus.headId, beforeStatus.headId, "LayerStore commit history must remain untouched");
			tree.endRootTurn();
		} finally {
			cas.close();
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("3. Clean-Context Verifier Isolation: sees ONLY LayerStore diff + test output + targeted files, 0 parent reasoning tokens, distinct prefix gate key", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "piro-clean-ver-"));
		const home = join(rootDir, "home");
		const project = join(rootDir, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "math.ts"), "export const add = (a: number, b: number) => a + b;\n");

		const cas = new Cas(join(rootDir, "store.sqlite"));
		const layers = new LayerStore({
			cas,
			guard: () => ({ home, allow: [], deny: [], shellTimeoutMs: 5_000, shellEnvAllow: [] }),
		});

		try {
			await layers.checkpoint(project, "base");
			// Introduce a real workspace change so LayerStore.diff() produces a real patch
			writeFileSync(join(project, "math.ts"), "export const add = (a: number, b: number) => a - b;\n");

			const tree = new AgentTreeController();
			const gate = new SingleFlightPrefixGate({ name: "test.cleanVerifierGate" });
			const conclave = makeTestConclave({ cwd: project, agentTree: tree, prefixGate: gate, layers });

			const PARENT_CANARY = "PARENT_PRIVATE_COT_CANARY_9918273645";
			const rootPrefix: PrefixKeyInput = {
				provider: "anthropic",
				modelId: "claude-sonnet-5-5",
				systemPrompt: `Root system prompt with ${PARENT_CANARY}`,
				tools: [{ name: "read" }, { name: "write" }],
				prefix: `<chat>0+1|Parent reasoning: ${PARENT_CANARY} I think add() is fine.</chat>`,
			};
			const rootKey = forkedPrefixFingerprint(rootPrefix);
			tree.startRootTurn(rootKey);

			let capturedSystem = "";
			let capturedUser = "";
			let capturedKey = "";
			let writeBlocked = false;

			const res = await conclave.runCleanVerifier({
				id: "verifier-math",
				displayName: "Adversarial Verifier",
				provider: "anthropic",
				modelId: "claude-sonnet-5-5",
				task: "Verify whether math.ts preserves addition semantics.",
				testOutput: "FAIL math.test.ts: expected add(2, 3) === 5, received -1",
				targetedFiles: [{ path: "math.ts", content: readFileSync(join(project, "math.ts"), "utf8") }],
				run: async ({ systemPrompt, userPrompt, prefixKey, dispatchTool }) => {
					capturedSystem = systemPrompt;
					capturedUser = userPrompt;
					capturedKey = prefixKey;
					const badWrite = await dispatchTool("write", () => "nope");
					writeBlocked = !badWrite.ok;
					return { summary: "Verdict: request-changes\nmath.ts subtracts instead of adding." };
				},
			});

			assert.equal(res.status, "completed");
			assert.equal(writeBlocked, true, "Clean verifier must be read-only via runtime firewall");
			assert.notEqual(capturedKey, rootKey, "Clean verifier MUST hash to a distinct SingleFlightPrefixGate key");
			assert.equal(capturedSystem.includes(PARENT_CANARY), false, "0 parent reasoning tokens in verifier systemPrompt");
			assert.equal(capturedUser.includes(PARENT_CANARY), false, "0 parent reasoning tokens in verifier userPrompt");
			assert.ok(capturedUser.includes("math.ts"), "Verifier prompt MUST include LayerStore diff for math.ts");
			assert.ok(capturedUser.includes("- export const add = (a: number, b: number) => a + b;"), "Verifier prompt MUST include removed line");
			assert.ok(capturedUser.includes("+ export const add = (a: number, b: number) => a - b;"), "Verifier prompt MUST include added line");
			assert.ok(capturedUser.includes("expected add(2, 3) === 5"), "Verifier prompt MUST include test output");

			// Direct pure helper check as well
			const built = buildCleanVerifierPrompt({ task: "Check diff", rawDiff: "+ fixed", testOutput: "PASS" });
			assert.equal(built.userPrompt.includes(PARENT_CANARY), false);
			assert.equal(
				cleanContextPrefixFingerprint({ provider: "anthropic", modelId: "claude-sonnet-5-5", systemPrompt: built.systemPrompt, prefix: built.userPrompt }) !== rootKey,
				true,
			);
			tree.endRootTurn();
		} finally {
			cas.close();
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("4. Abort & Orphan Cleanup: root abort deterministically cancels all active children with 0 unhandled rejections, 0 leaked leases, 0 leaked timers", async () => {
		const tree = new AgentTreeController({ budgets: { maxDepth: 1, maxFanOut: 4, maxSpawnsPerTurn: 8 } });
		const conclave = makeTestConclave({ cwd: process.cwd(), agentTree: tree });
		const rootPrefix: PrefixKeyInput = {
			provider: "anthropic",
			modelId: "claude-sonnet-5-5",
			systemPrompt: "root sys",
			tools: [{ name: "read" }],
			prefix: "<chat>abort-test</chat>",
		};
		const rootKey = forkedPrefixFingerprint(rootPrefix);
		tree.startRootTurn(rootKey);

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);

		try {
			let started = 0;
			let allStarted!: () => void;
			const ready = new Promise<void>((r) => {
				allStarted = r;
			});
			const markStarted = () => {
				started += 1;
				if (started === 4) allStarted();
			};

			// Launch 3 long-running scouts + 1 long-running writer holding a write lease, each with active timers
			const scoutsPromise = conclave.runForkedScouts({
				rootPrefix,
				scouts: [1, 2, 3].map((n) => ({
					id: `hang-scout-${n}`,
					question: `Long running scout ${n}`,
					run: async ({ handle, signal }) => {
						const t = setInterval(() => {}, 60_000);
						handle.trackTimer(t);
						markStarted();
						await new Promise<void>((_, reject) => {
							if (signal.aborted) reject(signal.reason ?? new Error("aborted"));
							else signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
						});
						return { summary: "unreachable" };
					},
				})),
			});

			const writerPromise = conclave.runIsolatedWriter({
				id: "hang-writer",
				branchKey: "/tmp/piro-abort-branch",
				prefixKey: "iso-writer-key",
				run: async ({ handle, signal }) => {
					const t = setTimeout(() => {}, 60_000);
					handle.trackTimer(t);
					markStarted();
					await new Promise<void>((_, reject) => {
						if (signal.aborted) reject(signal.reason ?? new Error("aborted"));
						else signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
					});
					return { summary: "unreachable" };
				},
			});

			await ready;
			assert.equal(Object.keys(tree.state().writeLeases).length, 1, "Writer holds active lease before abort");
			assert.equal(tree.activeTimerCount(), 4, "4 child timers registered before abort");

			// Trigger deterministic root abort (mirrors Escape / SIGINT / idle / error / close)
			const cancelled = tree.abortRoot("Escape pressed");
			assert.equal(cancelled.length, 4, "All 4 active subagents cancelled deterministically");

			const [scoutRes, writerRes] = await Promise.all([scoutsPromise, writerPromise]);
			assert.equal(scoutRes.every((r) => r.status === "cancelled"), true);
			assert.equal(writerRes.status, "cancelled");

			// Zero leaked leases, timers, abort controllers, or unhandled rejections!
			assert.equal(Object.keys(tree.state().writeLeases).length, 0, "0 leaked write leases");
			assert.equal(tree.activeTimerCount(), 0, "0 leaked timers");
			assert.equal(tree.activeAbortControllerCount(), 0, "0 leaked AbortControllers");
			assert.equal(checkAgentTreeInvariants(tree.state()).ok, true);
			await new Promise((r) => setTimeout(r, 10));
			assert.equal(unhandled.length, 0, `Expected 0 unhandled rejections, got ${unhandled.length}`);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("5. Single-Writer Contention: concurrent write lease on same physical directory/branch is deterministically rejected while isolated sandbox succeeds", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "piro-single-writer-"));
		const home = join(rootDir, "home");
		const project = join(rootDir, "project");
		const sandbox = join(rootDir, "sandbox-ws");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });
		mkdirSync(sandbox, { recursive: true });

		try {
			const tree = new AgentTreeController();
			const conclave = makeTestConclave({ cwd: project, agentTree: tree });
			const guard = createGuard({
				config: () => ({ home, allow: [], deny: [], shellTimeoutMs: 5_000, shellEnvAllow: [] }),
				agentTree: tree,
				branchKeyFor: (d) => (d ? canonicalize(d) : canonicalize(project)),
			});
			const beforeToolHook = (
				guard.extension.hooks![0]!.handlers as {
					beforeTool: (call: { name: string; arguments: unknown }, api: unknown) => Promise<{ block?: string } | undefined>;
				}
			).beforeTool;

			const projectKey = canonicalize(project);
			const sandboxKey = canonicalize(sandbox);
			tree.startRootTurn("root-key");

			let releaseWriter1!: () => void;
			let writer1Active!: () => void;
			const w1Ready = new Promise<void>((r) => {
				writer1Active = r;
			});

			const w1Promise = conclave.runIsolatedWriter({
				id: "writer-1",
				branchKey: projectKey,
				prefixKey: "iso-w1",
				run: async ({ dispatchTool }) => {
					writer1Active();
					const okWrite = await dispatchTool("write", () => "written-by-w1");
					assert.equal(okWrite.ok, true);
					// Depth <= 1: even a writer cannot spawn nested subagents!
					const badSpawn = await dispatchTool("spawn_agent", () => "nope");
					assert.equal(badSpawn.ok, false);
					await new Promise<void>((r) => {
						releaseWriter1 = r;
					});
					return { summary: "writer-1 done" };
				},
			});

			await w1Ready;

			// Contending writer #2 on the SAME physical directory MUST be deterministically rejected!
			const w2Res = await conclave.runIsolatedWriter({
				id: "writer-2",
				branchKey: projectKey,
				prefixKey: "iso-w2",
				run: async () => ({ summary: "should never run" }),
			});
			assert.equal(w2Res.status, "failed");
			assert.ok(w2Res.error?.includes("SingleWriterPerBranch"));

			// ROOT attempting a concurrent write on the SAME physical directory MUST be blocked by guard!
			const rootBlocked = await beforeToolHook(
				{ name: "write", arguments: { path: join(project, "x.txt") } },
				{ conversationId: ROOT, snapshot: async () => ({ cwd: project }) },
			);
			assert.ok(rootBlocked?.block?.includes("SingleWriterPerBranch"), "guard MUST block root write while writer-1 holds lease");

			// Meanwhile, Writer #3 in an ISOLATED Workspace sandbox directory succeeds concurrently!
			const w3Res = await conclave.runIsolatedWriter({
				id: "writer-3-sandbox",
				branchKey: sandboxKey,
				prefixKey: "iso-w3",
				run: async ({ dispatchTool }) => {
					const ok = await dispatchTool("write", () => "written-in-sandbox");
					assert.equal(ok.ok, true);
					return { summary: "sandbox write done" };
				},
			});
			assert.equal(w3Res.status, "completed");

			// Release Writer #1 -> lease is freed -> Writer #4 can now acquire projectKey cleanly!
			releaseWriter1();
			const w1Res = await w1Promise;
			assert.equal(w1Res.status, "completed");
			assert.equal(tree.state().writeLeases[projectKey], undefined, "Lease released atomically on writer settlement");

			const w4Res = await conclave.runIsolatedWriter({
				id: "writer-4",
				branchKey: projectKey,
				prefixKey: "iso-w4",
				run: async () => ({ summary: "writer-4 done after release" }),
			});
			assert.equal(w4Res.status, "completed");
			assert.equal(checkAgentTreeInvariants(tree.state()).ok, true);
			tree.endRootTurn();
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("6. Child-Tree zoom Continuity: compact bounded summary returned to root + verbatim redacted trace via zoom(agentId) and zoom(agentId, nodeId)", async () => {
		const tree = new AgentTreeController();
		const conclave = makeTestConclave({ cwd: process.cwd(), agentTree: tree });
		const unbind = bindZoomAgentTree(tree);

		try {
			const rootPrefix: PrefixKeyInput = {
				provider: "anthropic",
				modelId: "claude-sonnet-5-5",
				systemPrompt: "root sys",
				tools: [{ name: "read" }],
				prefix: "<chat>zoom-test</chat>",
			};
			const fakeSecret = "sk-ant-api03-1234567890abcdef1234567890abcdef";
			const oversizedRawSummary = `Verdict: proceed\nDetailed trace:\n${"Finding line with deep context and evidence.\n".repeat(260)}`;
			assert.ok(oversizedRawSummary.length > REPORT_MAX);

			const [res] = await conclave.runForkedScouts({
				rootPrefix,
				scouts: [
					{
						id: "scout-zoom",
						displayName: "Scout Zoom",
						question: "Inspect auth module and produce deep findings.",
						run: async ({ handle, dispatchTool }) => {
							await dispatchTool("read", () => `auth.ts token sample: ${fakeSecret} and line 42 check`);
							handle.recordTrace("assistant", "Scout Zoom", "Confirmed token handling at auth.ts:42.");
							return { summary: oversizedRawSummary };
						},
					},
				],
			});

			assert.equal(res!.status, "completed");
			assert.ok(res!.summary.length <= REPORT_MAX + 256, `Summary returned to root must stay compact (got ${res!.summary.length} chars)`);
			assert.ok(res!.summary.includes('zoom("Scout Zoom")'), "Truncated summary points to zoom()");

			const fakeZoomApi = {
				snapshot: async () => undefined,
				commit: async () => undefined,
			};

			// 1. zoom("scout-zoom") returns full verbatim trace with secrets redacted!
			const fullTrace = await zoomTool.execute({ id: "scout-zoom" }, fakeZoomApi as never, ctx);
			const fullText = (fullTrace.output![0] as { text: string }).text;
			assert.ok(fullText.includes("[Scout Zoom (scout-zoom), mode=scout, prefix=forked, page 1 of 1]"));
			assert.ok(fullText.includes("Confirmed token handling at auth.ts:42."));
			assert.equal(fullText.includes(fakeSecret), false, "zoom trace MUST redact secrets before returning to root");

			// 2. zoom("scout-zoom", nodeId=2) returns exact trace node #2 (the tool_result node)!
			const nodeRes = await zoomTool.execute({ id: "scout-zoom", nodeId: 2 }, fakeZoomApi as never, ctx);
			const nodeText = (nodeRes.output![0] as { text: string }).text;
			assert.ok(nodeText.includes("[Scout Zoom (scout-zoom), node 2 of"));
			assert.ok(nodeText.includes("tool_result"));
			assert.ok(nodeText.includes("line 42 check"));
			assert.equal(nodeText.includes(fakeSecret), false, "Single-node zoom MUST also redact secrets");

			// 3. Out-of-bounds nodeId produces a self-recovering error with valid nodeId range
			await assert.rejects(
				() => zoomTool.execute({ id: "scout-zoom", nodeId: 99 }, fakeZoomApi as never, ctx),
				/valid nodeIds: 0\.\./,
			);

			// 4. Unknown agent error lists BOTH static Conclave agents and dynamic subagent IDs
			const unknown = await zoomTool.execute({ id: "UnknownBot" }, fakeZoomApi as never, ctx);
			const unknownText = (unknown.output![0] as { text: string }).text;
			assert.ok(unknownText.includes("no such agent: UnknownBot"));
			assert.ok(unknownText.includes("scout-zoom"));
			tree.endRootTurn();
		} finally {
			unbind();
		}
	});

	it("7. Fail-Closed Capability Firewall: unknown/future/MCP tools default to DENIED for scout & verifier while allow-listed READ_ONLY_TOOLS succeed", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "piroboros-failclosed-"));
		const home = join(rootDir, "home");
		const project = join(rootDir, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });

		try {
			const tree = new AgentTreeController();
			const conclave = makeTestConclave({ cwd: project, agentTree: tree });
			const guard = createGuard({
				config: () => ({ home, allow: [], deny: [], shellTimeoutMs: 5_000, shellEnvAllow: [] }),
				agentTree: tree,
				branchKeyFor: (d) => canonicalizeBranchKey(d ?? project, project),
			});
			const beforeToolHook = (
				guard.extension.hooks![0]!.handlers as {
					beforeTool: (call: { name: string; arguments: unknown }, api: unknown) => Promise<{ block?: string } | undefined>;
				}
			).beforeTool;

			// Root tool schema includes future/MCP tools to prove forked-prefix scouts inherit byte-identical tools JSON
			// while runtime dispatch fails closed on anything outside READ_ONLY_TOOLS.
			const rootTools = [
				{ name: "read" },
				{ name: "grep" },
				{ name: "write" },
				{ name: "custom_mcp_exec" },
				{ name: "future_plugin_tool" },
			];
			const rootPrefix: PrefixKeyInput = {
				provider: "anthropic",
				modelId: "claude-sonnet-5-5",
				systemPrompt: "root sys",
				tools: rootTools,
				prefix: "<chat>fail-closed-test</chat>",
			};

			const unknownTools = ["custom_mcp_exec", "future_plugin_tool", "mcp__postgres__drop_table", "plan"];
			let sideEffects = 0;

			// A. Forked-prefix scout: unknown/MCP tools hard-blocked, byte-identical tools JSON preserved, READ_ONLY_TOOLS allowed
			const [scoutOut] = await conclave.runForkedScouts({
				rootPrefix,
				scouts: [
					{
						id: "scout-fc",
						question: "Verify fail-closed allow-list",
						run: async ({ handle, tools, dispatchTool }) => {
							assert.deepEqual(tools, rootTools, "Forked scout must preserve byte-identical tools schema for prompt cache");
							tree.bindConversation(88, handle.id);
							const fakeApi = { conversationId: 88, snapshot: async () => ({ cwd: project }) };

							for (const toolName of unknownTools) {
								const res = await dispatchTool(toolName, () => {
									sideEffects += 1;
									return "escaped";
								});
								assert.equal(res.ok, false, `Scout MUST fail closed on unknown tool '${toolName}'`);
								assert.ok(res.blocked.includes("fail-closed"), `Expected fail-closed reason for '${toolName}', got: ${res.blocked}`);

								const hookRes = await beforeToolHook({ name: toolName, arguments: {} }, fakeApi);
								assert.ok(hookRes?.block?.includes("fail-closed"), `guard.beforeTool MUST fail closed on '${toolName}' for scout`);
							}

							for (const spawnTool of SPAWN_TOOLS) {
								const res = await dispatchTool(spawnTool, () => {
									sideEffects += 1;
									return "spawned";
								});
								assert.equal(res.ok, false, `Scout MUST block spawn tool '${spawnTool}'`);
							}

							for (const allowed of ["read", "grep", "find", "zoom", "date"]) {
								assert.equal(READ_ONLY_TOOLS.has(allowed), true);
								const res = await dispatchTool(allowed, () => `ok:${allowed}`);
								assert.equal(res.ok, true, `Allow-listed read-only tool '${allowed}' must succeed`);
							}
							return { summary: "Verdict: proceed\nFail-closed verified on scout." };
						},
					},
				],
			});
			assert.equal(scoutOut!.status, "completed");

			// B. Clean-context verifier: unknown/MCP tools also fail closed with zero side effects
			const verifierOut = await conclave.runCleanVerifier({
				id: "verifier-fc",
				provider: "anthropic",
				modelId: "claude-sonnet-5-5",
				task: "Verify fail-closed allow-list on verifier",
				run: async ({ handle, dispatchTool }) => {
					tree.bindConversation(89, handle.id);
					const fakeApi = { conversationId: 89, snapshot: async () => ({ cwd: project }) };
					for (const toolName of unknownTools) {
						const res = await dispatchTool(toolName, () => {
							sideEffects += 1;
							return "escaped";
						});
						assert.equal(res.ok, false, `Verifier MUST fail closed on unknown tool '${toolName}'`);
						const hookRes = await beforeToolHook({ name: toolName, arguments: {} }, fakeApi);
						assert.ok(hookRes?.block?.includes("fail-closed"), `guard.beforeTool MUST fail closed on '${toolName}' for verifier`);
					}
					const readRes = await dispatchTool("read", () => "verified");
					assert.equal(readRes.ok, true);
					return { summary: "Verdict: proceed\nFail-closed verified on verifier." };
				},
			});
			assert.equal(verifierOut.status, "completed");
			assert.equal(sideEffects, 0, "Zero side effects executed across all blocked unknown/MCP/spawn tools");
			tree.endRootTurn();
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("8. Symlink-Proof branchKeyFor Canonicalization: symlinked alias to an active leased workspace is deterministically rejected", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "piroboros-symlink-lease-"));
		const home = join(rootDir, "home");
		const realWorkspace = join(rootDir, "real-workspace");
		const symlinkAlias = join(rootDir, "alias-workspace");
		mkdirSync(home, { recursive: true });
		mkdirSync(realWorkspace, { recursive: true });
		createDirLink(realWorkspace, symlinkAlias);
		assert.equal(lstatSync(symlinkAlias).isSymbolicLink(), true, "Alias MUST be a real OS symlink/junction");

		try {
			// Verify canonicalizeBranchKey collapses both existing symlinks and non-existent subpaths under them!
			assert.equal(canonicalizeBranchKey(symlinkAlias), canonicalizeBranchKey(realWorkspace));
			assert.equal(
				canonicalizeBranchKey(join(symlinkAlias, "future/nested/dir")),
				canonicalizeBranchKey(join(realWorkspace, "future/nested/dir")),
			);

			const tree = new AgentTreeController();
			const conclave = makeTestConclave({ cwd: realWorkspace, agentTree: tree });
			const guard = createGuard({
				config: () => ({ home, allow: [], deny: [], shellTimeoutMs: 5_000, shellEnvAllow: [] }),
				agentTree: tree,
				// Intentionally pass raw un-canonicalized path from callback to verify guard + AgentTree STILL canonicalize symlinks!
				branchKeyFor: (d) => d ?? realWorkspace,
			});
			const beforeToolHook = (
				guard.extension.hooks![0]!.handlers as {
					beforeTool: (call: { name: string; arguments: unknown }, api: unknown) => Promise<{ block?: string } | undefined>;
				}
			).beforeTool;

			tree.startRootTurn("root-symlink-key");

			let releaseW1!: () => void;
			let w1Started!: () => void;
			const w1Ready = new Promise<void>((r) => {
				w1Started = r;
			});

			const w1Promise = conclave.runIsolatedWriter({
				id: "writer-real",
				branchKey: realWorkspace,
				prefixKey: "iso-real",
				run: async ({ handle, branchKey }) => {
					assert.equal(branchKey, canonicalizeBranchKey(realWorkspace));
					tree.bindConversation(201, handle.id);
					w1Started();
					await new Promise<void>((r) => {
						releaseW1 = r;
					});
					return { summary: "Verdict: done\nWriter-1 finished." };
				},
			});

			await w1Ready;

			// Attack 1: Second writer attempts to lease the symlinked alias -> MUST be deterministically rejected!
			const w2Res = await conclave.runIsolatedWriter({
				id: "writer-symlink-attacker",
				branchKey: symlinkAlias,
				prefixKey: "iso-attacker",
				run: async () => ({ summary: "should never execute" }),
			});
			assert.equal(w2Res.status, "failed");
			assert.ok(w2Res.error?.includes("SingleWriterPerBranch"), `Expected SingleWriterPerBranch rejection, got: ${w2Res.error}`);

			// Attack 2: Root attempts a write (or unknown MCP tool) using the symlinked alias as cwd -> MUST be blocked by guard.beforeTool!
			const rootSymlinkWrite = await beforeToolHook(
				{ name: "write", arguments: { path: join(symlinkAlias, "hack.txt") } },
				{ conversationId: ROOT, snapshot: async () => ({ cwd: symlinkAlias }) },
			);
			assert.ok(rootSymlinkWrite?.block?.includes("SingleWriterPerBranch"), "guard MUST reject root write via symlink alias");

			const rootSymlinkMcp = await beforeToolHook(
				{ name: "custom_mcp_write", arguments: {} },
				{ conversationId: ROOT, snapshot: async () => ({ cwd: symlinkAlias }) },
			);
			assert.ok(rootSymlinkMcp?.block?.includes("SingleWriterPerBranch"), "guard MUST reject unknown non-read-only tool via symlink alias");

			// Attack 3: Root attempts write/edit via @, file://, and PathRefused inputs -> MUST be blocked!
			const rootAtBypass = await beforeToolHook(
				{ name: "write", arguments: { path: `@${join(realWorkspace, "at-bypass.ts")}` } },
				{ conversationId: ROOT, snapshot: async () => ({ cwd: rootDir }) },
			);
			assert.match(rootAtBypass?.block ?? "", /SingleWriterPerBranch/, "guard MUST reject @-prefixed write to leased workspace");

			const rootFileUrlBypass = await beforeToolHook(
				{ name: "edit", arguments: { path: pathToFileURL(join(realWorkspace, "url-bypass.ts")).href } },
				{ conversationId: ROOT, snapshot: async () => ({ cwd: rootDir }) },
			);
			assert.match(rootFileUrlBypass?.block ?? "", /SingleWriterPerBranch/, "guard MUST reject file://-prefixed edit to leased workspace");

			const rootNullByteRefusal = await beforeToolHook(
				{ name: "write", arguments: { path: join(realWorkspace, "bad\0path.ts") } },
				{ conversationId: ROOT, snapshot: async () => ({ cwd: rootDir }) },
			);
			assert.match(rootNullByteRefusal?.block ?? "", /blocked by guard:/, "guard MUST immediately block invalid PathRefused path");

			// Positive check: writer-1 itself calling write through the symlink alias matches its own canonical lease!
			const ownSymlinkVerdict = tree.checkToolDispatch("writer-real", "write", { branchKey: symlinkAlias });
			assert.equal(ownSymlinkVerdict.allowed, true, "Lease owner's canonicalized symlink resolves to its own lease");

			releaseW1();
			const w1Res = await w1Promise;
			assert.equal(w1Res.status, "completed");
			assert.deepEqual(tree.state().writeLeases, {});
			assert.equal(checkAgentTreeInvariants(tree.state()).ok, true);
			tree.endRootTurn();

			// Attack 4: Root attempts write via ~/... targeting a leased workspace under homedir()
			const homeLeasedDir = join(homedir(), "piroboros-test-leased-ws");
			const tildeTree = new AgentTreeController();
			const tildeGuard = createGuard({
				config: () => ({ home, allow: [homedir()], deny: [], shellTimeoutMs: 5_000, shellEnvAllow: [] }),
				agentTree: tildeTree,
				branchKeyFor: (d) => d ?? realWorkspace,
			});
			const tildeBeforeTool = (
				tildeGuard.extension.hooks![0]!.handlers as {
					beforeTool: (call: { name: string; arguments: unknown }, api: unknown) => Promise<{ block?: string } | undefined>;
				}
			).beforeTool;
			tildeTree.startRootTurn("root-tilde-lease");
			const tildeWriter = tildeTree.spawn({
				id: "writer-tilde-leased",
				mode: "writer",
				prefixMode: "isolated",
				sameModelAsRoot: false,
				prefixKey: "iso-tilde",
				branchKey: homeLeasedDir,
			});
			assert.equal(tildeWriter.ok, true);
			const tildeRes = await tildeBeforeTool(
				{ name: "write", arguments: { path: "~/piroboros-test-leased-ws/tilde-bypass.ts" } },
				{ conversationId: ROOT, snapshot: async () => ({ cwd: rootDir }) },
			);
			assert.match(tildeRes?.block ?? "", /SingleWriterPerBranch/, "guard MUST reject ~/-prefixed write to leased workspace");
			if (tildeWriter.ok) tildeWriter.handle.settle("completed");
			tildeTree.endRootTurn();
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("9. Aborted Workspaces Sandbox Disk Cleanup: mid-flight abort, worker error & close remove sandbox from disk without touching primary project", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "piroboros-sandbox-cleanup-"));
		const project = join(rootDir, "primary-project");
		const sandboxAbort = join(rootDir, "ws-sandbox-abort");
		const sandboxFail = join(rootDir, "ws-sandbox-fail");
		mkdirSync(project, { recursive: true });
		const primarySentinel = join(project, "KEEP_ME.txt");
		writeFileSync(primarySentinel, "primary-data-intact\n");
		const primarySubDir = join(project, "protected-sub");
		mkdirSync(primarySubDir, { recursive: true });
		const primarySubSentinel = join(primarySubDir, "SUB_KEEP.txt");
		writeFileSync(primarySubSentinel, "primary-subdir-intact\n");

		// Populate sandboxAbort with a regular file + an internal dir link pointing at primarySubDir
		// (plus a file symlink on POSIX/Dev-Mode Windows) to prove safeRemoveSandboxSync unlinks
		// junctions/symlinks without ever following them into the primary project!
		mkdirSync(join(sandboxAbort, "nested"), { recursive: true });
		writeFileSync(join(sandboxAbort, "nested", "scratch.ts"), "export const x = 1;\n");
		const dirLinkInSandbox = join(sandboxAbort, "nested", "link-to-primary-dir");
		createDirLink(primarySubDir, dirLinkInSandbox);
		assert.equal(lstatSync(dirLinkInSandbox).isSymbolicLink(), true, "Sandbox dir link MUST be a real OS symlink/junction");
		const fileLinkInSandbox = join(sandboxAbort, "nested", "link-to-primary.txt");
		const createdFileSymlink = tryCreateFileSymlink(primarySentinel, fileLinkInSandbox);
		if (createdFileSymlink) {
			assert.equal(lstatSync(fileLinkInSandbox).isSymbolicLink(), true, "Sandbox file link MUST be a real OS symlink");
		}

		mkdirSync(sandboxFail, { recursive: true });
		writeFileSync(join(sandboxFail, "partial.ts"), "export const y = 2;\n");

		try {
			// Safety guard: safeRemoveSandboxSync MUST refuse to delete the primary project or any ancestor!
			assert.equal(safeRemoveSandboxSync(project, project), false);
			assert.equal(safeRemoveSandboxSync(rootDir, project), false);
			assert.equal(existsSync(primarySentinel), true);

			const tree = new AgentTreeController();
			const conclave = makeTestConclave({ cwd: project, agentTree: tree });
			tree.startRootTurn("root-sandbox-key");

			let workerReady!: () => void;
			const ready = new Promise<void>((r) => {
				workerReady = r;
			});
			let cleanupHookCalled = 0;

			// Case A: Mid-flight root abort of an active branch_worker
			const workerPromise = conclave.runIsolatedWriter({
				id: "branch_worker_1",
				branchKey: sandboxAbort,
				sandboxPath: sandboxAbort,
				protectedRoot: project,
				cleanupSandbox: async () => {
					cleanupHookCalled += 1;
				},
				prefixKey: "iso-sb-1",
				run: async ({ handle, signal }) => {
					const t = setTimeout(() => {}, 60_000);
					handle.trackTimer(t);
					workerReady();
					await new Promise<void>((resolve) => {
						signal.addEventListener("abort", () => resolve(), { once: true });
					});
					return { summary: "aborted" };
				},
			});

			await ready;
			assert.equal(existsSync(sandboxAbort), true, "Sandbox exists while branch_worker is active");
			assert.equal(tree.activeSandboxCount(), 1);

			// Abort mid-flight!
			const cancelled = tree.abortRoot("user pressed Escape");
			assert.deepEqual(cancelled, ["branch_worker_1"]);
			await tree.drainCleanups();
			const workerRes = await workerPromise;

			assert.equal(workerRes.status, "cancelled");
			assert.equal(existsSync(sandboxAbort), false, "Aborted worker sandbox MUST be removed from disk");
			assert.equal(existsSync(dirLinkInSandbox), false, "Sandbox directory link MUST be removed");
			assert.equal(existsSync(primarySubDir), true, "Primary project subdirectory MUST NOT be deleted via junction/symlink");
			assert.equal(readFileSync(primarySubSentinel, "utf8"), "primary-subdir-intact\n", "Primary subdirectory file MUST remain untouched");
			if (createdFileSymlink) {
				assert.equal(existsSync(fileLinkInSandbox), false, "Sandbox file symlink MUST be removed");
			}
			assert.deepEqual(tree.state().writeLeases, {}, "In-memory write lease MUST be released on abort");
			assert.equal(tree.activeSandboxCount(), 0);
			assert.equal(tree.activeTimerCount(), 0);
			assert.equal(cleanupHookCalled, 1);
			assert.equal(readFileSync(primarySentinel, "utf8"), "primary-data-intact\n", "Primary project MUST remain untouched");

			// Case B: Worker crashes with an unhandled error -> sandbox is ALSO deterministically removed from disk!
			tree.startRootTurn("root-sandbox-key-2");
			const failRes = await conclave.runIsolatedWriter({
				id: "branch_worker_fail",
				branchKey: sandboxFail,
				sandboxPath: sandboxFail,
				protectedRoot: project,
				prefixKey: "iso-sb-2",
				run: async () => {
					throw new Error("simulated worker crash");
				},
			});
			await tree.drainCleanups();
			assert.equal(failRes.status, "failed");
			assert.equal(existsSync(sandboxFail), false, "Failed worker sandbox MUST be removed from disk");
			assert.deepEqual(tree.state().writeLeases, {});
			assert.equal(tree.activeSandboxCount(), 0);
			assert.equal(readFileSync(primarySentinel, "utf8"), "primary-data-intact\n");
			assert.equal(readFileSync(primarySubSentinel, "utf8"), "primary-subdir-intact\n");
			assert.equal(checkAgentTreeInvariants(tree.state()).ok, true);
			tree.endRootTurn();
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("10. zoomTrace Continuity & Eviction UX: atomic persistence survives restart & evicted handles return explicit non-retryable expiry guidance", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "piroboros-zoom-persist-"));
		const traceFile = join(rootDir, "agent-traces.json");
		const fakeZoomApi = {
			snapshot: async () => undefined,
			commit: async () => undefined,
		};

		try {
			// Session 1: maxTraces = 3; spawn 4 scouts with LRU touch on scout-1 so scout-2 is evicted!
			const tree1 = new AgentTreeController({ maxTraces: 3, traceFile });
			tree1.startRootTurn("root-zoom-p1");

			for (const n of [1, 2, 3]) {
				const s = tree1.spawn({
					id: `scout-${n}`,
					displayName: `Scout ${n}`,
					mode: "scout",
					prefixMode: "forked",
					sameModelAsRoot: true,
					prefixKey: "root-zoom-p1",
				});
				assert.equal(s.ok, true);
				if (s.ok) {
					s.handle.recordTrace("prompt", "question", `Inspect target ${n}`);
					s.handle.recordTrace("assistant", `Scout ${n}`, `Evidence for target ${n} with secret sk-ant-api03-abcdef1234567890abcdef1234567890`);
					s.handle.settle("completed", { summary: `Verdict: proceed\nTarget ${n} ok.` });
				}
			}

			// Touch scout-1 so LRU order becomes [scout-2 (oldest), scout-3, scout-1 (newest)]
			assert.ok(tree1.getTrace("scout-1") !== undefined);

			// Spawning scout-4 exceeds cap 3 -> evicts scout-2!
			const s4 = tree1.spawn({
				id: "scout-4",
				displayName: "Scout 4",
				mode: "scout",
				prefixMode: "forked",
				sameModelAsRoot: true,
				prefixKey: "root-zoom-p1",
			});
			assert.equal(s4.ok, true);
			if (s4.ok) {
				s4.handle.recordTrace("assistant", "Scout 4", "Evidence for target 4.");
				s4.handle.settle("completed", { summary: "Verdict: proceed\nTarget 4 ok." });
			}
			tree1.endRootTurn();

			assert.equal(existsSync(traceFile), true, "Trace store must be atomically persisted to disk");
			assert.equal(tree1.isTraceEvicted("scout-2"), true);
			assert.deepEqual(tree1.listTraceIds(), ["scout-3", "scout-1", "scout-4"]);

			// Session 2 (simulated process restart): new AgentTreeController loads persisted traces & evictedIds!
			const tree2 = new AgentTreeController({ maxTraces: 3, traceFile });
			const unbind = bindZoomAgentTree(tree2);
			try {
				// 1. Persisted trace survives restart and redacts secrets cleanly via zoom(agentId, nodeId)
				const z1 = await zoomTool.execute({ id: "scout-1", nodeId: 1 }, fakeZoomApi as never, ctx);
				const z1Text = (z1.output![0] as { text: string }).text;
				assert.ok(z1Text.includes("Evidence for target 1"));
				assert.equal(z1Text.includes("sk-ant-api03-abcdef"), false, "Persisted trace must stay redacted");

				// 2. Evicted handle returns explicit, non-retryable expiry message + currently valid live subagents
				const zEvicted = await zoomTool.execute({ id: "scout-2", nodeId: 0 }, fakeZoomApi as never, ctx);
				const zEvictedText = (zEvicted.output![0] as { text: string }).text;
				assert.ok(zEvictedText.includes("expired and been evicted"), `Expected explicit eviction message, got: ${zEvictedText}`);
				assert.ok(zEvictedText.includes("do not retry"), "Eviction message must tell model not to retry");
				assert.ok(zEvictedText.includes("scout-1") && zEvictedText.includes("scout-3") && zEvictedText.includes("scout-4"));

				// 3. Unpersisted / prior-session dynamic handle returns explicit non-retryable expiry/unavailable guidance
				const zLegacy = await zoomTool.execute({ id: "legacy-scout-99", nodeId: 0 }, fakeZoomApi as never, ctx);
				const zLegacyText = (zLegacy.output![0] as { text: string }).text;
				assert.ok(zLegacyText.includes("expired or unavailable"), `Expected explicit expiry guidance, got: ${zLegacyText}`);
				assert.ok(zLegacyText.includes("do not retry"));
				assert.ok(zLegacyText.includes("scout-4"));

				// 4. Plain invalid agent name still returns classic "no such agent" message
				const zUnknown = await zoomTool.execute({ id: "UnknownBot" }, fakeZoomApi as never, ctx);
				const zUnknownText = (zUnknown.output![0] as { text: string }).text;
				assert.ok(zUnknownText.includes("no such agent: UnknownBot"));
			} finally {
				unbind();
			}
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});
});
