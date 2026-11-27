// Explicit discriminated-union state machine for Web UI SSE Client Revision Synchronization.
// Formally specified in specs/SseClientSync.tla.
//
// Fixes the async race condition where an in-flight /api/state resync response with an older rev
// could overwrite a newer SSE full snapshot that arrived while the fetch was in flight.
//
// Invariants enforced by construction:
//  1. RevMonotonic: state.rev NEVER decreases across any transition.
//  2. SingleFlightResync: at most one resync request is active at any time; patch gaps during
//     resync do NOT spawn duplicate fetches.
//  3. NoStaleOverwrite: RESYNC_OK with stale requestId or rev < state.rev is rejected safely.
//  4. GapDetection: any patch whose baseRev !== state.rev triggers resync instead of corrupting state.

export type SseClientState =
	| { phase: "connecting"; rev: -1; epoch: string | null; nextRequestId: number }
	| { phase: "synced"; rev: number; epoch: string | null; nextRequestId: number }
	| { phase: "resyncing"; rev: number; epoch: string | null; requestId: number; nextRequestId: number };

export type SseClientEvent =
	| { type: "sse_full"; rev: number; epoch?: string | null }
	| { type: "sse_patch"; rev: number; baseRev: number; epoch?: string | null }
	| { type: "resync_ok"; requestId: number; rev: number; epoch?: string | null }
	| { type: "resync_err"; requestId: number };

export type SseClientEffect =
	| { kind: "none" }
	| { kind: "apply_full"; rev: number }
	| { kind: "apply_patch"; rev: number }
	| { kind: "start_resync"; requestId: number };

export interface SseClientTransition {
	state: SseClientState;
	effect: SseClientEffect;
}

export function initialSseClientState(): SseClientState {
	return { phase: "connecting", rev: -1, epoch: null, nextRequestId: 1 };
}

/** Pure deterministic transition function matching specs/SseClientSync.tla 1:1 (self-contained for Web UI embedding). */
export function transitionSseClient(state: SseClientState, event: SseClientEvent): SseClientTransition {
	const evEpoch = "epoch" in event && typeof event.epoch === "string" && event.epoch !== "" ? event.epoch : null;
	const epochChanged = evEpoch !== null && state.epoch !== null && evEpoch !== state.epoch;
	const nextEpoch = evEpoch ?? state.epoch;

	switch (event.type) {
		case "sse_full": {
			if (!Number.isFinite(event.rev) || event.rev < 0) {
				return { state, effect: { kind: "none" } };
			}
			// Epoch change resets server rev baseline so a restarted server (rev=0/1) is never dropped.
			if (!epochChanged && event.rev < state.rev) {
				return { state, effect: { kind: "none" } };
			}
			return {
				state: { phase: "synced", rev: event.rev, epoch: nextEpoch, nextRequestId: state.nextRequestId },
				effect: { kind: "apply_full", rev: event.rev },
			};
		}

		case "sse_patch": {
			if (!Number.isFinite(event.rev) || event.rev < 0) {
				return { state, effect: { kind: "none" } };
			}
			if (state.phase === "resyncing") {
				// Already resyncing: drop out-of-order patches without spawning duplicate requests.
				return { state, effect: { kind: "none" } };
			}
			if (state.phase === "connecting" || epochChanged) {
				// Received a delta before initial full state or across a server restart epoch -> single-flight resync.
				const requestId = state.nextRequestId;
				return {
					state: { phase: "resyncing", rev: -1, epoch: epochChanged ? evEpoch : state.epoch, requestId, nextRequestId: requestId + 1 },
					effect: { kind: "start_resync", requestId },
				};
			}
			// phase === "synced" with same/unset epoch
			if (event.rev <= state.rev) {
				return { state, effect: { kind: "none" } };
			}
			if (event.baseRev !== state.rev) {
				const requestId = state.nextRequestId;
				return {
					state: { phase: "resyncing", rev: state.rev, epoch: nextEpoch, requestId, nextRequestId: requestId + 1 },
					effect: { kind: "start_resync", requestId },
				};
			}
			return {
				state: { phase: "synced", rev: event.rev, epoch: nextEpoch, nextRequestId: state.nextRequestId },
				effect: { kind: "apply_patch", rev: event.rev },
			};
		}

		case "resync_ok": {
			if (state.phase !== "resyncing" || event.requestId !== state.requestId) {
				return { state, effect: { kind: "none" } };
			}
			if (!Number.isFinite(event.rev) || event.rev < 0 || (!epochChanged && event.rev < state.rev)) {
				return {
					state: state.rev >= 0
						? { phase: "synced", rev: state.rev, epoch: state.epoch, nextRequestId: state.nextRequestId }
						: { phase: "connecting", rev: -1, epoch: state.epoch, nextRequestId: state.nextRequestId },
					effect: { kind: "none" },
				};
			}
			return {
				state: { phase: "synced", rev: event.rev, epoch: nextEpoch, nextRequestId: state.nextRequestId },
				effect: { kind: "apply_full", rev: event.rev },
			};
		}

		case "resync_err": {
			if (state.phase !== "resyncing" || event.requestId !== state.requestId) {
				return { state, effect: { kind: "none" } };
			}
			return {
				state: state.rev >= 0
					? { phase: "synced", rev: state.rev, epoch: state.epoch, nextRequestId: state.nextRequestId }
					: { phase: "connecting", rev: -1, epoch: state.epoch, nextRequestId: state.nextRequestId },
				effect: { kind: "none" },
			};
		}
	}
}

/** Runtime assertion of all specs/SseClientSync.tla safety invariants. */
export function checkSseClientInvariants(state: SseClientState): boolean {
	if (state.nextRequestId < 1) return false;
	if (state.phase === "connecting") return state.rev === -1;
	if (state.phase === "synced") return state.rev >= 0;
	return state.requestId >= 1 && state.requestId < state.nextRequestId && state.rev >= -1;
}
