/**
 * Explicit discriminated-union FSM for Workspace lifecycle & Merge journal recovery.
 * Formally specified in specs/WorkspaceLifecycle.tla.
 */

export type WorkspacePhase =
	| "opening"
	| "open"
	| "parked"
	| "held"
	| "conflicted"
	| "settling"
	| "merged"
	| "discarded";

export interface WorkspaceFsmState {
	phase: WorkspacePhase;
	runKey: string | null;
	hasContainer: boolean;
	folderExists: boolean;
	holdCode: string | null;
	convId: number | null;
	inByConv: boolean;
	activeMergeId: number | null;
}

export type WorkspaceEvent =
	| { type: "begin_open"; runKey: string }
	| { type: "commit_open"; convId?: number | null; hasContainer: boolean }
	| { type: "abort_open" }
	| { type: "reopen"; runKey: string; hasContainer: boolean }
	| { type: "park" }
	| { type: "reopen_parked" }
	| { type: "hold"; code: string }
	| { type: "mark_conflicted" }
	| { type: "begin_settle"; runKey: string; mergeId: number }
	| { type: "settle_merged" }
	| { type: "settle_held"; code: string }
	| { type: "settle_conflicted" }
	| { type: "discard" }
	| { type: "sync_conv_cache" };

export function initialWorkspaceFsmState(): WorkspaceFsmState {
	return {
		phase: "opening",
		runKey: null,
		hasContainer: false,
		folderExists: false,
		holdCode: null,
		convId: null,
		inByConv: false,
		activeMergeId: null,
	};
}

export function transitionWorkspace(
	state: WorkspaceFsmState,
	event: WorkspaceEvent,
): { ok: true; state: WorkspaceFsmState } | { ok: false; state: WorkspaceFsmState; reason: string } {
	switch (event.type) {
		case "begin_open":
			if (state.phase !== "opening") {
				return { ok: false, state, reason: `cannot begin_open from ${state.phase}` };
			}
			return {
				ok: true,
				state: { ...state, runKey: event.runKey, folderExists: true },
			};
		case "commit_open":
			if (state.phase !== "opening" || state.runKey === null) {
				return { ok: false, state, reason: "commit_open requires opening state with runKey" };
			}
			return {
				ok: true,
				state: {
					...state,
					phase: "open",
					hasContainer: event.hasContainer,
					folderExists: true,
					convId: event.convId ?? state.convId,
					inByConv: (event.convId ?? state.convId) !== null,
					holdCode: null,
				},
			};
		case "abort_open":
			if (state.phase !== "opening") {
				return { ok: false, state, reason: "abort_open only valid during opening" };
			}
			return {
				ok: true,
				state: { ...state, phase: "discarded", hasContainer: false, folderExists: false, inByConv: false },
			};
		case "reopen":
			if (state.phase !== "held" && state.phase !== "conflicted" && state.phase !== "parked") {
				return { ok: false, state, reason: `cannot reopen from ${state.phase}` };
			}
			return {
				ok: true,
				state: {
					...state,
					phase: "open",
					runKey: event.runKey,
					hasContainer: event.hasContainer,
					holdCode: null,
					convId: null,
					inByConv: false,
				},
			};
		case "park":
			if (state.phase !== "open") {
				return { ok: false, state, reason: `cannot park from ${state.phase}` };
			}
			return {
				ok: true,
				state: { ...state, phase: "parked", holdCode: "parked", inByConv: state.convId !== null },
			};
		case "reopen_parked":
			if (state.phase !== "parked") {
				return { ok: false, state, reason: `cannot reopen_parked from ${state.phase}` };
			}
			return {
				ok: true,
				state: { ...state, phase: "open", holdCode: null, inByConv: state.convId !== null },
			};
		case "hold":
			if (state.phase !== "open" && state.phase !== "parked" && state.phase !== "conflicted" && state.phase !== "held") {
				return { ok: false, state, reason: `cannot hold from ${state.phase}` };
			}
			if (event.code === "parked") {
				return transitionWorkspace(state, { type: "park" });
			}
			return {
				ok: true,
				state: { ...state, phase: "held", hasContainer: false, holdCode: event.code, inByConv: state.convId !== null },
			};
		case "mark_conflicted":
			if (state.phase !== "open" && state.phase !== "held" && state.phase !== "conflicted") {
				return { ok: false, state, reason: `cannot mark_conflicted from ${state.phase}` };
			}
			return {
				ok: true,
				state: { ...state, phase: "conflicted", hasContainer: false, holdCode: "conflicts", inByConv: state.convId !== null },
			};
		case "begin_settle":
			if (state.phase !== "open" || state.runKey !== event.runKey) {
				return { ok: false, state, reason: `settle key mismatch or non-open state (${state.phase})` };
			}
			return {
				ok: true,
				state: { ...state, phase: "settling", activeMergeId: event.mergeId },
			};
		case "settle_merged":
			if (state.phase !== "settling" && state.phase !== "held" && state.phase !== "conflicted" && state.phase !== "open") {
				return { ok: false, state, reason: `cannot settle_merged from ${state.phase}` };
			}
			return {
				ok: true,
				state: { ...state, phase: "merged", hasContainer: false, folderExists: false, holdCode: null, inByConv: false, activeMergeId: null },
			};
		case "settle_held":
			if (state.phase !== "settling" && state.phase !== "open") {
				return { ok: false, state, reason: `cannot settle_held from ${state.phase}` };
			}
			return {
				ok: true,
				state: { ...state, phase: "held", hasContainer: false, holdCode: event.code, activeMergeId: null },
			};
		case "settle_conflicted":
			if (state.phase !== "settling" && state.phase !== "open" && state.phase !== "held") {
				return { ok: false, state, reason: `cannot settle_conflicted from ${state.phase}` };
			}
			return {
				ok: true,
				state: { ...state, phase: "conflicted", hasContainer: false, holdCode: "conflicts", activeMergeId: null },
			};
		case "discard":
			if (state.phase !== "held" && state.phase !== "conflicted" && state.phase !== "parked") {
				return { ok: false, state, reason: `cannot discard from ${state.phase}` };
			}
			return {
				ok: true,
				state: { ...state, phase: "discarded", hasContainer: false, folderExists: false, holdCode: null, inByConv: false, activeMergeId: null },
			};
		case "sync_conv_cache":
			return {
				ok: true,
				state: {
					...state,
					inByConv: state.convId !== null && (state.phase === "open" || state.phase === "parked" || state.phase === "held" || state.phase === "conflicted"),
				},
			};
	}
}

export function isWorkspaceSweepKeepDir(phase: WorkspacePhase): boolean {
	return phase === "opening" || phase === "open" || phase === "parked" || phase === "held" || phase === "conflicted" || phase === "settling";
}

export function isWorkspaceSweepKeepContainer(phase: WorkspacePhase, holdCode: string | null): boolean {
	return phase === "opening" || phase === "open" || phase === "parked" || phase === "settling" || (phase === "held" && holdCode === "parked");
}

export type MergeJournalState =
	| { phase: "planned"; pass: number }
	| { phase: "writing"; pass: number }
	| { phase: "rolling_back"; pass: number }
	| { phase: "rolled_back"; pass: number }
	| { phase: "rollback_failed"; pass: number }
	| { phase: "done"; pass: number; cleaned: boolean }
	| { phase: "undoing"; pass: number }
	| { phase: "undone"; pass: number }
	| { phase: "undo_failed"; pass: number };

export type MergeJournalEvent =
	| { type: "start_write" }
	| { type: "finish_done" }
	| { type: "mark_cleaned" }
	| { type: "begin_rollback" }
	| { type: "finish_rollback"; clean: boolean }
	| { type: "begin_undo" }
	| { type: "finish_undo"; clean: boolean };

export function initialMergeJournalState(): MergeJournalState {
	return { phase: "planned", pass: 0 };
}

export function transitionMergeJournal(
	state: MergeJournalState,
	event: MergeJournalEvent,
): { ok: true; state: MergeJournalState } | { ok: false; state: MergeJournalState; reason: string } {
	switch (event.type) {
		case "start_write":
			if (state.phase !== "planned") return { ok: false, state, reason: `cannot start_write from ${state.phase}` };
			return { ok: true, state: { phase: "writing", pass: state.pass } };
		case "finish_done":
			if (state.phase !== "writing") return { ok: false, state, reason: `cannot finish_done from ${state.phase}` };
			return { ok: true, state: { phase: "done", pass: state.pass, cleaned: false } };
		case "mark_cleaned":
			if (state.phase !== "done") return { ok: false, state, reason: `cannot mark_cleaned from ${state.phase}` };
			return { ok: true, state: { phase: "done", pass: state.pass, cleaned: true } };
		case "begin_rollback":
			if (state.phase !== "planned" && state.phase !== "writing") {
				return { ok: false, state, reason: `cannot begin_rollback from ${state.phase}` };
			}
			return { ok: true, state: { phase: "rolling_back", pass: state.pass + 1 } };
		case "finish_rollback":
			if (state.phase !== "rolling_back") return { ok: false, state, reason: `cannot finish_rollback from ${state.phase}` };
			return { ok: true, state: { phase: event.clean ? "rolled_back" : "rollback_failed", pass: state.pass } };
		case "begin_undo":
			if (state.phase !== "done" && state.phase !== "rollback_failed" && state.phase !== "undo_failed" && state.phase !== "undoing") {
				return { ok: false, state, reason: `cannot begin_undo from ${state.phase}` };
			}
			return { ok: true, state: { phase: "undoing", pass: state.pass + 1 } };
		case "finish_undo":
			if (state.phase !== "undoing") return { ok: false, state, reason: `cannot finish_undo from ${state.phase}` };
			return { ok: true, state: { phase: event.clean ? "undone" : "undo_failed", pass: state.pass } };
	}
}
