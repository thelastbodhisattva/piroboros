/**
 * Explicit FSM for interactive setup wizard confirming before single atomic write.
 * Matches `specs/SetupWizard.tla` 1:1.
 */

export type SetupWizardPhase =
	| "idle"
	| "collecting"
	| "awaiting_confirm"
	| "writing"
	| "done"
	| "cancelled";

export interface SetupWizardState {
	phase: SetupWizardPhase;
	confirmed: boolean;
	writeCount: number;
	signalAborted: boolean;
}

export type SetupWizardEvent =
	| { type: "start" }
	| { type: "step_complete" }
	| { type: "ready_to_confirm" }
	| { type: "confirm"; approved: boolean }
	| { type: "write_committed" }
	| { type: "abort_signal" };

export interface SetupWizardResult {
	ok: boolean;
	state: SetupWizardState;
	reason?: string;
}

export function initialSetupWizardState(): SetupWizardState {
	return {
		phase: "idle",
		confirmed: false,
		writeCount: 0,
		signalAborted: false,
	};
}

export function transitionSetupWizard(
	state: SetupWizardState,
	event: SetupWizardEvent,
): SetupWizardResult {
	if (state.phase === "cancelled" || state.phase === "done") {
		return { ok: false, state, reason: `NoBackgroundWorkAfterCancel: wizard is terminal (${state.phase})` };
	}

	if (event.type === "abort_signal") {
		return {
			ok: true,
			state: { ...state, phase: "cancelled", signalAborted: true },
		};
	}

	if (state.signalAborted) {
		return {
			ok: false,
			state: { ...state, phase: "cancelled" },
			reason: "MasterSignalBound: wizard signal aborted",
		};
	}

	switch (event.type) {
		case "start": {
			if (state.phase !== "idle") return { ok: false, state, reason: "already started" };
			return { ok: true, state: { ...state, phase: "collecting" } };
		}

		case "step_complete": {
			if (state.phase !== "collecting") return { ok: false, state, reason: "not collecting" };
			return { ok: true, state };
		}

		case "ready_to_confirm": {
			if (state.phase !== "collecting") return { ok: false, state, reason: "must collect before confirming" };
			return { ok: true, state: { ...state, phase: "awaiting_confirm" } };
		}

		case "confirm": {
			if (state.phase !== "awaiting_confirm") {
				return { ok: false, state, reason: "NoSettingsWriteBeforeConfirm: not awaiting confirmation" };
			}
			if (!event.approved) {
				return { ok: true, state: { ...state, phase: "cancelled", confirmed: false } };
			}
			return { ok: true, state: { ...state, phase: "writing", confirmed: true } };
		}

		case "write_committed": {
			if (state.phase !== "writing" || !state.confirmed) {
				return { ok: false, state, reason: "NoSettingsWriteBeforeConfirm: cannot write unconfirmed settings" };
			}
			if (state.writeCount >= 1) {
				return { ok: false, state, reason: "SingleAtomicSettingsWrite: already wrote settings once" };
			}
			return { ok: true, state: { ...state, phase: "done", writeCount: state.writeCount + 1 } };
		}
	}
}
