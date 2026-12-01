import { COMMANDS, type PickEntry } from "./commands.ts";
import { overlayKey, type OverlayAction } from "./setup-driver.ts";

// Key rules of the chat app. Each function maps one key to an action and touches nothing; the single input
// handler in app.ts applies the action. Which function sees a key depends on the owner: the overlay while a
// request is open, the command list while one is shown, the chat otherwise.

export type Owner = "chat" | "picker" | "overlay" | "search";

export interface Keys {
	upArrow: boolean; downArrow: boolean; leftArrow: boolean; rightArrow: boolean; pageUp: boolean; pageDown: boolean; home: boolean; end: boolean;
	return: boolean; escape: boolean; backspace: boolean; delete: boolean; tab: boolean; ctrl: boolean; meta: boolean; shift?: boolean;
}

export type ChatAction =
	| { t: "none" }
	| { t: "exit" }
	| { t: "abort" }
	| { t: "clear" }
	| { t: "cycle" }
	/** Ctrl+T: the next main-model thinking level, written to settings.json. */
	| { t: "level" }
	/** Ctrl+F: open session chat search. */
	| { t: "search" }
	| { t: "submit" }
	| { t: "backspace" }
	| { t: "deleteForward" }
	| { t: "deleteWord" }
	| { t: "cursor"; to: "left" | "right" | "home" | "end" }
	/** PgUp and PgDn move the chat view a page; End goes back to the newest line. */
	| { t: "scroll"; to: "up" | "down" | "end" }
	/** Up and Down arrows step through previously submitted commands when the picker is closed. */
	| { t: "history"; dir: "prev" | "next" }
	| { t: "insert"; text: string };

export interface ChatState {
	/** True while a turn is running; decides what Ctrl+C does. */
	busy: boolean;
	now: number;
	/** Time of the previous Ctrl+C, 0 when there was none. */
	lastCtrlC: number;
	/** The input holds text the user typed or pasted (not text restored after a stop), and the overlay is not open. */
	draft: boolean;
}

export const DOUBLE_CTRL_C_MS = 2_000;

/**
 * While a turn runs, Ctrl+C stops it, and a second press within two seconds exits. When idle it clears a typed draft,
 * and exits when there is none.
 */
export function ctrlC(state: ChatState): "exit" | "abort" | "clear" {
	if (state.busy) return state.now - state.lastCtrlC < DOUBLE_CTRL_C_MS ? "exit" : "abort";
	return state.draft ? "clear" : "exit";
}

export function chatKey(input: string, key: Keys, state: ChatState): ChatAction {
	if (key.ctrl && input === "c") return { t: ctrlC(state) };
	if (key.escape) return { t: "abort" };
	if (key.pageUp) return { t: "scroll", to: "up" };
	if (key.pageDown) return { t: "scroll", to: "down" };
	if (key.leftArrow) return { t: "cursor", to: "left" };
	if (key.rightArrow) return { t: "cursor", to: "right" };
	if (key.home || (key.ctrl && input === "a")) return { t: "cursor", to: "home" };
	if (key.ctrl && input === "e") return { t: "cursor", to: "end" };
	if (key.end) return state.draft ? { t: "cursor", to: "end" } : { t: "scroll", to: "end" };
	if (key.upArrow) return { t: "history", dir: "prev" };
	if (key.downArrow) return { t: "history", dir: "next" };
	if (key.meta && input.toLowerCase() === "t") return { t: "cycle" };
	if (key.ctrl && input === "t") return { t: "level" };
	if (key.ctrl && input === "f") return { t: "search" };
	if (key.ctrl && input === "u") return { t: "clear" };
	if (key.ctrl && input === "w") return { t: "deleteWord" };
	if (key.ctrl && input === "d") return { t: "deleteForward" };
	if ((key.meta || key.shift === true) && key.return) return { t: "insert", text: "\n" };
	if (key.ctrl && input === "j") return { t: "insert", text: "\n" };
	if (key.return) return { t: "submit" };
	if (key.backspace || key.delete) return { t: "backspace" };
	if (input.length > 0 && !key.ctrl && !key.meta && !key.tab) return { t: "insert", text: input };
	return { t: "none" };
}

export type SearchAction =
	| { t: "close" }
	| { t: "next" }
	| { t: "prev" }
	| { t: "toggleFilter" }
	| { t: "backspace" }
	| { t: "insert"; text: string }
	| { t: "none" };

/** Keys while session chat search is active. */
export function searchKey(input: string, key: Keys): SearchAction {
	if (key.escape || (key.ctrl && input === "f")) return { t: "close" };
	if (key.return || key.downArrow) return { t: "next" };
	if (key.upArrow) return { t: "prev" };
	if (key.tab) return { t: "toggleFilter" };
	if (key.backspace || key.delete) return { t: "backspace" };
	if (input.length > 0 && !key.ctrl && !key.meta) return { t: "insert", text: input };
	return { t: "none" };
}

export type PickerAction =
	| { t: "move"; delta: 1 | -1 }
	| { t: "complete"; value: string }
	| { t: "dismiss" }
	/** Run the input as typed, or `text` when the entry is a command that takes no argument. */
	| { t: "submit"; text?: string }
	| { t: "none" };

/**
 * What Enter does with the highlighted entry. A command with no argument hint runs. A typed prefix of a longer name
 * completes to "/name ". An exact name runs. At the second level only enumerated choices complete, and an entry that
 * equals the text, or any /conclave text, is submitted as typed so a task is never turned into "approve".
 */
export function enterAction(value: string, entry: PickEntry | undefined): PickerAction {
	if (entry === undefined || entry.hint === true || entry.disabled !== undefined) return { t: "submit" };
	if (!/\s/u.test(value)) {
		const info = COMMANDS.find((command) => `/${command.name}` === entry.label);
		if (COMMANDS.some((command) => value === `/${command.name}`) || (entry.args === true && value === entry.label)) return { t: "submit" };
		return info?.args === undefined && entry.args !== true ? { t: "submit", text: entry.label } : { t: "complete", value: entry.complete };
	}
	if (/^\/conclave\s/u.test(value) || entry.complete === value) return { t: "submit" };
	return { t: "complete", value: entry.complete };
}

/** Keys of the command list. Returns "none" for a key the list does not use, which then goes to the chat rules. */
export function pickerKey(value: string, entry: PickEntry | undefined, key: Keys): PickerAction {
	if (key.upArrow) return { t: "move", delta: -1 };
	if (key.downArrow) return { t: "move", delta: 1 };
	if (key.escape) return { t: "dismiss" };
	if (key.tab) return entry === undefined || entry.hint === true || entry.disabled !== undefined ? { t: "none" } : { t: "complete", value: entry.complete };
	if (key.return) return enterAction(value, entry);
	return { t: "none" };
}

export type Route =
	| { to: "overlay"; action: OverlayAction }
	| { to: "search"; action: SearchAction }
	| { to: "picker"; action: PickerAction }
	| { to: "chat"; action: ChatAction };

/**
 * The single entry point for a key. Ctrl+C always has its chat meaning. Otherwise the owner decides: the overlay
 * takes every key, session search takes every key while open, the command list takes the keys it uses and passes the rest to the chat.
 */
export function route(owner: Owner, input: string, key: Keys, state: ChatState, requestKind: Parameters<typeof overlayKey>[0], value: string, entry: PickEntry | undefined): Route {
	if (key.ctrl && input === "c") return { to: "chat", action: chatKey(input, key, state) };
	if (owner === "overlay") return { to: "overlay", action: overlayKey(requestKind, input, key) };
	if (owner === "search") return { to: "search", action: searchKey(input, key) };
	if (owner === "picker") {
		const action = pickerKey(value, entry, key);
		if (action.t !== "none" || key.tab) return { to: "picker", action };
	}
	return { to: "chat", action: chatKey(input, key, state) };
}
