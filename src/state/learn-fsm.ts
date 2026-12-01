/**
 * Explicit FSM for the autonomous learning loop and monotone undo version stacks.
 * Matches `specs/LearnPipeline.tla` 1:1.
 */

export type LearnPhase =
	| "idle"
	| "ask"
	| "sleeping_busy"
	| "retry_long"
	| "applying"
	| "aborted"
	| "completed"
	| "failed";

export interface LearnPipelineState {
	phase: LearnPhase;
	permitted: boolean;
	permittedFrom: number;
	watermark: number;
	passFrom: number;
	passTo: number;
	busyCount: number;
	retriedLong: boolean;
	maxBusy: number;
}

export type LearnPipelineEvent =
	| { type: "set_permission"; permitted: boolean; chatEnd: number }
	| { type: "start_pass"; fromEntry: number; toEntry: number }
	| { type: "busy_retry" }
	| { type: "wake_from_sleep" }
	| { type: "retry_longer_limit" }
	| { type: "enter_apply" }
	| { type: "finish"; advanceWatermark: boolean; ok: boolean }
	| { type: "abort" }
	| { type: "reset" };

export interface LearnTransitionResult {
	ok: boolean;
	state: LearnPipelineState;
	reason?: string;
}

export function initialLearnPipelineState(maxBusy = 5): LearnPipelineState {
	return {
		phase: "idle",
		permitted: false,
		permittedFrom: 0,
		watermark: 0,
		passFrom: 0,
		passTo: 0,
		busyCount: 0,
		retriedLong: false,
		maxBusy,
	};
}

export function transitionLearnPipeline(
	state: LearnPipelineState,
	event: LearnPipelineEvent,
): LearnTransitionResult {
	const ok = (next: Partial<LearnPipelineState>): LearnTransitionResult => ({ ok: true, state: { ...state, ...next } });
	const fail = (reason: string): LearnTransitionResult => ({ ok: false, state, reason });
	const isTerminal = ["idle", "completed", "failed", "aborted"].includes(state.phase);

	switch (event.type) {
		case "set_permission": {
			const permittedFrom = event.permitted && !state.permitted ? Math.max(state.permittedFrom, event.chatEnd) : state.permittedFrom;
			return ok({ permitted: event.permitted, permittedFrom, watermark: event.permitted ? Math.max(state.watermark, permittedFrom) : state.watermark });
		}
		case "start_pass":
			if (!isTerminal) return fail(`cannot start pass in phase ${state.phase}`);
			if (!state.permitted || event.fromEntry < state.permittedFrom || event.toEntry <= event.fromEntry) {
				return fail("ConsentBoundary: pass range violates consent boundary");
			}
			return ok({ phase: "ask", passFrom: event.fromEntry, passTo: event.toEntry, busyCount: 0, retriedLong: false });
		case "busy_retry": {
			if (state.phase !== "ask" && state.phase !== "retry_long") return fail(`cannot retry busy in phase ${state.phase}`);
			const busyCount = state.busyCount + 1;
			return busyCount >= state.maxBusy ? fail("busy retries exhausted") : ok({ phase: "sleeping_busy", busyCount });
		}
		case "wake_from_sleep":
			return state.phase === "sleeping_busy" ? ok({ phase: state.retriedLong ? "retry_long" : "ask" }) : fail(`cannot wake from phase ${state.phase}`);
		case "retry_longer_limit":
			return state.phase === "ask" && !state.retriedLong ? ok({ phase: "retry_long", retriedLong: true }) : fail("cannot retry longer output limit twice");
		case "enter_apply":
			if (state.phase !== "ask" && state.phase !== "retry_long") return fail(`cannot enter apply in phase ${state.phase}`);
			if (!state.permitted || state.passFrom < state.permittedFrom) return fail("ConsentBoundary: consent revoked before apply");
			return ok({ phase: "applying" });
		case "finish":
			if (state.phase !== "ask" && state.phase !== "retry_long" && state.phase !== "applying") return fail(`cannot finish in phase ${state.phase}`);
			return ok({ phase: event.ok ? "completed" : "failed", watermark: event.advanceWatermark ? Math.max(state.watermark, state.passTo) : state.watermark });
		case "abort":
			return isTerminal ? fail(`cannot abort in phase ${state.phase}`) : ok({ phase: "aborted", watermark: Math.max(state.watermark, state.passTo) });
		case "reset":
			return !isTerminal ? fail("cannot reset active pass") : ok({ phase: "idle", busyCount: 0, retriedLong: false });
	}
}

export interface LearnLedgerRow {
	at: number;
	pass: string;
	name: string;
	op: "create" | "patch" | "undo";
	before: string | null;
	after: string | null;
}

/**
 * Reconstructs the strict monotone version stack of hashes `[v0, v1, ..., vN]` for a learned skill.
 * Eliminates `H1 <-> H2` infinite undo oscillation by computing the strict predecessor on undo
 * (stopping at deletion once stack is exhausted) rather than blindly flipping `(before, after)`.
 */
export function buildMonotoneVersionStack(rows: readonly LearnLedgerRow[], skillName: string): string[] {
	const stack: string[] = [];
	for (const row of rows) {
		if (row.name !== skillName) continue;
		if (row.op === "create") {
			stack.length = 0;
			if (row.after !== null) stack.push(row.after);
		} else if (row.op === "patch") {
			if (row.after !== null) {
				if (stack.length === 0 && row.before !== null) stack.push(row.before);
				if (stack.at(-1) !== row.after) stack.push(row.after);
			}
		} else if (row.op === "undo") {
			if (row.after === null) {
				stack.length = 0;
			} else {
				const idx = stack.lastIndexOf(row.after);
				if (idx >= 0) stack.splice(idx + 1);
				else stack.push(row.after);
			}
		}
	}
	return stack;
}

/**
 * Given the monotone version stack, returns the exact predecessor hash for the next undo step,
 * or `null` when undoing removes the initially created file cleanly.
 */
export function nextUndoTargetHash(rows: readonly LearnLedgerRow[], skillName: string, currentLiveHash: string): string | null | "mismatch" {
	const stack = buildMonotoneVersionStack(rows, skillName);
	if (stack.length === 0 || stack.at(-1) !== currentLiveHash) {
		return "mismatch";
	}
	if (stack.length === 1) {
		return null;
	}
	return stack[stack.length - 2]!;
}
