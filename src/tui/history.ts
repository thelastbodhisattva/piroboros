// Pure command history navigation for the chat input box (Up/Down arrows).
// Backed by the explicit HistoryModeState FSM formally verified in specs/InputOwner.tla.

import { transitionHistory, type HistoryModeState } from "../state/input-fsm.ts";

export const MAX_HISTORY = 200;

export interface CommandHistory {
	/** Record a submitted command or message. Blank inputs are ignored; consecutive duplicates are collapsed. */
	record(text: string): void;
	/** Step backward to an older entry (Up arrow). Returns the recalled text, or undefined if history is empty. */
	prev(currentInput: string): string | undefined;
	/** Step forward to a newer entry or back to the stashed draft (Down arrow). Returns undefined when not browsing. */
	next(): string | undefined;
	/** Exit history browsing (called when the user edits or clears the input). */
	reset(): void;
	/** True while the cursor is positioned inside history rather than on the live draft. */
	browsing(): boolean;
	/** Recorded entries from oldest to newest. */
	entries(): readonly string[];
	/** Current 0-based position in history (undefined when on the live draft). */
	cursor(): number | undefined;
	/** Explicit discriminated-union state ("drafting" | "browsing"). */
	state(): HistoryModeState;
}

export function createHistory(initial: readonly string[] = [], maxEntries = MAX_HISTORY): CommandHistory {
	const cap = Math.max(1, maxEntries);
	let list: string[] = [];
	let modeState: HistoryModeState = { mode: "drafting" };
	for (const raw of initial) {
		const step = transitionHistory(list, modeState, { type: "record", text: raw }, cap);
		list = step.entries;
		modeState = step.state;
	}

	const apply = (event: Parameters<typeof transitionHistory>[2]): string | undefined => {
		const step = transitionHistory(list, modeState, event, cap);
		list = step.entries;
		modeState = step.state;
		return step.output;
	};

	return {
		record: (text: string) => { apply({ type: "record", text }); },
		prev: (currentInput: string) => apply({ type: "prev", currentInput }),
		next: () => apply({ type: "next" }),
		reset: () => { apply({ type: "reset" }); },
		browsing: () => modeState.mode === "browsing",
		entries: () => [...list],
		cursor: () => (modeState.mode === "browsing" ? modeState.cursor : undefined),
		state: () => modeState,
	};
}
