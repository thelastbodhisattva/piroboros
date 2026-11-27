import { createHash } from "node:crypto";
import { registerCache } from "../cache-telemetry.ts";
import {
	beginWarmingFlight,
	clearPrefixGateState,
	createPrefixGateState,
	finishWarmingFlight,
	isWarmKey,
	promoteWarmKey,
	type PrefixGateState,
} from "../state/prefix-gate-fsm.ts";

// Single-Flight Prompt Prefix Warming Gate (OptChat audit).
//
// When a prompt prefix (e.g. Compactor `<chat>` context or main view prefix) is cold,
// concurrent requests sharing that exact prefix would otherwise all fire simultaneously
// and pay N x cold cache-write cost instead of 1 cache-write + (N-1) cache-reads.
//
// State machine per prefix key:
//   cold    --first caller--> warming (runs fn(), others await flight)
//   warming --warmer ok-----> warm    (TTL refreshed; waiters wake and run concurrently)
//   warming --warmer error--> cold    (waiters wake cleanly without cascading failure)
//   warm    --read within TTL-> warm  (immediate concurrent pass-through; TTL refreshed)
//   warm    --TTL expired---> cold

export const DEFAULT_PREFIX_TTL_MS = 270_000; // 4.5 min (safely inside Anthropic 5-min ephemeral cache TTL)
export const MAX_TRACKED_PREFIXES = 128;

export interface PrefixGateStats {
	warmHits: number;
	coldWrites: number;
	coalescedWaiters: number;
	bypassedSubThreshold: number;
	trackedKeys: number;
	inFlightKeys: number;
}

export interface PrefixKeyInput {
	provider: string;
	modelId: string;
	systemPrompt?: string;
	tools?: unknown;
	prefix: string;
}

export interface PrefixRunOptions<T> {
	signal?: AbortSignal;
	shouldWarm?: (result: T) => boolean;
	/** Estimated prompt-prefix token count (system + tools + prefix). */
	prefixTokens?: number;
	/** Minimum cacheable prefix tokens for the target provider/model; sub-threshold requests bypass the gate. */
	minTokens?: number;
}

interface PrefixEntry {
	warmedAt: number;
}

/** Deterministic JSON serialization with recursively sorted object keys and cycle/BigInt/function guards. */
export function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
	if (value === null) return "null";
	if (value === undefined || typeof value === "function" || typeof value === "symbol") return "";
	if (typeof value === "bigint") return JSON.stringify(value.toString());
	if (typeof value !== "object") return JSON.stringify(value) ?? "";
	if (seen.has(value)) return JSON.stringify("[Circular]");
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			return `[${value.map((item) => {
				const s = canonicalJson(item, seen);
				return s === "" ? "null" : s;
			}).join(",")}]`;
		}
		const obj = value as Record<string, unknown>;
		const keys = Object.keys(obj).sort();
		const parts: string[] = [];
		for (const key of keys) {
			const s = canonicalJson(obj[key], seen);
			if (s === "") continue;
			parts.push(`${JSON.stringify(key)}:${s}`);
		}
		return `{${parts.join(",")}}`;
	} finally {
		seen.delete(value);
	}
}

/**
 * Provider/model minimum prompt-cache prefix threshold in tokens.
 * Prefixes shorter than this floor are ignored by provider prompt caches, so serializing
 * concurrent callers on them adds latency for zero cache benefit.
 */
export function minCacheablePrefixTokens(provider: string, modelId: string): number {
	const p = provider.toLowerCase();
	const m = modelId.toLowerCase();
	if (p.includes("anthropic") || m.includes("claude")) {
		// Parse `<family>-<major>[.-<minor>]`, ignoring 8-digit release dates (e.g. `-20251001`).
		const match = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[-.](\d{1,2})(?=$|[-_.:]))?/u.exec(m);
		if (match !== null) {
			const family = match[1]!;
			const major = Number(match[2]);
			const minor = match[3] !== undefined ? Number(match[3]) : 0;
			if (family === "fable" || family === "mythos") {
				return major >= 5 ? 512 : 1_024;
			}
			if (family === "opus") {
				if (major >= 5) return 512;
				if (major === 4 && minor >= 8) return 1_024;
				if (major === 4 && minor === 7) return 2_048;
				if (major === 4 && (minor === 5 || minor === 6)) return 4_096;
				return 1_024;
			}
			if (family === "sonnet") {
				if (major > 5 || (major === 5 && minor >= 5)) return 512;
				return 1_024;
			}
			if (family === "haiku") {
				if (major >= 5) return 512;
				if (major === 4) return 4_096;
				return 2_048;
			}
		}
		// Legacy Claude 3.x Haiku models require 2,048 tokens; older Sonnet/Opus default to 1,024.
		if (/haiku/u.test(m)) return 2_048;
		return 1_024;
	}
	// OpenAI automatic prefix caching (and compatible providers) activate at >=1,024 tokens.
	return 1_024;
}

/** Fast conservative token estimate (~4 chars/token) across system prompt, tool declarations, and prefix text. */
export function estimatePrefixTokens(input: Pick<PrefixKeyInput, "systemPrompt" | "tools" | "prefix">): number {
	const sysLen = input.systemPrompt?.length ?? 0;
	const toolsLen = input.tools === undefined ? 0 : canonicalJson(input.tools).length;
	const prefixLen = input.prefix.length;
	const totalChars = sysLen + toolsLen + prefixLen;
	return totalChars === 0 ? 0 : Math.ceil(totalChars / 4);
}

/**
 * Collision-resistant prompt-cache fingerprint hashing ALL vendor cache isolation dimensions
 * with explicit length-prefixed framing: `(provider, modelId, systemPrompt, canonical(tools), prefix)`.
 * Prevents cross-provider, cross-model, cross-system-prompt, or cross-tool-set gate collisions.
 */
export function prefixFingerprint(input: PrefixKeyInput): string {
	const systemPrompt = input.systemPrompt ?? "";
	const toolsSerialized = input.tools === undefined || (Array.isArray(input.tools) && input.tools.length === 0)
		? ""
		: canonicalJson(input.tools);
	const hash = createHash("sha256");
	const feed = (field: string): void => {
		hash.update(String(field.length));
		hash.update(":");
		hash.update(field);
		hash.update("|");
	};
	feed(input.provider);
	feed(input.modelId);
	feed(systemPrompt);
	feed(toolsSerialized);
	feed(input.prefix);
	return hash.digest("hex").slice(0, 32);
}

/**
 * Derive a forked-prefix fingerprint for a same-model read-only scout inheriting the root's
 * byte-identical `(provider, modelId, systemPrompt, tools, chat_tree)` prefix so concurrent
 * scouts coalesce onto the root's warm cache instead of busting it by dropping write tools.
 */
export function forkedPrefixFingerprint(rootInput: PrefixKeyInput): string {
	return prefixFingerprint(rootInput);
}

/**
 * Derive a guaranteed-isolated fingerprint for a clean-context adversarial verifier whose
 * system prompt and inputs contain ONLY diff, test output, and targeted files (zero parent CoT).
 */
export function cleanContextPrefixFingerprint(input: PrefixKeyInput & { verifierScope?: string }): string {
	const scope = input.verifierScope ?? "clean-verifier";
	return prefixFingerprint({
		...input,
		systemPrompt: `[${scope}]\n${input.systemPrompt ?? ""}`,
	});
}

function waitWithSignal(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
	if (signal === undefined) return promise;
	if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
	return new Promise<void>((resolve, reject) => {
		const onAbort = (): void => reject(signal.reason ?? new Error("aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

function isAbortSignal(value: unknown): value is AbortSignal {
	return typeof value === "object" && value !== null && "aborted" in value && typeof (value as AbortSignal).addEventListener === "function";
}

export class SingleFlightPrefixGate {
	private readonly gate: PrefixGateState<Promise<void>>;
	private readonly now: () => number;
	private warmHits = 0;
	private coldWrites = 0;
	private coalescedWaiters = 0;
	private bypassedSubThreshold = 0;
	private readonly metrics;

	constructor(opts: { ttlMs?: number; maxKeys?: number; now?: () => number; name?: string } = {}) {
		this.now = opts.now ?? Date.now;
		this.gate = createPrefixGateState(opts.ttlMs ?? DEFAULT_PREFIX_TTL_MS, opts.maxKeys ?? MAX_TRACKED_PREFIXES);
		this.metrics = registerCache({
			name: opts.name ?? "chat.prefixWarmGate",
			file: "src/chat/prefix-gate.ts",
			policy: "Single-Flight LRU + TTL",
			maxCap: this.gate.maxKeys,
			size: () => this.gate.warm.size,
		});
	}

	private isWarm(key: string): boolean {
		return isWarmKey(this.gate, key, this.now());
	}

	private markWarm(key: string, atEpoch = this.gate.epoch): void {
		const beforeEvictions = this.gate.evictions;
		promoteWarmKey(this.gate, key, this.now(), atEpoch);
		if (this.gate.evictions > beforeEvictions) this.metrics.evict();
	}

	/**
	 * Execute `fn` under single-flight prefix warming for `key`:
	 * - If `prefixTokens < minTokens`, bypasses single-flight serialization cleanly (providers do not cache sub-threshold prefixes).
	 * - If `key` is already warm within TTL, executes immediately (concurrently).
	 * - If another caller is currently warming `key`, awaits that warming flight (respecting `signal`)
	 *   before executing `fn` against the warmed cache.
	 * - If `key` is cold and idle, acquires the warming flight, runs `fn`, marks `key` warm on success
	 *   when still in the same epoch (`ClearEpochFence`), and releases all waiters.
	 */
	async run<T>(
		key: string,
		fn: () => Promise<T>,
		optionsOrSignal?: AbortSignal | PrefixRunOptions<T>,
		legacyShouldWarm?: (result: T) => boolean,
	): Promise<T> {
		const opts: PrefixRunOptions<T> = isAbortSignal(optionsOrSignal)
			? { signal: optionsOrSignal, shouldWarm: legacyShouldWarm }
			: { ...(optionsOrSignal ?? {}), ...(legacyShouldWarm !== undefined && optionsOrSignal?.shouldWarm === undefined ? { shouldWarm: legacyShouldWarm } : {}) };
		const { signal, shouldWarm, prefixTokens, minTokens } = opts;

		// Bypass single-flight gating when the prefix is below the provider's minimum cacheable token threshold.
		if (prefixTokens !== undefined && minTokens !== undefined && prefixTokens < minTokens) {
			if (signal?.aborted) throw signal.reason ?? new Error("aborted");
			this.bypassedSubThreshold += 1;
			return await fn();
		}

		for (;;) {
			if (signal?.aborted) throw signal.reason ?? new Error("aborted");

			if (this.isWarm(key)) {
				const readEpoch = this.gate.epoch;
				this.warmHits += 1;
				this.metrics.hit();
				const result = await fn();
				// Refresh TTL on completion of a warm call when the provider reply succeeded within the same epoch.
				if (shouldWarm === undefined || shouldWarm(result)) {
					this.markWarm(key, readEpoch);
				}
				return result;
			}

			let release!: () => void;
			const flight = new Promise<void>((resolve) => {
				release = resolve;
			});
			const acquired = beginWarmingFlight(this.gate, key, flight);
			if (!acquired.started) {
				release();
				this.coalescedWaiters += 1;
				await waitWithSignal(acquired.existing, signal);
				continue;
			}

			this.coldWrites += 1;
			this.metrics.miss();
			let canWarm = false;
			try {
				const result = await fn();
				canWarm = shouldWarm === undefined || shouldWarm(result);
				return result;
			} finally {
				const beforeEvictions = this.gate.evictions;
				finishWarmingFlight(this.gate, key, flight, acquired.epoch, canWarm, this.now());
				if (this.gate.evictions > beforeEvictions) this.metrics.evict();
				release();
			}
		}
	}

	/** Explicitly mark a prefix key warm (e.g. after a known cache write). */
	touch(key: string): void {
		this.markWarm(key);
	}

	/** Clear tracked warm prefixes and advance epoch so in-flight flights from earlier epochs cannot warm stale entries. */
	clear(): void {
		clearPrefixGateState(this.gate);
	}

	stats(): PrefixGateStats {
		return {
			warmHits: this.warmHits,
			coldWrites: this.coldWrites,
			coalescedWaiters: this.coalescedWaiters,
			bypassedSubThreshold: this.bypassedSubThreshold,
			trackedKeys: this.gate.warm.size,
			inFlightKeys: this.gate.inFlight.size,
		};
	}
}
