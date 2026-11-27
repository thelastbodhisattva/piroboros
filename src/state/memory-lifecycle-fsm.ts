/**
 * Explicit FSM for Akashic memory record governance lifecycle & retrieval filtering.
 * Matches `specs/MemoryLifecycle.tla` 1:1.
 */

export type MemoryLifecycleState =
	| "PROPOSED"
	| "ACTIVE"
	| "DISPUTED"
	| "QUARANTINED"
	| "SUPERSEDED"
	| "DELETED"
	| "REVOKED";

export const TERMINAL_MEMORY_STATES: ReadonlySet<MemoryLifecycleState> = new Set([
	"SUPERSEDED",
	"DELETED",
	"REVOKED",
]);

export const DESTRUCTIVE_STATES: ReadonlySet<MemoryLifecycleState> = new Set([
	"SUPERSEDED",
	"DELETED",
	"REVOKED",
]);

export const RETRIEVABLE_STATES: ReadonlySet<MemoryLifecycleState> = new Set([
	"ACTIVE",
	"DISPUTED",
]);

export const ALLOWED_TRANSITIONS: Readonly<Record<MemoryLifecycleState, readonly MemoryLifecycleState[]>> = {
	PROPOSED: ["ACTIVE", "QUARANTINED", "DELETED", "REVOKED"],
	ACTIVE: ["DISPUTED", "QUARANTINED", "SUPERSEDED", "DELETED", "REVOKED"],
	DISPUTED: ["ACTIVE", "QUARANTINED", "SUPERSEDED", "DELETED", "REVOKED"],
	QUARANTINED: ["ACTIVE", "PROPOSED", "DELETED", "REVOKED"],
	SUPERSEDED: [],
	DELETED: [],
	REVOKED: [],
};

export interface MemoryRecordFsmState {
	status: MemoryLifecycleState;
	version: number;
	seenIdempotencyKeys: ReadonlyArray<string>;
}

export type MemoryRecordFsmEvent =
	| { type: "mutate"; toState?: MemoryLifecycleState; actor: string; idempotencyKey: string; expectedVersion: number }
	| { type: "update_content"; actor: string };

export interface MemoryFsmResult {
	ok: boolean;
	replayed: boolean;
	state: MemoryRecordFsmState;
	reason?: string;
}

export function isRetrievableMemoryState(status: string): boolean {
	return RETRIEVABLE_STATES.has(status as MemoryLifecycleState);
}

export function isTerminalMemoryState(status: string): boolean {
	return TERMINAL_MEMORY_STATES.has(status as MemoryLifecycleState);
}

export function transitionMemoryRecord(
	state: MemoryRecordFsmState,
	event: MemoryRecordFsmEvent,
): MemoryFsmResult {
	switch (event.type) {
		case "update_content": {
			if (TERMINAL_MEMORY_STATES.has(state.status)) {
				return { ok: false, replayed: false, state, reason: `TerminalAbsorbing: cannot mutate terminal ${state.status} memory` };
			}
			return {
				ok: true,
				replayed: false,
				state: { ...state, version: state.version + 1 },
			};
		}

		case "mutate": {
			if (state.seenIdempotencyKeys.includes(event.idempotencyKey)) {
				return { ok: true, replayed: true, state };
			}
			if (event.expectedVersion !== state.version) {
				return { ok: false, replayed: false, state, reason: `version_conflict: expected ${event.expectedVersion}, got ${state.version}` };
			}
			const nextState = event.toState ?? state.status;
			if (TERMINAL_MEMORY_STATES.has(state.status)) {
				return { ok: false, replayed: false, state, reason: `TerminalAbsorbing: ${state.status} is terminal` };
			}
			if (nextState !== state.status && !ALLOWED_TRANSITIONS[state.status].includes(nextState)) {
				return { ok: false, replayed: false, state, reason: `invalid transition ${state.status} -> ${nextState}` };
			}
			if (DESTRUCTIVE_STATES.has(nextState) && (event.actor.trim() === "" || event.actor === "system")) {
				return { ok: false, replayed: false, state, reason: `DestructiveActor: ${nextState} requires non-system actor` };
			}
			return {
				ok: true,
				replayed: false,
				state: {
					status: nextState,
					version: state.version + 1,
					seenIdempotencyKeys: [...state.seenIdempotencyKeys.slice(-63), event.idempotencyKey],
				},
			};
		}
	}
}
