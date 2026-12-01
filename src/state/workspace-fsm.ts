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
	const ok = (patch: Partial<WorkspaceFsmState>) => ({ ok: true as const, state: { ...state, ...patch } });
	const fail = (reason: string) => ({ ok: false as const, state, reason });
	const inPhase = (...phases: WorkspacePhase[]): boolean => phases.includes(state.phase);
	const keepConv = (phase: WorkspacePhase, convId = state.convId): boolean => convId !== null && ["open", "parked", "held", "conflicted"].includes(phase);

	switch (event.type) {
		case "begin_open":
			return state.phase === "opening" ? ok({ runKey: event.runKey, folderExists: true }) : fail(`cannot begin_open from ${state.phase}`);
		case "commit_open": {
			if (state.phase !== "opening" || state.runKey === null) return fail("commit_open requires opening state with runKey");
			const convId = event.convId ?? state.convId;
			return ok({ phase: "open", hasContainer: event.hasContainer, folderExists: true, convId, inByConv: convId !== null, holdCode: null });
		}
		case "abort_open":
			return state.phase === "opening" ? ok({ phase: "discarded", hasContainer: false, folderExists: false, inByConv: false }) : fail("abort_open only valid during opening");
		case "reopen":
			return inPhase("held", "conflicted", "parked")
				? ok({ phase: "open", runKey: event.runKey, hasContainer: event.hasContainer, holdCode: null, convId: null, inByConv: false })
				: fail(`cannot reopen from ${state.phase}`);
		case "park":
			return state.phase === "open" ? ok({ phase: "parked", holdCode: "parked", inByConv: state.convId !== null }) : fail(`cannot park from ${state.phase}`);
		case "reopen_parked":
			return state.phase === "parked" ? ok({ phase: "open", holdCode: null, inByConv: state.convId !== null }) : fail(`cannot reopen_parked from ${state.phase}`);
		case "hold":
			if (!inPhase("open", "parked", "conflicted", "held")) return fail(`cannot hold from ${state.phase}`);
			return event.code === "parked" ? transitionWorkspace(state, { type: "park" }) : ok({ phase: "held", hasContainer: false, holdCode: event.code, inByConv: state.convId !== null });
		case "mark_conflicted":
			return inPhase("open", "held", "conflicted") ? ok({ phase: "conflicted", hasContainer: false, holdCode: "conflicts", inByConv: state.convId !== null }) : fail(`cannot mark_conflicted from ${state.phase}`);
		case "begin_settle":
			return state.phase === "open" && state.runKey === event.runKey ? ok({ phase: "settling", activeMergeId: event.mergeId }) : fail(`settle key mismatch or non-open state (${state.phase})`);
		case "settle_merged":
			return inPhase("settling", "held", "conflicted", "open") ? ok({ phase: "merged", hasContainer: false, folderExists: false, holdCode: null, inByConv: false, activeMergeId: null }) : fail(`cannot settle_merged from ${state.phase}`);
		case "settle_held":
			return inPhase("settling", "open") ? ok({ phase: "held", hasContainer: false, holdCode: event.code, activeMergeId: null }) : fail(`cannot settle_held from ${state.phase}`);
		case "settle_conflicted":
			return inPhase("settling", "open", "held") ? ok({ phase: "conflicted", hasContainer: false, holdCode: "conflicts", activeMergeId: null }) : fail(`cannot settle_conflicted from ${state.phase}`);
		case "discard":
			return inPhase("held", "conflicted", "parked") ? ok({ phase: "discarded", hasContainer: false, folderExists: false, holdCode: null, inByConv: false, activeMergeId: null }) : fail(`cannot discard from ${state.phase}`);
		case "sync_conv_cache":
			return ok({ inByConv: keepConv(state.phase) });
	}
}

export function isWorkspaceSweepKeepDir(phase: WorkspacePhase): boolean {
	return ["opening", "open", "parked", "held", "conflicted", "settling"].includes(phase);
}

export function isWorkspaceSweepKeepContainer(phase: WorkspacePhase, holdCode: string | null): boolean {
	return ["opening", "open", "parked", "settling"].includes(phase) || (phase === "held" && holdCode === "parked");
}

export type MergeJournalState =
	| { phase: "planned" | "writing" | "rolling_back" | "rolled_back" | "rollback_failed" | "undoing" | "undone" | "undo_failed"; pass: number }
	| { phase: "done"; pass: number; cleaned: boolean };

export type MergeJournalEvent =
	| { type: "start_write" | "finish_done" | "mark_cleaned" | "begin_rollback" | "begin_undo" }
	| { type: "finish_rollback" | "finish_undo"; clean: boolean };

export function initialMergeJournalState(): MergeJournalState {
	return { phase: "planned", pass: 0 };
}

export function transitionMergeJournal(
	state: MergeJournalState,
	event: MergeJournalEvent,
): { ok: true; state: MergeJournalState } | { ok: false; state: MergeJournalState; reason: string } {
	const ok = (next: MergeJournalState) => ({ ok: true as const, state: next });
	const fail = (reason: string) => ({ ok: false as const, state, reason });
	switch (event.type) {
		case "start_write":
			return state.phase === "planned" ? ok({ phase: "writing", pass: state.pass }) : fail(`cannot start_write from ${state.phase}`);
		case "finish_done":
			return state.phase === "writing" ? ok({ phase: "done", pass: state.pass, cleaned: false }) : fail(`cannot finish_done from ${state.phase}`);
		case "mark_cleaned":
			return state.phase === "done" ? ok({ phase: "done", pass: state.pass, cleaned: true }) : fail(`cannot mark_cleaned from ${state.phase}`);
		case "begin_rollback":
			return state.phase === "planned" || state.phase === "writing" ? ok({ phase: "rolling_back", pass: state.pass + 1 }) : fail(`cannot begin_rollback from ${state.phase}`);
		case "finish_rollback":
			return state.phase === "rolling_back" ? ok({ phase: event.clean ? "rolled_back" : "rollback_failed", pass: state.pass }) : fail(`cannot finish_rollback from ${state.phase}`);
		case "begin_undo":
			return ["done", "rollback_failed", "undo_failed", "undoing"].includes(state.phase) ? ok({ phase: "undoing", pass: state.pass + 1 }) : fail(`cannot begin_undo from ${state.phase}`);
		case "finish_undo":
			return state.phase === "undoing" ? ok({ phase: event.clean ? "undone" : "undo_failed", pass: state.pass }) : fail(`cannot finish_undo from ${state.phase}`);
	}
}
