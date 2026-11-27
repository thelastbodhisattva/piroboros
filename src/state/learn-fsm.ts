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
	switch (event.type) {
		case "set_permission": {
			const nextFrom = event.permitted && !state.permitted ? Math.max(state.permittedFrom, event.chatEnd) : state.permittedFrom;
			const nextWm = event.permitted ? Math.max(state.watermark, nextFrom) : state.watermark;
			return {
				ok: true,
				state: {
					...state,
					permitted: event.permitted,
					permittedFrom: nextFrom,
					watermark: nextWm,
				},
			};
		}

		case "start_pass": {
			if (state.phase !== "idle" && state.phase !== "completed" && state.phase !== "failed" && state.phase !== "aborted") {
				return { ok: false, state, reason: `cannot start pass in phase ${state.phase}` };
			}
			if (!state.permitted || event.fromEntry < state.permittedFrom || event.toEntry <= event.fromEntry) {
				return { ok: false, state, reason: "ConsentBoundary: pass range violates consent boundary" };
			}
			return {
				ok: true,
				state: {
					...state,
					phase: "ask",
					passFrom: event.fromEntry,
					passTo: event.toEntry,
					busyCount: 0,
					retriedLong: false,
				},
			};
		}

		case "busy_retry": {
			if (state.phase !== "ask" && state.phase !== "retry_long") {
				return { ok: false, state, reason: `cannot retry busy in phase ${state.phase}` };
			}
			const nextBusy = state.busyCount + 1;
			if (nextBusy >= state.maxBusy) {
				return { ok: false, state, reason: "busy retries exhausted" };
			}
			return {
				ok: true,
				state: {
					...state,
					phase: "sleeping_busy",
					busyCount: nextBusy,
				},
			};
		}

		case "wake_from_sleep": {
			if (state.phase !== "sleeping_busy") {
				return { ok: false, state, reason: `cannot wake from phase ${state.phase}` };
			}
			return {
				ok: true,
				state: {
					...state,
					phase: state.retriedLong ? "retry_long" : "ask",
				},
			};
		}

		case "retry_longer_limit": {
			if (state.phase !== "ask" || state.retriedLong) {
				return { ok: false, state, reason: "cannot retry longer output limit twice" };
			}
			return {
				ok: true,
				state: {
					...state,
					phase: "retry_long",
					retriedLong: true,
				},
			};
		}

		case "enter_apply": {
			if (state.phase !== "ask" && state.phase !== "retry_long") {
				return { ok: false, state, reason: `cannot enter apply in phase ${state.phase}` };
			}
			if (!state.permitted || state.passFrom < state.permittedFrom) {
				return { ok: false, state, reason: "ConsentBoundary: consent revoked before apply" };
			}
			return {
				ok: true,
				state: { ...state, phase: "applying" },
			};
		}

		case "finish": {
			if (state.phase !== "ask" && state.phase !== "retry_long" && state.phase !== "applying") {
				return { ok: false, state, reason: `cannot finish in phase ${state.phase}` };
			}
			const watermark = event.advanceWatermark ? Math.max(state.watermark, state.passTo) : state.watermark;
			return {
				ok: true,
				state: {
					...state,
					phase: event.ok ? "completed" : "failed",
					watermark,
				},
			};
		}

		case "abort": {
			if (state.phase === "idle" || state.phase === "completed" || state.phase === "failed" || state.phase === "aborted") {
				return { ok: false, state, reason: `cannot abort in phase ${state.phase}` };
			}
			return {
				ok: true,
				state: {
					...state,
					phase: "aborted",
					watermark: Math.max(state.watermark, state.passTo),
				},
			};
		}

		case "reset": {
			if (state.phase === "ask" || state.phase === "sleeping_busy" || state.phase === "retry_long" || state.phase === "applying") {
				return { ok: false, state, reason: "cannot reset active pass" };
			}
			return {
				ok: true,
				state: { ...state, phase: "idle", busyCount: 0, retriedLong: false },
			};
		}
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
