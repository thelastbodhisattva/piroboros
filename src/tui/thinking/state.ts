import {
	cacheLookupSteps,
	cacheStoreSteps,
	createThinkingCacheState,
	effectiveThinkingMode,
	hashThinkingText,
	transitionThinkingGlobalMode,
	type ThinkingCacheState,
} from "../../state/thinking-cache-fsm.ts";
import { deriveThinkingSteps } from "./parse.ts";
import type { DerivedThinkingStep, ThinkingSourceBlock, ThinkingStepsMode } from "./types.ts";

// The thinking panel's state: wired to explicit ThinkingStreamCache FSM (specs/ThinkingStreamCache.tla).

export const MEMO_MAX = 256;
export const LIVE_INTERVAL_MS = 100;
export const LIVE_TAIL_CODE_POINTS = 32_000;
export const MODES: readonly ThinkingStepsMode[] = ["collapsed", "summary", "expanded"];
export const DEFAULT_MODE: ThinkingStepsMode = "summary";

/** The thinking blocks of an assistant message that have something to show: text, or a redacted marker. */
export function thinkingBlocksOf(message: unknown): ThinkingSourceBlock[] {
	const content = (message as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) return [];
	const out: ThinkingSourceBlock[] = [];
	content.forEach((block: { type?: string; thinking?: unknown; redacted?: unknown } | null, contentIndex) => {
		if (block?.type !== "thinking") return;
		const text = typeof block.thinking === "string" ? block.thinking : "";
		const redacted = block.redacted === true;
		if (redacted || text.trim() !== "") out.push({ contentIndex, text, ...(redacted ? { redacted } : {}) });
	});
	return out;
}

/** The last `max` code points of `text`; the text itself when it is not longer. */
export function tailOf(text: string, max = LIVE_TAIL_CODE_POINTS): string {
	if (text.length <= max) return text;
	const points = Array.from(text);
	return points.length <= max ? text : points.slice(-max).join("");
}

/**
 * Step derivation with content-addressed, live-vs-final segregated LRU memo (`ThinkingStreamCache.tla`).
 */
export class StepMemo {
	/** Parser runs so far; tests read it. */
	derives = 0;
	private readonly state: ThinkingCacheState;
	private readonly now: () => number;

	constructor(now: () => number = Date.now) {
		this.now = now;
		this.state = createThinkingCacheState(MEMO_MAX, LIVE_INTERVAL_MS);
	}

	get size(): number {
		return this.state.finalEntries.size + this.state.liveEntries.size;
	}

	/** Steps of every non-redacted block of one message, in order. `id` is the entry id, or "live:"+attempt while streaming. */
	steps(conversation: string | number, id: string, blocks: readonly ThinkingSourceBlock[], live: boolean): DerivedThinkingStep[] {
		const out: DerivedThinkingStep[] = [];
		let ordinal = 0;
		for (const block of blocks) {
			if (block.redacted === true && block.text.trim() === "") continue;
			const blockIndex = ordinal++;
			const text = live ? tailOf(block.text) : block.text;
			const contentHash = hashThinkingText(text);
			const key = `${conversation}|${id}|${blockIndex}|${contentHash}`;
			const markKey = `live|${conversation}|${id}|${blockIndex}`;
			const now = this.now();
			let steps = cacheLookupSteps(this.state, key, markKey, contentHash, live, now);
			if (steps === undefined) {
				this.derives += 1;
				steps = deriveThinkingSteps([{ contentIndex: block.contentIndex, text }]).map((step) => ({ ...step, blockIndex }));
				cacheStoreSteps(this.state, key, markKey, contentHash, steps, live, now);
			}
			out.push(...steps);
		}
		return out;
	}
}

/**
 * The display mode. Held in memory for the session; the global value is settings tui.thinkingSteps (default summary).
 * Restore order: session, then global, then summary.
 */
export class ThinkingState {
	readonly memo: StepMemo;
	private session: ThinkingStepsMode | undefined;
	private readonly listeners = new Set<() => void>();
	private readonly readGlobal: () => ThinkingStepsMode | undefined;
	private readonly writeGlobal: (value: ThinkingStepsMode | "clear") => void;

	constructor(options: { global: () => ThinkingStepsMode | undefined; write: (value: ThinkingStepsMode | "clear") => void; now?: () => number }) {
		this.readGlobal = options.global;
		this.writeGlobal = options.write;
		this.memo = new StepMemo(options.now);
	}

	mode(): ThinkingStepsMode {
		return effectiveThinkingMode({ session: this.session }, this.readGlobal(), DEFAULT_MODE);
	}

	set(mode: ThinkingStepsMode): void {
		this.session = mode;
		this.notify();
	}

	/** Drops the session override, so the global setting shows again. */
	clearSession(): void {
		this.session = undefined;
		this.notify();
	}

	cycle(): ThinkingStepsMode {
		const next = MODES[(MODES.indexOf(this.mode()) + 1) % MODES.length]!;
		this.set(next);
		return next;
	}

	/** Writes the global setting first; on `clear`, drops the session override so global/default inherits cleanly. */
	setGlobal(value: ThinkingStepsMode | "clear"): void {
		this.writeGlobal(value);
		this.session = transitionThinkingGlobalMode(value).session;
		this.notify();
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}
}
