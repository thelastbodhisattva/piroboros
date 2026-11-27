/**
 * Explicit FSM for in-place Vesperia undo transactions.
 * Matches `specs/InPlaceUndo.tla` 1:1.
 */

export type UndoPhase =
	| "idle"
	| "previewing"
	| "confirming"
	| "restoring"
	| "completed"
	| "aborted"
	| "blocked";

export interface UndoTransactionState {
	phase: UndoPhase;
	runId: number | null;
	boundCwd: string | null;
	unresolvedCount: number;
	failedCount: number;
	dirDeleted: boolean;
}

export type UndoTransactionEvent =
	| { type: "begin_preview"; runId: number; cwd: string; blocked: boolean }
	| { type: "enter_confirm" }
	| { type: "confirm"; approved: boolean; stillBlocked: boolean }
	| { type: "finish_restore"; unresolvedCount: number; failedCount: number; deleteDir: boolean }
	| { type: "reset" };

export interface UndoTransitionResult {
	ok: boolean;
	state: UndoTransactionState;
	reason?: string;
}

export function initialUndoTransactionState(): UndoTransactionState {
	return {
		phase: "idle",
		runId: null,
		boundCwd: null,
		unresolvedCount: 0,
		failedCount: 0,
		dirDeleted: false,
	};
}

export function transitionUndoTransaction(
	state: UndoTransactionState,
	event: UndoTransactionEvent,
): UndoTransitionResult {
	switch (event.type) {
		case "begin_preview": {
			if (event.blocked) {
				return {
					ok: false,
					state: {
						phase: "blocked",
						runId: event.runId,
						boundCwd: event.cwd,
						unresolvedCount: 0,
						failedCount: 0,
						dirDeleted: false,
					},
					reason: "undo blocked while task active",
				};
			}
			return {
				ok: true,
				state: {
					phase: "previewing",
					runId: event.runId,
					boundCwd: event.cwd,
					unresolvedCount: 0,
					failedCount: 0,
					dirDeleted: false,
				},
			};
		}

		case "enter_confirm": {
			if (state.phase !== "previewing") {
				return { ok: false, state, reason: `cannot confirm from ${state.phase}` };
			}
			return {
				ok: true,
				state: { ...state, phase: "confirming" },
			};
		}

		case "confirm": {
			if (state.phase !== "confirming") {
				return { ok: false, state, reason: `cannot handle confirm in ${state.phase}` };
			}
			if (event.stillBlocked) {
				return {
					ok: false,
					state: { ...state, phase: "blocked" },
					reason: "undo blocked while waiting for user confirmation",
				};
			}
			if (!event.approved) {
				return {
					ok: true,
					state: { ...state, phase: "aborted" },
				};
			}
			return {
				ok: true,
				state: { ...state, phase: "restoring" },
			};
		}

		case "finish_restore": {
			if (state.phase !== "restoring") {
				return { ok: false, state, reason: `cannot finish restore from ${state.phase}` };
			}
			// NoSilentBackupLoss invariant: never allow deleting backup dir if failed or unresolved changed/skip records remain.
			const safeDeleteDir = event.deleteDir && event.failedCount === 0 && event.unresolvedCount === 0;
			return {
				ok: true,
				state: {
					...state,
					phase: "completed",
					unresolvedCount: event.unresolvedCount,
					failedCount: event.failedCount,
					dirDeleted: safeDeleteDir,
				},
			};
		}

		case "reset": {
			return { ok: true, state: initialUndoTransactionState() };
		}
	}
}
