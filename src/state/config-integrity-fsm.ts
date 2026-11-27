/**
 * Explicit FSM for config integrity manifest verification and reload TOCTOU protection.
 * Matches `specs/ConfigIntegrity.tla` 1:1.
 */

export type ConfigIntegrityPhase =
	| "uninitialized"
	| "clean"
	| "tampered"
	| "confirming"
	| "reload_aborted";

export interface ConfigIntegrityState {
	phase: ConfigIntegrityPhase;
	manifestPresent: boolean;
	manifestCorrupt: boolean;
	pendingSnapshotHash: string | null;
}

export type ConfigIntegrityEvent =
	| { type: "startup_verify"; manifestPresent: boolean; manifestCorrupt: boolean; existingFileCount: number; mismatches: number }
	| { type: "begin_reload"; snapshotHash: string; tampered: boolean }
	| { type: "complete_reload"; approved: boolean; postConfirmSnapshotHash: string }
	| { type: "accept_changes"; newSnapshotHash: string };

export interface ConfigIntegrityResult {
	ok: boolean;
	state: ConfigIntegrityState;
	reason?: string;
}

export function initialConfigIntegrityState(): ConfigIntegrityState {
	return {
		phase: "uninitialized",
		manifestPresent: false,
		manifestCorrupt: false,
		pendingSnapshotHash: null,
	};
}

export function transitionConfigIntegrity(
	state: ConfigIntegrityState,
	event: ConfigIntegrityEvent,
): ConfigIntegrityResult {
	switch (event.type) {
		case "startup_verify": {
			if (event.manifestCorrupt || (!event.manifestPresent && event.existingFileCount > 0)) {
				return {
					ok: false,
					state: {
						phase: "tampered",
						manifestPresent: event.manifestPresent,
						manifestCorrupt: event.manifestCorrupt,
						pendingSnapshotHash: null,
					},
					reason: "FailClosedManifest: missing or corrupt integrity manifest with existing config files",
				};
			}
			const phase: ConfigIntegrityPhase = event.mismatches > 0 ? "tampered" : event.manifestPresent || event.existingFileCount > 0 ? "clean" : "uninitialized";
			return {
				ok: phase !== "tampered",
				state: {
					phase,
					manifestPresent: event.manifestPresent || event.existingFileCount > 0,
					manifestCorrupt: false,
					pendingSnapshotHash: null,
				},
			};
		}

		case "begin_reload": {
			return {
				ok: true,
				state: {
					...state,
					phase: event.tampered ? "confirming" : "clean",
					pendingSnapshotHash: event.snapshotHash,
				},
			};
		}

		case "complete_reload": {
			if (state.phase === "confirming") {
				if (!event.approved) {
					return {
						ok: false,
						state: { ...state, phase: "reload_aborted", pendingSnapshotHash: null },
						reason: "reload declined by user",
					};
				}
				if (state.pendingSnapshotHash !== null && event.postConfirmSnapshotHash !== state.pendingSnapshotHash) {
					return {
						ok: false,
						state: { ...state, phase: "reload_aborted", pendingSnapshotHash: null },
						reason: "ReloadSnapshotMatch: config files changed while awaiting user confirmation (TOCTOU)",
					};
				}
				return {
					ok: true,
					state: {
						phase: "clean",
						manifestPresent: true,
						manifestCorrupt: false,
						pendingSnapshotHash: null,
					},
				};
			}
			if (state.pendingSnapshotHash !== null && event.postConfirmSnapshotHash !== state.pendingSnapshotHash) {
				return {
					ok: false,
					state: { ...state, phase: "reload_aborted", pendingSnapshotHash: null },
					reason: "ReloadSnapshotMatch: config files changed during reload",
				};
			}
			return {
				ok: true,
				state: { ...state, phase: "clean", pendingSnapshotHash: null },
			};
		}

		case "accept_changes": {
			return {
				ok: true,
				state: {
					phase: "clean",
					manifestPresent: true,
					manifestCorrupt: false,
					pendingSnapshotHash: null,
				},
			};
		}
	}
}
