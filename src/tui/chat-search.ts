import { THEME } from "./theme.ts";
import { isSingleWidthFast, spansOf, type FrameLine, type Span } from "./viewport.ts";

/** Minimal message shape required by the session chat search engine (works for both TUI `Line` and Web UI lines). */
export interface SearchableMessage {
	key: string;
	role: string;
	text?: string;
	body?: string;
	member?: string;
	toolName?: string;
	detail?: string;
	calls?: ReadonlyArray<{ name: string; arg?: string }>;
}

export interface ChatSearchMatch {
	/** Index into the original `lines` array. */
	lineIndex: number;
	/** Stable message key. */
	key: string;
	/** Number of non-overlapping case-insensitive hits inside this message. */
	count: number;
}

export interface ChatSearchResult {
	/** Trimmed query string. */
	query: string;
	/** True when `query` is non-empty. */
	active: boolean;
	/** Matching messages in chronological order. */
	matches: ChatSearchMatch[];
	/** Set of matching message keys for O(1) filtering lookups. */
	matchedKeys: Set<string>;
	/** Number of matching messages. */
	totalMatches: number;
	/** Total non-overlapping substring hits across all matching messages. */
	totalOccurrences: number;
}

/** Collect all user-visible text of a chat message for session search. */
export function searchableText(line: SearchableMessage): string {
	const parts: string[] = [];
	if (line.member) parts.push(line.member);
	if (line.toolName) parts.push(line.toolName);
	if (line.body) parts.push(line.body);
	else if (line.text) parts.push(line.text);
	if (line.detail && line.detail !== line.text) parts.push(line.detail);
	if (line.calls) {
		for (const call of line.calls) {
			parts.push(call.name);
			if (call.arg) parts.push(call.arg);
		}
	}
	return parts.join("\n");
}

/** Count non-overlapping case-insensitive occurrences of `needle` (already lowercased, non-empty) in `haystack`. */
export function countMatches(haystack: string, lowerNeedle: string): number {
	if (lowerNeedle === "") return 0;
	return countMatchesInLower(haystack.toLowerCase(), lowerNeedle);
}

function countMatchesInLower(lower: string, lowerNeedle: string): number {
	let count = 0;
	let pos = 0;
	while (true) {
		const idx = lower.indexOf(lowerNeedle, pos);
		if (idx < 0) break;
		count += 1;
		pos = idx + lowerNeedle.length;
	}
	return count;
}

const searchableLowerCache = new WeakMap<
	SearchableMessage,
	{
		text: string | undefined;
		body: string | undefined;
		member: string | undefined;
		toolName: string | undefined;
		detail: string | undefined;
		calls: SearchableMessage["calls"];
		lower: string;
	}
>();

function lowerSearchableText(line: SearchableMessage): string {
	const cached = searchableLowerCache.get(line);
	if (
		cached !== undefined &&
		cached.text === line.text &&
		cached.body === line.body &&
		cached.member === line.member &&
		cached.toolName === line.toolName &&
		cached.detail === line.detail &&
		cached.calls === line.calls
	) {
		return cached.lower;
	}
	const lower = searchableText(line).toLowerCase();
	searchableLowerCache.set(line, {
		text: line.text,
		body: line.body,
		member: line.member,
		toolName: line.toolName,
		detail: line.detail,
		calls: line.calls,
		lower,
	});
	return lower;
}

/** Search session chat messages for a case-insensitive substring query. Pure. */
export function searchChatLines(lines: readonly SearchableMessage[], rawQuery: string): ChatSearchResult {
	const query = rawQuery.trim();
	const matchedKeys = new Set<string>();
	if (query === "") {
		return { query: "", active: false, matches: [], matchedKeys, totalMatches: 0, totalOccurrences: 0 };
	}
	const lowerNeedle = query.toLowerCase();
	const matches: ChatSearchMatch[] = [];
	let totalOccurrences = 0;
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const count = countMatchesInLower(lowerSearchableText(line), lowerNeedle);
		if (count > 0) {
			matches.push({ lineIndex: i, key: line.key, count });
			matchedKeys.add(line.key);
			totalOccurrences += count;
		}
	}
	return {
		query,
		active: true,
		matches,
		matchedKeys,
		totalMatches: matches.length,
		totalOccurrences,
	};
}

/** Clamp an active match index to `[0, total - 1]`, or `-1` when there are no matches. */
export function clampSearchIndex(total: number, index: number): number {
	if (total <= 0) return -1;
	if (index < 0) return 0;
	if (index >= total) return total - 1;
	return index;
}

/** Step cleanly to the next or previous match with wrap-around. Returns `-1` when `total <= 0`. */
export function stepSearchMatch(total: number, currentIndex: number, dir: "next" | "prev"): number {
	if (total <= 0) return -1;
	if (currentIndex < 0 || currentIndex >= total) return dir === "next" ? 0 : total - 1;
	return dir === "next" ? (currentIndex + 1) % total : (currentIndex - 1 + total) % total;
}

const graphemeSegmenter = new Intl.Segmenter();

/**
 * Highlight every case-insensitive occurrence of `query` inside a TUI `FrameLine`,
 * preserving existing span colors on non-matching segments, handling length-changing
 * case folds (e.g. Turkish İ -> i\u0307), and keeping grapheme/ZWJ clusters intact.
 */
export function highlightFrameLine(line: FrameLine, rawQuery: string, isActiveMatch = false): FrameLine {
	const query = rawQuery.trim();
	if (query === "" || line.text === "") return line;
	const lowerNeedle = query.toLowerCase();
	if (lowerNeedle === "") return line;

	const rawRanges: Array<[number, number]> = [];
	if (isSingleWidthFast(line.text)) {
		const lowerFull = line.text.toLowerCase();
		let pos = 0;
		while (true) {
			const idx = lowerFull.indexOf(lowerNeedle, pos);
			if (idx < 0) break;
			rawRanges.push([idx, idx + lowerNeedle.length]);
			pos = idx + lowerNeedle.length;
		}
	} else {
		const clusters: Array<{ start: number; end: number; lowerStart: number; lowerEnd: number }> = [];
		let lowerFull = "";
		for (const seg of graphemeSegmenter.segment(line.text)) {
			const start = seg.index;
			const end = start + seg.segment.length;
			const lowerSeg = seg.segment.toLowerCase();
			const lowerStart = lowerFull.length;
			lowerFull += lowerSeg;
			clusters.push({ start, end, lowerStart, lowerEnd: lowerFull.length });
		}

		let pos = 0;
		let cCursor = 0;
		while (true) {
			const idx = lowerFull.indexOf(lowerNeedle, pos);
			if (idx < 0) break;
			const mStart = idx;
			const mEnd = idx + lowerNeedle.length;
			while (cCursor < clusters.length && clusters[cCursor]!.lowerEnd <= mStart) cCursor += 1;
			const firstClusterIdx = cCursor;
			let lastClusterIdx = firstClusterIdx;
			while (lastClusterIdx + 1 < clusters.length && clusters[lastClusterIdx + 1]!.lowerStart < mEnd) {
				lastClusterIdx += 1;
			}
			if (firstClusterIdx < clusters.length) {
				rawRanges.push([clusters[firstClusterIdx]!.start, clusters[lastClusterIdx]!.end]);
			}
			pos = mEnd;
		}
	}
	if (rawRanges.length === 0) return line;

	const ranges: Array<[number, number]> = [];
	for (const r of rawRanges) {
		const prev = ranges.at(-1);
		if (prev !== undefined && r[0] <= prev[1]) {
			prev[1] = Math.max(prev[1], r[1]);
		} else {
			ranges.push([r[0], r[1]]);
		}
	}

	const highlightStyle: Omit<Span, "text"> = isActiveMatch
		? { color: "#FFFFFF", bg: THEME.accent, bold: true }
		: { color: "#1A1A1A", bg: THEME.warn, bold: true };

	const sourceSpans = spansOf(line);
	const out: Span[] = [];
	let offset = 0;
	for (const span of sourceSpans) {
		const spanStart = offset;
		const spanEnd = spanStart + span.text.length;
		offset = spanEnd;

		let cursor = 0;
		for (const [rStart, rEnd] of ranges) {
			const a = Math.max(spanStart, rStart);
			const b = Math.min(spanEnd, rEnd);
			if (a >= b) continue;
			const localA = a - spanStart;
			const localB = b - spanStart;
			if (localA > cursor) {
				out.push({ ...span, text: span.text.slice(cursor, localA) });
			}
			out.push({ text: span.text.slice(localA, localB), ...highlightStyle });
			cursor = localB;
		}
		if (cursor < span.text.length) {
			out.push({ ...span, text: span.text.slice(cursor) });
		}
	}
	return { text: line.text, spans: out };
}

/**
 * Compute the TUI `chatWindow` scroll offset (rows above the bottom) that brings `targetRowStart`
 * into view near the upper third of the viewport.
 */
export function scrollOffsetForRow(totalRows: number, viewportHeight: number, targetRowStart: number): number {
	if (totalRows <= viewportHeight || viewportHeight <= 0) return 0;
	const contentHeight = viewportHeight >= 2 ? viewportHeight - 1 : viewportHeight;
	const maxOffset = Math.max(0, totalRows - contentHeight);
	const clampedTarget = Math.min(Math.max(0, targetRowStart), Math.max(0, totalRows - 1));
	const desiredStart = Math.max(0, clampedTarget - Math.floor(contentHeight / 3));
	const desiredEnd = Math.min(totalRows, desiredStart + contentHeight);
	const offset = totalRows - desiredEnd;
	return Math.min(Math.max(0, offset), maxOffset);
}
