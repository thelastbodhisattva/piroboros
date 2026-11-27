/**
 * Explicit FSM for Akashic git vault lifecycle, operation serialization, and R1 boundary.
 * Matches `specs/VaultSync.tla` 1:1.
 */

export type VaultPhase =
	| "unconfigured"
	| "ready"
	| "syncing"
	| "importing"
	| "dirty"
	| "closed";

export type VaultOpKind = "init" | "sync" | "import" | "commit" | "push" | "status" | "diff" | "migrate";

export interface VaultSyncState {
	phase: VaultPhase;
	configured: boolean;
	inFlightOp: VaultOpKind | null;
	gatedPublishedByAuto: number;
	lastError: string | null;
}

export type VaultSyncEvent =
	| { type: "begin_init" }
	| { type: "finish_init"; ok: boolean; error?: string }
	| { type: "begin_op"; op: Exclude<VaultOpKind, "init"> }
	| { type: "finish_op"; op: Exclude<VaultOpKind, "init">; dirty?: boolean; error?: string }
	| { type: "close" };

export interface VaultSyncResult {
	ok: boolean;
	state: VaultSyncState;
	reason?: string;
}

export function initialVaultSyncState(configured: boolean): VaultSyncState {
	return {
		phase: configured ? "ready" : "unconfigured",
		configured,
		inFlightOp: null,
		gatedPublishedByAuto: 0,
		lastError: null,
	};
}

export function transitionVaultSync(
	state: VaultSyncState,
	event: VaultSyncEvent,
): VaultSyncResult {
	if (state.phase === "closed") {
		return { ok: false, state, reason: "ClosedAbsorbing: vault manager is closed" };
	}

	switch (event.type) {
		case "close": {
			return {
				ok: true,
				state: { ...state, phase: "closed", inFlightOp: null },
			};
		}

		case "begin_init": {
			if (state.inFlightOp !== null) {
				return { ok: false, state, reason: `GitMutualExclusion: operation '${state.inFlightOp}' in flight` };
			}
			return {
				ok: true,
				state: { ...state, phase: "syncing", inFlightOp: "init", lastError: null },
			};
		}

		case "finish_init": {
			if (state.inFlightOp !== "init") {
				return { ok: false, state, reason: "no init in flight" };
			}
			if (!event.ok) {
				return {
					ok: true,
					state: {
						...state,
						phase: state.configured ? "dirty" : "unconfigured",
						inFlightOp: null,
						lastError: event.error ?? "init failed",
					},
				};
			}
			return {
				ok: true,
				state: {
					...state,
					phase: "ready",
					configured: true,
					inFlightOp: null,
					lastError: null,
				},
			};
		}

		case "begin_op": {
			if (!state.configured && event.op !== "status") {
				return { ok: false, state, reason: "vault not configured" };
			}
			if (state.inFlightOp !== null) {
				return { ok: false, state, reason: `GitMutualExclusion: operation '${state.inFlightOp}' already in flight` };
			}
			const nextPhase: VaultPhase = event.op === "import" ? "importing" : "syncing";
			return {
				ok: true,
				state: { ...state, phase: nextPhase, inFlightOp: event.op, lastError: null },
			};
		}

		case "finish_op": {
			if (state.inFlightOp !== event.op) {
				return { ok: false, state, reason: `expected inFlightOp=${state.inFlightOp}, got ${event.op}` };
			}
			return {
				ok: true,
				state: {
					...state,
					phase: event.dirty ? "dirty" : state.configured ? "ready" : "unconfigured",
					inFlightOp: null,
					lastError: event.error ?? null,
				},
			};
		}
	}
}
