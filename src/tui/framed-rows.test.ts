import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import chalk from "chalk";
import { createElement } from "react";
import { render } from "ink";
import { PendingDoc } from "../chat/turn.ts";
import { ViewDoc } from "../chat/tree.ts";
import { LiveDoc, type EntryRecord } from "../durable.ts";
import { App, createSessionUsageTracker, createStatusBus, formatCacheDisplay, formatCachePct, framedRows, linesOf, runCommand, sessionUsageOf, statsOf, type Line } from "./app.ts";
import { activateTuiTheme, getTheme } from "./appearance.ts";
import { COMMANDS } from "./commands.ts";
import { highlightCacheSizes, messageFrameRows, renderMessageSegments } from "./highlight.ts";
import { paneLines, pill, rightPanelLines, type PaneModel } from "./pane.ts";
import { getActiveThemeId, setActiveTuiSurface, THEME } from "./theme.ts";

const makeEntry = (overrides: Record<string, unknown>): EntryRecord =>
	({
		id: 1,
		conversationId: "root",
		kind: "pi.user",
		...overrides,
	}) as unknown as EntryRecord;

const utcClock = (ms: number): string => {
	const d = new Date(ms);
	return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};

describe("linesOf entry creation timestamp extraction", () => {
	it("extracts timestamps from user and assistant message creation times", () => {
		const userTs = Date.UTC(2026, 10, 22, 14, 5, 0);
		const assistantTs = Date.UTC(2026, 10, 22, 14, 6, 0);
		// recentEntries returns newest first
		const entries: EntryRecord[] = [
			makeEntry({
				id: 2,
				kind: "pi.assistant",
				model: [{ role: "assistant", content: [{ type: "text", text: "Hi there!" }], timestamp: assistantTs }],
			}),
			makeEntry({
				id: 1,
				kind: "pi.user",
				model: [{ role: "user", content: "Hello", timestamp: userTs }],
			}),
		];

		const lines = linesOf(entries);
		assert.equal(lines.length, 2);
		assert.equal(lines[0]!.role, "user");
		assert.equal(lines[0]!.timestamp, userTs);
		assert.equal(lines[1]!.role, "assistant");
		assert.equal(lines[1]!.timestamp, assistantTs);
	});

	it("falls back to preceding piroboros.turn marker data.at when user message lacks timestamp", () => {
		const turnAt = Date.UTC(2026, 10, 22, 9, 30, 0);
		const entries: EntryRecord[] = [
			makeEntry({
				id: 2,
				kind: "pi.user",
				model: [{ role: "user", content: "From marker" }],
			}),
			makeEntry({
				id: 1,
				kind: "piroboros.turn",
				data: { at: turnAt, items: [{ source: "user" }] },
			}),
		];

		const lines = linesOf(entries);
		assert.equal(lines.length, 1);
		assert.equal(lines[0]!.role, "user");
		assert.equal(lines[0]!.timestamp, turnAt);
	});
});

describe("framedRows timestamps for user and assistant messages", () => {
	const ts = Date.UTC(2026, 10, 22, 14, 5, 0);

	it("displays muted timestamp next to the label on user messages", () => {
		const line: Line = { key: "1", role: "user", text: "Hello world", timestamp: ts };
		const rows = framedRows(line, { label: true, blank: false, width: 60, formatTime: utcClock });

		assert.equal(rows[0]!.text, "● You  14:05");
		assert.deepEqual(rows[0]!.spans, [
			{ text: "● ", color: THEME.accent },
			{ text: "You", bold: true },
			{ text: "  14:05", color: THEME.muted },
		]);
		assert.equal(rows[1]!.text, "  Hello world");
	});

	it("displays muted timestamp next to the label on assistant messages", () => {
		const line: Line = { key: "2", role: "assistant", text: "Ready to help", body: "Ready to help", timestamp: ts };
		const rows = framedRows(line, { label: true, blank: false, width: 60, formatTime: utcClock });

		assert.equal(rows[0]!.text, "◆ piroboros  14:05");
		assert.deepEqual(rows[0]!.spans, [
			{ text: "◆ piroboros", color: THEME.accentText, bold: true },
			{ text: "  14:05", color: THEME.muted },
		]);
		assert.equal(rows[1]!.text, "  Ready to help");
	});

	it("displays an indented muted timestamp on consecutive user or assistant messages without a repeated label", () => {
		const userFollowUp: Line = { key: "3", role: "user", text: "Follow-up", timestamp: ts };
		const userRows = framedRows(userFollowUp, { label: false, blank: false, width: 60, formatTime: utcClock });
		assert.equal(userRows[0]!.text, "  14:05");
		assert.deepEqual(userRows[0]!.spans, [{ text: "  " }, { text: "14:05", color: THEME.muted }]);
		assert.equal(userRows[1]!.text, "  Follow-up");

		const assistantFollowUp: Line = { key: "4", role: "assistant", text: "After tool", body: "After tool", timestamp: ts };
		const assistantRows = framedRows(assistantFollowUp, { label: false, blank: false, width: 60, formatTime: utcClock });
		assert.equal(assistantRows[0]!.text, "  14:05");
		assert.equal(assistantRows[1]!.text, "  After tool");
	});

	it("omits timestamp gracefully when timestamp is absent or non-finite, and never adds timestamps to non-chat roles", () => {
		const noTsUser: Line = { key: "5", role: "user", text: "No time" };
		const noTsRows = framedRows(noTsUser, { label: true, blank: false, width: 60, formatTime: utcClock });
		assert.equal(noTsRows[0]!.text, "● You");

		const nanAssistant: Line = { key: "6", role: "assistant", text: "NaN time", body: "NaN time", timestamp: Number.NaN };
		const nanRows = framedRows(nanAssistant, { label: true, blank: false, width: 60, formatTime: utcClock });
		assert.equal(nanRows[0]!.text, "◆ piroboros");

		const toolLine: Line = { key: "7", role: "tool", text: "ok", bounded: true, timestamp: ts };
		const toolRows = framedRows(toolLine, { label: true, blank: false, width: 60, formatTime: utcClock });
		assert.equal(toolRows[0]!.text, "◆ piroboros");
		assert.equal(toolRows[1]!.text, "  ok");

		const reportLine: Line = { key: "8", role: "report", member: "Samaela", text: "Done", timestamp: ts };
		const reportRows = framedRows(reportLine, { label: true, blank: false, width: 60, formatTime: utcClock });
		assert.ok(!reportRows[0]!.text.includes("14:05"));
	});

	it("uses local HH:MM clock formatting by default when formatTime is omitted", () => {
		const local = new Date(2026, 10, 22, 8, 7, 0).getTime();
		const line: Line = { key: "9", role: "user", text: "Default clock", timestamp: local };
		const rows = framedRows(line, { label: true, blank: false, width: 60 });
		assert.equal(rows[0]!.text, "● You  08:07");
	});
});

describe("framedRows granular row-level memoization", () => {
	it("returns memoized rows for identical immutable block + viewport dimensions and invalidates strictly on any change", () => {
		const ts = Date.UTC(2026, 10, 22, 14, 5, 0);
		const line: Line = {
			key: "memo-1",
			role: "assistant",
			text: "Hello world from a long assistant message that wraps differently across terminal viewport widths.\n```ts\nconst answer = 42;\n```",
			body: "Hello world from a long assistant message that wraps differently across terminal viewport widths.\n```ts\nconst answer = 42;\n```",
			timestamp: ts,
		};

		const rowsWide1 = framedRows(line, { label: true, blank: false, width: 100, formatTime: utcClock });
		const rowsWide2 = framedRows(line, { label: true, blank: false, width: 100, formatTime: utcClock });
		// Strict referential cache hit for identical immutable block + viewport dimensions
		assert.equal(rowsWide1, rowsWide2);

		// Changing viewport width MUST immediately invalidate and re-wrap
		const rowsNarrow = framedRows(line, { label: true, blank: false, width: 32, formatTime: utcClock });
		assert.notEqual(rowsNarrow, rowsWide1);
		assert.ok(rowsNarrow.length > rowsWide1.length);

		// Alternating back to original width hits cache without stale narrow rows
		const rowsWideAgain = framedRows(line, { label: true, blank: false, width: 100, formatTime: utcClock });
		assert.equal(rowsWideAgain, rowsWide1);

		// Changing label / blank / formatTime invalidates immediately
		const rowsNoLabel = framedRows(line, { label: false, blank: false, width: 100, formatTime: utcClock });
		assert.notEqual(rowsNoLabel[0]!.text, rowsWide1[0]!.text);
		const rowsWithBlank = framedRows(line, { label: true, blank: true, width: 100, formatTime: utcClock });
		assert.equal(rowsWithBlank.length, rowsWide1.length + 1);
		const altClock = () => "99:99";
		const rowsAltClock = framedRows(line, { label: true, blank: false, width: 100, formatTime: altClock });
		assert.ok(rowsAltClock[0]!.text.includes("99:99"));

		// Even hypothetical in-place mutation to same-length text invalidates safely (zero stale renders)
		const mutableLine: Line = { key: "memo-2", role: "user", text: "aaaa", timestamp: ts };
		const first = framedRows(mutableLine, { label: true, blank: false, width: 60, formatTime: utcClock });
		assert.equal(first[1]!.text, "  aaaa");
		mutableLine.text = "bbbb";
		const second = framedRows(mutableLine, { label: true, blank: false, width: 60, formatTime: utcClock });
		assert.equal(second[1]!.text, "  bbbb");
	});
});

describe("TUI theme-switch cache invalidation parity", () => {
	it("immediately updates framedRows, messageFrameRows, and renderMessageSegments on theme switch without stale colors or cache leaks", () => {
		const ts = Date.UTC(2026, 10, 22, 14, 5, 0);
		const codeMsg = "Here is a snippet:\n```ts\nconst answer = 42;\n```";
		const line: Line = {
			key: "theme-switch-1",
			role: "assistant",
			text: codeMsg,
			body: codeMsg,
			timestamp: ts,
		};

		try {
			activateTuiTheme("crimson");
			const crimson = getTheme("crimson");
			const midnight = getTheme("midnight");
			const paper = getTheme("paper");

			// Warm all three caches under Crimson Obsidian
			const rowsCrimson = framedRows(line, { label: true, blank: false, width: 80, formatTime: utcClock });
			const msgCrimson = messageFrameRows(codeMsg, 78, { indent: "  " });
			const segsCrimson = renderMessageSegments(codeMsg);

			assert.equal(getActiveThemeId(), "crimson");
			assert.equal(rowsCrimson[0]!.spans?.[0]?.color, crimson.colors.accentText);
			assert.equal(rowsCrimson[0]!.spans?.[1]?.color, crimson.colors.muted);
			const crimsonCodeRow = msgCrimson.find((r) => r.text.includes("const"));
			assert.ok(crimsonCodeRow?.spans?.some((s) => s.color === crimson.syntax.keyword));
			const crimsonSegCode = segsCrimson.find((s) => s.kind === "code");
			assert.ok(crimsonSegCode?.kind === "code" && crimsonSegCode.lines[0]?.some((s) => s.color === crimson.syntax.keyword));

			const sizesBeforeSwitch = highlightCacheSizes();
			assert.ok(sizesBeforeSwitch.spanLines > 0 && sizesBeforeSwitch.messageBlocks > 0);

			// Switch to Midnight Slate — highlight caches must flush to zero immediately
			activateTuiTheme("midnight");
			assert.equal(getActiveThemeId(), "midnight");
			assert.equal(THEME.accentText, midnight.colors.accentText);
			assert.deepEqual(highlightCacheSizes(), { spanLines: 0, messageBlocks: 0 });

			// Same immutable Line object + same width MUST re-render with Midnight Slate colors (no stale Crimson spans)
			const rowsMidnight = framedRows(line, { label: true, blank: false, width: 80, formatTime: utcClock });
			assert.notEqual(rowsMidnight, rowsCrimson);
			assert.equal(rowsMidnight[0]!.spans?.[0]?.color, midnight.colors.accentText);
			assert.equal(rowsMidnight[0]!.spans?.[1]?.color, midnight.colors.muted);
			const midnightBorderRow = rowsMidnight.find((r) => r.text.includes("┌─"));
			assert.equal(midnightBorderRow?.spans?.find((s) => s.text.includes("┌─"))?.color, midnight.colors.border);
			const midnightCodeRow = rowsMidnight.find((r) => r.text.includes("const"));
			assert.ok(midnightCodeRow?.spans?.some((s) => s.color === midnight.syntax.keyword));

			const segsMidnight = renderMessageSegments(codeMsg);
			const midnightSegCode = segsMidnight.find((s) => s.kind === "code");
			assert.ok(midnightSegCode?.kind === "code" && midnightSegCode.lines[0]?.some((s) => s.color === midnight.syntax.keyword));

			// Steady-state hit under Midnight Slate works immediately
			assert.equal(framedRows(line, { label: true, blank: false, width: 80, formatTime: utcClock }), rowsMidnight);

			// Switch to light theme (paper) then back to crimson — exact original colors restored
			activateTuiTheme("paper");
			const rowsPaper = framedRows(line, { label: true, blank: false, width: 80, formatTime: utcClock });
			assert.equal(rowsPaper[0]!.spans?.[0]?.color, paper.colors.accentText);

			activateTuiTheme("crimson");
			const rowsRestored = framedRows(line, { label: true, blank: false, width: 80, formatTime: utcClock });
			assert.equal(rowsRestored[0]!.spans?.[0]?.color, crimson.colors.accentText);
			const restoredCodeRow = rowsRestored.find((r) => r.text.includes("const"));
			assert.ok(restoredCodeRow?.spans?.some((s) => s.color === crimson.syntax.keyword));
		} finally {
			activateTuiTheme("crimson");
		}
	});
});

function hexToAnsiRgb(hex: string): string {
	const h = hex.replace(/^#/u, "");
	const r = Number.parseInt(h.slice(0, 2), 16);
	const g = Number.parseInt(h.slice(2, 4), 16);
	const b = Number.parseInt(h.slice(4, 6), 16);
	return `${r};${g};${b}`;
}

function makeMockStreams(columns = 100, rows = 28) {
	const chunks: string[] = [];
	const stdoutPt = new PassThrough();
	stdoutPt.resume();
	const stdout = Object.assign(stdoutPt, {
		columns,
		rows,
		isTTY: true,
		getColorDepth: () => 24,
	}) as unknown as NodeJS.WriteStream & { columns: number; rows: number; end: () => void };
	const origWrite = stdoutPt.write.bind(stdoutPt);
	stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
		chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
	}) as never;

	const stdinPt = new PassThrough();
	const stdin = Object.assign(stdinPt, {
		isTTY: true,
		setRawMode: () => stdin,
		ref: () => stdin,
		unref: () => stdin,
	}) as unknown as NodeJS.ReadStream & { write: (d: string | Buffer) => boolean; end: () => void };

	return { stdout, stdin, chunks };
}

async function waitForChunks(chunks: string[], pred: (text: string) => boolean, timeoutMs = 1500): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const joined = chunks.join("");
		if (pred(joined)) return joined;
		await new Promise((r) => setTimeout(r, 10));
	}
	return chunks.join("");
}

function makeStubRuntime(entries: EntryRecord[], pendingItems: Array<{ text: string; source: string; member: string | null }> = [], home?: string) {
	const models = {
		getProviders: () => [{ id: "openai", name: "OpenAI", auth: { apiKey: { envVars: ["OPENAI_API_KEY"] } } }],
		getModels: () => [
			{ id: "gpt-5", name: "GPT-5", provider: "openai", contextWindow: 200_000, maxTokens: 16_384, reasoning: true, input: ["text"] },
		],
		getModel: () => ({ contextWindow: 200_000, reasoning: true }),
		getAuth: async () => ({ auth: { apiKey: "sk-test-stub" } }),
	};
	const rt = {
		paths: { auth: home ? join(home, "auth.json") : "/tmp/no-auth.json" },
		...(home === undefined ? {} : { guard: { config: () => ({ home, profile: home, deny: [], allow: [], shellTimeoutMs: 5_000, shellEnvAllow: [] }) } }),
		settings: () => ({ main: "anthropic/claude-sonnet-4-5", thinking: "medium" }),
		stored: () => ({ main: "anthropic/claude-sonnet-4-5", thinking: "medium" }),
		updateSettings: () => ({ ok: true }),
		checkMain: () => ({ ok: true }),
		reload: async () => ({ ok: true }),
		setupEnv: () => ({
			home: home ?? tmpdir(),
			models,
			store: { get: async () => undefined, set: async () => {}, delete: async () => {} },
			deviceId: "test-device",
			existing: {},
			env: {},
		}),
		loop: { wake: () => {} },
		models,
		compactor: { state: () => ({ label: "configured" }), note: async () => undefined, report: async () => "compactor: ok" },
		memoryStatus: () => undefined,
		thinking: {
			mode: () => "summary",
			subscribe: () => () => {},
			set: () => {},
			setGlobal: () => {},
			cycle: () => "summary",
			memo: { steps: () => [] },
		},
		skills: {
			state: () => ({ skills: [], shadowed: [], declined: [], issues: [], pending: [], overflow: [] }),
			rescan: () => {},
			review: async () => undefined,
		},
		conclave: {
			progress: async () => undefined,
			cancel: async () => "no pipeline is running",
			status: async () => "idle",
			start: async () => ({ ok: false, error: "usage: /conclave <task text>" }),
			approve: async () => ({ ok: false, error: "nothing to approve" }),
			merge: async () => "nothing to merge",
			discard: async () => "nothing to discard",
			retry: async () => "nothing to retry",
		},
		akashic: async () => "memory: 0",
		learner: { command: async () => "learning: off" },
		telemetry: async () => "telemetry: 0",
		codemode: { status: () => ({ enabled: true, toolCount: 0, timeoutMs: 60_000, memoryLimitMb: 64, maxToolCalls: 128, tools: [] }) },
		agentTree: {
			abortRoot: () => {},
			abortInteractiveRoot: () => {},
		},
		layers: {
			brief: async () => undefined,
			status: async () => ({ branch: "main", headId: null, totalCommits: 0, casObjects: 0, trackedFiles: 0, branches: [], dirty: [] }),
		},
		root: {
			entries: async () => ({ items: entries.map((e, i) => ({ ...e, id: i + 1 })) }),
			abort: async () => {},
		},
		harness: {
			snapshot: async (doc: unknown) => {
				if (doc === PendingDoc) return { items: pendingItems };
				if (doc === LiveDoc) return undefined;
				if (doc === ViewDoc) return { bytes: 0, lines: [], T: 0, batchSeq: 0, shrinking: false };
				return undefined;
			},
			subscribeCommits: () => () => {},
			watchTaskGraph: async () => ({ start: () => {}, stop: async () => {} }),
		},
		send: async () => {},
	};
	return rt as unknown as Parameters<typeof App>[0]["rt"];
}

describe("F-19 & F-24: pane.ts live colors, App rowCache theme key, queued CRLF, narrow cols, toggleFilter scroll", () => {
	it("F-19.1a: pane.ts pills, paneLines, and rightPanelLines dynamically follow THEME switches without stale import-time colors", () => {
		try {
			activateTuiTheme("crimson");
			const crimson = getTheme("crimson");
			const emerald = getTheme("emerald");
			const paper = getTheme("paper");

			assert.equal(pill("running").bg, crimson.colors.accent);

			const model: PaneModel = {
				mode: "review",
				live: true,
				outcome: "",
				rows: [
					{ name: "Samaela", state: "running", start: 1000 },
					{ name: "Vaelia", state: "done", start: 500, end: 900 },
					{ name: "Astrelia", state: "waiting" },
				],
				child: [],
			};
			const emptySession = { main: "anthropic/claude-sonnet-4-5", thinking: "medium", viewBytes: 0, compactor: "configured" as const, memory: undefined, web: { enabled: false, provider: undefined, keyMissing: false }, outcome: undefined };

			activateTuiTheme("emerald");
			assert.equal(pill("running").bg, emerald.colors.accent);
			assert.notEqual(pill("running").bg, crimson.colors.accent);
			const emeraldFramed = paneLines(model, 40, 20, undefined, false, true);
			const emeraldRunningRow = emeraldFramed.find((r) => r.text.includes("Samaela"));
			assert.equal(emeraldRunningRow?.spans?.[0]?.color, emerald.colors.accentText);
			const emeraldRight = rightPanelLines({ model, session: emptySession, describe: {}, formatTime: utcClock }, 36, 30);
			const emeraldPillSpan = emeraldRight.lines.flatMap((l) => l.spans ?? []).find((s) => s.text.includes("running"));
			assert.equal(emeraldPillSpan?.bg, emerald.colors.accent);

			activateTuiTheme("paper");
			assert.equal(pill("done").bg, paper.colors.ok);
			const paperRight = rightPanelLines({ model, session: emptySession, describe: {}, formatTime: utcClock }, 36, 30);
			const paperPillSpan = paperRight.lines.flatMap((l) => l.spans ?? []).find((s) => s.text.includes("done"));
			assert.equal(paperPillSpan?.bg, paper.colors.ok);
		} finally {
			activateTuiTheme("crimson");
		}
	});

	it("F-19.1b & F-24.1/F-24.2: live App updates rendered theme colors via rowCache, strips CRLF queued newlines, and survives narrow columns < 11", async () => {
		const prevChalkLevel = chalk.level;
		chalk.level = 3;
		try {
			activateTuiTheme("crimson");
			const entries: EntryRecord[] = [
				makeEntry({ id: 1, kind: "pi.user", model: [{ role: "user", content: "Theme cache check line", timestamp: 1_700_000_000_000 }] }),
			];
			const pending = [{ text: "queued first\r\nqueued second line", source: "user", member: null }];
			const { stdout, stdin, chunks } = makeMockStreams(100, 28);
			const rt = makeStubRuntime(entries, pending);
			const bus = createStatusBus();
			const instance = render(createElement(App, { rt, banners: [], bus }), { exitOnCtrlC: false, stdout, stdin, patchConsole: false, interactive: true });
			try {
				const crimsonAccent = hexToAnsiRgb(getTheme("crimson").colors.accent);
				const initialAnsi = await waitForChunks(chunks, (s) => s.includes(crimsonAccent));
				assert.ok(initialAnsi.includes(crimsonAccent), `Initial App render should use Crimson Obsidian accent (${crimsonAccent})`);
				assert.ok(!initialAnsi.includes("queued second line"), "Queued preview must not inject CR/LF second line");
				// Switch live theme to Emerald -> App rowCache must miss/re-render with Emerald accent, NOT stale Crimson hex
				chunks.length = 0;
				activateTuiTheme("emerald");
				const emeraldAccent = hexToAnsiRgb(getTheme("emerald").colors.accent);
				const emeraldAnsi = await waitForChunks(chunks, (s) => s.includes(emeraldAccent));
				assert.ok(emeraldAnsi.includes(emeraldAccent), `App must re-render with Emerald accent (${emeraldAccent}) after activateTuiTheme("emerald")`);
				assert.ok(!emeraldAnsi.includes(crimsonAccent), "App must not emit stale Crimson hex after theme switch");

				// Switch live theme to Paper -> App rowCache must miss/re-render with Paper accent
				chunks.length = 0;
				activateTuiTheme("paper");
				const paperAccent = hexToAnsiRgb(getTheme("paper").colors.accent);
				const paperAnsi = await waitForChunks(chunks, (s) => s.includes(paperAccent));
				assert.ok(paperAnsi.includes(paperAccent), `App must re-render with Paper accent (${paperAccent}) after activateTuiTheme("paper")`);

				// Shrink columns below 11 -> App must clamp frameWidth <= columns - 1 without overflowing
				stdout.columns = 6;
				stdout.rows = 12;
				stdout.emit("resize");
				chunks.length = 0;
				const narrowRaw = await waitForChunks(chunks, (s) => s.replace(/\u001B\[[0-9;?]*[A-Za-z]/gu, "").trim().length > 0);
				const narrowOut = narrowRaw.replace(/\u001B\[[0-9;?]*[A-Za-z]/gu, "");
				for (const row of narrowOut.split(/\r?\n/u)) {
					if (row.trim().length === 0) continue;
					assert.ok([...row].length <= 6, `Narrow frame row overflowed columns=6: ${JSON.stringify(row)}`);
				}
			} finally {
				instance.unmount();
				stdin.end();
				stdout.end();
				await instance.waitUntilExit().catch(() => {});
			}
		} finally {
			chalk.level = prevChalkLevel;
			activateTuiTheme("crimson");
		}
	});

	it("F-24.2: search toggleFilter recomputes scroll offset after filtered/unfiltered layout updates", async () => {
		const entries: EntryRecord[] = Array.from({ length: 25 }, (_, i) =>
			makeEntry({
				id: i + 1,
				kind: "pi.user",
				// recentEntries returns newest first; linesOf reverses it so higher index appears near the very top.
				model: [{ role: "user", content: i === 22 ? "needle target entry" : `filler entry ${i}`, timestamp: 1_700_000_000_000 + i * 1000 }],
			}),
		);
		const { stdout, stdin, chunks } = makeMockStreams(90, 18);
		const rt = makeStubRuntime(entries);
		const bus = createStatusBus();
		const instance = render(createElement(App, { rt, banners: [], bus }), { exitOnCtrlC: false, stdout, stdin, patchConsole: false, interactive: true });
		try {
			await waitForChunks(chunks, (s) => s.includes("filler entry 0"));
			// Open search with Ctrl+F, type "needle", then press Tab to toggle from filter=only (1 row) to all (18 rows).
			chunks.length = 0;
			stdin.write("\x06");
			await waitForChunks(chunks, (s) => s.includes("Search:"));
			chunks.length = 0;
			stdin.write("needle");
			await waitForChunks(chunks, (s) => s.includes("needle target entry"));
			chunks.length = 0;
			stdin.write("\t");
			const afterToggleRaw = await waitForChunks(chunks, (s) => s.replace(/\u001B\[[0-9;?]*[A-Za-z]/gu, "").includes("needle target entry"));
			const afterToggle = afterToggleRaw.replace(/\u001B\[[0-9;?]*[A-Za-z]/gu, "");
			assert.ok(afterToggle.includes("needle target entry"), "Toggling Tab from filtered -> all must scroll target match into viewport (not use stale pre-toggle 1-match totalRows)");
		} finally {
			instance.unmount();
			stdin.end();
			stdout.end();
			await instance.waitUntilExit().catch(() => {});
		}
	});

	it("live App opens and closes all bare interactive overlays without React hook-order crash", async () => {
		const home = realpathSync.native(mkdtempSync(join(tmpdir(), "piro-app-overlays-")));
		const stripAnsi = (s: string): string => s.replace(/\u001B\[[0-9;?]*[A-Za-z]/gu, "");
		try {
			const entries: EntryRecord[] = [
				makeEntry({ id: 1, kind: "pi.user", model: [{ role: "user", content: "Overlay hook check", timestamp: 1_700_000_000_000 }] }),
			];
			const { stdout, stdin, chunks } = makeMockStreams(100, 28);
			const rt = makeStubRuntime(entries, [], home);
			const bus = createStatusBus();
			const instance = render(createElement(App, { rt, banners: [], bus }), { exitOnCtrlC: false, stdout, stdin, patchConsole: false, interactive: true });
			try {
				await waitForChunks(chunks, (s) => stripAnsi(s).includes("Overlay hook check"));
				const cases: Array<[string, string]> = [
					["/bg", "Choose wallpaper image"],
					["/theme", "TUI color theme"],
					["/thinking", "Thinking effort"],
					["/model", "Main model"],
					["/login", "Sign in to"],
					["/settings", "Settings (type to filter)"],
					["/setup", "Continue with setup?"],
				];
				for (const [cmd, expectedTitle] of cases) {
					chunks.length = 0;
					stdin.write(cmd);
					await waitForChunks(chunks, (s) => stripAnsi(s).includes(cmd));
					chunks.length = 0;
					stdin.write("\r");
					const overlayOut = await waitForChunks(chunks, (s) => stripAnsi(s).includes(expectedTitle), 2_000);
					assert.ok(
						stripAnsi(overlayOut).includes(expectedTitle),
						`Opening bare ${cmd} must render overlay (${expectedTitle}) without React hook-order crash`,
					);
					chunks.length = 0;
					stdin.write("\x1b");
					const afterEscape = await waitForChunks(chunks, (s) => stripAnsi(s).includes("Overlay hook check"), 2_000);
					assert.ok(
						stripAnsi(afterEscape).includes("Overlay hook check"),
						`Closing bare ${cmd} overlay must restore chat view cleanly`,
					);
				}

				// Verify every non-network bare command returns a defined reply cleanly without throwing.
				const localCommands = COMMANDS.filter((c) => c.name !== "doctor" && c.name !== "update");
				for (const c of localCommands) {
					const out = runCommand(rt, `/${c.name}`);
					assert.notEqual(out, undefined, `Bare /${c.name} should never fall through as chat text`);
					if (typeof out !== "string") await out;
				}
			} finally {
				instance.unmount();
				stdin.end();
				stdout.end();
				await instance.waitUntilExit().catch(() => {});
			}
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("paints custom TUI surface inside Piroboros boxes without emitting host-terminal OSC 10/11", async () => {
		const prevChalkLevel = chalk.level;
		chalk.level = 3;
		try {
			setActiveTuiSurface({ mode: "terminal" });
			const entries: EntryRecord[] = [
				makeEntry({ id: 1, kind: "pi.user", model: [{ role: "user", content: "Surface isolation check", timestamp: 1_700_000_000_000 }] }),
			];
			const { stdout, stdin, chunks } = makeMockStreams(90, 24);
			const rt = makeStubRuntime(entries);
			const bus = createStatusBus();
			const instance = render(createElement(App, { rt, banners: [], bus }), { exitOnCtrlC: false, stdout, stdin, patchConsole: false, interactive: true });
			try {
				await waitForChunks(chunks, (s) => s.includes("Surface isolation check"));
				chunks.length = 0;
				setActiveTuiSurface({ mode: "color", bg: "#0B1220", fg: "#F4F4F5" });
				const bgAnsi = "\u001B[48;2;11;18;32m";
				const rendered = await waitForChunks(chunks, (s) => s.includes(bgAnsi));
				assert.ok(rendered.includes(bgAnsi), "App must paint custom TUI background inside its own Ink Box");
				assert.equal(rendered.includes("\u001B]10;"), false, "Must never emit host-terminal OSC 10");
				assert.equal(rendered.includes("\u001B]11;"), false, "Must never emit host-terminal OSC 11");
			} finally {
				instance.unmount();
				stdin.end();
				stdout.end();
				await instance.waitUntilExit().catch(() => {});
			}
		} finally {
			setActiveTuiSurface({ mode: "terminal" });
			chalk.level = prevChalkLevel;
		}
	});
});

describe("Truthful cache % formatting and cumulative session usage tracking", () => {
	it("never renders 100% when uncached input > 0 or cacheRead < prompt", () => {
		assert.equal(formatCachePct(997, 1_000, 3), "99.7%");
		assert.equal(formatCachePct(999_999, 1_000_000, 1), "99.9%");
		assert.equal(formatCachePct(100, 100, 1), "99.9%");
		assert.equal(formatCachePct(0, 1_000, 1_000), "0%");
		assert.equal(formatCachePct(1_000, 1_000, 0), "100%");
		assert.equal(formatCacheDisplay({ input: 3, cacheRead: 997, cacheWrite: 0 }), "99.7%");
		assert.equal(
			formatCacheDisplay(
				{ input: 3, cacheRead: 997, cacheWrite: 0 },
				{ turns: 11, input: 10_000, output: 1_500, cacheRead: 90_000, cacheWrite: 5_000 },
			),
			"99.7% (ses 85.7%)",
		);
	});

	it("renders last-turn % beside cumulative session % in statsOf and rightPanelLines", () => {
		const session = { turns: 11, input: 10_000, output: 1_500, cacheRead: 90_000, cacheWrite: 5_000 };
		const spans = statsOf(
			{ provider: "anthropic", model: "claude-sonnet-4-5", input: 3, output: 20, cacheRead: 997, cacheWrite: 0 },
			200_000,
			session,
		);
		assert.ok(spans !== undefined);
		const stripText = spans.map((s) => s.text).join("");
		assert.ok(stripText.includes("CACHE 99.7% (ses 85.7%)"), `Unexpected stat strip text: ${stripText}`);
		assert.equal(stripText.includes("100%"), false);

		const right = rightPanelLines(
			{
				session: {
					main: "anthropic/claude-sonnet-4-5",
					thinking: "medium",
					viewBytes: 0,
					compactor: "configured",
					memory: undefined,
					web: { enabled: false, provider: undefined, keyMissing: false },
					outcome: undefined,
				},
				usage: { input: 3, output: 20, cacheRead: 997, cacheWrite: 0, contextWindow: 200_000, session },
				describe: {},
				formatTime: utcClock,
			},
			40,
			40,
		);
		const cacheRow = right.lines.find((l) => l.text.startsWith("Cache"));
		assert.ok(cacheRow !== undefined, "Expected Cache row in right panel");
		assert.ok(cacheRow.text.includes("99.7% (ses 85.7%)"), `Unexpected Cache row: ${cacheRow.text}`);
	});

	it("createSessionUsageTracker retains early mid-run cache busts after older entries scroll past window", () => {
		const tracker = createSessionUsageTracker();
		const earlyBust = makeEntry({
			id: 1,
			kind: "pi.assistant",
			model: [{ role: "assistant", content: [], usage: { input: 50_000, output: 500, cacheRead: 0, cacheWrite: 50_000 } }],
		});
		const warm2 = makeEntry({
			id: 2,
			kind: "pi.assistant",
			model: [{ role: "assistant", content: [], usage: { input: 100, output: 100, cacheRead: 99_900, cacheWrite: 0 } }],
		});
		// Recent entries newest-first (as recentEntries() returns)
		const first = tracker.update([warm2, earlyBust]);
		assert.deepEqual(first, { turns: 2, input: 50_100, output: 600, cacheRead: 99_900, cacheWrite: 50_000 });
		assert.deepEqual(sessionUsageOf([warm2, earlyBust]), first);

		// Scroll earlyBust out of the window while warm3 arrives, and pass warm2 again (must not double-count id=2)
		const warm3 = makeEntry({
			id: 3,
			kind: "pi.assistant",
			model: [{ role: "assistant", content: [], usage: { input: 100, output: 100, cacheRead: 99_900, cacheWrite: 0 } }],
		});
		const second = tracker.update([warm3, warm2]);
		assert.deepEqual(second, { turns: 3, input: 50_200, output: 700, cacheRead: 199_800, cacheWrite: 50_000 });
	});
});


