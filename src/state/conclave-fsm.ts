/**
 * Explicit FSM for the Conclave multi-seat pipeline lifecycle.
 * Matches `specs/ConclavePipeline.tla` 1:1.
 */

export type ConclavePhase =
	| "idle"
	| "review_seat"
	| "review_consolidate"
	| "exec_running"
	| "paused"
	| "cancelled"
	| "completed"
	| "failed";

export interface ConclavePipelineState {
	phase: ConclavePhase;
	mode: "review" | "execute" | null;
	activeTaskId: string | null;
	seatIndex: number;
	totalSeats: number;
	consolidationRequired: boolean;
	writerSeatActive: boolean;
	workspaceKey: string | null;
	error: string | null;
}

export type ConclavePipelineEvent =
	| { type: "start_review"; taskId: string; totalSeats: number }
	| { type: "start_exec"; taskId: string; workspaceKey?: string | null }
	| { type: "advance_seat"; needsConsolidation?: boolean }
	| { type: "start_consolidate" }
	| { type: "pause"; reason?: string }
	| { type: "resume" }
	| { type: "complete" }
	| { type: "fail"; reason: string }
	| { type: "cancel" }
	| { type: "reset" };

export interface ConclaveTransitionResult {
	ok: boolean;
	state: ConclavePipelineState;
	reason?: string;
}

export function initialConclavePipelineState(): ConclavePipelineState {
	return {
		phase: "idle",
		mode: null,
		activeTaskId: null,
		seatIndex: 0,
		totalSeats: 0,
		consolidationRequired: false,
		writerSeatActive: false,
		workspaceKey: null,
		error: null,
	};
}

export function isConclaveActivePhase(phase: ConclavePhase): boolean {
	return phase === "review_seat" || phase === "review_consolidate" || phase === "exec_running" || phase === "paused";
}

export function transitionConclavePipeline(
	state: ConclavePipelineState,
	event: ConclavePipelineEvent,
): ConclaveTransitionResult {
	const ok = (next: Partial<ConclavePipelineState>): ConclaveTransitionResult => ({ ok: true, state: { ...state, ...next } });
	const fail = (reason: string): ConclaveTransitionResult => ({ ok: false, state, reason });
	const active = isConclaveActivePhase(state.phase);

	switch (event.type) {
		case "reset":
			return active ? fail("cannot reset active pipeline") : { ok: true, state: initialConclavePipelineState() };
		case "start_review":
			return active
				? fail("SingleActivePipeline: pipeline already active")
				: {
						ok: true,
						state: {
							phase: "review_seat", mode: "review", activeTaskId: event.taskId, seatIndex: 0,
							totalSeats: Math.max(1, event.totalSeats), consolidationRequired: true,
							writerSeatActive: false, workspaceKey: null, error: null,
						},
					};
		case "start_exec":
			return active
				? fail("SingleActivePipeline: pipeline already active")
				: {
						ok: true,
						state: {
							phase: "exec_running", mode: "execute", activeTaskId: event.taskId, seatIndex: 0,
							totalSeats: 1, consolidationRequired: false, writerSeatActive: true,
							workspaceKey: event.workspaceKey ?? null, error: null,
						},
					};
		case "advance_seat": {
			if (state.phase !== "review_seat") return fail(`cannot advance seat in phase ${state.phase}`);
			const nextSeat = state.seatIndex + 1;
			const consolidationRequired = event.needsConsolidation ?? state.consolidationRequired;
			if (nextSeat >= state.totalSeats - 1) {
				return consolidationRequired
					? ok({ phase: "review_consolidate", seatIndex: nextSeat, consolidationRequired: true })
					: ok({ phase: "completed", seatIndex: nextSeat, consolidationRequired: false, activeTaskId: null });
			}
			return ok({ seatIndex: nextSeat, consolidationRequired });
		}
		case "start_consolidate":
			return state.phase === "review_seat" || state.phase === "review_consolidate"
				? ok({ phase: "review_consolidate", consolidationRequired: true })
				: fail(`cannot enter consolidation from ${state.phase}`);
		case "pause":
			return ["exec_running", "review_seat", "review_consolidate"].includes(state.phase)
				? ok({ phase: "paused", error: event.reason ?? null })
				: fail(`cannot pause in phase ${state.phase}`);
		case "resume": {
			if (state.phase !== "paused" || state.mode === null) return fail("pipeline is not paused");
			const restored: ConclavePhase = state.mode === "execute" ? "exec_running"
				: state.consolidationRequired && state.seatIndex >= state.totalSeats - 1 ? "review_consolidate" : "review_seat";
			return ok({ phase: restored, error: null });
		}
		case "complete":
			return active ? ok({ phase: "completed", activeTaskId: null, writerSeatActive: false, error: null }) : fail(`cannot complete in phase ${state.phase}`);
		case "fail":
			return active ? ok({ phase: "failed", activeTaskId: null, writerSeatActive: false, error: event.reason }) : fail(`cannot fail in phase ${state.phase}`);
		case "cancel":
			return active ? ok({ phase: "cancelled", activeTaskId: null, writerSeatActive: false, error: "cancelled" }) : fail(`cannot cancel in phase ${state.phase}`);
	}
}

export class ConclavePipelineController {
	private current: ConclavePipelineState = initialConclavePipelineState();

	state(): Readonly<ConclavePipelineState> {
		return this.current;
	}

	isActive(): boolean {
		return isConclaveActivePhase(this.current.phase);
	}

	dispatch(event: ConclavePipelineEvent): ConclaveTransitionResult {
		const res = transitionConclavePipeline(this.current, event);
		this.current = res.state;
		return res;
	}
}
