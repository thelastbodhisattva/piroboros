import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import stringWidth from "string-width";
import { AgentDoc, ctx, recentEntries, ROOT } from "../durable.ts";
import { registerCache } from "../cache-telemetry.ts";
import type { Runtime } from "../runtime.ts";
import type { MemoryStatus } from "../memory/host.ts";
import type { TurnStatus } from "../chat/turn.ts";
import { entryTimestamp } from "../chat/log.ts";
import { statusText } from "../chat/status.ts";
import { isStuckStop, STUCK_STOP_CODE } from "../chat/stuck.ts";
import { COMMANDS, unknownCommand } from "./commands.ts";
import { skillsReport } from "../skills.ts";
import { runSettings, SECURITY_CONFIRM } from "./settings.ts";
import {
	activateTuiTheme, applyWindowsTerminalBackground, BACKGROUND_FITS, clearWindowsTerminalBackground,
	deleteBackgroundImage, findWindowsTerminalSettingsPath, getTheme, isValidThemeId, isValidTuiBg,
	loadAppearance, loadBackgroundImageFromPath, normalizeTuiBg, openNativeImagePicker,
	resolveConfinedBackgroundPath, resolveTuiSurface, saveAppearance, scanLocalBackgroundImages,
	THEME_IDS, TUI_BG_PRESETS, type AppearanceConfig, type BackgroundFit,
} from "./appearance.ts";
import { messageFrameRows } from "./highlight.ts";
import { pill, type PillState } from "./pane-model.ts";
import { applyTuiSurface, applyTuiWallpaper, THEME } from "./theme.ts";
import { clip, spanLine, spanRow, spansOf, wrap, type FrameLine, type Span } from "./viewport.ts";
import { pickModel, runLogin, runSetup, SetupCancelled, type SetupIO, type ThinkingLevel } from "../setup.ts";
import { formatDoctorReport, runDoctor } from "../doctor.ts";
import { runUpdate } from "../update.ts";
import { redactSensitive } from "../redact.ts";
import { checkPath } from "../guard.ts";
import { apply, loadRun, plan, preview } from "../undo.ts";
import { CONCLAVE_MEMBERS, securityChanges, THINKING_LEVELS } from "../config.ts";
import { searchKey, VERSION, type SearchProvider } from "../web.ts";
import { parseThinkingMode } from "./thinking/parse.ts";
import { thinkingBlocksOf } from "./thinking/state.ts";
import type { ThinkingSourceBlock } from "./thinking/types.ts";
import { formatCacheDisplay, formatCachePct, type SessionUsage } from "./usage-format.ts";

export { formatCacheDisplay, formatCachePct, type SessionUsage };

// Pure session, chat-line, status, command, and framed-row helpers (zero Ink/React imports).

export interface LastResponse {
	provider: string;
	model: string;
	responseModel?: string;
	cacheRead: number;
	cacheWrite: number;
	/** Usage of the reply, for the stat strip; 0 when it is absent. */
	input?: number;
	output?: number;
}

/** Provider bodies are often JSON. Show the message inside, and keep the text short. */
export function friendlyError(raw: string, max = 240): string {
	let text = raw.trim();
	const start = text.indexOf("{");
	if (start >= 0) {
		try {
			const parsed = JSON.parse(text.slice(start)) as { message?: unknown; error?: { message?: unknown } | string };
			const inner = typeof parsed.message === "string" ? parsed.message : typeof parsed.error === "string" ? parsed.error : typeof parsed.error?.message === "string" ? parsed.error.message : undefined;
			if (inner !== undefined) text = `${text.slice(0, start).trim()} ${inner}`.trim();
		} catch {
			const json = text.slice(start);
			const cut = (json.match(/\{/gu)?.length ?? 0) > (json.match(/\}/gu)?.length ?? 0) ? /"message"\s*:\s*"((?:[^"\\]|\\.)*)/u.exec(json)?.[1] : undefined;
			if (cut !== undefined) {
				let inner = cut;
				try { inner = JSON.parse(`"${cut}"`) as string; } catch { /* clipped inside escape */ }
				text = `${text.slice(0, start).trim()} ${inner}`.trim();
			}
		}
	}
	text = text.replace(/\s+/gu, " ");
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export const ERROR_HINT = "use /model to switch models, or /login to sign in";

/** The next step for a failed turn, from what the provider said. */
export function errorHint(message: string): string {
	if (/\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN)\b|fetch failed/iu.test(message)) return "Could not reach the provider. Check the network, or use /model to pick another.";
	if (/\b(401|403)\b/u.test(message)) return "Use /login to sign in again.";
	if (/\b429\b|rate limit/iu.test(message)) return "Wait a moment, then send again.";
	if (/\b404\b|unavailable/iu.test(message)) return "Use /model to pick another model.";
	return ERROR_HINT;
}

export interface StatusInput {
	main?: string;
	last?: LastResponse;
	compactor: "not configured" | "disabled" | "configured";
	thinking: string;
	failed?: string;
	busy?: boolean;
	memory?: Pick<MemoryStatus, "pendingSync" | "quarantined" | "proposed">;
}

/** The parts of the status line, before they are joined. */
export function statusParts(input: StatusInput, opts: { cache?: boolean; compactor?: boolean; thinking?: boolean } = {}): string[] {
	const parts: string[] = [];
	if (input.busy === true) parts.push("working (Esc stops)");
	else if (input.failed !== undefined) parts.push(`ERROR ${friendlyError(input.failed, 60)}`);
	if (input.last !== undefined) {
		const used = `${input.last.provider}/${input.last.model}`;
		parts.push(input.last.responseModel !== undefined && input.last.responseModel !== input.last.model ? `${used} → ${input.last.responseModel}` : used);
		if (opts.cache !== false) parts.push(`cache read ${input.last.cacheRead} write ${input.last.cacheWrite}`);
	} else parts.push(input.main ?? "no model set");
	if (opts.compactor !== false) parts.push(`compactor: ${input.compactor}`);
	if (opts.thinking !== false) parts.push(`thinking: ${input.thinking}`);
	if (input.memory?.pendingSync) parts.push("vault: sync pending");
	if ((input.memory?.quarantined ?? 0) > 0) parts.push(`memory quarantined: ${input.memory!.quarantined}`);
	if ((input.memory?.proposed ?? 0) > 0) parts.push(`memory proposed: ${input.memory!.proposed}`);
	return parts;
}

const STATUS_STAGES = [[true, true, true], [false, true, true], [false, false, true], [false, false, false]] as const;

export function formatStatus(input: StatusInput, width?: number, opts: { cache?: boolean } = {}): string {
	const build = (cache: boolean, compactor: boolean, thinking: boolean): string => statusParts(input, { cache: cache && opts.cache !== false, compactor, thinking }).join("  |  ");
	if (width === undefined) return build(true, true, true);
	for (const [cache, compactor, thinking] of STATUS_STAGES) {
		if (cache && opts.cache === false) continue;
		const text = build(cache, compactor, thinking);
		if (stringWidth(text) <= width) return text;
	}
	return clip(build(false, false, false), width);
}

export function statusSpans(input: StatusInput, width: number, cache: boolean): Span[] {
	const spans = (parts: string[]): Span[] => parts.flatMap((part, i) => [...(i === 0 ? [] : [{ text: " │ ", color: THEME.accent }]), { text: part, color: THEME.muted }]);
	for (const [withCache, compactor, thinking] of STATUS_STAGES) {
		if (withCache && !cache) continue;
		const row = spans(statusParts(input, { cache: withCache, compactor, thinking }));
		if (stringWidth(row.map((span) => span.text).join("")) <= width) return row;
	}
	return spanRow(spans(statusParts(input, { cache: false, compactor: false, thinking: false })), width);
}

const COUNT = (n: number): string => (n < 1000 ? String(n) : `${(Math.round(n / 100) / 10).toFixed(1)}k`);

export function statsOf(last: LastResponse | undefined, contextWindow?: number, session?: SessionUsage): Span[] | undefined {
	if (last === undefined) return undefined;
	const input = last.input ?? 0;
	const output = last.output ?? 0;
	const prompt = input + last.cacheRead + last.cacheWrite;
	const stats: Array<[string, string]> = [["IN", COUNT(input)], ["OUT", COUNT(output)]];
	const cacheDisplay = formatCacheDisplay(last, session);
	if (cacheDisplay !== undefined) stats.push(["CACHE", cacheDisplay]);
	if (contextWindow !== undefined && contextWindow > 0) stats.push(["CTX", `${Math.round(((prompt + output) / contextWindow) * 100)}%`]);
	return stats.flatMap(([label, value], i) => [...(i === 0 ? [] : [{ text: " │ ", color: THEME.accent }]), { text: `${label} `, color: THEME.muted }, { text: value }]);
}

export function headerWords(running: boolean, status: TurnStatus): { color: string; words: string } {
	if (running) return { color: THEME.accent, words: "working (Esc stops)" };
	switch (status.kind) {
		case "unconfigured": return { color: THEME.error, words: "no model set" };
		case "login_required": return { color: THEME.error, words: "login required" };
		case "turn_failed": return { color: THEME.error, words: `ERROR ${friendlyError(status.message, 40)}` };
		case "error": return { color: THEME.error, words: "error" };
		case "stopped": return { color: THEME.error, words: "stopped" };
		default: return { color: THEME.ok, words: "ready" };
	}
}

const HEADER_STAGES = [[true, true, true], [false, true, true], [false, false, true], [false, false, false]] as const;

export function headerRow(running: boolean, status: TurnStatus, conclave: { done: number; total: number } | undefined, width: number): FrameLine {
	const { color, words } = headerWords(running, status);
	const size = (spans: Span[]): number => stringWidth(spans.map((span) => span.text).join(""));
	const build = (version: boolean, members: boolean, count: boolean): { left: Span[]; right: Span[] } => ({
		left: [{ text: "◆ ", color: THEME.accent }, { text: "piroboros", color: THEME.accentText, bold: true }, ...(version ? [{ text: `  v${VERSION}`, color: THEME.muted }] : [])],
		right: [{ text: "● ", color }, { text: words }, ...(members ? [{ text: " │ ", color: THEME.accent }, { text: `${CONCLAVE_MEMBERS.length} members`, color: THEME.muted }] : []), ...(count && conclave !== undefined ? [{ text: `  conclave ${conclave.done}/${conclave.total}`, color: THEME.muted }] : [])],
	});
	const stage = HEADER_STAGES.find(([version, members, count]) => { const { left, right } = build(version, members, count); return size(left) + 2 + size(right) <= width; }) ?? HEADER_STAGES.at(-1)!;
	const { left, right } = build(stage[0], stage[1], stage[2]);
	return spanLine([...left, { text: " ".repeat(Math.max(2, width - size(left) - size(right))) }, ...right], width);
}

let ruleLineThemeBorder = "";
const ruleLineCache = new Map<number, FrameLine>();
export const ruleLine = (width: number): FrameLine => {
	const w = Math.max(0, width);
	const border = THEME.border;
	if (border !== ruleLineThemeBorder) {
		ruleLineCache.clear();
		ruleLineThemeBorder = border;
	}
	const hit = ruleLineCache.get(w);
	if (hit !== undefined) return hit;
	const text = "─".repeat(w);
	const line: FrameLine = { text, spans: w === 0 ? [] : [{ text, color: border }] };
	if (ruleLineCache.size >= 64) ruleLineCache.clear();
	ruleLineCache.set(w, line);
	return line;
};

export const clock = (ms: number): string => { const at = new Date(ms); return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`; };

export function inputRowIndex(parts: readonly number[], framed: boolean): number {
	return parts.reduce((sum, rows) => sum + rows, 0) + (framed ? 1 : 0);
}

export interface Line {
	key: string;
	role: "user" | "assistant" | "tool" | "system" | "error" | "hint" | "report";
	text: string;
	timestamp?: number;
	thinking?: ThinkingSourceBlock[];
	member?: string;
	failed?: boolean;
	bounded?: boolean;
	body?: string;
	calls?: Array<{ name: string; arg?: string }>;
	toolName?: string;
	detail?: string;
}

type Entry = Awaited<ReturnType<typeof recentEntries>>[number];
type Block = { type?: string; text?: string; name?: string; arguments?: unknown };

const linesOfMemo = new WeakMap<readonly Entry[], { len: number; firstId: unknown; lastId: unknown; lines: Line[] }>();
const entryLinesMemo = new WeakMap<Entry, { id: unknown; model: unknown; at: unknown; lines: Line[] }>();

const linesOfMetrics = registerCache({
	name: "tui.linesOfMemo",
	file: "src/tui/session-core.ts",
	policy: "WeakMap (GC-bounded)",
	maxCap: "weak",
});
const entryLinesMetrics = registerCache({
	name: "tui.entryLinesMemo",
	file: "src/tui/session-core.ts",
	policy: "WeakMap (GC-bounded)",
	maxCap: "weak",
});

// Lazily reuse tool call formatting from pane-model without React/Ink.
import { toolCallParts, toolCallText } from "./pane-model.ts";

export function linesOf(entries: readonly Entry[]): Line[] {
	const len = entries.length;
	const firstId = len > 0 ? entries[0]!.id : undefined;
	const lastId = len > 0 ? entries[len - 1]!.id : undefined;
	const cached = linesOfMemo.get(entries);
	if (cached !== undefined && cached.len === len && cached.firstId === firstId && cached.lastId === lastId) {
		linesOfMetrics.hit();
		return cached.lines;
	}
	linesOfMetrics.miss();
	const out: Line[] = [];
	let marker: Array<{ source?: unknown; member?: unknown } | null> | undefined;
	let markerAt: number | undefined;
	for (let idx = len - 1; idx >= 0; idx--) {
		const entry = entries[idx]!;
		if (entry.kind === "piroboros.turn") {
			const items = (entry.data as { items?: unknown } | undefined)?.items;
			marker = Array.isArray(items) ? (items as typeof marker) : [];
			markerAt = entryTimestamp(entry);
			continue;
		}
		const message = (entry.model as Array<{ role?: string; content?: unknown; toolName?: string; isError?: boolean }> | undefined)?.[0];
		if (message === undefined) continue;
		const canUseEntryMemo = !(message.role === "user" && marker !== undefined);
		const entryAt = (entry as { at?: unknown }).at;
		if (canUseEntryMemo) {
			const cachedEntry = entryLinesMemo.get(entry);
			if (cachedEntry !== undefined && cachedEntry.id === entry.id && cachedEntry.model === entry.model && Object.is(cachedEntry.at, entryAt)) {
				entryLinesMetrics.hit();
				for (let k = 0; k < cachedEntry.lines.length; k++) out.push(cachedEntry.lines[k]!);
				continue;
			}
			entryLinesMetrics.miss();
		}
		const produced: Line[] = [];
		const stamp = entryTimestamp(entry);
		const failed = message as { role?: string; stopReason?: string; errorMessage?: string; provider?: string; model?: string };
		if (failed.role === "assistant" && failed.stopReason === "error") {
			produced.push({ key: `${entry.id}e`, role: "error", text: `error: ${failed.provider ?? "?"}/${failed.model ?? "?"}: ${friendlyError(failed.errorMessage ?? "the provider returned an error")}` });
			produced.push({ key: `${entry.id}h`, role: "hint", text: errorHint(failed.errorMessage ?? "") });
		} else if (isStuckStop(entry)) {
			produced.push({ key: `${entry.id}s`, role: "error", text: `stopped (${STUCK_STOP_CODE}): the same call kept failing, so the turn was ended` });
		} else {
			const content = message.content;
			const blocks: Block[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content as Block[]).filter((block) => block !== null && typeof block === "object") : [];
			const textOnly = blocks.map((block) => (block.type === "text" ? block.text ?? "" : "")).join("");
			if (message.role === "user") {
				const items = marker;
				const userTime = stamp ?? markerAt;
				const timestamp = typeof userTime === "number" && Number.isFinite(userTime) ? userTime : undefined;
				marker = undefined;
				markerAt = undefined;
				let user: string[] = [];
				let firstUser = true;
				const flush = (at: number): void => {
					if (user.length > 0) produced.push({ key: firstUser ? String(entry.id) : `${entry.id}u${at}`, role: "user", text: user.join("\n"), ...(timestamp === undefined ? {} : { timestamp }) });
					if (user.length > 0) firstUser = false;
					user = [];
				};
				blocks.forEach((block, k) => {
					const text = block.type === "text" ? block.text ?? "" : "";
					if (text === "") return;
					const item = items?.[k];
					if (item?.source !== "conclave") { user.push(text); return; }
					flush(k);
					const named = /^\[([^\]\n]*)\] report\n?/u.exec(text);
					const member = typeof item.member === "string" ? item.member : named?.[1] ?? "member";
					const body = named === null ? text : text.slice(named[0].length);
					const [first = "", ...rest] = body.split("\n");
					produced.push({ key: `${entry.id}:${k}`, role: "report", member, failed: first.startsWith("FAILED"), text: (first.startsWith("FAILED") ? [friendlyError(first), ...rest] : [first, ...rest]).join("\n") });
				});
				flush(blocks.length);
			} else if (message.role === "toolResult") {
				if (textOnly.length > 0) {
					if (message.isError === true) {
						const detail = textOnly.replace(/<\/?harness>/gu, "").trim().replace(/^\[error\] ?/u, "");
						produced.push({ key: String(entry.id), role: "error", bounded: true, text: `tool error (${message.toolName ?? "tool"}): ${detail}`, toolName: message.toolName ?? "tool", detail });
					} else produced.push({ key: String(entry.id), role: "tool", bounded: true, text: textOnly });
				}
			} else {
				const callBlocks = blocks.filter((block) => block.type === "toolCall");
				const calls = callBlocks.map((block) => toolCallText(block));
				const text = message.role === "assistant" ? [textOnly, ...calls].filter((part) => part !== "").join("\n") : textOnly;
				if (text.length > 0) {
					const thinking = message.role === "assistant" ? thinkingBlocksOf(message) : undefined;
					const timestamp = message.role === "assistant" && typeof stamp === "number" && Number.isFinite(stamp) ? stamp : undefined;
					produced.push({ key: String(entry.id), role: message.role === "assistant" ? "assistant" : "system", text, ...(timestamp === undefined ? {} : { timestamp }), ...(message.role === "assistant" ? { body: textOnly, calls: callBlocks.map((block) => toolCallParts(block)) } : {}), ...(thinking === undefined || (textOnly === "" && thinking.length === 0) ? {} : { thinking }) });
				}
			}
		}
		if (canUseEntryMemo) {
			entryLinesMemo.set(entry, { id: entry.id, model: entry.model, at: entryAt, lines: produced });
		}
		for (let k = 0; k < produced.length; k++) out.push(produced[k]!);
	}
	linesOfMemo.set(entries, { len, firstId, lastId, lines: out });
	return out;
}

export function lastResponseOf(entries: readonly Entry[]): LastResponse | undefined {
	for (const entry of entries) {
		const message = (entry.model as Array<Record<string, unknown>> | undefined)?.[0];
		if (message?.role !== "assistant" || message.stopReason === "error") continue;
		const usage = (message.usage ?? {}) as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
		return {
			provider: String(message.provider ?? ""),
			model: String(message.model ?? ""),
			...(typeof message.responseModel === "string" ? { responseModel: message.responseModel } : {}),
			cacheRead: usage.cacheRead ?? 0,
			cacheWrite: usage.cacheWrite ?? 0,
			input: usage.input ?? 0,
			output: usage.output ?? 0,
		};
	}
	return undefined;
}

function usageFieldsOf(entry: Entry): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
	const message = (entry.model as Array<Record<string, unknown>> | undefined)?.[0];
	if (message?.role !== "assistant" || message.stopReason === "error") return undefined;
	const usage = (message.usage ?? undefined) as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined;
	if (usage === undefined) return undefined;
	const input = typeof usage.input === "number" && Number.isFinite(usage.input) && usage.input >= 0 ? usage.input : 0;
	const output = typeof usage.output === "number" && Number.isFinite(usage.output) && usage.output >= 0 ? usage.output : 0;
	const cacheRead = typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead) && usage.cacheRead >= 0 ? usage.cacheRead : 0;
	const cacheWrite = typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite) && usage.cacheWrite >= 0 ? usage.cacheWrite : 0;
	if (input + output + cacheRead + cacheWrite <= 0) return undefined;
	return { input, output, cacheRead, cacheWrite };
}

/** Aggregate cumulative prompt/cache usage across a list of entries. */
export function sessionUsageOf(entries: readonly Entry[]): SessionUsage | undefined {
	let turns = 0;
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	for (const entry of entries) {
		const u = usageFieldsOf(entry);
		if (u === undefined) continue;
		turns += 1;
		input += u.input;
		output += u.output;
		cacheRead += u.cacheRead;
		cacheWrite += u.cacheWrite;
	}
	return turns === 0 ? undefined : { turns, input, output, cacheRead, cacheWrite };
}

/**
 * Incremental cumulative session-usage accumulator keyed by `entry.id` (falling back to entry ref)
 * so early mid-run cache busts remain in session % even after older turns scroll past history windows.
 */
export function createSessionUsageTracker(): { update(entries: readonly Entry[]): SessionUsage | undefined } {
	const seenKeys = new Set<unknown>();
	let turns = 0;
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let lastEntries: readonly Entry[] | undefined;
	let lastSnapshot: SessionUsage | undefined;

	return {
		update(entries: readonly Entry[]): SessionUsage | undefined {
			if (entries === lastEntries) return lastSnapshot;
			let changed = false;
			for (let i = entries.length - 1; i >= 0; i -= 1) {
				const entry = entries[i]!;
				const key = entry.id ?? entry;
				if (seenKeys.has(key)) continue;
				const u = usageFieldsOf(entry);
				if (u === undefined) continue;
				seenKeys.add(key);
				turns += 1;
				input += u.input;
				output += u.output;
				cacheRead += u.cacheRead;
				cacheWrite += u.cacheWrite;
				changed = true;
			}
			lastEntries = entries;
			if (changed || lastSnapshot === undefined) {
				lastSnapshot = turns === 0 ? undefined : { turns, input, output, cacheRead, cacheWrite };
			}
			return lastSnapshot;
		},
	};
}

export const IDLE_KEYS = "Enter sends, / commands, ↑/↓ history, Ctrl+F search, PgUp scrolls, Ctrl+T thinking, Ctrl+C exits";
export const RUNNING_KEYS = "Esc or Ctrl+C stops the turn, PgUp scrolls";
export const ASSISTANT_LABEL = "◆ piroboros";
export const INDENT = "  ";
export const moreText = (n: number): string => `(${n} more ${n === 1 ? "line" : "lines"})`;
export const indented = (line: FrameLine): FrameLine => ({ text: INDENT + line.text, spans: [{ text: INDENT }, ...spansOf(line)] });

export function capRows(source: string, width: number): { rows: string[]; more: number } {
	const sourceLines = source.replace(/\s+$/u, "").split("\n");
	const rows: string[] = [];
	let whole = 0;
	for (const text of sourceLines) {
		const limit = 6 * width;
		const wrapped = wrap(text.length <= limit ? text : [...text].slice(0, limit).join(""), width);
		if (rows.length + wrapped.length > 3) { rows.push(...wrapped.slice(0, 3 - rows.length)); break; }
		rows.push(...wrapped);
		whole += 1;
	}
	return { rows, more: whole < sourceLines.length ? sourceLines.length - whole : 0 };
}

export function groupOf(line: Line): string | undefined {
	if (line.role === "user") return "user";
	if (line.role === "assistant" || line.role === "tool" || (line.role === "error" && line.bounded === true)) return "assistant";
	return line.role === "report" ? `report:${line.key}` : undefined;
}

const labelPlanMemo = new WeakMap<readonly Line[], { len: number; plan: { marks: Array<{ label: boolean; blank: boolean }>; group: string | undefined } }>();
const labelPlanMetrics = registerCache({
	name: "tui.labelPlanMemo",
	file: "src/tui/session-core.ts",
	policy: "WeakMap + prefix-reuse",
	maxCap: "weak",
});
let lastLabelPlan: { lines: readonly Line[]; plan: { marks: Array<{ label: boolean; blank: boolean }>; group: string | undefined } } | undefined;

export function labelPlan(lines: readonly Line[]): { marks: Array<{ label: boolean; blank: boolean }>; group: string | undefined } {
	const cached = labelPlanMemo.get(lines);
	if (cached !== undefined && cached.len === lines.length) {
		labelPlanMetrics.hit();
		return cached.plan;
	}
	if (lastLabelPlan !== undefined && lines.length >= lastLabelPlan.lines.length && lastLabelPlan.lines.length > 0) {
		const prevLines = lastLabelPlan.lines;
		const prevLen = prevLines.length;
		let prefixEnd = prevLen;
		if (lines[0] === prevLines[0]) {
			if (lines[prevLen - 1] !== prevLines[prevLen - 1]) prefixEnd = prevLen - 1;
			let same = prefixEnd > 0;
			for (let i = 0; i < prefixEnd; i++) {
				if (lines[i] !== prevLines[i]) {
					same = false;
					break;
				}
			}
			if (same) {
				labelPlanMetrics.hit();
				const marks = lastLabelPlan.plan.marks.slice(0, prefixEnd);
				let group: string | undefined;
				if (prefixEnd === prevLen) {
					group = lastLabelPlan.plan.group;
				} else {
					for (let i = prefixEnd - 1; i >= 0; i--) {
						const g = groupOf(lines[i]!);
						if (g !== undefined) {
							group = g;
							break;
						}
					}
				}
				for (let i = prefixEnd; i < lines.length; i++) {
					const line = lines[i]!;
					const next = groupOf(line);
					const label = next !== undefined && next !== group;
					if (next !== undefined) group = next;
					marks.push({ label, blank: label && line.role === "user" });
				}
				const plan = { marks, group };
				labelPlanMemo.set(lines, { len: lines.length, plan });
				lastLabelPlan = { lines, plan };
				return plan;
			}
		}
	}
	labelPlanMetrics.miss();
	let group: string | undefined;
	const marks = lines.map((line) => {
		const next = groupOf(line);
		const label = next !== undefined && next !== group;
		if (next !== undefined) group = next;
		return { label, blank: label && line.role === "user" };
	});
	const plan = { marks, group };
	labelPlanMemo.set(lines, { len: lines.length, plan });
	lastLabelPlan = { lines, plan };
	return plan;
}

interface FramedRowCacheEntry {
	key: string;
	role: Line["role"];
	text: string;
	body: string | undefined;
	timestamp: number | undefined;
	member: string | undefined;
	failed: boolean | undefined;
	bounded: boolean | undefined;
	calls: Line["calls"];
	toolName: string | undefined;
	detail: string | undefined;
	rows: FrameLine[];
}

const FRAMED_ROWS_MAX_VARIANTS = 16;
interface FramedRowVariantBucket {
	themeVersion: number;
	s0: boolean;
	w0: number;
	l0: boolean;
	b0: boolean;
	e0: FramedRowCacheEntry | undefined;
	s1: boolean;
	w1: number;
	l1: boolean;
	b1: boolean;
	e1: FramedRowCacheEntry | undefined;
	entries: Map<string, FramedRowCacheEntry>;
}
const framedRowsMemo = new WeakMap<Line, FramedRowVariantBucket>();
const framedRowsMetrics = registerCache({
	name: "tui.framedRowsMemo",
	file: "src/tui/session-core.ts",
	policy: "WeakMap + per-Line LRU(16)",
	maxCap: FRAMED_ROWS_MAX_VARIANTS,
});
const fnIdentityMemo = new WeakMap<object, number>();
let nextIdentityId = 1;
export const objectId = (obj: object): number => {
	let id = fnIdentityMemo.get(obj);
	if (id === undefined) {
		id = nextIdentityId++;
		fnIdentityMemo.set(obj, id);
	}
	return id;
};

function matchesLineSnapshot(entry: FramedRowCacheEntry, line: Line): boolean {
	return (
		entry.key === line.key &&
		entry.role === line.role &&
		entry.text === line.text &&
		entry.body === line.body &&
		Object.is(entry.timestamp, line.timestamp) &&
		entry.member === line.member &&
		entry.failed === line.failed &&
		entry.bounded === line.bounded &&
		entry.calls === line.calls &&
		entry.toolName === line.toolName &&
		entry.detail === line.detail
	);
}

import { getActiveThemeVersion } from "./theme.ts";

export function framedRows(line: Line, { label, blank, width, thinking = [], badge, formatTime = clock }: { label: boolean; blank: boolean; width: number; thinking?: FrameLine[]; badge?: { state?: PillState; duration?: string }; formatTime?: (ms: number) => string }): FrameLine[] {
	const themeVersion = getActiveThemeVersion();
	const isSimple = badge === undefined && thinking.length === 0 && formatTime === clock;
	let bucket = framedRowsMemo.get(line);
	if (bucket !== undefined) {
		if (bucket.themeVersion !== themeVersion) {
			bucket.entries.clear();
			bucket.e0 = undefined;
			bucket.s0 = false;
			bucket.e1 = undefined;
			bucket.s1 = false;
			bucket.themeVersion = themeVersion;
		} else if (isSimple) {
			if (bucket.s0 && bucket.w0 === width && bucket.l0 === label && bucket.b0 === blank && bucket.e0 !== undefined && matchesLineSnapshot(bucket.e0, line)) {
				framedRowsMetrics.hit();
				return bucket.e0.rows;
			}
			if (bucket.s1 && bucket.w1 === width && bucket.l1 === label && bucket.b1 === blank && bucket.e1 !== undefined && matchesLineSnapshot(bucket.e1, line)) {
				const hitEntry = bucket.e1;
				const hitW = bucket.w1;
				const hitL = bucket.l1;
				const hitB = bucket.b1;
				bucket.s1 = bucket.s0;
				bucket.w1 = bucket.w0;
				bucket.l1 = bucket.l0;
				bucket.b1 = bucket.b0;
				bucket.e1 = bucket.e0;
				bucket.s0 = true;
				bucket.w0 = hitW;
				bucket.l0 = hitL;
				bucket.b0 = hitB;
				bucket.e0 = hitEntry;
				framedRowsMetrics.hit();
				return hitEntry.rows;
			}
		}
	}
	const fmtId = formatTime === clock ? 0 : objectId(formatTime);
	const thinkId = thinking.length === 0 ? 0 : objectId(thinking);
	const dimKey = `${width}|${label ? 1 : 0}|${blank ? 1 : 0}|${badge?.state ?? ""}|${badge?.duration ?? ""}|${fmtId}|${thinkId}`;
	if (bucket !== undefined) {
		const hit = bucket.entries.get(dimKey);
		if (hit !== undefined && matchesLineSnapshot(hit, line)) {
			framedRowsMetrics.hit();
			if (bucket.entries.size > 1) {
				bucket.entries.delete(dimKey);
				bucket.entries.set(dimKey, hit);
			}
			if (isSimple) {
				bucket.s1 = bucket.s0;
				bucket.w1 = bucket.w0;
				bucket.l1 = bucket.l0;
				bucket.b1 = bucket.b0;
				bucket.e1 = bucket.e0;
				bucket.s0 = true;
				bucket.w0 = width;
				bucket.l0 = label;
				bucket.b0 = blank;
				bucket.e0 = hit;
			}
			return hit.rows;
		}
	}

	framedRowsMetrics.miss();
	const rows = computeFramedRows(line, { label, blank, width, thinking, badge, formatTime });
	const entry: FramedRowCacheEntry = {
		key: line.key,
		role: line.role,
		text: line.text,
		body: line.body,
		timestamp: line.timestamp,
		member: line.member,
		failed: line.failed,
		bounded: line.bounded,
		calls: line.calls,
		toolName: line.toolName,
		detail: line.detail,
		rows,
	};
	if (bucket === undefined) {
		bucket = { themeVersion, s0: isSimple, w0: width, l0: label, b0: blank, e0: isSimple ? entry : undefined, s1: false, w1: 0, l1: false, b1: false, e1: undefined, entries: new Map() };
		framedRowsMemo.set(line, bucket);
	} else {
		if (bucket.entries.size >= FRAMED_ROWS_MAX_VARIANTS) {
			const oldest = bucket.entries.keys().next().value;
			if (oldest !== undefined) {
				bucket.entries.delete(oldest);
				framedRowsMetrics.evict();
			}
		}
		if (isSimple) {
			bucket.s1 = bucket.s0;
			bucket.w1 = bucket.w0;
			bucket.l1 = bucket.l0;
			bucket.b1 = bucket.b0;
			bucket.e1 = bucket.e0;
			bucket.s0 = true;
			bucket.w0 = width;
			bucket.l0 = label;
			bucket.b0 = blank;
			bucket.e0 = entry;
		}
	}
	bucket.entries.set(dimKey, entry);
	return rows;
}

function computeFramedRows(line: Line, { label, blank, width, thinking = [], badge, formatTime = clock }: { label: boolean; blank: boolean; width: number; thinking?: FrameLine[]; badge?: { state?: PillState; duration?: string }; formatTime?: (ms: number) => string }): FrameLine[] {
	const rows: FrameLine[] = [];
	if (blank) rows.push(ruleLine(width));
	const timeText = (line.role === "user" || line.role === "assistant") && typeof line.timestamp === "number" && Number.isFinite(line.timestamp) ? formatTime(line.timestamp) : undefined;
	if (label) {
		if (line.role === "user") {
			rows.push(spanLine(timeText === undefined ? [{ text: "● ", color: THEME.accent }, { text: "You", bold: true }] : [{ text: "● ", color: THEME.accent }, { text: "You", bold: true }, { text: `  ${timeText}`, color: THEME.muted }], width));
		} else if (line.role === "report") {
			const report: Span[] = [{ text: `◆ ${line.member ?? "member"} report`, color: THEME.accentText, bold: true }, { text: "  " }, pill(badge?.state ?? (line.failed === true ? "failed" : "done"))];
			if (badge?.duration !== undefined) report.push({ text: `  (${badge.duration})`, color: THEME.muted });
			rows.push(spanLine(report, width));
		} else {
			rows.push(spanLine(timeText === undefined ? [{ text: ASSISTANT_LABEL, color: THEME.accentText, bold: true }] : [{ text: ASSISTANT_LABEL, color: THEME.accentText, bold: true }, { text: `  ${timeText}`, color: THEME.muted }], width));
		}
	} else if (timeText !== undefined) {
		rows.push(spanLine([{ text: INDENT }, { text: timeText, color: THEME.muted }], width));
	}
	const body = Math.max(1, width - 2);
	if (line.role === "error" && line.bounded !== true) {
		const wrapped = wrap(`✗ ${line.text}`, width);
		for (let i = 0; i < wrapped.length; i++) rows.push({ text: wrapped[i]!, color: THEME.error });
		return rows;
	}
	if (line.role === "system") {
		const wrapped = wrap(`system: ${line.text}`, width);
		for (let i = 0; i < wrapped.length; i++) rows.push({ text: wrapped[i]! });
		return rows;
	}
	if (line.role === "hint") {
		const wrapped = wrap(line.text, body);
		for (let i = 0; i < wrapped.length; i++) rows.push({ text: INDENT + wrapped[i]!, color: THEME.muted });
		return rows;
	}
	if (line.role === "tool") {
		const capped = capRows(line.text, body);
		for (let i = 0; i < capped.rows.length; i++) rows.push({ text: INDENT + capped.rows[i]!, color: THEME.muted });
		if (capped.more > 0) rows.push({ text: INDENT + moreText(capped.more), color: THEME.muted });
		return rows;
	}
	if (line.role === "error") {
		const head = `✗ ${line.toolName ?? "tool"}  `;
		const capped = capRows(head + (line.detail ?? line.text), body);
		for (let i = 0; i < capped.rows.length; i++) {
			const row = capped.rows[i]!;
			rows.push(
				i === 0 && row.startsWith(head)
					? spanLine([{ text: INDENT }, { text: "✗ ", color: THEME.error }, { text: line.toolName ?? "tool", color: THEME.error, bold: true }, { text: `  ${row.slice(head.length)}`, color: THEME.error }], width)
					: { text: INDENT + row, color: THEME.error },
			);
		}
		if (capped.more > 0) rows.push({ text: INDENT + moreText(capped.more), color: THEME.error });
		return rows;
	}
	if (line.role === "assistant") {
		for (let i = 0; i < thinking.length; i++) rows.push(thinking[i]!);
		const text = line.body ?? line.text;
		if (text !== "") {
			const msgRows = messageFrameRows(text, body, { indent: INDENT });
			for (let i = 0; i < msgRows.length; i++) rows.push(msgRows[i]!);
		}
		const calls = line.calls;
		if (calls !== undefined) {
			for (let i = 0; i < calls.length; i++) {
				const call = calls[i]!;
				const callSpans: Span[] = [{ text: INDENT }, { text: "▸ ", color: THEME.accent }, { text: call.name, bold: true }];
				if (call.arg !== undefined) callSpans.push({ text: "  " }, { text: call.arg, color: THEME.muted });
				rows.push(spanLine(callSpans, width));
			}
		}
		return rows;
	}
	const userRows = messageFrameRows(line.text, body, { indent: INDENT });
	for (let i = 0; i < userRows.length; i++) rows.push(userRows[i]!);
	return rows;
}

export { unknownCommand };

const MODE_WORDS = "collapsed, summary or expanded";

function thinkingStepsCommand(rt: Runtime, args: string[]): string {
	if (args.length === 0) return `thinking steps: ${rt.thinking.mode()}`;
	if (args[0] === "global") {
		const value = args[1]?.toLowerCase() === "clear" ? "clear" : args[1] === undefined ? undefined : parseThinkingMode(args[1]);
		if (args.length !== 2 || value === undefined) return "usage: /thinking-steps global <collapsed|summary|expanded|clear>";
		try {
			rt.thinking.setGlobal(value);
		} catch (error) {
			return `thinking steps not saved: ${error instanceof Error ? error.message : String(error)}`;
		}
		return value === "clear" ? `global thinking steps cleared; this session shows ${rt.thinking.mode()}` : `global thinking steps set to ${value}`;
	}
	const mode = args.length === 1 ? parseThinkingMode(args[0]!) : undefined;
	if (mode === undefined) return `unknown mode; use ${MODE_WORDS}`;
	rt.thinking.set(mode);
	return `thinking steps: ${mode} for this session`;
}

export type Flow = <T>(run: (io: SetupIO, signal: AbortSignal) => Promise<T>) => Promise<T>;

const settled = (run: Promise<string>, cancelled: string): Promise<string> =>
	run.then(redactSensitive, (error: unknown) => (error instanceof SetupCancelled ? cancelled : redactSensitive(`failed: ${error instanceof Error ? error.message : String(error)}`)));

const NEEDS_CHAT = (name: string): string => `/${name} needs the chat screen`;

export function missingKeyCheck(authPath: string, env: NodeJS.ProcessEnv = process.env): (provider: SearchProvider) => boolean {
	let stamp: string | undefined;
	let missing = false;
	return (provider) => {
		let mtime = "none";
		try { mtime = String(statSync(authPath).mtimeMs); } catch { /* no auth.json yet */ }
		const next = `${provider}:${mtime}`;
		if (next !== stamp) { stamp = next; missing = searchKey(provider, authPath, env) === undefined; }
		return missing;
	};
}

async function undoCommand(rt: Runtime, ask: (question: string) => Promise<boolean>): Promise<string> {
	const blocked = await rt.conclave.undoBlocked();
	if (blocked !== undefined) return blocked;
	const workspace = await rt.conclave.undoWorkspace(ask);
	if (workspace !== undefined) return workspace;
	const home = rt.guard.config().home;
	const snap = await rt.harness.snapshot(AgentDoc, ROOT, ctx).catch(() => undefined);
	const rootCwd = typeof snap?.cwd === "string" ? snap.cwd : undefined;
	const folder = loadRun(home, rootCwd);
	if (folder === undefined) return "nothing to undo";
	const allowed = (path: string, cwd: string): boolean => checkPath(path, cwd, rt.guard.config()).allowed;
	const extraRoots = rt.guard.config().extraRoots;
	if (!(await ask(`${preview(plan(home, folder, allowed, extraRoots), folder.bash)}\nRestore these files?`))) return "undo cancelled; nothing was changed";
	const reblocked = await rt.conclave.undoBlocked();
	if (reblocked !== undefined) return reblocked;
	const result = apply(home, folder, allowed);
	if (result.restored) await rt.conclave.markRestored(folder.run);
	return result.text;
}

const EMPTY_STR_ARRAY: string[] = [];

/** Built-in slash command and keyboard shortcut reference shown by `/help`. */
export function helpText(topic?: string, skills: readonly { name: string; description: string }[] = []): string {
	const clean = topic?.trim().replace(/^\//u, "").toLowerCase();
	if (clean !== undefined && clean !== "") {
		const cmd = COMMANDS.find((c) => c.name === clean);
		if (cmd !== undefined) return `/${cmd.name}${cmd.args === undefined ? "" : ` ${cmd.args}`} — ${cmd.description}`;
		const sk = skills.find((s) => s.name.toLowerCase() === clean);
		if (sk !== undefined) return `/${sk.name} — ${sk.description} [skill]`;
		return `unknown help topic "${topic}"; type /help for all commands and keys.`;
	}
	const lines = [
		"piroboros commands:",
		...COMMANDS.map((c) => `  /${c.name}${c.args === undefined ? "" : ` ${c.args}`}  — ${c.description}`),
		"",
		"keys:",
		"  Enter send  |  Shift+Enter / Alt+Enter / Ctrl+J newline",
		"  ←/→/Home/End (or Ctrl+A/E) move cursor  |  Ctrl+W del word  |  Ctrl+U clear  |  Ctrl+D del char",
		"  ↑/↓ history  |  PgUp/PgDn scroll chat (PgUp at top loads older)  |  Ctrl+F search",
		"  Ctrl+T cycle thinking effort  |  Alt+T cycle thinking display  |  Esc stop turn  |  Ctrl+C x2 exit",
	];
	return lines.join("\n");
}

function applyMainModelChange(
	rt: Runtime,
	ref: string,
	customThinking: ThinkingLevel | undefined,
	ask?: (question: string) => Promise<boolean>,
): string | Promise<string> {
	const checked = rt.checkMain(ref);
	if (!checked.ok) return `model not changed: ${checked.error}`;
	const patch = customThinking === undefined ? { main: ref } : { main: ref, thinking: customThinking };
	const write = (): string => {
		const result = rt.updateSettings({ set: patch });
		if (!result.ok) return `model not changed: ${result.error}`;
		rt.loop.wake();
		return customThinking === undefined
			? `main model set to ${ref}; it applies at the next turn`
			: `main model set to ${ref} (thinking: ${customThinking}); it applies at the next turn`;
	};
	let lines: string[] = [];
	try {
		lines = securityChanges(rt.stored(), { set: patch });
	} catch (err) {
		return `model not changed: ${err instanceof Error ? err.message : String(err)}`;
	}
	if (lines.length === 0) return write();
	if (ask === undefined) return "model not changed: this change needs a confirmation, which only the chat screen can ask";
	return ask(`${lines.join("\n")}\n${SECURITY_CONFIRM}`).then((yes) => (yes ? write() : "model not changed"));
}

/** Slash commands handled in the UI. Returns the reply text, or undefined when the text is chat for the model. */
export function runCommand(rt: Runtime, text: string, ask?: (question: string) => Promise<boolean>, flow?: Flow): string | Promise<string> | undefined {
	if (!text.startsWith("/")) return undefined;
	const skillsState = rt.skills.state();
	const declined = skillsState.declined.length === 0 ? EMPTY_STR_ARRAY : skillsState.declined.map((skill) => skill.name);
	const unknown = unknownCommand(text, skillsState.skills, declined);
	if (unknown !== undefined) return unknown;
	let name = "";
	let rest: string[] = EMPTY_STR_ARRAY;
	if (!/\s/u.test(text)) {
		name = text.slice(1);
	} else {
		const parts = text.slice(1).split(/\s+/u);
		name = parts[0] ?? "";
		rest = parts.slice(1);
	}
	if (name === "help") return helpText(rest[0], skillsState.skills);
	if (name === "model") {
		const ref = rest[0];
		if (ref === undefined) {
			if (flow === undefined) return `main model: ${rt.settings().main ?? "not set"}`;
			return settled(
				flow(async (io, signal) => {
					let customThinking: ThinkingLevel | undefined;
					const picked = await pickModel(
						rt.setupEnv(),
						io,
						"main",
						"Main model",
						rt.settings().main,
						false,
						signal,
						"Skip",
						(t) => {
							customThinking = t;
						},
					);
					if (picked === "keep" || picked === "skip") return "main model unchanged";
					const reply = applyMainModelChange(rt, picked, customThinking, ask);
					return typeof reply === "string" ? reply : await reply;
				}),
				"main model unchanged",
			);
		}
		return applyMainModelChange(rt, ref, undefined, ask);
	}
	if (name === "setup") {
		if (flow === undefined) return NEEDS_CHAT(name);
		return settled(
			flow(async (io, signal) => {
				const res = await runSetup(rt.setupEnv(), io, signal);
				if (res.status === "cancelled") return "setup cancelled; no settings were written";
				const reloaded = await rt.reload();
				return reloaded.ok ? `setup complete (main: ${res.settings.main ?? "unchanged"})` : `setup saved (${reloaded.error})`;
			}),
			"setup cancelled",
		);
	}
	if (name === "thinking") {
		const arg = rest[0]?.toLowerCase();
		const current = rt.settings().thinking ?? "medium";
		if (arg === undefined) {
			if (flow === undefined) return `thinking: ${current} (choices: ${THINKING_LEVELS.join(", ")})`;
			return settled(
				flow(async (io) => {
					const picked = await io.choose(
						`Thinking effort (current: ${current})`,
						THINKING_LEVELS.map((lvl) => ({ id: lvl, label: lvl === current ? `${lvl} (current)` : lvl, keywords: lvl })),
						current,
					);
					const res = rt.updateSettings({ set: { thinking: picked } });
					return res.ok ? `thinking set to ${picked}; it applies at the next turn` : `thinking not changed: ${res.error}`;
				}),
				"thinking unchanged",
			);
		}
		if (!(THINKING_LEVELS as readonly string[]).includes(arg)) {
			return `unknown thinking level "${rest[0]}"; choose one of: ${THINKING_LEVELS.join(", ")}`;
		}
		const res = rt.updateSettings({ set: { thinking: arg } });
		return res.ok ? `thinking set to ${arg}; it applies at the next turn` : `thinking not changed: ${res.error}`;
	}
	if (name === "doctor") {
		return runDoctor({ home: rt.guard.config().home, models: rt.models, settings: rt.settings() }).then(formatDoctorReport);
	}
	if (name === "update") {
		let outBuf = "";
		let errBuf = "";
		return runUpdate(
			{ check: true },
			{ isTTY: false, out: (chunk) => { outBuf += chunk; }, err: (chunk) => { errBuf += chunk; } },
		).then((code) => {
			const msg = `${outBuf}${errBuf}`.trim();
			return msg !== "" ? msg : code === 0 ? "piroboros is up to date" : "update check failed";
		});
	}
	if (name === "login") {
		if (flow === undefined) return NEEDS_CHAT(name);
		const target = rest[0];
		return settled(flow((io, signal) => runLogin(rt.setupEnv(), io, signal, target === undefined ? {} : { target })).then((result) => {
			if (result.status === "signed-in") rt.loop.wake();
			return result.message;
		}), "login cancelled");
	}
	if (name === "settings") {
		if (flow === undefined) return NEEDS_CHAT(name);
		return settled(flow((io, signal) => runSettings(rt, io, signal, rest.filter((word) => word !== "").join(" "))), "settings not changed");
	}
	if (name === "reload") {
		const question = (changes: string): Promise<boolean> => ask!(`These files changed outside piroboros:\n${changes}\nAccept the changes and reload?`);
		const skillsNote = async (): Promise<string> => {
			rt.skills.rescan();
			const asked = ask === undefined ? undefined : await rt.skills.review(ask);
			const scan = rt.skills.state();
			const counts = [scan.skills.length > 0 ? `${scan.skills.length} loaded` : "", scan.issues.length > 0 ? `${scan.issues.length} skipped` : "", scan.pending.length > 0 ? `${scan.pending.length} project skills not answered` : ""].filter((part) => part !== "").join(", ");
			return [asked, counts === "" ? undefined : `skills: ${counts} (see /skills)`].filter((line) => line !== undefined).join("\n");
		};
		return rt.reload(ask === undefined ? undefined : question).then(async (result) => {
			const reply = !result.ok ? (result.declined ? `settings not reloaded: ${result.error}` : `settings not reloaded, the previous configuration is kept: ${result.error}`) : result.warnings === undefined ? "settings reloaded" : `settings reloaded\n${result.warnings.map((warning) => `warning: ${warning}`).join("\n")}`;
			const skills = await skillsNote();
			return skills === "" ? reply : `${reply}\n${skills}`;
		});
	}
	if (name === "status") return statusText(rt.harness, rt.root, rt.compactor.state().label, rt.compactor);
	if (name === "conclave") {
		const sub = rest.length === 1 ? rest[0] : undefined;
		if (sub === "cancel") return rt.conclave.cancel();
		if (sub === "status") return rt.conclave.status();
		if (sub === "undo") return ask === undefined ? "undo not run: this needs a confirmation, which only the chat screen can ask" : undoCommand(rt, ask);
		if (sub === "merge") return rt.conclave.merge(ask);
		if (sub === "discard") return rt.conclave.discard(ask);
		if (sub === "retry") return rt.conclave.retry();
		const started = sub === "approve" ? rt.conclave.approve(ask) : rt.conclave.start(text.slice("/conclave".length));
		return started.then((result) => (result.ok ? result.message : `not started: ${result.error}`));
	}
	if (name === "telemetry") return rt.telemetry();
	if (name === "skills") return skillsReport(rt.skills.state(), COMMANDS.map((command) => command.name));
	if (name === "akashic") return rt.akashic(rest.join(" "));
	if (name === "learn") return rt.learner.command(rest.filter((word) => word !== ""), ask);
	if (name === "thinking-steps") return thinkingStepsCommand(rt, rest);
	if (name === "theme") {
		const home = rt.guard.config().home;
		const current = loadAppearance(home);
		const target = rest[0]?.toLowerCase();
		if (target === undefined) {
			const preset = getTheme(current.theme);
			return `theme: ${preset.name} (${preset.id}) — available: ${THEME_IDS.join(", ")}`;
		}
		if (!isValidThemeId(target)) return `unknown theme "${rest[0]}"; choose one of: ${THEME_IDS.join(", ")}`;
		const saved = saveAppearance(home, { ...current, theme: target });
		const next = activateTuiTheme(target);
		applyTuiSurface(process.env, Boolean(process.stdout.isTTY), resolveTuiSurface(saved));
		return `theme set to ${next.name} (${next.id})`;
	}
	if (name === "bg") {
		const home = rt.guard.config().home;
		const cwd = (rt.settings() as { cwd?: string }).cwd ?? process.cwd();
		const isUnderTest = process.env.NODE_TEST_CONTEXT !== undefined || process.env.PIROBOROS_TEST === "1";
		const wtSettingsPath = isUnderTest ? undefined : findWindowsTerminalSettingsPath(process.env);
		const wtBackupPath = join(home, "wt-settings.backup.json");
		const applyChoice = (rawChoice: string): string => {
			if (!isValidTuiBg(rawChoice)) {
				return `unknown TUI background "${rawChoice}"; pass a .jpg/.jpeg/.png image path, clear, #rrggbb, or: ${TUI_BG_PRESETS.map((p) => p.id).join(", ")}`;
			}
			const current = loadAppearance(home);
			const nextBg = normalizeTuiBg(rawChoice);
			const { tuiBg: _prevBg, ...restBg } = current.background;
			const nextApp = saveAppearance(home, {
				...current,
				background: {
					...restBg,
					...(nextBg === undefined ? {} : { tuiBg: nextBg }),
				},
			});
			applyTuiSurface(process.env, Boolean(process.stdout.isTTY), resolveTuiSurface(nextApp));
			return nextBg === undefined
				? `TUI background: following active theme (${getTheme(nextApp.theme).name})`
				: nextBg === "terminal"
					? "TUI background: native terminal default"
					: `TUI background set to ${nextBg}`;
		};
		const applyWallpaperResult = (saved: { appearance: AppearanceConfig; storedPath: string }): string => {
			const emittedIterm = applyTuiWallpaper(saved.storedPath, process.env, Boolean(process.stdout.isTTY));
			const nameLabel = saved.appearance.background.filename ?? "custom wallpaper";
			const webNote = "Saved for Web UI canvas.";
			if (emittedIterm) return `background wallpaper set to ${nameLabel} (applied live to iTerm2; ${webNote})`;
			if (wtSettingsPath !== undefined) return `background wallpaper set to ${nameLabel} (${webNote} Run /bg to apply live to Windows Terminal.)`;
			return `background wallpaper set to ${nameLabel} (${webNote})`;
		};
		const clearWallpaper = (): string => {
			const nextApp = deleteBackgroundImage(home, loadAppearance(home));
			applyTuiWallpaper(undefined, process.env, Boolean(process.stdout.isTTY));
			let wtNote = "";
			if (wtSettingsPath !== undefined) {
				const wtRes = clearWindowsTerminalBackground(wtSettingsPath, join(home, "backgrounds"));
				if (wtRes.ok && wtRes.cleared) wtNote = " and Windows Terminal";
			}
			applyTuiSurface(process.env, Boolean(process.stdout.isTTY), resolveTuiSurface(nextApp));
			return `background wallpaper removed${wtNote}`;
		};

		const rawArg = text.slice("/bg".length).trim();
		if (rawArg !== "") {
			const lower = rawArg.toLowerCase();
			if (lower === "clear" || lower === "remove" || lower === "off") {
				return clearWallpaper();
			}
			if (isValidTuiBg(rawArg)) return applyChoice(rawArg);
			const saved = loadBackgroundImageFromPath(home, rawArg, cwd, loadAppearance(home));
			if (saved.ok) return applyWallpaperResult(saved);
			const looksLikePath = /[\\/]|^~|\.[a-z0-9]{1,5}$/iu.test(rawArg) || existsSync(rawArg);
			return looksLikePath
				? `background wallpaper error: ${saved.error}`
				: `unknown background "${rawArg}"; pass a .jpg/.jpeg/.png file path, "clear", #rrggbb, or: ${TUI_BG_PRESETS.map((p) => p.id).join(", ")}`;
		}
		if (flow === undefined) {
			const curApp = loadAppearance(home);
			const curSurface = curApp.background.tuiBg ?? "theme";
			const imgNote = curApp.background.filename !== undefined ? `wallpaper: ${curApp.background.filename} (${Math.round(curApp.background.opacity * 100)}%, ${curApp.background.fit}), ` : "";
			return `TUI background: ${imgNote}surface: ${curSurface} (pass a .jpg/.jpeg/.png path, "clear", presets: ${TUI_BG_PRESETS.map((p) => p.id).join(", ")}, or #rrggbb)`;
		}
		return settled(
			flow(async (io, signal) => {
				const BACK_BG = "__back_bg__";
				const PICK_IMAGE = "__wallpaper_pick__";
				const STYLE_IMAGE = "__wallpaper_style__";
				const REMOVE_IMAGE = "__wallpaper_remove__";
				const CUSTOM_HEX = "custom-hex";
				const currentApp = loadAppearance(home);
				const current = currentApp.background.tuiBg ?? "theme";
				const curFile = currentApp.background.filename;
				const topOptions = [
					{
						id: PICK_IMAGE,
						label: curFile === undefined ? "Choose wallpaper image (.jpg, .jpeg, .png)" : `Choose wallpaper image (.jpg, .jpeg, .png) [current: ${curFile}]`,
						keywords: "image picture photo wallpaper jpg jpeg png file",
					},
					...(curFile === undefined
						? []
						: [
							{
								id: STYLE_IMAGE,
								label: `Adjust wallpaper opacity & fit (${Math.round(currentApp.background.opacity * 100)}%, ${currentApp.background.fit})`,
								keywords: "opacity blur fit stretch cover contain tile center",
							},
							{
								id: REMOVE_IMAGE,
								label: `Remove wallpaper image (${curFile})`,
								keywords: "clear remove delete wallpaper image",
							},
						]),
					...TUI_BG_PRESETS.map((p) => ({ id: p.id, label: `${p.name}${p.hex ? ` (${p.hex})` : ""} — ${p.description}`, keywords: `${p.id} ${p.hex ?? ""}` })),
					{ id: CUSTOM_HEX, label: "Custom hex color (#rrggbb)", keywords: "hex color custom" },
				];
				const picked = await io.choose(
					`TUI background (surface: ${current}${curFile === undefined ? "" : `, wallpaper: ${curFile}`})`,
					topOptions,
					curFile === undefined && TUI_BG_PRESETS.some((p) => p.id === current) ? current : PICK_IMAGE,
				);
				if (picked === REMOVE_IMAGE) return clearWallpaper();
				if (picked === STYLE_IMAGE) {
					const opId = await io.choose(
						"Wallpaper opacity",
						[
							{ id: "0.15", label: "15% (subtle)" },
							{ id: "0.25", label: "25% (soft)" },
							{ id: "0.35", label: "35% (balanced)" },
							{ id: "0.5", label: "50% (medium)" },
							{ id: "0.75", label: "75% (vivid)" },
							{ id: "1", label: "100% (full)" },
						],
						String(currentApp.background.opacity),
					);
					const fitId = await io.choose(
						"Wallpaper fit mode",
						BACKGROUND_FITS.map((f) => ({ id: f, label: f })),
						currentApp.background.fit,
					) as BackgroundFit;
					const nextOp = Number(opId);
					const updated = saveAppearance(home, {
						...currentApp,
						background: { ...currentApp.background, opacity: Number.isFinite(nextOp) ? nextOp : currentApp.background.opacity, fit: fitId },
					});
					if (wtSettingsPath !== undefined && updated.background.ext !== undefined) {
						const stored = resolveConfinedBackgroundPath(home, updated.background.ext);
						applyWindowsTerminalBackground(wtSettingsPath, stored, updated.background.opacity, updated.background.fit, wtBackupPath);
					}
					return `wallpaper updated: ${updated.background.filename ?? "custom"} (${Math.round(updated.background.opacity * 100)}%, ${updated.background.fit})`;
				}
				if (picked === PICK_IMAGE) {
					const profile = homedir();
					let chosenPath: string | undefined;
					for (;;) {
						const method = await io.choose("Choose wallpaper (.jpg, .jpeg, .png)", [
							{ id: "dialog", label: "Open system file picker (.jpg, .jpeg, .png)", keywords: "dialog picker browse file window" },
							{ id: "browse", label: "Browse local folders (cwd, Pictures, Desktop, Downloads)", keywords: "list local pictures desktop downloads" },
							{ id: "path", label: "Enter image file path (.jpg, .jpeg, .png)", keywords: "type path manual" },
							{ id: BACK_BG, label: "← Cancel", keywords: "cancel back" },
						]);
						if (method === BACK_BG) return "TUI background unchanged";
						if (method === "dialog") {
							const dlg = await openNativeImagePicker(signal);
							if (!dlg.ok) {
								io.notify("warn", `File picker unavailable (${dlg.reason}). Try browsing local images or entering a path.`);
								continue;
							}
							if (dlg.path === undefined) continue;
							chosenPath = dlg.path;
						} else if (method === "browse") {
							const imgs = scanLocalBackgroundImages([
								{ dir: cwd, label: "cwd" },
								{ dir: join(profile, "Pictures"), label: "Pictures" },
								{ dir: join(profile, "Desktop"), label: "Desktop" },
								{ dir: join(profile, "Downloads"), label: "Downloads" },
							]);
							if (imgs.length === 0) {
								io.notify("info", "No .jpg, .jpeg, or .png images (<= 8 MB) found in cwd, Pictures, Desktop, or Downloads.");
								continue;
							}
							const pickedFile = await io.choose("Select wallpaper image (.jpg, .jpeg, .png)", [
								...imgs.map((img) => ({
									id: img.path,
									label: `${img.name} (${img.dirLabel}, ${Math.max(1, Math.round(img.size / 1024))} KB)`,
									keywords: `${img.name} ${img.dirLabel} ${img.path}`,
								})),
								{ id: BACK_BG, label: "← Back" },
							]);
							if (pickedFile === BACK_BG) continue;
							chosenPath = pickedFile;
						} else {
							const typed = (await io.text("Image file path (.jpg, .jpeg, .png)", signal, "C:\\Pictures\\wallpaper.png")).trim();
							if (typed === "") continue;
							chosenPath = typed;
						}
						const saved = loadBackgroundImageFromPath(home, chosenPath, cwd, loadAppearance(home), profile);
						if (!saved.ok) {
							io.notify("error", saved.error);
							continue;
						}
						const emittedIterm = applyTuiWallpaper(saved.storedPath, process.env, Boolean(process.stdout.isTTY));
						if (wtSettingsPath !== undefined) {
							const applyWt = await io.confirm("Apply this wallpaper live to Windows Terminal (creates settings backup first)?", true);
							if (applyWt) {
								const wtRes = applyWindowsTerminalBackground(
									wtSettingsPath,
									saved.storedPath,
									saved.appearance.background.opacity,
									saved.appearance.background.fit,
									wtBackupPath,
								);
								if (wtRes.ok) {
									const termApp = saveAppearance(home, {
										...saved.appearance,
										background: { ...saved.appearance.background, tuiBg: "terminal" },
									});
									applyTuiSurface(process.env, Boolean(process.stdout.isTTY), resolveTuiSurface(termApp));
									return `background wallpaper set to ${saved.appearance.background.filename ?? "custom"} (applied live to Windows Terminal)`;
								}
								io.notify("warn", wtRes.error);
							}
						}
						if (emittedIterm) return `background wallpaper set to ${saved.appearance.background.filename ?? "custom"} (applied live to iTerm2)`;
						return `background wallpaper set to ${saved.appearance.background.filename ?? "custom"} (saved to ${saved.storedPath})`;
					}
				}
				if (picked !== CUSTOM_HEX) return applyChoice(picked);
				for (;;) {
					const hex = (await io.text("Hex background color (#rrggbb)", signal, "#121214", current.startsWith("#") ? current : "")).trim();
					if (/^#[0-9a-f]{6}$/iu.test(hex)) return applyChoice(hex);
					io.notify("error", "Enter a 6-digit hex color such as #121214 or #0B1220.");
				}
			}),
			"TUI background unchanged",
		);
	}
	if (name === "codemode") {
		const sub = rest[0]?.toLowerCase() ?? "status";
		const st = rt.codemode.status();
		if (sub === "status") return `codemode: ${st.enabled ? "on" : "off"} (Piroboros Worker+VM sandbox, ${st.toolCount} tools, timeout ${Math.round(st.timeoutMs / 1000)}s, mem ${st.memoryLimitMb} MB, max calls ${st.maxToolCalls})`;
		if (sub === "on" || sub === "off") {
			const res = rt.updateSettings({ set: { codemode: { enabled: sub === "on" } } });
			if (!res.ok) return `codemode not changed: ${res.error}`;
			const next = rt.codemode.status();
			return `codemode ${next.enabled ? "enabled" : "disabled"} (${next.toolCount} tools available in sandbox)`;
		}
		if (sub === "tools") return `codemode tools (${st.toolCount}):\n${st.tools.map((t) => `  tools.${t.jsName}${t.name !== t.jsName ? ` (${t.name})` : ""}: ${t.description.split("\n")[0] ?? ""}`).join("\n")}`;
		if (sub === "eval") {
			if (!st.enabled) return "codemode is disabled (use /codemode on to enable it).";
			const m = /^\/codemode\s+eval\s+([\s\S]+)$/iu.exec(text);
			if (!m || m[1]!.trim() === "") return "usage: /codemode eval <js code>";
			return rt.codemode.evalDirect(m[1]!).then((r) => {
				const parts = r.output.map((it) => (it.type === "text" ? it.text : `[image ${it.mimeType}]`));
				if (r.ok) {
					if (r.value !== undefined) parts.push(`=> ${typeof r.value === "string" ? r.value : JSON.stringify(r.value)}`);
					return `codemode eval ok (${r.durationMs} ms, ${r.calls.length} calls):\n${parts.join("\n") || "(no output)"}`;
				}
				const err = `codemode eval ${r.error.kind} error (${r.durationMs} ms): ${r.error.message}`;
				return parts.length > 0 ? `${parts.join("\n")}\n${err}` : err;
			});
		}
		return "usage: /codemode [on | off | status | tools | eval <code>]";
	}
	if (name === "layer") {
		const project = process.cwd();
		const sub = rest[0]?.toLowerCase() ?? "status";
		const argRest = text.replace(/^\/layer\s+\S+\s*/iu, "").trim();
		const fmtBr = (b: { active: boolean; name: string; head: number | null }) => `${b.active ? "*" : " "}${b.name}${b.head === null ? " (empty)" : ` (#${b.head})`}`;
		return (async (): Promise<string> => {
			try {
				if (sub === "status") {
					const st = await rt.layers.status(project, 5);
					const dirty = st.headId === null ? `no checkpoints yet (${st.trackedFiles} tracked files — run /layer save)` : st.dirty.length === 0 ? `working tree clean (${st.trackedFiles} tracked files)` : `${st.dirty.length} unsaved change${st.dirty.length === 1 ? "" : "s"}: ${st.dirty.slice(0, 10).map((d) => `${d.kind === "added" ? "+" : d.kind === "deleted" ? "-" : "~"}${d.path}`).join(", ")}${st.dirty.length > 10 ? ` (+${st.dirty.length - 10} more)` : ""}`;
					const out = [`layer branch: ${st.branch}${st.headId === null ? "" : ` (#${st.headId})`} · ${st.totalCommits} checkpoint${st.totalCommits === 1 ? "" : "s"} · ${st.casObjects} deduplicated CAS objects`, `branches: ${st.branches.map(fmtBr).join("  ")}`, dirty];
					if (st.workspace) out.push(`conclave workspace #${st.workspace.id}: ${st.workspace.state} (${st.workspace.changedCount} changed${st.workspace.holdLabel ? ` — ${st.workspace.holdLabel}` : ""})`);
					return out.join("\n");
				}
				if (sub === "save" || sub === "commit" || sub === "checkpoint") {
					const r = await rt.layers.checkpoint(project, argRest);
					return !r.created || !r.commit ? `layer: nothing changed on "${r.branch}" since latest checkpoint` : `layer saved #${r.commit.id} on ${r.branch} (${r.changed} file${r.changed === 1 ? "" : "s"}): ${r.commit.note}`;
				}
				if (sub === "log") {
					const lim = rest[1] && /^\d+$/u.test(rest[1]) ? Math.min(50, Math.max(1, Number(rest[1]))) : 12;
					const st = await rt.layers.status(project, lim);
					if (st.commits.length === 0) return `layer log (${st.branch}): no checkpoints yet — run /layer save [note]`;
					return `layer log (${st.branch}):\n${st.commits.map((c) => `  #${c.id} [${c.kind}] ${new Date(c.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })} (${c.changed}f) ${c.note}${c.isHead ? "  <- HEAD" : ""}`).join("\n")}`;
				}
				if (sub === "diff") {
					const d = await rt.layers.diff(project, rest[1] ?? "HEAD");
					if (d.files.length === 0) return `layer diff (${d.refLabel} #${d.commitId}): working tree clean`;
					const blocks = d.files.slice(0, 8).map((f) => `${f.kind === "added" ? "+" : f.kind === "deleted" ? "-" : "~"} ${f.path} (+${f.additions}/-${f.deletions})\n${f.patch.split("\n").slice(0, 14).join("\n")}`);
					if (d.files.length > 8) blocks.push(`... and ${d.files.length - 8} more files`);
					return `layer diff vs ${d.refLabel} (#${d.commitId}): ${d.files.length} file${d.files.length === 1 ? "" : "s"}\n${blocks.join("\n")}`;
				}
				if (sub === "branch") {
					if (!rest[1]) return `layer branches:\n${(await rt.layers.status(project, 1)).branches.map((b) => `  ${fmtBr(b)}`).join("\n")}`;
					const cr = await rt.layers.createBranch(project, rest[1], { switchTo: true });
					return `layer branched and switched to "${cr.branch.name}"${cr.branch.head === null ? "" : ` at #${cr.branch.head}`}`;
				}
				if (sub === "switch" || sub === "checkout") {
					if (!rest[1]) return "usage: /layer switch <branch>";
					const r = await rt.layers.switchBranch(project, rest[1]);
					return `layer switched ${r.previousBranch} -> ${r.branch} (${r.written} written, ${r.deleted} deleted${r.safetyCommitId ? `; safety checkpoint #${r.safetyCommitId}` : ""})`;
				}
				if (sub === "rewind") {
					if (!rest[1]) return "usage: /layer rewind <#id | branch>";
					const r = await rt.layers.rewind(project, rest[1]);
					return `layer rewound to #${r.targetId} -> new commit #${r.commit.id} (${r.written} restored, ${r.deleted} removed${r.safetyCommitId ? `; safety #${r.safetyCommitId}` : ""})`;
				}
				if (sub === "merge") return rest[1] ? (await rt.layers.merge(project, rest[1])).message : "usage: /layer merge <branch>";
				if (sub === "delete") {
					if (!rest[1]) return "usage: /layer delete <branch>";
					await rt.layers.deleteBranch(project, rest[1]);
					return `layer deleted branch "${rest[1]}"`;
				}
				return "usage: /layer [status | save [note] | log | diff [ref] | branch [name] | switch <branch> | rewind <ref> | merge <branch> | delete <branch>]";
			} catch (error) {
				return `layer error: ${error instanceof Error ? error.message : String(error)}`;
			}
		})();
	}
	return undefined;
}

export interface StatusBus {
	get(): TurnStatus;
	set(status: TurnStatus): void;
	/** Put text back in the input box (aborted or failed turn). */
	restore(text: string): void;
	takeRestore(): string | undefined;
	subscribe(listener: () => void): () => void;
}

export function createStatusBus(): StatusBus {
	let current: TurnStatus = { kind: "idle" };
	let restored: string | undefined;
	const listeners = new Set<() => void>();
	const notify = (): void => { for (const listener of listeners) listener(); };
	return {
		get: () => current,
		set: (status) => { current = status; notify(); },
		restore: (text) => { restored = text; notify(); },
		takeRestore: () => { const text = restored; restored = undefined; return text; },
		subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
	};
}
