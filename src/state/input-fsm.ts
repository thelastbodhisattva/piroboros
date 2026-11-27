// Explicit state machine for Input Focus Ownership & Command History Navigation.
// Formally specified in specs/InputOwner.tla.
//
// Invariants enforced by construction:
//  1. Strict UI owner priority: layers-drawer > drawer > overlay > search > picker > running > idle.
//  2. EscapeSingleLayerOnly: Escape acts on EXACTLY ONE owner level — dismissing a drawer,
//     overlay, search bar, or "/" picker NEVER bubbles to abort a running turn!
//  3. HistoryInvariants: explicit discriminated union { mode: "drafting" } |
//     { mode: "browsing"; cursor: number; draft: string } guarantees cursor is always
//     in bounds [0, entries.length - 1] when browsing and draft is preserved on round-trip.

export type ActiveDrawer = "none" | "appearance" | "layers";

export type UiOwner = "layers-drawer" | "drawer" | "overlay" | "search" | "picker" | "running" | "idle";

export interface UiOwnerFlags {
	drawerOpen: boolean;
	layersDrawerOpen?: boolean;
	activeDrawer?: ActiveDrawer;
	overlayOpen: boolean;
	searchOpen?: boolean;
	pickerOpen: boolean;
	turnRunning: boolean;
}

export type EscapeOutcome =
	| "close-layers-drawer"
	| "close-drawer"
	| "cancel-overlay"
	| "close-search"
	| "dismiss-picker"
	| "abort-turn"
	| "none";

/** Enforce mutual exclusion between drawers (at most one drawer open at any time). */
export function transitionDrawer(current: ActiveDrawer, action: "open-appearance" | "open-layers" | "close"): ActiveDrawer {
	if (action === "open-appearance") return "appearance";
	if (action === "open-layers") return "layers";
	return current === "none" ? "none" : "none";
}

export function activeUiOwner(flags: UiOwnerFlags): UiOwner {
	if (flags.activeDrawer === "layers" || flags.layersDrawerOpen === true) return "layers-drawer";
	if (flags.activeDrawer === "appearance" || flags.drawerOpen) return "drawer";
	if (flags.overlayOpen) return "overlay";
	if (flags.searchOpen === true) return "search";
	if (flags.pickerOpen) return "picker";
	if (flags.turnRunning) return "running";
	return "idle";
}

/** Single unified Escape resolver matching specs/InputOwner.tla PressEscape. */
export function resolveEscapeAction(flags: UiOwnerFlags): EscapeOutcome {
	switch (activeUiOwner(flags)) {
		case "layers-drawer":
			return "close-layers-drawer";
		case "drawer":
			return "close-drawer";
		case "overlay":
			return "cancel-overlay";
		case "search":
			return "close-search";
		case "picker":
			return "dismiss-picker";
		case "running":
			return "abort-turn";
		case "idle":
			return "none";
	}
}

export type HistoryModeState =
	| { mode: "drafting" }
	| { mode: "browsing"; cursor: number; draft: string };

export interface HistoryMachineSnapshot {
	entries: readonly string[];
	state: HistoryModeState;
}

export type HistoryEvent =
	| { type: "record"; text: string }
	| { type: "prev"; currentInput: string }
	| { type: "next" }
	| { type: "reset" };

export interface HistoryStepResult {
	entries: string[];
	state: HistoryModeState;
	output: string | undefined;
}

/** Pure transition function for Command History directly matching specs/InputOwner.tla. */
export function transitionHistory(
	entries: readonly string[],
	state: HistoryModeState,
	event: HistoryEvent,
	maxEntries: number,
): HistoryStepResult {
	const cap = Math.max(1, maxEntries);
	const list = [...entries];

	switch (event.type) {
		case "record": {
			const trimmed = event.text.trim();
			if (trimmed !== "" && list.at(-1) !== trimmed) {
				list.push(trimmed);
				if (list.length > cap) list.splice(0, list.length - cap);
			}
			return { entries: list, state: { mode: "drafting" }, output: undefined };
		}
		case "prev": {
			if (list.length === 0) {
				return { entries: list, state: { mode: "drafting" }, output: undefined };
			}
			if (state.mode === "drafting") {
				const cursor = list.length - 1;
				return {
					entries: list,
					state: { mode: "browsing", cursor, draft: event.currentInput },
					output: list[cursor],
				};
			}
			const cursor = Math.max(0, state.cursor - 1);
			return {
				entries: list,
				state: { mode: "browsing", cursor, draft: state.draft },
				output: list[cursor],
			};
		}
		case "next": {
			if (state.mode === "drafting") {
				return { entries: list, state, output: undefined };
			}
			if (state.cursor < list.length - 1) {
				const cursor = state.cursor + 1;
				return {
					entries: list,
					state: { mode: "browsing", cursor, draft: state.draft },
					output: list[cursor],
				};
			}
			return {
				entries: list,
				state: { mode: "drafting" },
				output: state.draft,
			};
		}
		case "reset":
			return { entries: list, state: { mode: "drafting" }, output: undefined };
	}
}
