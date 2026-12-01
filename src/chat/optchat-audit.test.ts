import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { markCache, normalizeAnthropicMessages, estimateTokens, type Message } from "../models.ts";
import { insertView } from "./hook.ts";
import { canonicalJson, estimatePrefixTokens, minCacheablePrefixTokens, prefixFingerprint, SingleFlightPrefixGate } from "./prefix-gate.ts";
import { clipCompactorInput, Compactor, COMPACTOR_INPUT_MAX_CHARS, tombstoneText } from "./compactor.ts";
import { emptyQueue, joinUp, LogChunkDoc, nodeKey, NodeDoc, CursorDoc, QueueDoc } from "./log.ts";
import { paginateLeafText, ZOOM_LEAF_PAGE_CHARS, zoomTool } from "./tools.ts";
import { CviewDoc, planAdvance, ViewDoc } from "./tree.ts";
import { applyBudget, MAX_ELIDE_TOKENS, MAX_TRIM_TOKENS } from "./budget.ts";
import { applyNodeSettlement } from "../state/compactor-fsm.ts";
import { NODE_TEXT_MAX, PLACEHOLDER, utf8Bytes, type Line } from "./view.ts";
import { SegmentedLruCache, LruCache } from "../web-perf.ts";
import { getAllCacheStats, getCacheStats, resetAllCacheStats } from "../cache-telemetry.ts";
import { framedRows, labelPlan, linesOf } from "../tui/app.ts";
import { ctx, type EntryRecord } from "../durable.ts";

// ============================================================================
// Deterministic Fake-Provider Prompt-Cache Simulators (Anthropic & OpenAI)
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
	tools?: Array<{ name: string; description: string; cache_control?: unknown }>;
	messages: Array<{ role: "user" | "assistant"; content: SimBlock[] }>;
}

interface ProviderCacheMetrics {
	requests: number;
	totalInputTokens: number;
	cachedInputTokens: number;
	cacheWriteTokens: number;
	uncachedInputTokens: number;
	maxBreakpointsObserved: number;
	hitRatePct: number;
}

const estimateTok = (s: string): number => Math.max(1, Math.ceil(s.length / 4));

function serializeBlockKey(prefix: string, block: SimBlock): string {
	// Exclude cache_control when hashing block bytes (matches Anthropic/OpenAI prefix semantics).
	const { cache_control: _cc, ...rest } = block;
	return `${prefix}:${JSON.stringify(rest)}`;
}

/**
 * Faithful simulator of Anthropic's Prompt Caching specification:
 * - Hard limit of 4 cache_control breakpoints across tools + system + messages (throws if >4!).
 * - Exact 20-block lookback window from each breakpoint: checks backwards at most 20 blocks
 *   for a previously written cache entry matching the exact prefix up to that block.
 * - Tracks exact cached tokens, cache-write tokens, and uncached tokens across every request.
 */
class AnthropicCacheSimulator {
	private readonly cachedPrefixes = new Set<string>();
	requests = 0;
	totalInputTokens = 0;
	cachedInputTokens = 0;
	cacheWriteTokens = 0;
	uncachedInputTokens = 0;
	maxBreakpointsObserved = 0;

	send(payload: SimAnthropicPayload): { inputTokens: number; cachedTokens: number; writeTokens: number; breakpoints: number } {
		// Strict Anthropic Messages API wire schema validation:
		// 1. Non-empty conversation starting with role "user"
		assert.ok(payload.messages.length > 0, "Anthropic schema error: messages must be non-empty");
		assert.equal(payload.messages[0]!.role, "user", "Anthropic schema error: first message must have role 'user'");

		// 2. Strict role alternation & strict tool_use -> tool_result adjacency and ordering
		for (let m = 0; m < payload.messages.length; m++) {
			const msg = payload.messages[m]!;
			assert.ok(Array.isArray(msg.content) && msg.content.length > 0, `Anthropic schema error: messages[${m}] must have non-empty content`);
			if (m > 0) {
				assert.notEqual(
					msg.role,
					payload.messages[m - 1]!.role,
					`Anthropic schema error: consecutive identical role '${msg.role}' at messages[${m - 1}] -> messages[${m}]`,
				);
			}
			if (msg.role === "assistant") {
				const toolUseIds = msg.content.filter((b) => b.type === "tool_use").map((b) => b.id);
				if (toolUseIds.length > 0) {
					const next = payload.messages[m + 1];
					assert.ok(
						next !== undefined && next.role === "user",
						`Anthropic schema error: assistant tool_use at messages[${m}] must be immediately followed by a user message`,
					);
					// Anthropic requires ALL tool_result blocks to appear at the start of the user message before any text blocks.
					let seenNonToolResult = false;
					const resultIds: string[] = [];
					for (const blk of next.content) {
						if (blk.type === "tool_result") {
							assert.equal(
								seenNonToolResult,
								false,
								`Anthropic schema error: tool_result at messages[${m + 1}] appeared after a non-tool_result block`,
							);
							assert.ok(typeof blk.tool_use_id === "string" && blk.tool_use_id.length > 0, "Anthropic schema error: tool_result missing tool_use_id");
							resultIds.push(blk.tool_use_id);
						} else {
							seenNonToolResult = true;
						}
					}
					assert.deepEqual(
						resultIds,
						toolUseIds,
						`Anthropic schema error: tool_result IDs at messages[${m + 1}] do not match assistant tool_use IDs at messages[${m}]`,
					);
				}
			} else if (msg.role === "user") {
				const hasToolResult = msg.content.some((b) => b.type === "tool_result");
				if (hasToolResult) {
					const prev = payload.messages[m - 1];
					assert.ok(
						prev !== undefined && prev.role === "assistant" && prev.content.some((b) => b.type === "tool_use"),
						`Anthropic schema error: orphaned tool_result at messages[${m}] without preceding assistant tool_use`,
					);
				}
			}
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
			if (marked) {
				breakpoints += 1;
				assert.ok(
					sys.type === "text" && typeof sys.text === "string" && sys.text.length > 0,
					`Anthropic cache error: invalid cache_control on system block type=${sys.type}`,
				);
			}
			const key = serializeBlockKey("sys", sys);
			flat.push({ key, tokens: estimateTok(key), marked });
		}
		for (const msg of payload.messages) {
			for (const blk of msg.content) {
				const marked = blk.cache_control !== undefined;
				if (marked) {
					breakpoints += 1;
					assert.notEqual(blk.type, "thinking", "Anthropic cache error: cache_control forbidden on thinking block");
					assert.notEqual(blk.type, "redacted_thinking", "Anthropic cache error: cache_control forbidden on redacted_thinking block");
					if (blk.type === "text") {
						assert.ok(typeof blk.text === "string" && blk.text.length > 0, "Anthropic cache error: cache_control forbidden on empty text block");
					}
					const isDynamicPlan =
						blk.type === "text" &&
						typeof blk.text === "string" &&
						blk.text.startsWith("<plan>\n") &&
						blk.text.endsWith("\n</plan>");
					assert.equal(isDynamicPlan, false, "Prompt-cache hygiene violation: cache_control must never land on a dynamic <plan> block");
				}
				const key = serializeBlockKey(`msg:${msg.role}`, blk);
				flat.push({ key, tokens: estimateTok(key), marked });
			}
		}

		assert.ok(breakpoints <= 4, `Anthropic hard limit violated: ${breakpoints} cache_control breakpoints (> 4)`);
		this.maxBreakpointsObserved = Math.max(this.maxBreakpointsObserved, breakpoints);

		// Compute cumulative prefix hashes & token sums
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

		// Anthropic checks each breakpoint backwards up to 20 blocks for the longest cached prefix hit.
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
		const uncachedTok = Math.max(0, totalTok - cachedTok - writeTok);

		// Commit newly marked prefixes into provider cache
		for (let i = 0; i < flat.length; i++) {
			if (flat[i]!.marked) this.cachedPrefixes.add(cumHash[i]!);
		}

		this.requests += 1;
		this.totalInputTokens += totalTok;
		this.cachedInputTokens += cachedTok;
		this.cacheWriteTokens += writeTok;
		this.uncachedInputTokens += uncachedTok;
		return { inputTokens: totalTok, cachedTokens: cachedTok, writeTokens: writeTok, breakpoints };
	}

	summary(): ProviderCacheMetrics {
		return {
			requests: this.requests,
			totalInputTokens: this.totalInputTokens,
			cachedInputTokens: this.cachedInputTokens,
			cacheWriteTokens: this.cacheWriteTokens,
			uncachedInputTokens: this.uncachedInputTokens,
			maxBreakpointsObserved: this.maxBreakpointsObserved,
			hitRatePct: this.totalInputTokens === 0 ? 100 : Math.round((this.cachedInputTokens / this.totalInputTokens) * 10_000) / 100,
		};
	}
}

/**
 * Faithful simulator of OpenAI automatic prefix prompt caching (matches longest cached prefix in 128-token blocks).
 */
class OpenAICacheSimulator {
	private readonly cachedPrefixes = new Set<string>();
	requests = 0;
	totalInputTokens = 0;
	cachedInputTokens = 0;

	send(payload: SimAnthropicPayload): { inputTokens: number; cachedTokens: number } {
		const parts: Array<{ key: string; tokens: number }> = [];
		for (const tool of payload.tools ?? []) {
			const { cache_control: _cc, ...rest } = tool;
			const s = JSON.stringify(rest);
			parts.push({ key: `t:${s}`, tokens: estimateTok(s) });
		}
		for (const sys of payload.system) {
			const key = serializeBlockKey("s", sys);
			parts.push({ key, tokens: estimateTok(key) });
		}
		for (const msg of payload.messages) {
			for (const blk of msg.content) {
				const key = serializeBlockKey(`m:${msg.role}`, blk);
				parts.push({ key, tokens: estimateTok(key) });
			}
		}
		let h = "";
		let tok = 0;
		let hitTok = 0;
		const hashes: string[] = [];
		for (const p of parts) {
			h = `${h}|${p.key}`;
			tok += p.tokens;
			hashes.push(h);
			if (this.cachedPrefixes.has(h)) hitTok = tok;
		}
		for (const prefixHash of hashes) this.cachedPrefixes.add(prefixHash);
		this.requests += 1;
		this.totalInputTokens += tok;
		this.cachedInputTokens += hitTok;
		return { inputTokens: tok, cachedTokens: hitTok };
	}

	hitRatePct(): number {
		return this.totalInputTokens === 0 ? 100 : Math.round((this.cachedInputTokens / this.totalInputTokens) * 10_000) / 100;
	}
}

/**
 * Faithful mirror of `@earendil-works/pi-ai`'s `anthropic-messages.js` `convertMessages()`:
 * - Merges consecutive `toolResult` messages into one `{ role: "user", content: [...tool_results] }` message.
 * - Does NOT merge a `user` message following a `toolResult` (or following another `user` message) —
 *   leaving exact consecutive-role normalization to piroboros's `markCache` / `normalizeAnthropicMessages`.
 * - Seeds pi-ai's default `cache_control` template on `system` and the last `user` block before `markCache` runs.
 */
function buildRawPiAiAnthropicPayload(
	systemText: string,
	tools: Array<{ name: string; description: string }>,
	messages: readonly Message[],
	withCacheRetention = true,
): SimAnthropicPayload {
	const out: Array<{ role: "user" | "assistant"; content: SimBlock[] }> = [];
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i]!;
		if (msg.role === "toolResult") {
			const toolResults: SimBlock[] = [];
			let j = i;
			while (j < messages.length && messages[j]!.role === "toolResult") {
				const tm = messages[j]!;
				const txt = Array.isArray(tm.content) ? tm.content.map((b) => (b.type === "text" ? b.text : "")).join("\n") : String(tm.content ?? "");
				toolResults.push({ type: "tool_result", tool_use_id: (tm as { toolCallId?: string }).toolCallId ?? "tc", content: txt });
				j++;
			}
			i = j - 1;
			out.push({ role: "user", content: toolResults });
		} else if (msg.role === "user") {
			const blocks: SimBlock[] = typeof msg.content === "string"
				? [{ type: "text", text: msg.content }]
				: (msg.content as Array<{ type: string; text?: string }>)
					.filter((b) => b.type === "text")
					.map((b) => ({ type: "text", text: b.text ?? "" }));
			if (blocks.length > 0) out.push({ role: "user", content: blocks });
		} else if (msg.role === "assistant") {
			const blocks: SimBlock[] = [];
			if (Array.isArray(msg.content)) {
				for (const b of msg.content as Array<{ type: string; text?: string; thinking?: string; thinkingSignature?: string; signature?: string; data?: string; id?: string; name?: string; arguments?: unknown }>) {
					if (b.type === "thinking") blocks.push({ type: "thinking", thinking: b.thinking ?? "", signature: b.thinkingSignature ?? b.signature ?? "sig" } as SimBlock);
					else if (b.type === "redacted_thinking") blocks.push({ type: "redacted_thinking", data: b.data ?? "opaque" } as SimBlock);
					else if (b.type === "text") blocks.push({ type: "text", text: b.text ?? "" });
					else if (b.type === "toolCall") blocks.push({ type: "tool_use", id: b.id, name: b.name, input: b.arguments });
				}
			}
			if (blocks.length > 0) out.push({ role: "assistant", content: blocks });
		}
	}
	const payload: SimAnthropicPayload = {
		tools: tools.map((t) => ({ ...t })),
		system: [{ type: "text", text: systemText, ...(withCacheRetention ? { cache_control: { type: "ephemeral" } } : {}) }],
		messages: out,
	};
	if (withCacheRetention && payload.messages.length > 0) {
		const last = payload.messages[payload.messages.length - 1]!;
		if (last.role === "user" && last.content.length > 0) {
			last.content[last.content.length - 1]!.cache_control = { type: "ephemeral" };
		}
	}
	return payload;
}

function toAnthropicPayload(systemText: string, tools: Array<{ name: string; description: string }>, messages: readonly Message[]): SimAnthropicPayload {
	const payload = buildRawPiAiAnthropicPayload(systemText, tools, messages, true);
	markCache(payload);
	return payload;
}

// ============================================================================
// 1. Prompt-Cache Replay Audit (OptChat: >=96% hit rate across 55 tool steps,
//    parallel bursts, mid-turn plan updates, 8 concurrent compactor jobs & restart)
// ============================================================================

describe("OptChat Audit 1: LLM Prompt-Cache Hit Rate (>=96% target)", () => {
	it("achieves >=96% prompt-cache hit rate across 55 tool steps, a 16-tool parallel burst, 5 mid-turn <plan> updates, and simulated restart", (t) => {
		const anthropic = new AnthropicCacheSimulator();
		const openai = new OpenAICacheSimulator();

		const systemText = "You are piroboros, a durable coding agent.\n" + "System policy and coding guidelines. ".repeat(240);
		const tools = Array.from({ length: 10 }, (_, i) => ({
			name: `tool_${i}`,
			description: `Deterministic workspace tool #${i} with schema details and usage notes.`.repeat(4),
		}));

		// Committed durable ViewDoc snapshot (large historical summary tree ~32KB = ~8,000 tokens)
		const persistedLines: Line[] = Array.from({ length: 64 }, (_, i) => [
			2,
			i,
			`Summary of historical block ${i}: implemented state machine, verified invariants, recorded metrics, and fixed edge cases in module ${i % 9}.`,
		]);
		const persistedTurn = { at: Date.UTC(2026, 10, 23, 16, 0, 0), cwd: "/app/applet", windowStart: 0, compactor: "configured" as const, itemIds: [] as string[], T: 256 };

		let planItems: Array<{ text: string; status: "pending" | "in_progress" | "done" }> = [];
		const rawMessages: Message[] = [
			{ role: "user", content: [{ type: "text", text: "Audit caches and run 55 verification steps." }], timestamp: persistedTurn.at },
		];

		// 55 consecutive model steps inside a long agentic turn
		let baselineFirstMsgJson: string | undefined;
		for (let step = 0; step < 55; step++) {
			// Mutate <plan> 5 times mid-turn!
			if (step === 3) planItems = [{ text: "Audit caches", status: "in_progress" }, { text: "Verify zoom", status: "pending" }];
			if (step === 15) planItems = [{ text: "Audit caches", status: "done" }, { text: "Verify zoom", status: "in_progress" }];
			if (step === 28) planItems = [{ text: "Audit caches", status: "done" }, { text: "Verify zoom", status: "done" }, { text: "Run benchmarks", status: "in_progress" }];
			if (step === 40) planItems = [{ text: "Audit caches", status: "done" }, { text: "Verify zoom", status: "done" }, { text: "Run benchmarks", status: "done" }];
			if (step === 50) planItems = [{ text: "Final wrap-up", status: "in_progress" }];

			const hooked = insertView(rawMessages, persistedLines, persistedTurn, planItems);
			assert.ok(hooked !== undefined);
			const payload = toAnthropicPayload(systemText, tools, hooked);

			// Verify messages[0] stays byte-identical (ignoring cache_control) across all 55 steps & 5 mid-turn <plan> updates!
			const firstStripped = JSON.stringify(payload.messages[0]!.content.map(({ cache_control: _cc, ...rest }) => rest));
			if (baselineFirstMsgJson === undefined) baselineFirstMsgJson = firstStripped;
			else assert.equal(firstStripped, baselineFirstMsgJson, `Step ${step}: messages[0] mutated during mid-turn <plan> update`);

			const aRes = anthropic.send(payload);
			openai.send(payload);
			assert.ok(aRes.breakpoints <= 4, `Step ${step}: exceeded 4 breakpoints (${aRes.breakpoints})`);

			// Step 20 simulates a massive 16-tool PARALLEL burst (= 32 new blocks in ONE step — exceeds 20-block lookback without Slot 3 bridge!)
			if (step === 20) {
				const calls = Array.from({ length: 16 }, (_, k) => ({
					type: "toolCall" as const,
					id: `tc_burst_${k}`,
					name: `tool_${k % 10}`,
					arguments: { idx: k, path: `src/file_${k}.ts` },
				}));
				rawMessages.push({
					role: "assistant",
					content: calls,
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: persistedTurn.at + step * 1000,
				} as unknown as Message);
				for (let k = 0; k < 16; k++) {
					rawMessages.push({
						role: "toolResult",
						toolCallId: `tc_burst_${k}`,
						toolName: `tool_${k % 10}`,
						isError: false,
						content: [{ type: "text", text: `Burst result #${k}: verified ok.` }],
						timestamp: persistedTurn.at + step * 1000 + 100,
					} as unknown as Message);
				}
			} else {
				rawMessages.push({
					role: "assistant",
					content: [
						{ type: "thinking", thinking: `Step ${step} internal reasoning trace.`, thinkingSignature: `sig_${step}` },
						...(step % 5 === 0 ? [{ type: "redacted_thinking", data: `opaque_${step}` }] : []),
						{ type: "text", text: `Step ${step}: inspecting module ${step % 7}.` },
						{ type: "toolCall", id: `tc_${step}`, name: `tool_${step % 10}`, arguments: { step } },
					],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: persistedTurn.at + step * 1000,
				} as unknown as Message);
				rawMessages.push({
					role: "toolResult",
					toolCallId: `tc_${step}`,
					toolName: `tool_${step % 10}`,
					isError: false,
					content: [{ type: "text", text: `Result for step ${step}: 0 errors.` }],
					timestamp: persistedTurn.at + step * 1000 + 100,
				} as unknown as Message);
			}
		}

		// Simulated process restart: reload exact persisted ViewDoc + TurnStateDoc JSON and run 10 follow-up turns
		const reloadedLines = JSON.parse(JSON.stringify(persistedLines)) as Line[];
		const reloadedTurn = JSON.parse(JSON.stringify(persistedTurn)) as typeof persistedTurn;
		for (let t = 0; t < 10; t++) {
			const nextTurnMsgs: Message[] = [
				{ role: "user", content: [{ type: "text", text: `Post-restart follow-up turn ${t}` }], timestamp: reloadedTurn.at + 60_000 + t * 5000 },
			];
			const hooked = insertView(nextTurnMsgs, reloadedLines, { ...reloadedTurn, at: reloadedTurn.at + 60_000 + t * 5000 });
			assert.ok(hooked !== undefined);
			const payload = toAnthropicPayload(systemText, tools, hooked);
			anthropic.send(payload);
			openai.send(payload);
		}

		const aSummary = anthropic.summary();
		const oHitRate = openai.hitRatePct();
		t.diagnostic(`Anthropic 65-req replay (55 steps + 16-tool burst + 5 plan updates + 10 post-restart): hitRate=${aSummary.hitRatePct}% (${aSummary.cachedInputTokens}/${aSummary.totalInputTokens} tok, writes=${aSummary.cacheWriteTokens}, maxBp=${aSummary.maxBreakpointsObserved}); OpenAI hitRate=${oHitRate}% (${openai.cachedInputTokens}/${openai.totalInputTokens} tok)`);
		assert.equal(aSummary.maxBreakpointsObserved <= 4, true, "Never exceed 4 Anthropic breakpoints");
		assert.ok(aSummary.hitRatePct >= 96.0, `Expected Anthropic prompt-cache hit rate >= 96%, got ${aSummary.hitRatePct}%`);
		assert.ok(oHitRate >= 96.0, `Expected OpenAI prompt-cache hit rate >= 96%, got ${oHitRate}%`);
	});

	it("single-flight prefix gate turns 8 concurrent cold compactor jobs into 1 cache write + 7 cache reads", async () => {
		const anthropic = new AnthropicCacheSimulator();
		const gate = new SingleFlightPrefixGate({ name: "test.compactorPrefixGate" });

		const systemText = "You are the piroboros summary compactor.\n" + "Summarize accurately within 512 bytes. ".repeat(120);
		const sharedChat = "<chat>\n" + Array.from({ length: 160 }, (_, i) => `${i * 4}+4|Summary node ${i} covering architecture decisions, state invariants, and bug fixes across modules.\n`).join("") + "</chat>";
		const prefixInput = {
			provider: "anthropic",
			modelId: "claude-haiku-4-5",
			systemPrompt: systemText,
			tools: undefined,
			prefix: sharedChat,
		};
		const prefixKey = prefixFingerprint(prefixInput);
		const prefixTokens = estimatePrefixTokens(prefixInput);
		const minTokens = minCacheablePrefixTokens(prefixInput.provider, prefixInput.modelId);
		assert.ok(prefixTokens >= minTokens, `Test fixture prefix (${prefixTokens} tok) should meet Haiku 4.5 threshold (${minTokens} tok)`);

		const results = await Promise.all(
			Array.from({ length: 8 }, (_, idx) =>
				gate.run(
					prefixKey,
					async () => {
						// Simulate network latency so all 8 tasks overlap if not gated!
						await new Promise((r) => setTimeout(r, 8));
						const payload: SimAnthropicPayload = {
							system: [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }],
							messages: [
								{
									role: "user",
									content: [
										{ type: "text", text: sharedChat },
										{ type: "text", text: `Compaction: summarize message ${idx}`, cache_control: { type: "ephemeral" } },
									],
								},
							],
						};
						markCache(payload);
						// Verify markCache moved the breakpoint from `Compaction:` onto `<chat>`!
						assert.ok(payload.messages[0]!.content[0]!.cache_control !== undefined, "<chat> prefix MUST carry cache_control");
						assert.equal(payload.messages[0]!.content[1]!.cache_control, undefined, "Single-use Compaction: task MUST NOT carry cache_control");
						return anthropic.send(payload);
					},
					{ prefixTokens, minTokens },
				),
			),
		);

		const coldWrites = results.filter((r) => r.cachedTokens === 0).length;
		const warmReads = results.filter((r) => r.cachedTokens > 0).length;
		assert.equal(coldWrites, 1, "Exactly 1 cold cache write across 8 concurrent compactor jobs");
		assert.equal(warmReads, 7, "All 7 remaining concurrent jobs MUST hit the warmed prefix cache");
		assert.equal(gate.stats().coldWrites, 1);
		assert.equal(gate.stats().warmHits, 7);
		assert.equal(gate.stats().coalescedWaiters, 7);
		assert.equal(gate.stats().bypassedSubThreshold, 0);
	});

	it("Risk 1: folds mid-turn <plan> updates into a single valid Anthropic user message (with/without steer and with cache off)", () => {
		const sim = new AnthropicCacheSimulator();
		const turn = { at: Date.UTC(2026, 10, 23, 17, 0, 0), cwd: "/app/applet", windowStart: 0, compactor: "configured" as const, itemIds: [] as string[], T: 2 };
		const lines: Line[] = [[0, 0, "prev turn summary"]];
		const plan = [{ text: "Harden wire serialization", status: "in_progress" as const }];
		const tools = [{ name: "read", description: "Read a file" }];

		const baseMessages: Message[] = [
			{ role: "user", content: [{ type: "text", text: "Fix wire serialization" }], timestamp: turn.at },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "tc_1", name: "read", arguments: { path: "src/models.ts" } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: turn.at + 100,
			} as unknown as Message,
			{
				role: "toolResult",
				toolCallId: "tc_1",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "file contents" }],
				timestamp: turn.at + 200,
			} as unknown as Message,
		];

		// 1. Raw pi-ai conversion of [user, assistant(toolCall), toolResult, user(<plan>)] emits consecutive user messages
		//    which strict Anthropic validation MUST reject BEFORE markCache runs!
		const hooked = insertView(baseMessages, lines, turn, plan)!;
		const rawBeforeMarkCache = buildRawPiAiAnthropicPayload("System prompt", tools, hooked, true);
		assert.equal(rawBeforeMarkCache.messages.length, 4);
		assert.equal(rawBeforeMarkCache.messages[2]!.role, "user");
		assert.equal(rawBeforeMarkCache.messages[3]!.role, "user");
		assert.throws(() => sim.send(rawBeforeMarkCache), /consecutive identical role 'user'/);

		// 2. After markCache runs, consecutive user messages fold cleanly into [tool_result (Slot 4), <plan>]
		markCache(rawBeforeMarkCache);
		assert.equal(rawBeforeMarkCache.messages.length, 3);
		assert.equal(rawBeforeMarkCache.messages[2]!.role, "user");
		assert.equal(rawBeforeMarkCache.messages[2]!.content[0]!.type, "tool_result");
		assert.ok(rawBeforeMarkCache.messages[2]!.content[0]!.cache_control !== undefined, "Slot 4 must land on tool_result");
		assert.equal(rawBeforeMarkCache.messages[2]!.content[1]!.type, "text");
		assert.equal(rawBeforeMarkCache.messages[2]!.content[1]!.cache_control, undefined, "Slot 4 must skip trailing <plan>");
		sim.send(rawBeforeMarkCache); // passes strict schema validation!

		// 3. With a mid-turn user steer after toolResult, insertView appends <plan> into the steer message (no consecutive user in pi-ai Message[])
		//    and markCache folds [tool_result, steer, <plan>] into a single valid Anthropic user message with Slot 4 on steer!
		const withSteer: Message[] = [
			...baseMessages,
			{ role: "user", content: [{ type: "text", text: "Also check OpenAI." }], timestamp: turn.at + 300 },
		];
		const hookedSteer = insertView(withSteer, lines, turn, plan)!;
		assert.equal(hookedSteer.length, 4, "insertView must append <plan> into trailing steer user message, not push a second user message");
		const steerPayload = toAnthropicPayload("System prompt", tools, hookedSteer);
		assert.equal(steerPayload.messages.length, 3);
		assert.equal(steerPayload.messages[2]!.content.map((b) => b.type).join(","), "tool_result,text,text");
		assert.ok(steerPayload.messages[2]!.content[1]!.cache_control !== undefined, "Slot 4 must land on immutable steer text block");
		assert.equal(steerPayload.messages[2]!.content[2]!.cache_control, undefined, "Slot 4 must skip trailing <plan>");
		sim.send(steerPayload);

		// 4. Even with cache retention OFF (no cache_control template), markCache still normalizes consecutive user roles!
		const noCachePayload = buildRawPiAiAnthropicPayload("System prompt", tools, hooked, false);
		assert.equal(noCachePayload.messages.length, 4);
		markCache(noCachePayload);
		assert.equal(noCachePayload.messages.length, 3);
		assert.equal(noCachePayload.messages[2]!.content[0]!.type, "tool_result");
		assert.equal(noCachePayload.messages[2]!.content[0]!.cache_control, undefined);
		assert.equal(noCachePayload.messages[2]!.content[1]!.type, "text");
		sim.send(noCachePayload);

		// 5. Next turn (empty PlanDoc after turn commit) emits zero <plan> blocks (no cross-turn accumulation)
		const nextTurnHooked = insertView(
			[{ role: "user", content: [{ type: "text", text: "Next turn question" }], timestamp: turn.at + 10_000 }],
			lines,
			turn,
			[],
		)!;
		const nextTurnText = JSON.stringify(nextTurnHooked);
		assert.equal(nextTurnText.includes("<plan>"), false, "Cleared plan must never leak across turn boundary");

		// 6. normalizeAnthropicMessages handles string content cleanly when folding
		const stringPayload = {
			messages: [
				{ role: "user", content: "first part" },
				{ role: "user", content: "second part" },
			],
		};
		normalizeAnthropicMessages(stringPayload);
		assert.equal(stringPayload.messages.length, 1);
		assert.deepEqual(stringPayload.messages[0]!.content, [
			{ type: "text", text: "first part" },
			{ type: "text", text: "second part" },
		]);
	});

	it("Risk 2: SingleFlightPrefixGate enforces 5-dimension key isolation, leader failure recovery, and sub-threshold bypass", async () => {
		const sharedPrefix = "<chat>\n0+1|Identical conversation prefix across callers.\n</chat>";
		const baseTools = [{ name: "read", schema: { b: 2, a: 1 } }];
		const reorderedKeysTools = [{ schema: { a: 1, b: 2 }, name: "read" }];
		const differentTools = [{ name: "read", schema: { a: 1, b: 2 } }, { name: "write", schema: { c: 3 } }];

		// A. Key isolation: changing ANY of provider, modelId, systemPrompt, tools, or prefix yields a distinct key
		const kBase = prefixFingerprint({ provider: "anthropic", modelId: "claude-sonnet-4-5", systemPrompt: "sys-main", tools: baseTools, prefix: sharedPrefix });
		const kSameCanonical = prefixFingerprint({ provider: "anthropic", modelId: "claude-sonnet-4-5", systemPrompt: "sys-main", tools: reorderedKeysTools, prefix: sharedPrefix });
		const kDiffProvider = prefixFingerprint({ provider: "openrouter", modelId: "claude-sonnet-4-5", systemPrompt: "sys-main", tools: baseTools, prefix: sharedPrefix });
		const kDiffModel = prefixFingerprint({ provider: "anthropic", modelId: "claude-haiku-4-5", systemPrompt: "sys-main", tools: baseTools, prefix: sharedPrefix });
		const kDiffSystem = prefixFingerprint({ provider: "anthropic", modelId: "claude-sonnet-4-5", systemPrompt: "sys-compactor", tools: baseTools, prefix: sharedPrefix });
		const kDiffTools = prefixFingerprint({ provider: "anthropic", modelId: "claude-sonnet-4-5", systemPrompt: "sys-main", tools: differentTools, prefix: sharedPrefix });
		const kNoTools = prefixFingerprint({ provider: "anthropic", modelId: "claude-sonnet-4-5", systemPrompt: "sys-main", tools: undefined, prefix: sharedPrefix });
		// Length-prefixed framing prevents delimiter injection collisions even with '\0' inside fields!
		const kDelimA = prefixFingerprint({ provider: "a", modelId: "b\0c", systemPrompt: "d", prefix: "e" });
		const kDelimB = prefixFingerprint({ provider: "a", modelId: "b", systemPrompt: "c\0d", prefix: "e" });

		assert.equal(kBase, kSameCanonical, "Canonical JSON must match regardless of object key order");
		const distinctKeys = new Set([kBase, kDiffProvider, kDiffModel, kDiffSystem, kDiffTools, kNoTools]);
		assert.equal(distinctKeys.size, 6, "All 6 vendor cache isolation combinations must produce distinct keys");
		assert.notEqual(kDelimA, kDelimB, "Length-prefixed framing must prevent delimiter-injection collisions");

		// B. Minimum cacheable prefix thresholds by provider/model (including Anthropic 4.7/4.8/5.x reductions)
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-haiku-4-5"), 4_096);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-haiku-4-5-20251001"), 4_096);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-opus-4-5"), 4_096);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-opus-4-6"), 4_096);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-opus-4-7"), 2_048);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-3-5-haiku-latest"), 2_048);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-opus-4-8"), 1_024);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-sonnet-4-5"), 1_024);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-sonnet-5"), 1_024);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-opus-5"), 512);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-opus-5-5"), 512);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-sonnet-5-5"), 512);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-haiku-5-5"), 512);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-fable-5"), 512);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-fable-5-1"), 512);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-mythos-5"), 512);
		assert.equal(minCacheablePrefixTokens("anthropic", "claude-mythos-5-5"), 512);
		assert.equal(minCacheablePrefixTokens("openrouter", "anthropic/claude-opus-4.7"), 2_048);
		assert.equal(minCacheablePrefixTokens("openai", "gpt-5"), 1_024);

		// C. Sub-threshold prefixes bypass single-flight serialization (all concurrent callers execute in parallel!)
		const gate = new SingleFlightPrefixGate({ name: "test.risk2Gate" });
		const shortInput = { provider: "anthropic", modelId: "claude-haiku-4-5", systemPrompt: "Short sys", prefix: "<chat>hi</chat>" };
		const shortKey = prefixFingerprint(shortInput);
		let maxConcurrent = 0;
		let active = 0;
		await Promise.all(
			Array.from({ length: 4 }, () =>
				gate.run(
					shortKey,
					async () => {
						active += 1;
						maxConcurrent = Math.max(maxConcurrent, active);
						await new Promise((r) => setTimeout(r, 15));
						active -= 1;
						return "ok";
					},
					{
						prefixTokens: estimatePrefixTokens(shortInput),
						minTokens: minCacheablePrefixTokens(shortInput.provider, shortInput.modelId),
					},
				),
			),
		);
		assert.equal(maxConcurrent, 4, "Sub-threshold short prefixes MUST bypass serialization and run concurrently");
		assert.equal(gate.stats().bypassedSubThreshold, 4);
		assert.equal(gate.stats().coldWrites, 0);
		assert.equal(gate.stats().trackedKeys, 0);

		// D. Leader throw/error releases waiters cleanly without marking warm, allowing next waiter to warm
		const failKey = prefixFingerprint({ provider: "anthropic", modelId: "claude-sonnet-4-5", systemPrompt: "sys", prefix: "x".repeat(6000) });
		let attempts = 0;
		const pLeader = gate.run(failKey, async () => {
			attempts += 1;
			await new Promise((r) => setTimeout(r, 10));
			throw new Error("transient 503");
		});
		const pWaiter1 = gate.run(failKey, async () => {
			attempts += 1;
			await new Promise((r) => setTimeout(r, 10));
			return "warmed-by-waiter";
		});
		const pWaiter2 = gate.run(failKey, async () => {
			attempts += 1;
			return "warm-hit";
		});
		const [r0, r1, r2] = await Promise.allSettled([pLeader, pWaiter1, pWaiter2]);
		assert.equal(r0.status, "rejected");
		assert.equal(r1.status, "fulfilled");
		assert.equal(r2.status, "fulfilled");
		assert.equal(attempts, 3);
		assert.equal(gate.stats().inFlightKeys, 0, "No leaked in-flight entries after leader failure");
		assert.equal(gate.stats().trackedKeys, 1, "Key is marked warm only after a succeeding caller");

		// E. Aborting a waiter does not disturb the leader or leave stuck state
		const abortKey = prefixFingerprint({ provider: "anthropic", modelId: "claude-sonnet-4-5", systemPrompt: "sys", prefix: "y".repeat(6000) });
		const ac = new AbortController();
		const leaderOk = gate.run(abortKey, async () => {
			await new Promise((r) => setTimeout(r, 25));
			return "leader-done";
		});
		const abortedWaiter = gate.run(abortKey, async () => "should-not-run", { signal: ac.signal });
		ac.abort(new Error("waiter cancelled"));
		await assert.rejects(() => abortedWaiter, /waiter cancelled/);
		assert.equal(await leaderOk, "leader-done");
		assert.equal(gate.stats().inFlightKeys, 0);
	});
});

// ============================================================================
// 2. Compactor Resilience & Subtree Merge Integrity
// ============================================================================

describe("OptChat Audit 2: Compactor Input Cap, Tombstones & Subtree Merge Integrity", () => {
	it("clipCompactorInput bounds oversized leaf payloads cleanly without splitting surrogate pairs", () => {
		const emojiChunk = "🚀".repeat(15_000); // 30,000 UTF-16 code units (> COMPACTOR_INPUT_MAX_CHARS)
		const clipped = clipCompactorInput(emojiChunk, 42, COMPACTOR_INPUT_MAX_CHARS);
		assert.ok(clipped.length <= COMPACTOR_INPUT_MAX_CHARS + 128);
		assert.ok(clipped.includes("zoom(42, 1)"));
		// Ensure no lone UTF-16 surrogates remain
		assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(clipped), false);
	});

	it("tombstoneText produces deterministic <=512B fallback summaries for leaves and merges", () => {
		const leafFallback = tombstoneText(0, 77, "400 content_filter blocked ".repeat(20));
		assert.ok(utf8Bytes(leafFallback) <= NODE_TEXT_MAX);
		assert.ok(leafFallback.includes("zoom(77, 1)"));

		const mergeFallback = tombstoneText(3, 2, "repeated provider error");
		assert.ok(utf8Bytes(mergeFallback) <= NODE_TEXT_MAX);
		assert.ok(mergeFallback.includes("zoom(16, 8)"));
	});

	it("joinUp handles out-of-order children, odd leaf counts, and idempotent retries cleanly", async () => {
		const store = new Map<string, string>();
		const lookup = async (level: number, index: number): Promise<string | undefined> => store.get(nodeKey(level, index));

		// Case A: Out-of-order completion — right child (0:1) arrives BEFORE left child (0:0)
		store.set("0:1", "right child short");
		const created1 = new Map<string, string>();
		const wanted1 = new Set<string>();
		await joinUp(0, 1, "right child short", created1, wanted1, lookup);
		assert.equal(created1.size, 0, "Parent cannot be created when sibling 0:0 is missing");
		assert.equal(wanted1.size, 0);

		// Now left child (0:0) arrives -> short enough to inline-join 1:0!
		store.set("0:0", "left child short");
		const created2 = new Map<string, string>();
		const wanted2 = new Set<string>();
		await joinUp(0, 0, "left child short", created2, wanted2, lookup);
		assert.equal(created2.has("1:0"), true, "Inline join creates parent 1:0 when both halves fit <=512B");
		assert.equal(created2.get("1:0"), "left child short\nright child short");

		// Case B: Odd leaf (0:2) with no sibling (0:3) -> no parent created or queued
		store.set("0:2", "lone odd leaf");
		const created3 = new Map<string, string>();
		const wanted3 = new Set<string>();
		await joinUp(0, 2, "lone odd leaf", created3, wanted3, lookup);
		assert.equal(created3.size, 0);
		assert.equal(wanted3.size, 0);

		// Case C: Two large children (>512B combined) -> queues model merge 1:1 instead of inline join
		const bigA = "A".repeat(320);
		const bigB = "B".repeat(320);
		store.set("0:2", bigA);
		store.set("0:3", bigB);
		const created4 = new Map<string, string>();
		const wanted4 = new Set<string>();
		await joinUp(0, 3, bigB, created4, wanted4, lookup);
		assert.equal(created4.size, 0);
		assert.deepEqual([...wanted4], ["1:1"]);

		// Case D: Idempotency — if parent 1:0 already exists, calling joinUp again creates/queues nothing
		store.set("1:0", "already built");
		const created5 = new Map<string, string>();
		const wanted5 = new Set<string>();
		await joinUp(0, 0, "left child short", created5, wanted5, lookup);
		assert.equal(created5.size, 0);
		assert.equal(wanted5.size, 0);
	});
});

// ============================================================================
// 3. Zoom Tool Hardening (Partial-Build, Self-Recovering Errors, Oversized Leaf Paging)
// ============================================================================

describe("OptChat Audit 3: zoom Tool Hardening", () => {
	function makeFakeZoomApi(opts: {
		T: number;
		nodes?: Record<string, string>;
		rows?: Record<number, { text: string; kind?: string }>;
		viewLines?: Line[];
	}) {
		const nodes = opts.nodes ?? {};
		const rows = opts.rows ?? {};
		const chunks: Record<string, Array<[number, number, string]>> = {};
		const entries: Record<number, unknown> = {};
		for (const [idStr, info] of Object.entries(rows)) {
			const id = Number(idStr);
			const chunkId = String(Math.floor(id / 256));
			const offset = id % 256;
			chunks[chunkId] ??= [];
			chunks[chunkId]![offset] = [id + 100, 0, info.kind ?? "user"];
			entries[id + 100] = {
				id: id + 100,
				kind: "pi.user",
				model: [{ role: "user", content: info.text }],
			};
		}
		return {
			async snapshot(doc: unknown, keyOrCtx?: unknown) {
				if (doc === CursorDoc) return { T: opts.T, lastEntryId: opts.T, nextRow: opts.T };
				if (doc === ViewDoc) return { T: opts.T, lines: opts.viewLines ?? [[1, 0, "s0"], [0, 2, "s2"]], bytes: 100, batchSeq: 1, shrinking: false };
				if (doc === NodeDoc && typeof keyOrCtx === "string") {
					const txt = nodes[keyOrCtx];
					return txt === undefined ? undefined : { text: txt, bytes: utf8Bytes(txt) };
				}
				// LogChunkDoc lookup by chunk key
				if (typeof keyOrCtx === "string" && chunks[keyOrCtx]) {
					return { rows: chunks[keyOrCtx] };
				}
				return undefined;
			},
			async commit(fn: (tx: { entry: (id: number) => Promise<unknown> }) => Promise<unknown>) {
				return fn({
					async entry(id: number) {
						return entries[id];
					},
				});
			},
		};
	}

	const sig = ctx;

	it("provides partial-build resilience for both unbuilt leaf previews (n=2) and unbuilt internal summaries (n=4)", async () => {
		const api = makeFakeZoomApi({
			T: 4,
			nodes: { "0:0": "Built leaf 0 summary", "1:0": "Built merge 0+2 summary" },
			rows: { 1: { text: "Raw unbuilt message 1 body with critical details." } },
		});

		// n=2 where 0:0 is built and 0:1 is unbuilt -> shows built 0+1 AND clipped raw preview of 1+1!
		const resLeaf = await zoomTool.execute({ id: 0, n: 2 }, api as never, sig);
		const txtLeaf = (resLeaf.output![0] as { text: string }).text;
		assert.ok(txtLeaf.includes("0+1|Built leaf 0 summary"));
		assert.ok(txtLeaf.includes("1+1|[unbuilt summary preview] user: Raw unbuilt message 1 body"));
		assert.ok(txtLeaf.includes("zoom(1, 1)"));

		// n=4 where 1:0 is built and 1:1 is unbuilt -> shows built 0+2 AND actionable pending hint for 2+2!
		const resMerge = await zoomTool.execute({ id: 0, n: 4 }, api as never, sig);
		const txtMerge = (resMerge.output![0] as { text: string }).text;
		assert.ok(txtMerge.includes("0+2|Built merge 0+2 summary"));
		assert.ok(txtMerge.includes(`2+2|${PLACEHOLDER} (pending summary; call zoom(2, 2) to inspect available children)`));
	});

	it("returns self-recovering error messages with valid ViewDoc anchors, nearest alignment, and valid agent names", async () => {
		const api = makeFakeZoomApi({
			T: 10,
			viewLines: [[2, 0, "a"], [2, 1, "b"], [1, 4, "c"]],
		});

		// Out-of-range id -> includes valid ViewDoc anchors
		await assert.rejects(
			() => zoomTool.execute({ id: 99, n: 1 }, api as never, sig),
			(err: Error) => {
				assert.ok(err.message.includes("Valid view anchors"));
				assert.ok(err.message.includes("0+4"));
				assert.ok(err.message.includes("0..9"));
				return true;
			},
		);

		// Misaligned (id=3, n=4) -> suggests zoom(0, 4) + valid ViewDoc anchors
		await assert.rejects(
			() => zoomTool.execute({ id: 3, n: 4 }, api as never, sig),
			(err: Error) => {
				assert.ok(err.message.includes("Try zoom(0, 4)"));
				assert.ok(err.message.includes("Valid view anchors"));
				return true;
			},
		);

		// Unknown Conclave agent -> lists valid agent names
		const unknownRes = await zoomTool.execute({ id: "NonExistentAgent" }, api as never, sig);
		const unknownTxt = (unknownRes.output![0] as { text: string }).text;
		assert.ok(unknownTxt.includes("no such agent: NonExistentAgent"));
		assert.ok(unknownTxt.includes("Valid agents:"), "Should list valid Conclave agent names");
	});

	it("paginates oversized leaf messages cleanly while keeping short leaves 100% backward-compatible", async () => {
		const shortBody = "Short user message.";
		// 26,000-char single message part (> ZOOM_LEAF_PAGE_CHARS = 16,000, < SPLIT_CHARS = 30,000)
		const bigBody = Array.from({ length: 360 }, (_, i) => `Line ${String(i).padStart(3, "0")}: ${"x".repeat(60)}`).join("\n");
		assert.ok(bigBody.length > ZOOM_LEAF_PAGE_CHARS && bigBody.length < 30_000);

		const api = makeFakeZoomApi({
			T: 2,
			rows: {
				0: { text: shortBody },
				1: { text: bigBody },
			},
		});

		// Short leaf -> exact unchanged format (no pagination header)
		const shortOut = (await zoomTool.execute({ id: 0, n: 1 }, api as never, sig)).output![0] as { text: string };
		assert.equal(shortOut.text, `user: ${shortBody}`);

		// Oversized leaf -> paginated with clear navigation header and full lossless reconstruction
		const expectedPages = paginateLeafText(`user: ${bigBody}`, ZOOM_LEAF_PAGE_CHARS);
		assert.equal(expectedPages.length, 2);

		const p1 = ((await zoomTool.execute({ id: 1, n: 1 }, api as never, sig)).output![0] as { text: string }).text;
		assert.ok(p1.startsWith(`[message 1, page 1 of ${expectedPages.length}; call zoom(1, 1, page=2) for more]\n`));

		let reconstructed = "";
		for (let p = 1; p <= expectedPages.length; p++) {
			const raw = ((await zoomTool.execute({ id: 1, n: 1, page: p }, api as never, sig)).output![0] as { text: string }).text;
			const nl = raw.indexOf("\n");
			reconstructed += raw.slice(nl + 1);
		}
		assert.equal(reconstructed, `user: ${bigBody}`, "Paginated leaf must reassemble losslessly");

		// Out-of-range page error
		await assert.rejects(
			() => zoomTool.execute({ id: 1, n: 1, page: expectedPages.length + 1 }, api as never, sig),
			/does not exist/,
		);
	});
});

// ============================================================================
// 4. Phase 2 Cache Engineering: SLRU Scan-Resistance, Per-Entry Reuse & NodeDoc Cache
// ============================================================================

describe("OptChat Audit 4: Cache Engineering, SLRU Scan-Resistance & Telemetry", () => {
	it("SegmentedLruCache protects hot working set during sequential scans where plain LRU thrashes", () => {
		const slru = new SegmentedLruCache<string, string>(32);
		const lru = new LruCache<string, string>(32);

		// Establish 16 hot working-set keys (accessed twice so SLRU promotes them to protected segment)
		for (let i = 0; i < 16; i++) {
			slru.set(`hot:${i}`, `val:${i}`);
			lru.set(`hot:${i}`, `val:${i}`);
		}
		for (let i = 0; i < 16; i++) {
			slru.get(`hot:${i}`);
			lru.get(`hot:${i}`);
		}

		// One-time sequential scan of 40 cold keys (e.g., scrollback sweep)
		for (let i = 0; i < 40; i++) {
			slru.set(`scan:${i}`, `cold:${i}`);
			lru.set(`scan:${i}`, `cold:${i}`);
		}

		let slruHotHits = 0;
		let lruHotHits = 0;
		for (let i = 0; i < 16; i++) {
			if (slru.get(`hot:${i}`) !== undefined) slruHotHits += 1;
			if (lru.get(`hot:${i}`) !== undefined) lruHotHits += 1;
		}
		assert.equal(lruHotHits, 0, "Plain LRU evicts 100% of hot keys under a >cap sequential scan");
		assert.equal(slruHotHits, 16, "SLRU protects 100% of hot keys against one-hit scan pollution");
		assert.ok(slru.size <= 32, "SLRU strictly enforces maxEntries cap");
	});

	it("linesOf per-Entry WeakMap reuse keeps framedRowsMemo hit rate >=98% during streaming appends", () => {
		resetAllCacheStats();
		const baseEntries: EntryRecord[] = Array.from({ length: 50 }, (_, i) => ({
			id: i + 1,
			kind: "message",
			at: Date.UTC(2026, 10, 23, 15, 0, 0) + i * 1000,
			model: [{ role: i % 2 === 0 ? "user" : "assistant", content: `Message ${i}: cache reuse test content.` }],
		})) as unknown as EntryRecord[];

		// Simulate 20 streaming ticks where a brand-new EntryRecord[] array copy arrives with 1 mutated tail entry
		for (let tick = 0; tick < 20; tick++) {
			const tail: EntryRecord = {
				id: 51,
				kind: "message",
				at: Date.UTC(2026, 10, 23, 15, 5, 0),
				model: [{ role: "assistant", content: `Streaming chunk ${"token ".repeat(tick + 1)}` }],
			} as unknown as EntryRecord;
			const newestFirst = [tail, ...[...baseEntries].reverse()];
			const lines = linesOf(newestFirst);
			const { marks } = labelPlan(lines);
			for (let i = 0; i < lines.length; i++) {
				framedRows(lines[i]!, { label: marks[i]!.label, blank: marks[i]!.blank && i > 0, width: 100 });
			}
		}

		const framedStats = getCacheStats("tui.framedRowsMemo");
		const entryStats = getCacheStats("tui.entryLinesMemo");
		assert.ok(framedStats !== undefined && entryStats !== undefined);
		assert.ok(entryStats.hitRatePct >= 90, `Expected entryLinesMemo hit rate >= 90%, got ${entryStats.hitRatePct}%`);
		assert.ok(framedStats.hitRatePct >= 92, `Expected framedRowsMemo hit rate >= 92%, got ${framedStats.hitRatePct}%`);
	});

	it("planAdvance caches immutable built NodeDocs across calls without caching unbuilt nodes", async () => {
		resetAllCacheStats();
		const nodeStore = new Map<string, string>([
			["0:0", "leaf zero"],
			["0:1", "leaf one"],
		]);
		let snapshotReads = 0;
		const fakeHarness = {
			async snapshot(_doc: unknown, key: string) {
				snapshotReads += 1;
				const txt = nodeStore.get(key);
				return txt === undefined ? undefined : { text: txt, bytes: utf8Bytes(txt) };
			},
		};

		// Call 1: 0:0 and 0:1 exist, 0:2 is unbuilt yet
		const v1 = await planAdvance(fakeHarness as never, undefined, 3, 16_000, 8_000);
		assert.equal(v1.lines.length, 3);
		assert.equal(v1.lines[2]![2], null, "0:2 is unbuilt");
		assert.equal(snapshotReads, 3);

		// Now 0:2 finishes building!
		nodeStore.set("0:2", "leaf two built later");

		// Call 2: 0:0 and 0:1 hit nodeTextCache (0 snapshot reads), while 0:2 is re-queried and now found!
		const v2 = await planAdvance(fakeHarness as never, undefined, 3, 16_000, 8_000);
		assert.equal(v2.lines[2]![2], "leaf two built later", "Unbuilt node must NEVER be negatively cached");
		assert.equal(snapshotReads, 4, "Only the previously unbuilt 0:2 should trigger a snapshot read");

		const all = getAllCacheStats();
		const nodeCache = all.find((c) => c.name === "chat.nodeTextCache");
		assert.ok(nodeCache !== undefined && nodeCache.hits >= 2);
	});
});

describe("F-14: Anthropic thinking/redacted_thinking/empty block cache safety", () => {
	it("never attaches cache_control to thinking, redacted_thinking, or empty text blocks", () => {
		const blocks: Array<{ type: string; text?: string; thinking?: string; signature?: string; data?: string; cache_control?: unknown }> = Array.from({ length: 14 }, (_, i) =>
			i === 11
				? { type: "thinking", thinking: "step reasoning", signature: "sig_1" }
				: i === 12
					? { type: "thinking", thinking: "stride 12 thinking trap", signature: "sig_2" }
					: { type: "text", text: `block ${i}` },
		);
		const p1 = {
			system: [{ type: "text", text: "sys prompt", cache_control: { type: "ephemeral" } }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "<chat>\nhistory\n</chat>" }, { type: "text", text: "go", cache_control: { type: "ephemeral" } }] },
				{ role: "assistant", content: blocks },
			],
		};
		markCache(p1);
		assert.equal(blocks[11]!.cache_control, undefined, "thinking at index 11 must never get cache_control");
		assert.equal(blocks[12]!.cache_control, undefined, "thinking at stride-12 must never get cache_control");

		const p2 = {
			system: [{ type: "text", text: "sys prompt", cache_control: { type: "ephemeral" } }, { type: "text", text: "" }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }] },
				{ role: "assistant", content: [{ type: "redacted_thinking", data: "opaque" }, { type: "text", text: "" }] },
			],
		};
		markCache(p2);
		assert.equal(p2.system[1]!.cache_control, undefined, "empty system text block must never get cache_control");
		assert.equal((p2.messages[1]!.content[0] as { cache_control?: unknown }).cache_control, undefined, "redacted_thinking tail must never get cache_control");
		assert.equal((p2.messages[1]!.content[1] as { cache_control?: unknown }).cache_control, undefined, "empty assistant text tail must never get cache_control");
	});

	it("normalizeAnthropicMessages never emits empty content arrays when folding empty messages", () => {
		const pEmpty = {
			messages: [
				{ role: "user", content: "" },
				{ role: "user", content: "" },
			],
		};
		normalizeAnthropicMessages(pEmpty);
		for (const msg of pEmpty.messages) {
			assert.ok(Array.isArray(msg.content) ? msg.content.length > 0 : typeof msg.content === "string" && msg.content.length > 0, "messages must never have empty content []");
		}

		const pMixed = {
			messages: [
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "" },
				{ role: "assistant", content: "" },
				{ role: "user", content: "follow up" },
			],
		};
		normalizeAnthropicMessages(pMixed);
		for (let i = 0; i < pMixed.messages.length; i++) {
			const msg = pMixed.messages[i]!;
			const len = Array.isArray(msg.content) ? msg.content.length : typeof msg.content === "string" ? msg.content.length : 0;
			assert.ok(len > 0, `message[${i}] must have non-empty content`);
			if (i > 0) assert.notEqual(msg.role, pMixed.messages[i - 1]!.role, "roles must strictly alternate");
		}
	});
});

describe("F-26: canonicalJson null, SingleFlightPrefixGate TTL, Compactor abort/pass, applyBudget images", () => {
	it("F-26.1: canonicalJson serializes null as 'null' in arrays and objects without prefix collisions", () => {
		assert.equal(canonicalJson([null]), "[null]");
		assert.equal(canonicalJson([1, null, undefined]), "[1,null,null]");
		assert.equal(canonicalJson({ a: null }), '{"a":null}');

		const fpEmpty = prefixFingerprint({ provider: "anthropic", modelId: "claude-sonnet-4-5", prefix: "p", tools: [] });
		const fpNull = prefixFingerprint({ provider: "anthropic", modelId: "claude-sonnet-4-5", prefix: "p", tools: [null] });
		assert.notEqual(fpEmpty, fpNull);
	});

	it("F-26.2: SingleFlightPrefixGate.isWarm does NOT extend TTL before fn() succeeds", async () => {
		let now = 0;
		const gate = new SingleFlightPrefixGate({ ttlMs: 1_000, now: () => now });
		await gate.run("k1", async () => "ok");
		assert.equal(gate.stats().coldWrites, 1);

		// At t=800 (within TTL 1000), a warm call FAILS
		now = 800;
		await assert.rejects(() =>
			gate.run("k1", async () => {
				throw new Error("provider 500");
			}),
		);
		// Also test shouldWarm: () => false
		await gate.run("k1", async () => "partial", { shouldWarm: () => false });

		// At t=1050 (> original warmedAt + 1000), the key MUST be expired (coldWrites increments)
		now = 1_050;
		await gate.run("k1", async () => "re-warmed");
		assert.equal(gate.stats().coldWrites, 2, "Failed/unwarmed calls at t=800 must NOT extend warm TTL past t=1000");
	});

	it("F-26.3: Compactor aborts never increment failCounts/tombstoned and pass() avoids duplicate starts on commit retry", async () => {
		// 1. Real Compactor task abort() + pass() on a stateful harness supporting optimistic commit retry
		const queue = emptyQueue();
		queue.leaves = [0];
		let commitCalls = 0;
		const createdTasks: string[] = [];
		const listeners = new Set<() => void>();
		const docs = new Map<unknown, unknown>([
			[QueueDoc, queue],
			[CursorDoc, { lastEntryId: 1, T: 1, mappingVersion: 3, calls: [], marker: null }],
			[ViewDoc, { batchSeq: 0, lines: [] }],
			[CviewDoc, { T: 0, bytes: 0, lines: [] }],
			[LogChunkDoc, { rows: [[1, 0, "user", 600]] }],
		]);

		let retryPassOnce = true;
		const fakeHarness = {
			snapshot: async (doc: unknown) => docs.get(doc),
			commit: async (fn: (tx: unknown) => Promise<unknown>) => {
				commitCalls += 1;
				const attempts = retryPassOnce ? 2 : 1;
				retryPassOnce = false;
				let res: unknown;
				for (let a = 0; a < attempts; a++) {
					const stagedQueue = JSON.parse(JSON.stringify(docs.get(QueueDoc))) as typeof queue;
					const stagedTasks: string[] = [];
					const tx = {
						doc: async (doc: unknown) => {
							if (doc === QueueDoc) return stagedQueue;
							if (doc === NodeDoc) return stagedQueue;
							return stagedQueue;
						},
						createTask: async (_task: unknown, input: { level: number; index: number }) => {
							stagedTasks.push(nodeKey(input.level, input.index));
						},
					};
					res = await fn(tx);
					if (a === attempts - 1) {
						docs.set(QueueDoc, stagedQueue);
						createdTasks.push(...stagedTasks);
					}
				}
				return res;
			},
			subscribeCommits: (cb: () => void) => {
				listeners.add(cb);
				return () => listeners.delete(cb);
			},
		};

		const compactor = new Compactor({
			settings: () => ({ main: "anthropic/claude-sonnet-4-5", compactor: { enabled: true, model: "anthropic/claude-sonnet-4-5", maxConcurrent: 2 } }) as never,
			models: { getModel: () => ({ provider: "anthropic", id: "claude-sonnet-4-5", api: "anthropic-messages", maxTokens: 4096 }) } as never,
			authPath: "__nonexistent_auth__.json",
			env: {},
		});
		compactor.bind(fakeHarness as never);

		// First pass simulates an optimistic commit conflict retrying the callback once
		await compactor.pass();
		assert.equal(commitCalls, 1);
		assert.deepEqual(createdTasks, ["0:0"], "Commit retry inside pass() must NOT duplicate tx.createTask calls");

		// Now abort the running build task 5 consecutive times
		const buildTaskDef = (compactor.extension.tasks![0] as unknown as {
			definition?: {
				abort?: (task: { input: { level: number; index: number } }, rt: unknown, ctx: unknown) => Promise<void>;
				phases?: { ask?: (task: { input: { level: number; index: number }; state: { checkpoint: { phase: "ask"; shape: string; replies: string[]; calls: number; errors: number; at: number } } }, rt: unknown, ctx: unknown) => Promise<void> };
			};
		}).definition!;
		assert.ok(typeof buildTaskDef?.abort === "function");
		const taskRuntime = {
			snapshot: fakeHarness.snapshot,
			commit: fakeHarness.commit,
			entry: async () => ({
				id: 1,
				kind: "pi.tool-result",
				model: [{ role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "big message ".repeat(60) }], timestamp: 1 }],
			}),
		};

		for (let i = 0; i < 5; i++) {
			const qNow = docs.get(QueueDoc) as typeof queue;
			if (!qNow.running.includes("0:0")) qNow.running.push("0:0");
			await buildTaskDef.abort!({ input: { level: 0, index: 0 } }, taskRuntime, ctx);
		}

		// Also verify ask() catch path with AbortError never increments failCounts/tombstoned
		const ac = new AbortController();
		const qAsk = docs.get(QueueDoc) as typeof queue;
		if (!qAsk.running.includes("0:0")) qAsk.running.push("0:0");
		await buildTaskDef.phases!.ask!(
			{ input: { level: 0, index: 0 }, state: { checkpoint: { phase: "ask", shape: "", replies: [], calls: 0, errors: 0, at: 1 } } },
			{
				...taskRuntime,
				signal: ac.signal,
				models: {
					getModel: () => ({ provider: "anthropic", id: "claude-sonnet-4-5", api: "anthropic-messages", maxTokens: 4096 }),
					completeSimple: async () => {
						throw new DOMException("aborted", "AbortError");
					},
				},
			},
			ctx,
		);

		const finalQueue = docs.get(QueueDoc) as typeof queue;
		assert.equal(finalQueue.failCounts?.["0:0"] ?? 0, 0, `Aborts must NEVER increment per-node failCounts (lastError=${finalQueue.lastError})`);
		assert.equal(finalQueue.tombstoned ?? 0, 0, "5 consecutive aborts must NEVER tombstone a healthy node");
		assert.equal(finalQueue.streak, 0, "Aborts must NEVER increment breaker streak");

		// Meanwhile, 3 real errors on applyNodeSettlement still tombstone cleanly
		const qReal = emptyQueue();
		qReal.leaves = [5];
		for (let i = 0; i < 3; i++) {
			qReal.running.push("0:5");
			applyNodeSettlement(qReal, "0:5", 0, 5, { error: "bad input" });
		}
		assert.equal(qReal.tombstoned, 1);
	});

	it("F-26.4: applyBudget accounts for image blocks and elides aged image-only tool results", () => {
		const fakeImg = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ";
		const imgToolResult = (id: string): Message =>
			({
				role: "toolResult",
				toolCallId: id,
				toolName: "screenshot",
				content: [{ type: "image", data: fakeImg, mimeType: "image/png" }],
				isError: false,
				timestamp: 10,
			}) as unknown as Message;
		const asstCall = (id: string): Message =>
			({
				role: "assistant",
				content: [{ type: "toolCall", id, name: "screenshot", arguments: {} }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: 10,
			}) as unknown as Message;

		// Build 5 rounds of pure image toolResults; room after first user msg ~5000 tokens
		const messages: Message[] = [
			{ role: "user", content: [{ type: "text", text: "inspect screenshots" }], timestamp: 1 } as Message,
			asstCall("c1"),
			imgToolResult("c1"),
			asstCall("c2"),
			imgToolResult("c2"),
			asstCall("c3"),
			imgToolResult("c3"),
			asstCall("c4"),
			imgToolResult("c4"),
			asstCall("c5"),
			imgToolResult("c5"),
		];
		// Tight limit (~5,000 tokens) forces both bulky trim (>60%) and elide (>85%) across 5 image rounds (~6,857 tok total)
		const budgeted = applyBudget(messages, 5_000);
		assert.notEqual(budgeted, messages, "Budget hook should modify oversized image-heavy conversation");

		// Round 1 & 2 (older than KEEP_ROUNDS=2) must be replaced with text stub placeholders and have NO image blocks left
		for (const idx of [2, 4]) {
			const m = budgeted[idx] as { role: string; content: Array<{ type: string; text?: string }> };
			assert.equal(m.content.some((b) => b.type === "image"), false, `Aged image toolResult[${idx}] must be elided`);
			assert.equal(m.content[0]?.type, "text");
			assert.match(m.content[0]?.text ?? "", /^\[output (?:trimmed|elided)/u);
		}
		// Latest round (index 10) must stay untouched with its image block preserved
		const newest = budgeted[10] as { content: Array<{ type: string }> };
		assert.equal(newest.content[0]?.type, "image", "Newest tool round image must remain intact");
	});

	it("F-28: applyBudget caps 1,000,000-context models (e.g. glm-5.3-flash) by MAX_TRIM_TOKENS (120K) and MAX_ELIDE_TOKENS (150K)", () => {
		const bashCall = (id: string): Message =>
			({
				role: "assistant",
				content: [{ type: "toolCall", id, name: "bash", arguments: { command: "cat log.txt" } }],
				api: "openai-completions",
				provider: "zai",
				model: "glm-5.3-flash",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: 10,
			}) as unknown as Message;
		const bashDump = (id: string, chars: number): Message =>
			({
				role: "toolResult",
				toolCallId: id,
				toolName: "bash",
				content: [{ type: "text", text: "X".repeat(chars) }],
				isError: false,
				timestamp: 10,
			}) as unknown as Message;

		assert.equal(MAX_TRIM_TOKENS, 120_000);
		assert.equal(MAX_ELIDE_TOKENS, 150_000);

		// 1. 1M context window (`limit = 934_000`) with only ~80K tokens stays untouched (< 120K AND < 60% of 934K)
		const smallMsgs: Message[] = [
			{ role: "user", content: [{ type: "text", text: "inspect logs" }], timestamp: 1 } as Message,
			bashCall("b1"),
			bashDump("b1", 160_000),
			bashCall("b2"),
			bashDump("b2", 160_000),
		];
		assert.equal(applyBudget(smallMsgs, 934_000), smallMsgs, "80K conversation on 1M model must stay untouched");

		// 2. 1M context window with 5 rounds x ~35K tokens = ~175K tokens (far below 60% of 934K = 560K, above 150K ceiling)
		const bloatedMsgs: Message[] = [
			{ role: "user", content: [{ type: "text", text: "inspect big bash dumps" }], timestamp: 1 } as Message,
			bashCall("r1"),
			bashDump("r1", 140_000),
			bashCall("r2"),
			bashDump("r2", 140_000),
			bashCall("r3"),
			bashDump("r3", 140_000),
			bashCall("r4"),
			bashDump("r4", 140_000),
			bashCall("r5"),
			bashDump("r5", 140_000),
		];
		const budgeted1M = applyBudget(bloatedMsgs, 934_000);
		assert.notEqual(budgeted1M, bloatedMsgs, "1M model must compact once absolute 120K/150K ceiling is crossed");
		for (const idx of [2, 4, 6]) {
			const m = budgeted1M[idx] as { content: Array<{ text?: string }> };
			assert.match(m.content[0]?.text ?? "", /^\[output (?:trimmed|elided)/u, `Older round[${idx}] must be compacted`);
		}
		const newest1M = budgeted1M[10] as { content: Array<{ text?: string }> };
		assert.equal(newest1M.content[0]?.text?.length, 140_000, "Newest round bash dump must remain intact");
		const totalAfter = budgeted1M.reduce((sum, m) => sum + estimateTokens(m), 0);
		assert.ok(totalAfter < 100_000, `Expected compacted 1M prompt well below 100K tokens, got ${totalAfter}`);

		// 3. Smaller 128K window (`limit = 110_000`) still fires at 60% of room (~66K, before 120K ceiling)
		const midMsgs: Message[] = [
			{ role: "user", content: [{ type: "text", text: "mid context" }], timestamp: 1 } as Message,
			bashCall("m1"),
			bashDump("m1", 100_000),
			bashCall("m2"),
			bashDump("m2", 100_000),
			bashCall("m3"),
			bashDump("m3", 100_000),
		];
		const budgeted128K = applyBudget(midMsgs, 110_000);
		assert.notEqual(budgeted128K, midMsgs, "Smaller window must still trigger at 60% of room (< 120K)");
	});
});
