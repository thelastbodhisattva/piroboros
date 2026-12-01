/**
 * Explicit discriminated-union FSM for Codemode Sandbox & Store execution.
 * Formally specified in specs/CodemodeExecution.tla.
 */

export type CodemodeExecState =
	| { phase: "init"; maxToolCalls: number; maxConcurrent: number; maxS1Calls: number }
	| { phase: "running"; maxToolCalls: number; maxConcurrent: number; maxS1Calls: number; totalCalls: number; activeCalls: number; s1Calls: number; activeS1Calls: number }
	| { phase: "draining"; maxToolCalls: number; maxConcurrent: number; maxS1Calls: number; totalCalls: number; activeCalls: number; s1Calls: number; activeS1Calls: number; ok: boolean; unsettledCalls: number; hasStoreWrites: boolean }
	| { phase: "settled"; ok: boolean; unsettledCalls: number; s1Calls: number; hasStoreWrites: boolean; storeCommitted: boolean; aborted: boolean };

export type CodemodeExecEvent =
	| { type: "start_worker" }
	| { type: "dispatch_call" }
	| { type: "settle_call" }
	| { type: "dispatch_s1" }
	| { type: "settle_s1" }
	| { type: "begin_finish"; ok: boolean; hasStoreWrites: boolean; aborted: boolean }
	| { type: "finish_drain"; remainingUnsettled: number }
	| { type: "commit_store" };

export function initialCodemodeExecState(maxToolCalls = 64, maxConcurrent = 8, maxS1Calls = 0): CodemodeExecState {
	return {
		phase: "init",
		maxToolCalls,
		maxConcurrent,
		maxS1Calls: Math.max(0, Math.floor(maxS1Calls)),
	};
}

export function transitionCodemodeExec(
	state: CodemodeExecState,
	event: CodemodeExecEvent,
): { ok: true; state: CodemodeExecState } | { ok: false; state: CodemodeExecState; reason: string } {
	switch (event.type) {
		case "start_worker":
			if (state.phase !== "init") return { ok: false, state, reason: `cannot start_worker from ${state.phase}` };
			return {
				ok: true,
				state: {
					phase: "running",
					maxToolCalls: state.maxToolCalls,
					maxConcurrent: state.maxConcurrent,
					maxS1Calls: state.maxS1Calls,
					totalCalls: 0,
					activeCalls: 0,
					s1Calls: 0,
					activeS1Calls: 0,
				},
			};
		case "dispatch_call":
			if (state.phase !== "running") return { ok: false, state, reason: `cannot dispatch_call from ${state.phase}` };
			if (state.totalCalls >= state.maxToolCalls) return { ok: false, state, reason: "maxToolCalls exceeded" };
			if (state.activeCalls >= state.maxConcurrent) return { ok: false, state, reason: "maxConcurrent slots saturated" };
			return {
				ok: true,
				state: {
					...state,
					totalCalls: state.totalCalls + 1,
					activeCalls: state.activeCalls + 1,
				},
			};
		case "settle_call":
			if (state.phase === "running") {
				if (state.activeCalls <= 0) return { ok: false, state, reason: "no active call to settle" };
				return { ok: true, state: { ...state, activeCalls: state.activeCalls - 1 } };
			}
			if (state.phase === "draining") {
				if (state.activeCalls <= 0) return { ok: false, state, reason: "no active call to settle during drain" };
				const nextActive = state.activeCalls - 1;
				return {
					ok: true,
					state: {
						...state,
						activeCalls: nextActive,
						unsettledCalls: Math.max(0, state.unsettledCalls - 1),
					},
				};
			}
			return { ok: false, state, reason: `cannot settle_call from ${state.phase}` };
		case "dispatch_s1":
			if (state.phase !== "running") return { ok: false, state, reason: `cannot dispatch_s1 from ${state.phase}` };
			if (state.maxS1Calls <= 0) return { ok: false, state, reason: "System One is disabled" };
			if (state.s1Calls >= state.maxS1Calls) return { ok: false, state, reason: "maxS1Calls exceeded" };
			if (state.activeS1Calls >= state.maxConcurrent) return { ok: false, state, reason: "maxConcurrent S1 slots saturated" };
			return {
				ok: true,
				state: {
					...state,
					s1Calls: state.s1Calls + 1,
					activeS1Calls: state.activeS1Calls + 1,
				},
			};
		case "settle_s1":
			if (state.phase === "running") {
				if (state.activeS1Calls <= 0) return { ok: false, state, reason: "no active S1 call to settle" };
				return { ok: true, state: { ...state, activeS1Calls: state.activeS1Calls - 1 } };
			}
			if (state.phase === "draining") {
				if (state.activeS1Calls <= 0) return { ok: false, state, reason: "no active S1 call to settle during drain" };
				const nextActive = state.activeS1Calls - 1;
				return {
					ok: true,
					state: {
						...state,
						activeS1Calls: nextActive,
						unsettledCalls: Math.max(0, state.unsettledCalls - 1),
					},
				};
			}
			return { ok: false, state, reason: `cannot settle_s1 from ${state.phase}` };
		case "begin_finish":
			if (state.phase !== "running" && state.phase !== "init") {
				return { ok: false, state, reason: `cannot begin_finish from ${state.phase}` };
			}
			if (state.phase === "init") {
				return {
					ok: true,
					state: {
						phase: "settled",
						ok: false,
						unsettledCalls: 0,
						s1Calls: 0,
						hasStoreWrites: false,
						storeCommitted: false,
						aborted: event.aborted,
					},
				};
			}
			return {
				ok: true,
				state: {
					phase: "draining",
					maxToolCalls: state.maxToolCalls,
					maxConcurrent: state.maxConcurrent,
					maxS1Calls: state.maxS1Calls,
					totalCalls: state.totalCalls,
					activeCalls: state.activeCalls,
					s1Calls: state.s1Calls,
					activeS1Calls: state.activeS1Calls,
					ok: event.ok && !event.aborted,
					unsettledCalls: state.activeCalls + state.activeS1Calls,
					hasStoreWrites: event.hasStoreWrites,
				},
			};
		case "finish_drain":
			if (state.phase !== "draining") return { ok: false, state, reason: `cannot finish_drain from ${state.phase}` };
			return {
				ok: true,
				state: {
					phase: "settled",
					ok: state.ok,
					unsettledCalls: Math.max(0, event.remainingUnsettled),
					s1Calls: state.s1Calls,
					hasStoreWrites: state.hasStoreWrites,
					storeCommitted: false,
					aborted: !state.ok && state.unsettledCalls > 0,
				},
			};
		case "commit_store":
			if (state.phase !== "settled") return { ok: false, state, reason: `cannot commit_store from ${state.phase}` };
			if (!state.ok || !state.hasStoreWrites || state.unsettledCalls > 0 || state.storeCommitted || state.aborted) {
				return { ok: false, state, reason: "store commit blocked by unsettled/aborted/failed state" };
			}
			return {
				ok: true,
				state: { ...state, storeCommitted: true },
			};
	}
}
