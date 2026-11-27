import assert from "node:assert/strict";
import test from "node:test";
import { activeUiOwner, resolveEscapeAction } from "../state/input-fsm.ts";
import {
	clampSearchIndex,
	countMatches,
	highlightFrameLine,
	scrollOffsetForRow,
	searchableText,
	searchChatLines,
	stepSearchMatch,
	type SearchableMessage,
} from "./chat-search.ts";
import { chatKey, route, searchKey, type ChatState, type Keys } from "./keys.ts";
import { sanitizeTerminal } from "./sanitize.ts";
import { THEME } from "./theme.ts";
import type { FrameLine } from "./viewport.ts";

function emptyKeys(overrides: Partial<Keys> = {}): Keys {
	return {
		upArrow: false,
		downArrow: false,
		leftArrow: false,
		rightArrow: false,
		pageUp: false,
		pageDown: false,
		home: false,
		end: false,
		return: false,
		escape: false,
		backspace: false,
		delete: false,
		tab: false,
		ctrl: false,
		meta: false,
		...overrides,
	};
}

const SAMPLE_LINES: SearchableMessage[] = [
	{ key: "u1", role: "user", text: "Can you write a Fibonacci function in TypeScript?" },
	{
		key: "a1",
		role: "assistant",
		body: "Here is a fast iterative fibonacci:\n```ts\nexport function fibonacci(n: number): number { return n; }\n```",
		calls: [{ name: "write_file", arg: "src/math/fib.ts" }],
	},
	{ key: "t1", role: "tool", text: "wrote 18 lines to src/math/fib.ts" },
	{ key: "r1", role: "report", member: "reviewer", text: "Fibonacci edge case for n < 0 looks good." },
	{ key: "e1", role: "error", toolName: "bash", text: "exit 1", detail: "TypeScript compile error" },
];

test("searchableText collects body, member, toolName, detail, and tool call args", () => {
	assert.match(searchableText(SAMPLE_LINES[1]!), /iterative fibonacci/i);
	assert.match(searchableText(SAMPLE_LINES[1]!), /write_file/);
	assert.match(searchableText(SAMPLE_LINES[1]!), /src\/math\/fib\.ts/);
	assert.match(searchableText(SAMPLE_LINES[3]!), /reviewer/);
	assert.match(searchableText(SAMPLE_LINES[4]!), /bash/);
	assert.match(searchableText(SAMPLE_LINES[4]!), /TypeScript compile error/);
});

test("countMatches counts non-overlapping case-insensitive hits", () => {
	assert.equal(countMatches("aaa", "aa"), 1);
	assert.equal(countMatches("Fib fib FIB", "fib"), 3);
	assert.equal(countMatches("hello", ""), 0);
	assert.equal(countMatches("hello", "xyz"), 0);
});

test("searchChatLines filters messages case-insensitively and tracks totals", () => {
	const empty = searchChatLines(SAMPLE_LINES, "   ");
	assert.equal(empty.active, false);
	assert.equal(empty.totalMatches, 0);
	assert.equal(empty.matches.length, 0);

	const fib = searchChatLines(SAMPLE_LINES, "FIBONACCI");
	assert.equal(fib.active, true);
	assert.equal(fib.query, "FIBONACCI");
	assert.deepEqual(
		fib.matches.map((m) => m.key),
		["u1", "a1", "r1"],
	);
	assert.equal(fib.totalMatches, 3);
	assert.equal(fib.totalOccurrences, 4);
	assert.equal(fib.matchedKeys.has("t1"), false);

	const byArg = searchChatLines(SAMPLE_LINES, "fib.ts");
	assert.deepEqual(
		byArg.matches.map((m) => m.key),
		["a1", "t1"],
	);

	const none = searchChatLines(SAMPLE_LINES, "nonexistent_token_999");
	assert.equal(none.active, true);
	assert.equal(none.totalMatches, 0);
	assert.equal(none.totalOccurrences, 0);
});

test("clampSearchIndex and stepSearchMatch wrap cleanly", () => {
	assert.equal(clampSearchIndex(0, 0), -1);
	assert.equal(clampSearchIndex(3, -5), 0);
	assert.equal(clampSearchIndex(3, 1), 1);
	assert.equal(clampSearchIndex(3, 9), 2);

	assert.equal(stepSearchMatch(0, -1, "next"), -1);
	assert.equal(stepSearchMatch(3, -1, "next"), 0);
	assert.equal(stepSearchMatch(3, -1, "prev"), 2);
	assert.equal(stepSearchMatch(3, 0, "next"), 1);
	assert.equal(stepSearchMatch(3, 2, "next"), 0);
	assert.equal(stepSearchMatch(3, 0, "prev"), 2);
	assert.equal(stepSearchMatch(3, 2, "prev"), 1);
});

test("highlightFrameLine highlights plain and cross-span syntax lines without changing text length", () => {
	const plain: FrameLine = { text: "Hello World hello", color: THEME.muted };
	const hiInactive = highlightFrameLine(plain, "hello", false);
	assert.equal(hiInactive.text, plain.text);
	assert.equal(hiInactive.spans?.map((s) => s.text).join(""), plain.text);
	assert.equal(hiInactive.spans?.[0]?.bg, THEME.warn);
	assert.equal(hiInactive.spans?.[1]?.color, THEME.muted);
	assert.equal(hiInactive.spans?.[2]?.bg, THEME.warn);

	// Syntax-highlighted code line where match spans across multiple colored tokens
	const syntaxLine: FrameLine = {
		text: "export function greet()",
		spans: [
			{ text: "export", color: "#C678DD" },
			{ text: " ", color: "#FFFFFF" },
			{ text: "function", color: "#C678DD" },
			{ text: " ", color: "#FFFFFF" },
			{ text: "greet", color: "#61AFEF" },
			{ text: "()", color: "#ABB2BF" },
		],
	};
	const hiActive = highlightFrameLine(syntaxLine, "function greet", true);
	assert.equal(hiActive.spans?.map((s) => s.text).join(""), syntaxLine.text);
	const highlightedText = hiActive.spans?.filter((s) => s.bg === THEME.accent).map((s) => s.text).join("");
	assert.equal(highlightedText, "function greet");
	// Leading and trailing tokens keep their original syntax colors
	assert.equal(hiActive.spans?.[0]?.color, "#C678DD");
	assert.equal(hiActive.spans?.at(-1)?.color, "#ABB2BF");
});

test("scrollOffsetForRow clamps within bounds and brings target row into viewport", () => {
	// Fits completely in viewport -> offset 0
	assert.equal(scrollOffsetForRow(10, 20, 4), 0);
	// Large history, targeting row 0 (very top) -> max offset
	assert.equal(scrollOffsetForRow(100, 21, 0), 80);
	// Targeting the very bottom -> offset 0
	assert.equal(scrollOffsetForRow(100, 21, 99), 0);
	// Midpoint target puts row near upper third
	const midOffset = scrollOffsetForRow(100, 21, 50);
	assert.ok(midOffset > 0 && midOffset < 80);
});

test("keys.ts routes Ctrl+F to search and handles search owner actions", () => {
	const idleChat: ChatState = { busy: false, now: 1000, lastCtrlC: 0, draft: false };
	assert.deepEqual(chatKey("f", emptyKeys({ ctrl: true }), idleChat), { t: "search" });

	assert.deepEqual(searchKey("", emptyKeys({ escape: true })), { t: "close" });
	assert.deepEqual(searchKey("f", emptyKeys({ ctrl: true })), { t: "close" });
	assert.deepEqual(searchKey("", emptyKeys({ return: true })), { t: "next" });
	assert.deepEqual(searchKey("", emptyKeys({ downArrow: true })), { t: "next" });
	assert.deepEqual(searchKey("", emptyKeys({ upArrow: true })), { t: "prev" });
	assert.deepEqual(searchKey("", emptyKeys({ tab: true })), { t: "toggleFilter" });
	assert.deepEqual(searchKey("", emptyKeys({ backspace: true })), { t: "backspace" });
	assert.deepEqual(searchKey("a", emptyKeys()), { t: "insert", text: "a" });

	// Route prioritizes Ctrl+C over search, and search over chat
	assert.deepEqual(
		route("search", "c", emptyKeys({ ctrl: true }), idleChat, undefined, "", undefined),
		{ to: "chat", action: { t: "exit" } },
	);
	assert.deepEqual(
		route("search", "", emptyKeys({ escape: true }), idleChat, undefined, "", undefined),
		{ to: "search", action: { t: "close" } },
	);
});

test("input-fsm enforces strict Escape priority: drawer > overlay > search > picker > running > idle", () => {
	assert.equal(
		activeUiOwner({ drawerOpen: true, overlayOpen: true, searchOpen: true, pickerOpen: true, turnRunning: true }),
		"drawer",
	);
	assert.equal(
		activeUiOwner({ drawerOpen: false, overlayOpen: true, searchOpen: true, pickerOpen: true, turnRunning: true }),
		"overlay",
	);
	assert.equal(
		activeUiOwner({ drawerOpen: false, overlayOpen: false, searchOpen: true, pickerOpen: true, turnRunning: true }),
		"search",
	);
	// Escape while search is open during a running turn closes search ONLY and never aborts the turn
	assert.equal(
		resolveEscapeAction({ drawerOpen: false, overlayOpen: false, searchOpen: true, pickerOpen: false, turnRunning: true }),
		"close-search",
	);
});

test("F-19.2: highlightFrameLine handles Turkish case-expansion and never splits ZWJ/surrogate grapheme clusters", () => {
	// Turkish dotted capital İ (\u0130) lowercases to "i\u0307" (length 2 vs original 1)
	const turkish: FrameLine = { text: "İstanbul foo", spans: [{ text: "İstanbul foo" }] };
	const hiTurkish = highlightFrameLine(turkish, "foo", true);
	assert.equal(hiTurkish.spans?.map((s) => s.text).join(""), "İstanbul foo");
	const matchSpans = hiTurkish.spans?.filter((s) => s.bg === THEME.accent).map((s) => s.text);
	assert.deepEqual(matchSpans, ["foo"], `Expected exact "foo" highlight without offset drift, got: ${JSON.stringify(matchSpans)}`);

	// ZWJ emoji cluster must stay intact across spans (never produce ⟦U+200D⟧ in sanitizeTerminal)
	const family = "👨‍👩‍👧‍👦";
	const zwjLine: FrameLine = { text: `${family} foo`, spans: [{ text: `${family} foo` }] };
	const hiAfterZwj = highlightFrameLine(zwjLine, "foo", false);
	const hiZwjPart = highlightFrameLine(zwjLine, "\u{1F468}", true);
	for (const res of [hiAfterZwj, hiZwjPart]) {
		assert.equal(res.spans?.map((s) => s.text).join(""), `${family} foo`);
		for (const sp of res.spans ?? []) {
			const clean = sanitizeTerminal(sp.text);
			assert.ok(!clean.includes("⟦U+200D⟧"), `ZWJ cluster split across spans: ${JSON.stringify(res.spans)}`);
		}
	}
});
