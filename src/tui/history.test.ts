import test from "node:test";
import assert from "node:assert/strict";
import { createHistory } from "./history.ts";
import { chatKey, route, type ChatState, type Keys } from "./keys.ts";

const EMPTY_KEYS: Keys = {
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
};

const IDLE_STATE: ChatState = { busy: false, now: 1000, lastCtrlC: 0, draft: false };

test("empty history returns undefined for prev and next", () => {
	const h = createHistory();
	assert.equal(h.prev("typed"), undefined);
	assert.equal(h.next(), undefined);
	assert.equal(h.browsing(), false);
});

test("records trimmed entries, ignores blanks, and collapses consecutive duplicates", () => {
	const h = createHistory();
	h.record("   ");
	h.record("/status");
	h.record("/status");
	h.record("  /skills  ");
	h.record("/status");
	assert.deepEqual(h.entries(), ["/status", "/skills", "/status"]);
});

test("navigates Up/Down through history, clamps at oldest, and restores live draft", () => {
	const h = createHistory(["/status", "/skills", "/telemetry"]);

	// Stepping Up stashes the current draft
	assert.equal(h.prev("my draft"), "/telemetry");
	assert.equal(h.browsing(), true);
	assert.equal(h.cursor(), 2);

	assert.equal(h.prev("/telemetry"), "/skills");
	assert.equal(h.cursor(), 1);

	assert.equal(h.prev("/skills"), "/status");
	assert.equal(h.cursor(), 0);

	// Clamps at oldest entry
	assert.equal(h.prev("/status"), "/status");
	assert.equal(h.cursor(), 0);

	// Stepping Down moves forward and then restores the stashed draft
	assert.equal(h.next(), "/skills");
	assert.equal(h.next(), "/telemetry");
	assert.equal(h.next(), "my draft");
	assert.equal(h.browsing(), false);
	assert.equal(h.cursor(), undefined);

	// Further Down does nothing when not browsing
	assert.equal(h.next(), undefined);
});

test("reset clears browsing state and respects max capacity", () => {
	const h = createHistory(["a", "b", "c", "d"], 3);
	assert.deepEqual(h.entries(), ["b", "c", "d"]);

	assert.equal(h.prev("draft"), "d");
	h.reset();
	assert.equal(h.browsing(), false);
	assert.equal(h.next(), undefined);

	h.record("e");
	assert.deepEqual(h.entries(), ["c", "d", "e"]);
});

test("keys routing maps Up/Down to chat history when chat owns keys, and keeps picker navigation when picker owns keys", () => {
	const up: Keys = { ...EMPTY_KEYS, upArrow: true };
	const down: Keys = { ...EMPTY_KEYS, downArrow: true };

	assert.deepEqual(chatKey("", up, IDLE_STATE), { t: "history", dir: "prev" });
	assert.deepEqual(chatKey("", down, IDLE_STATE), { t: "history", dir: "next" });

	assert.deepEqual(route("chat", "", up, IDLE_STATE, undefined, "", undefined), {
		to: "chat",
		action: { t: "history", dir: "prev" },
	});
	assert.deepEqual(route("chat", "", down, IDLE_STATE, undefined, "", undefined), {
		to: "chat",
		action: { t: "history", dir: "next" },
	});

	// When the command picker is open, Up/Down still move the picker highlight
	assert.deepEqual(route("picker", "", up, IDLE_STATE, undefined, "/", { complete: "/model ", label: "/model" }), {
		to: "picker",
		action: { t: "move", delta: -1 },
	});
	assert.deepEqual(route("picker", "", down, IDLE_STATE, undefined, "/", { complete: "/model ", label: "/model" }), {
		to: "picker",
		action: { t: "move", delta: 1 },
	});
});
