import stringWidth from "string-width";
import { sanitizeTerminal } from "./sanitize-text.ts";
import { fastWidth, isAsciiPrintable } from "./viewport.ts";

// Grapheme-aware single-line / multiline-safe TUI prompt buffer and viewport windowing.

const segmenter = new Intl.Segmenter();

export interface EditorState {
	text: string;
	/** Grapheme index in `0..graphemeLength(text)`. */
	cursor: number;
}

function segmentsOf(text: string): string[] {
	if (text === "") return [];
	if (isAsciiPrintable(text)) return text.split("");
	return [...segmenter.segment(text)].map((s) => s.segment);
}

export function graphemeLength(text: string): number {
	return isAsciiPrintable(text) ? text.length : segmentsOf(text).length;
}

export function clampCursor(text: string, cursor: number): number {
	return Math.max(0, Math.min(cursor, graphemeLength(text)));
}

export function insertAt(state: EditorState, chunk: string): EditorState {
	if (chunk === "") return state;
	const clean = chunk.replace(/\r\n?/gu, "\n");
	const parts = segmentsOf(state.text);
	const at = Math.max(0, Math.min(state.cursor, parts.length));
	const inserted = segmentsOf(clean);
	const next = [...parts.slice(0, at), ...inserted, ...parts.slice(at)].join("");
	return { text: next, cursor: at + inserted.length };
}

export function backspaceAt(state: EditorState): EditorState {
	const parts = segmentsOf(state.text);
	const at = Math.max(0, Math.min(state.cursor, parts.length));
	if (at === 0) return { text: state.text, cursor: 0 };
	return { text: [...parts.slice(0, at - 1), ...parts.slice(at)].join(""), cursor: at - 1 };
}

export function deleteForwardAt(state: EditorState): EditorState {
	const parts = segmentsOf(state.text);
	const at = Math.max(0, Math.min(state.cursor, parts.length));
	if (at >= parts.length) return { text: state.text, cursor: at };
	return { text: [...parts.slice(0, at), ...parts.slice(at + 1)].join(""), cursor: at };
}

export function deleteWordBefore(state: EditorState): EditorState {
	const parts = segmentsOf(state.text);
	const at = Math.max(0, Math.min(state.cursor, parts.length));
	if (at === 0) return { text: state.text, cursor: 0 };
	let start = at;
	while (start > 0 && /\s/u.test(parts[start - 1]!)) start -= 1;
	while (start > 0 && !/\s/u.test(parts[start - 1]!)) start -= 1;
	return { text: [...parts.slice(0, start), ...parts.slice(at)].join(""), cursor: start };
}

export function moveCursor(state: EditorState, to: "left" | "right" | "home" | "end"): EditorState {
	const len = graphemeLength(state.text);
	const at = Math.max(0, Math.min(state.cursor, len));
	if (to === "home") return { text: state.text, cursor: 0 };
	if (to === "end") return { text: state.text, cursor: len };
	if (to === "left") return { text: state.text, cursor: Math.max(0, at - 1) };
	return { text: state.text, cursor: Math.min(len, at + 1) };
}

/**
 * Render `text` into a horizontal single-line window of at most `width` terminal columns such that `cursor`
 * stays visible, returning the rendered slice and 0-based column offset `cursorCol` within it.
 */
export function renderInputWindow(text: string, cursor: number, width: number): { visible: string; cursorCol: number } {
	const w = Math.max(0, width);
	if (w === 0 || text === "") return { visible: "", cursorCol: 0 };
	const rawSegs = segmentsOf(text);
	const at = Math.max(0, Math.min(cursor, rawSegs.length));
	const displaySegs = rawSegs.map((s) => (s === "\n" ? "↵" : sanitizeTerminal(s)));
	const widths = displaySegs.map((s) => (s === "" ? 0 : fastWidth(s)));

	// Always keep cursor inside [start, end], packing backwards/forwards within `w`.
	let start = at;
	let usedLeft = 0;
	const targetLeft = Math.max(0, Math.floor(w * 0.75));
	while (start > 0 && usedLeft + widths[start - 1]! <= targetLeft) {
		usedLeft += widths[start - 1]!;
		start -= 1;
	}
	let end = at;
	let totalW = usedLeft;
	while (end < displaySegs.length && totalW + widths[end]! <= w) {
		totalW += widths[end]!;
		end += 1;
	}
	// If there is spare room on the right and earlier text still exists, shift `start` left to fill `w`.
	while (start > 0 && totalW + widths[start - 1]! <= w) {
		start -= 1;
		totalW += widths[start]!;
	}

	const visible = displaySegs.slice(start, end).join("");
	let cursorCol = 0;
	for (let i = start; i < at && i < end; i += 1) cursorCol += widths[i]!;
	return { visible, cursorCol: Math.min(cursorCol, w) };
}
