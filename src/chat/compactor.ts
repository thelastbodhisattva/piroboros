import { compactorStatus, withDefaults, type Settings } from "../config.ts";
import { ctx, defineExtension, defineTask, ROOT, type Context, type Extension, type HarnessType, type TaskRuntime } from "../durable.ts";
import { resolveModel, type AnyModel, type Message, type Models } from "../models.ts";
import { redactOutbound, redactSensitive } from "../redact.ts";
import { CursorDoc, emptyQueue, joinUp, kindLabel, nodeKey, NodeDoc, partText, QueueDoc, readRow, snapshotNodeText, type Queue } from "./log.ts";
import { collectLiterals, newScrubMemo, outboundVerdict, scrubLines, type ScrubMemo } from "./outbound.ts";
import { CHAT_PROMPT, compactMergeTask, compactMessageTask, tooLongRetry } from "./prompt.ts";
import { applyView, CviewDoc, planAdvance, ViewDoc } from "./tree.ts";
import { lineBytes, lineFirst, lineSize, lineText, NODE_TEXT_MAX, shrink, utf8Bytes, type CompactorLabel, type Line } from "./view.ts";
import { applyNodeSettlement, breakerReason, effectiveConcurrencyCap, evaluateBreaker, selectDispatchKeys } from "../state/compactor-fsm.ts";
import { SegmentedLruCache } from "../web-perf.ts";
import { estimatePrefixTokens, minCacheablePrefixTokens, prefixFingerprint, SingleFlightPrefixGate } from "./prefix-gate.ts";

// The compactor (D6, D7): BuildNode tasks that write the model-made nodes, the compact pass that feeds them and
// joins their results, and the gate that makes a turn wait for them. Nodes are created only in the commit that has
// just built them (a BuildNode completion, or an inline join), and existence is read by snapshot, never probed with
// tx.doc. Requests carry no tools. Anything that leaves the machine goes through `outbound` at the moment it is sent.

export const CVIEW_MAX = 32_000;
export const CVIEW_TARGET = 16_000;
export const MAX_CALLS = 5;
export const MAX_ERRORS = 3;
/** One compactor request may take this long; a longer one is cut and counts as a provider error. */
export const COMPACTOR_REQUEST_TIMEOUT_MS = 300_000;
/** Provider "busy" replies (HTTP 429 or 503) that one node may retry before they count as errors. */
export const MAX_BUSY = 20;
/** A busy reply waits this many times longer than an error does. */
const BUSY_FACTOR = 5;
/** The message of a failed call starts with its HTTP status, as in "429 model concurrency full". */
export const isBusy = (message: string | undefined): boolean => message !== undefined && /^\W*(?:HTTP\s*)?(?:status\s*)?(?:429|503)\b/iu.test(message);
/** Failed tasks in a row that open the breaker. */
export const BREAKER_STREAK = 3;
/** How many leaves may be unbuilt before a leaf starts (D6). */
const LEAF_WINDOW = 8;
const ERROR_CHARS = 300;
/** Context-line texts kept between tasks: a 32,000-byte view holds a few hundred lines. */
const CONTEXT_CACHE_MAX = 4_096;
/** Maximum characters of a single raw leaf message sent to the compactor model (head+tail clipped if larger). */
export const COMPACTOR_INPUT_MAX_CHARS = 24_000;

export type BuildInput = { level: number; index: number };
type Checkpoint =
	| { phase: "prepare" }
	/** `shape` is the compaction-view context as run-length coded levels (see packShape); the prompt is rebuilt from committed docs on every call. */
	| { phase: "ask"; shape: string; replies: string[]; calls: number; errors: number; at: number; busy?: number };
export type BuildResult = { key: string; bytes: number; calls: number };

export interface CompactorDeps {
	settings(): Settings;
	models: Models;
	/** auth.json, whose values are scrubbed from everything sent. */
	authPath: string;
	env: NodeJS.ProcessEnv;
	instructions?(): string | undefined;
	/** Waits after a provider error; the length is the number of tries. */
	backoffMs?: readonly number[];
	/** Test seam: replaces COMPACTOR_REQUEST_TIMEOUT_MS. */
	requestTimeoutMs?: number;
}

export type CompactorState = { label: CompactorLabel; reason?: string };

export interface CompactorReport extends CompactorState {
	model?: string;
	maxConcurrent: number;
	waiting: number;
	inFlight: number;
	built: number;
	tombstoned: number;
	retries: number;
	busyRetries: number;
	breaker: "closed" | "open";
	breakerReason?: string;
	lastError: string | null;
}

export type GateResult =
	| { kind: "skipped" }
	| { kind: "built" }
	/** The turn proceeds with placeholders: the breaker was already open, or it opened while the gate waited. */
	| { kind: "degraded"; message: string };

const without = <T>(list: T[], item: T): void => {
	const at = list.indexOf(item);
	if (at >= 0) list.splice(at, 1);
};
const parseKey = (key: string): [number, number] => {
	const [level, index] = key.split(":").map(Number);
	return [level!, index!];
};
/**
 * Nodes the queue shows are not built: a node over a leaf still in `leaves` (a parent needs both children), and a node
 * waiting, running or failed. `leaves` is ascending: the index pass appends in message order.
 */
const unbuiltIn = (queue: Readonly<Queue>): ((level: number, index: number) => boolean) => {
	const queued = new Set([...queue.merges, ...queue.running, ...queue.failed]);
	const leaves = Array.from(queue.leaves); // a plain copy: the snapshot's arrays are slow to index
	return (level, index) => {
		if (queued.has(nodeKey(level, index))) return true;
		const lo = index * 2 ** level;
		let a = 0;
		let b = leaves.length;
		while (a < b) {
			const mid = (a + b) >> 1;
			if (leaves[mid]! < lo) a = mid + 1;
			else b = mid;
		}
		return a < leaves.length && leaves[a]! < lo + 2 ** level;
	};
};
const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim().slice(0, ERROR_CHARS);

export class Compactor {
	readonly extension: Extension;
	private readonly deps: CompactorDeps;
	private harness: HarnessType | undefined;
	/** Set when a gate gave up or repeated tombstones occurred; cleared only when a real node completes. */
	private tripped: string | undefined;
	private tombstoneStreak = 0;
	private readonly task: ReturnType<typeof makeTask>;
	/** Scrub results by chunk for each strictness, bounded by scrubLines; cleared when the credential literals change. */
	private readonly memos = new Map<boolean, ScrubMemo>();
	private memoSignature = "";
	/** Texts of built nodes read as prompt context; scan-resistant SLRU bounded at CONTEXT_CACHE_MAX. */
	readonly contextTexts = new SegmentedLruCache<string, string>(CONTEXT_CACHE_MAX, {
		name: "chat.compactorContextTexts",
		file: "src/chat/compactor.ts",
	});
	/** Single-flight prefix warming gate: prevents N concurrent cold compactor tasks from paying N x cache-write cost. */
	readonly prefixGate = new SingleFlightPrefixGate({ name: "chat.compactorPrefixGate" });
	private commitGen = 0;
	private cachedQueue: { gen: number; queue: Queue } | undefined;
	private unsubCommits: (() => void) | undefined;

	constructor(deps: CompactorDeps) {
		this.deps = deps;
		this.task = makeTask(this);
		this.extension = defineExtension({ name: "compactor", tasks: [this.task] as never });
	}

	bind(harness: HarnessType): void {
		this.unsubCommits?.();
		this.unsubCommits = undefined;
		this.harness = harness;
		this.commitGen = 0;
		this.cachedQueue = undefined;
		if (typeof harness.subscribeCommits === "function") {
			this.unsubCommits = harness.subscribeCommits(() => {
				this.commitGen += 1;
			});
		}
	}

	private get h(): HarnessType {
		if (this.harness === undefined) throw new Error("the compactor is not bound to a harness");
		return this.harness;
	}

	settings(): Settings {
		return this.deps.settings();
	}

	requestTimeoutMs(): number {
		return this.deps.requestTimeoutMs ?? COMPACTOR_REQUEST_TIMEOUT_MS;
	}

	backoff(tries: number): number {
		const list = this.deps.backoffMs ?? [1_000, 2_000];
		return list[Math.min(tries, list.length) - 1] ?? 0;
	}

	/** The wait after the `busy`-th busy reply of one node. */
	busyBackoff(busy: number): number {
		return this.backoff(Math.min(busy, 2)) * (busy >= 3 ? 2 : 1) * BUSY_FACTOR; // 1, 2, then 4 seconds times the factor
	}

	/** The state of the compactor now. Evaluated on every call, so a changed setting applies at once. */
	state(): CompactorState {
		const settings = this.deps.settings();
		const label = compactorStatus(settings);
		if (label === "not configured") return { label, reason: "no compactor model is set" };
		if (label === "disabled") return { label, reason: "compactor.enabled is false" };
		const verdict = outboundVerdict(settings, resolveModel(this.deps.models, settings.compactor!.model!), this.deps.models);
		return verdict.ok ? { label } : { label: "disabled", reason: verdict.reason };
	}

	/** Remove what must not leave the machine from `text`; a failure to read auth.json fails the request. */
	scrubFor(strict: boolean): (text: string) => string {
		const literals = collectLiterals(this.deps.authPath, this.deps.env);
		// The memo is only valid for one set of literals: a changed credential starts it over.
		const signature = literals.join("\0");
		if (signature !== this.memoSignature) {
			this.memos.clear();
			this.memoSignature = signature;
		}
		const memo = this.memos.get(strict) ?? newScrubMemo();
		this.memos.set(strict, memo);
		return (text) => scrubLines(text, (part) => redactOutbound(part, { literals, strict }), memo, literals);
	}

	/** A failure message that is safe to store and show. It never throws. */
	clean(message: string): string {
		try {
			return oneLine(this.scrubFor(true)(message));
		} catch {
			return oneLine(redactSensitive(message));
		}
	}

	systemPrompt(): string {
		const own = this.deps.instructions?.();
		return own === undefined ? CHAT_PROMPT : `${CHAT_PROMPT}\n\n${own}`;
	}

	private open(queue: Readonly<Queue>): string | undefined {
		return breakerReason(evaluateBreaker(queue.streak, this.tripped, BREAKER_STREAK));
	}

	clearTripped(): void {
		this.tripped = undefined;
		this.tombstoneStreak = 0;
	}

	noteTombstone(): void {
		this.tombstoneStreak += 1;
		if (this.tombstoneStreak >= BREAKER_STREAK) {
			this.tripped = `${this.tombstoneStreak} consecutive nodes tombstoned`;
		}
	}

	/* --- the compact pass --------------------------------------------------------------------------------------- */

	/**
	 * One pass: join the parents of finished nodes, advance the compaction view, retry failed nodes after a new
	 * message, and start tasks up to the concurrency cap. Returns true when it changed anything, so the caller loops.
	 */
	async pass(): Promise<boolean> {
		const harness = this.h;
		const queue = await harness.snapshot(QueueDoc, ctx);
		if (queue === undefined) return false;
		const cursor = await harness.snapshot(CursorDoc, ctx);
		const T = cursor?.T ?? 0;
		const configured = this.state().label === "configured";

		const done = queue.completed.slice(0, 64);
		const created = new Map<string, string>();
		const wanted = new Set<string>();
		// Nothing commits during the walk, so a node read once (built or not) is not read again by this pass.
		const seen = new Map<string, string | undefined>();
		const lookup = async (level: number, index: number): Promise<string | undefined> => {
			const key = nodeKey(level, index);
			const made = created.get(key);
			if (made !== undefined) return made;
			if (!seen.has(key)) seen.set(key, await snapshotNodeText(harness, level, index));
			return seen.get(key);
		};
		for (const key of done) {
			const [level, index] = parseKey(key);
			const text = await lookup(level, index);
			if (text !== undefined) await joinUp(level, index, text, created, wanted, lookup);
		}

		const view = await harness.snapshot(ViewDoc, ctx);
		const batch = view?.batchSeq ?? 0;
		const before = await harness.snapshot(CviewDoc, ctx);
		const target = Math.max(before?.T ?? 0, Math.min(queue.leaves[0] ?? T, T));
		// It merges down to 16,000 when the chat view has batched, and keeps going while a merge was waiting for a parent.
		const next = await planAdvance(harness, before, target, CVIEW_MAX, CVIEW_TARGET, (v, nodes) => { if (v.shrinking || batch !== queue.cviewBatch) shrink(v, nodes, CVIEW_MAX, CVIEW_TARGET); }, unbuiltIn(queue));
		const viewChanged = next.T !== (before?.T ?? 0) || next.bytes !== (before?.bytes ?? 0) || next.lines.length !== (before?.lines.length ?? 0);

		const baseChanged = done.length > 0 || created.size > 0 || wanted.size > 0 || viewChanged || batch !== queue.cviewBatch;
		const committedChanged = await harness.commit(async (tx) => {
			const txStarts: Array<[number, number]> = [];
			let txChanged = baseChanged;
			const q = await tx.doc(QueueDoc);
			for (const [key, text] of created) await tx.doc(NodeDoc, key, { text, bytes: utf8Bytes(text) });
			for (const key of done) without(q.completed, key);
			const listed = (key: string): boolean => q.merges.includes(key) || q.running.includes(key) || q.failed.includes(key);
			for (const key of wanted) if (!listed(key)) q.merges.push(key);
			if (T > q.seenT) {
				// A new message is the retry signal for failed nodes. Failed leaves stay in `leaves`; failed merges go back in line.
				for (const key of q.failed.splice(0)) if (parseKey(key)[0] > 0 && !q.merges.includes(key)) q.merges.push(key);
				q.seenT = T;
				txChanged = true;
			}
			if (viewChanged) await applyView(tx, before, next, CviewDoc);
			q.cviewBatch = batch;
			if (configured) {
				const breaker = evaluateBreaker(q.streak, this.tripped, BREAKER_STREAK);
				const cap = effectiveConcurrencyCap(withDefaults(this.deps.settings()).compactor.maxConcurrent, breaker);
				const slots = cap - q.running.length;
				const keys = selectDispatchKeys(q, LEAF_WINDOW, slots, nodeKey);
				for (const key of keys) {
					q.running.push(key);
					txStarts.push(parseKey(key));
				}
			}
			for (const [level, index] of txStarts) await tx.createTask(this.task, { level, index }, { ownership: { kind: "conversation" }, conversationId: ROOT, background: true });
			return txChanged || txStarts.length > 0;
		}, ctx);
		return Boolean(committedChanged);
	}

	/* --- the gate (D7) ------------------------------------------------------------------------------------------ */

	/** Wait until every leaf below `T` is built, the breaker opens, or `gateTimeoutMs` passes. The turn proceeds either way. */
	async gate(T: number, signal?: AbortSignal): Promise<GateResult> {
		const harness = this.h;
		if (this.state().label !== "configured") return { kind: "skipped" };
		const deadline = Date.now() + withDefaults(this.deps.settings()).gateTimeoutMs;
		while (signal?.aborted !== true) {
			const queue = (await harness.snapshot(QueueDoc, ctx)) ?? emptyQueue();
			if ((queue.leaves[0] ?? T) >= T) return { kind: "built" };
			const open = this.open(queue);
			if (open !== undefined) return { kind: "degraded", message: `compactor degraded (${open}); this turn's view shows placeholders for unbuilt lines` };
			const left = deadline - Date.now();
			if (left <= 0) {
				this.tripped = "the gate timed out";
				return { kind: "degraded", message: `compactor too slow: the gate timed out after ${Math.round(withDefaults(this.deps.settings()).gateTimeoutMs / 1000)} s; this turn's view shows placeholders for unbuilt lines until a node is built` };
			}
			// The wait ends at the next commit, at the stop signal, or after 250 ms, whichever comes first.
			let unsubscribe = (): void => {};
			let timer: ReturnType<typeof setTimeout> | undefined;
			let wake = (): void => {};
			await new Promise<void>((resolve) => {
				wake = resolve;
				unsubscribe = harness.subscribeCommits(() => resolve());
				timer = setTimeout(resolve, Math.min(left, 250));
				signal?.addEventListener("abort", wake, { once: true });
			}).finally(() => {
				unsubscribe();
				clearTimeout(timer);
				signal?.removeEventListener("abort", wake);
			});
		}
		return { kind: "skipped" };
	}

	/* --- status ------------------------------------------------------------------------------------------------- */

	async report(): Promise<CompactorReport> {
		let queue: Queue;
		if (this.unsubCommits !== undefined && this.cachedQueue !== undefined && this.cachedQueue.gen === this.commitGen) {
			queue = this.cachedQueue.queue;
		} else {
			const startGen = this.commitGen;
			queue = (await this.h.snapshot(QueueDoc, ctx)) ?? emptyQueue();
			if (this.unsubCommits !== undefined && this.commitGen === startGen) {
				this.cachedQueue = { gen: startGen, queue };
			}
		}
		const state = this.state();
		const settings = this.deps.settings();
		const breaker = this.open(queue);
		return {
			...state,
			...(settings.compactor?.model === undefined ? {} : { model: settings.compactor.model }),
			maxConcurrent: withDefaults(settings).compactor.maxConcurrent,
			waiting: queue.leaves.length + queue.merges.length + queue.failed.filter((key) => parseKey(key)[0] > 0).length,
			inFlight: queue.running.length,
			built: queue.built,
			tombstoned: queue.tombstoned ?? 0,
			retries: queue.retries,
			busyRetries: queue.busy ?? 0,
			breaker: breaker === undefined ? "closed" : "open",
			...(breaker === undefined ? {} : { breakerReason: breaker }),
			lastError: queue.lastError,
		};
	}

	/** The line the TUI keeps on screen when the compactor is not doing its job, or undefined. */
	async note(): Promise<string | undefined> {
		const state = this.state();
		if (state.label === "not configured") return undefined;
		if (state.label === "disabled") return `compactor disabled: ${state.reason}`;
		const open = this.open((await this.h.snapshot(QueueDoc, ctx)) ?? emptyQueue());
		return open === undefined ? undefined : `compactor degraded (${open}); lines that are not summarized yet show as placeholders`;
	}
}

/* --- BuildNode ----------------------------------------------------------------------------------------------------- */

type Rt = TaskRuntime<BuildInput, Checkpoint, BuildResult, object>;

const textOf = (message: { content: Array<{ type: string; text?: string }> }): string => message.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("").replace(/\r\n?/gu, "\n").replace(/^\d+\+\d+\|/u, "").trim();

/** The first 512 bytes of a reply, for the "Too long" retry. */
const cut = (text: string): string => Buffer.from(text).subarray(0, NODE_TEXT_MAX).toString("utf8").replace(/�+$/u, "");

/**
 * The last resort when every try stayed over the limit: `text` cut to at most `max` bytes, at the last clause boundary
 * (`; `, `. ` or `, `), else at the last space, else at the byte limit. The cut never splits a character.
 */
export function clauseCut(text: string, max = NODE_TEXT_MAX): string {
	const bytes = Buffer.from(text);
	if (bytes.length <= max) return text;
	let end = max;
	while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1; // the byte at `end` would start in the middle of a character
	const head = bytes.subarray(0, end).toString("utf8");
	const clause = Math.max(head.lastIndexOf("; "), head.lastIndexOf(". "), head.lastIndexOf(", "));
	if (clause > 0) return head.slice(0, clause + 1);
	const space = head.lastIndexOf(" ");
	return (space > 0 ? head.slice(0, space) : head).trimEnd();
}

const shortest = (replies: readonly string[]): string => replies.reduce((best, reply) => (utf8Bytes(reply) < utf8Bytes(best) ? reply : best));

/** Contiguous view lines from message `first`, as their levels run-length coded: "40:5*3,4*1" is three level-5 lines from message 40, then one level-4 line. */
export const packShape = (first: number, levels: readonly number[]): string => {
	if (levels.length === 0) return "";
	const runs: string[] = [];
	for (let k = 0; k < levels.length;) {
		let n = 1;
		while (levels[k + n] === levels[k]) n += 1;
		runs.push(`${levels[k]}*${n}`);
		k += n;
	}
	return `${first}:${runs.join(",")}`;
};

/** Avoid splitting UTF-16 surrogate pairs when slicing a string at a char boundary. */
function safeHeadSlice(text: string, maxChars: number): string {
	let end = Math.min(text.length, Math.max(0, maxChars));
	if (end > 0 && end < text.length) {
		const code = text.charCodeAt(end - 1);
		if (code >= 0xd800 && code <= 0xdbff) end -= 1;
	}
	return text.slice(0, end);
}

function safeTailSlice(text: string, maxChars: number): string {
	let start = Math.max(0, text.length - Math.max(0, maxChars));
	if (start > 0 && start < text.length) {
		const code = text.charCodeAt(start);
		if (code >= 0xdc00 && code <= 0xdfff) start += 1;
	}
	return text.slice(start);
}

/**
 * Bound a single leaf message before sending it to the compactor model so an oversized tool output or
 * pasted file cannot trigger a context-length error and become a poison pill.
 */
export function clipCompactorInput(text: string, id: number, maxChars = COMPACTOR_INPUT_MAX_CHARS): string {
	if (text.length <= maxChars) return text;
	const marker = `\n... [truncated ${text.length - maxChars} chars of message ${id}; call zoom(${id}, 1) for full content] ...\n`;
	const budget = Math.max(64, maxChars - marker.length);
	const headBudget = Math.floor(budget * 0.7);
	const tailBudget = budget - headBudget;
	return `${safeHeadSlice(text, headBudget)}${marker}${safeTailSlice(text, tailBudget)}`;
}

/**
 * Deterministic <=512B fallback summary committed when a poison-pill node exhausts MAX_NODE_FAILURES.
 * Keeps the summary tree progressing cleanly and points the model to `zoom(...)` for inspection.
 */
export function tombstoneText(level: number, index: number, detail?: string): string {
	const cleanDetail = detail ? oneLine(detail).slice(0, 120) : "";
	const reason = cleanDetail ? ` (${cleanDetail})` : "";
	if (level === 0) {
		return clauseCut(`[summary unavailable for message ${index}; call zoom(${index}, 1) for full text${reason}]`, NODE_TEXT_MAX);
	}
	const size = 2 ** level;
	const first = index * size;
	return clauseCut(`[summary unavailable for ${first}+${size}; call zoom(${first}, ${size}) to inspect children${reason}]`, NODE_TEXT_MAX);
}

export interface ContextTextCache {
	get(key: string): string | undefined;
	set(key: string, value: string): unknown;
}

/**
 * The request text of a node, from committed data alone: the message (or the two built halves) for the task, and the
 * node texts of the context lines for the chat. Nodes and log rows never change once written, so the same node and
 * shape give the same bytes on every call, before or after a restart.
 */
export async function rebuild(runtime: Rt, context: Context, input: BuildInput, shape: string, texts: ContextTextCache = new Map()): Promise<{ chat: string; task: string }> {
	const { level, index } = input;
	let task: string;
	if (level === 0) {
		const row = await readRow(runtime as never, index);
		const entry = row === undefined ? undefined : await runtime.entry(row[0] as never, context);
		const text = row === undefined || entry === undefined ? undefined : partText(entry, row[1]);
		if (row === undefined || text === undefined) throw new Error(`message ${index} cannot be read for compaction`);
		task = compactMessageTask(index, kindLabel(row[2]), clipCompactorInput(text, index));
	} else {
		const size = 2 ** level;
		const first = index * size;
		const half = size / 2;
		const a = await snapshotNodeText(runtime as never, level - 1, index * 2);
		const b = await snapshotNodeText(runtime as never, level - 1, index * 2 + 1);
		if (a === undefined || b === undefined) throw new Error(`the halves of ${first}+${size} are not both built`);
		const one = (id: number, text: string): string => `${id}+${half}|${text.replace(/\n/gu, " ")}`;
		task = compactMergeTask(`${first}+${half}`, `${first + half}+${half}`, first, first + size - 1, one(first, a), one(first + half, b));
	}
	let lines = "";
	const [start, runs] = shape === "" ? ["0", ""] : shape.split(":") as [string, string];
	let first = Number(start);
	for (const run of runs === "" ? [] : runs.split(",")) {
		const [l, count] = run.split("*").map(Number) as [number, number];
		for (let k = 0; k < count; k += 1) {
			const at = first / 2 ** l;
			const key = nodeKey(l, at);
			// A built node never changes, so `texts` (the caller's bounded SLRU/Map cache) may hold it safely.
			let text = texts.get(key);
			if (text === undefined) {
				text = await snapshotNodeText(runtime as never, l, at);
				if (text === undefined) throw new Error(`node ${key} of the context is missing`);
				texts.set(key, text);
				if (texts instanceof Map && texts.size > CONTEXT_CACHE_MAX) {
					texts.delete(texts.keys().next().value!);
				}
			}
			lines += lineText([l, at, text]);
			first += 2 ** l;
		}
	}
	return { chat: `<chat>\n${lines}</chat>`, task };
}

const isAbortError = (error: unknown, signal?: AbortSignal, timeoutSignal?: AbortSignal): boolean => {
	if (signal?.aborted === true) return true;
	if (timeoutSignal?.aborted === true) return false;
	if ((error instanceof Error || error instanceof DOMException) && error.name === "TimeoutError") return false;
	return (error instanceof Error || error instanceof DOMException) && error.name === "AbortError";
};

function makeTask(compactor: Compactor) {
	const settle = async (
		runtime: Rt,
		context: Context,
		input: BuildInput,
		change: (q: Queue) => void,
		outcome: { text?: string; calls?: number; error?: string; aborted?: boolean },
	): Promise<void> => {
		const key = nodeKey(input.level, input.index);
		let settledStatus: string | undefined;
		await runtime.commit(async (tx) => {
			const q = await tx.doc(QueueDoc);
			change(q);
			// Explicit live-check on error, abort, and success settlement (specs/CompactorQueue.tla):
			// a stale/duplicate task whose key is no longer running never corrupts `failed` or `streak`.
			const settled = applyNodeSettlement(
				q,
				key,
				input.level,
				input.index,
				outcome.aborted ? { aborted: true } : outcome.error !== undefined ? { error: outcome.error } : {},
			);
			settledStatus = settled.applied ? settled.status : undefined;
			if (outcome.aborted) {
				return { status: "terminal", outcome: { status: "aborted", reason: outcome.error ?? "the build was aborted" } };
			}
			if (outcome.error !== undefined) {
				if (settled.applied && settled.status === "tombstoned") {
					const fallback = tombstoneText(input.level, input.index, outcome.error);
					await tx.doc(NodeDoc, key, { text: fallback, bytes: utf8Bytes(fallback) });
					return { status: "terminal", outcome: { status: "completed", result: { key, bytes: utf8Bytes(fallback), calls: outcome.calls ?? 0 } } };
				}
				return { status: "terminal", outcome: { status: "failed", error: { message: outcome.error } } };
			}
			const text = outcome.text!;
			if (settled.applied && settled.status === "completed") {
				await tx.doc(NodeDoc, key, { text, bytes: utf8Bytes(text) });
			}
			return { status: "terminal", outcome: { status: "completed", result: { key, bytes: utf8Bytes(text), calls: outcome.calls ?? 0 } } };
		}, context);
		if (settledStatus === "completed") compactor.clearTripped();
		else if (settledStatus === "tombstoned") compactor.noteTombstone();
	};
	const fail = (runtime: Rt, context: Context, input: BuildInput, message: string): Promise<void> => settle(runtime, context, input, () => {}, { error: compactor.clean(message) });

	return defineTask<BuildInput, Checkpoint, BuildResult>({
		name: "piroboros.buildNode",
		version: 2,
		initial: () => ({ phase: "prepare" }),
		phases: {
			prepare: async (task, runtime, context) => {
				const { level, index } = task.input;
				try {
					// Context: the built lines of the compaction view that end before the node (D5), kept as their levels only. The view
					// is 32,000 bytes when the compactor keeps up; when it lags the view cannot merge and grows, so the newest 32,000 bytes are used.
					const last = level === 0 ? index - 1 : (index + 1) * 2 ** level - 1;
					const cview = await runtime.snapshot(CviewDoc, context);
					const built: Line[] = [];
					for (const line of cview?.lines ?? []) {
						if (line[2] === null || lineFirst(line as never) + lineSize(line as never) - 1 > last) break;
						built.push([line[0], line[1], line[2]]);
					}
					let from = built.length;
					for (let bytes = 0; from > 0 && bytes + lineBytes(built[from - 1]!) <= CVIEW_MAX; from -= 1) bytes += lineBytes(built[from - 1]!);
					const kept = built.slice(from);
					await runtime.commit(() => ({ status: "running", checkpoint: { phase: "ask", shape: packShape(kept.length === 0 ? 0 : lineFirst(kept[0]!), kept.map((line) => line[0])), replies: [], calls: 0, errors: 0, at: runtime.now() } }), context);
				} catch (error) {
					if (isAbortError(error, runtime.signal)) {
						runtime.signal?.throwIfAborted();
						await settle(runtime, context, task.input, () => {}, { aborted: true });
						return;
					}
					await fail(runtime, context, task.input, error instanceof Error ? error.message : String(error));
				}
			},
			ask: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				try {
					// Every request re-reads the settings: the model, the consent and the credentials are checked now.
					const settings = compactor.settings();
					const model = compactorStatus(settings) === "configured" ? (resolveModel(runtime.models as Models, settings.compactor!.model!) as AnyModel | undefined) : undefined;
					const verdict = model === undefined ? ({ ok: false, reason: "the compactor is not configured or its model is not available" } as const) : outboundVerdict(settings, model, runtime.models as Models);
					if (model === undefined || !verdict.ok) return await fail(runtime, context, task.input, `not sent: ${verdict.ok ? "no model" : verdict.reason}`);
					const scrub = compactor.scrubFor(verdict.strict);
					const stamp = cp.at;
					const built = await rebuild(runtime, context, task.input, cp.shape, compactor.contextTexts);
					const scrubbedSystem = scrub(compactor.systemPrompt());
					const scrubbedChat = scrub(built.chat);
					const messages: Message[] = [{ role: "user", content: [{ type: "text", text: scrubbedChat }, { type: "text", text: scrub(built.task) }], timestamp: stamp }];
					for (const reply of cp.replies) {
						const scrubbedReply = scrub(reply);
						messages.push({ role: "assistant", content: [{ type: "text", text: scrubbedReply }], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: stamp } as Message);
						messages.push({ role: "user", content: [{ type: "text", text: tooLongRetry(utf8Bytes(scrubbedReply), cut(scrubbedReply)) }], timestamp: stamp });
					}
					const thinking = withDefaults(settings).compactor.thinking;
					const prefixInput = {
						provider: model.provider,
						modelId: model.id,
						systemPrompt: scrubbedSystem,
						tools: undefined,
						prefix: scrubbedChat,
					};
					const prefixKey = prefixFingerprint(prefixInput);
					const reqTimeout = AbortSignal.timeout(compactor.requestTimeoutMs());
					const reply = await compactor.prefixGate.run(
						prefixKey,
						() => runtime.models.completeSimple(model, { systemPrompt: scrubbedSystem, messages }, {
							signal: AbortSignal.any([runtime.signal, reqTimeout]),
							telemetry: context.telemetry,
							maxTokens: model.maxTokens > 0 ? Math.min(model.maxTokens, 8_192) : 8_192,
							...(thinking === "off" ? {} : { reasoning: thinking as never }),
						}),
						{
							signal: runtime.signal,
							shouldWarm: (res) => res.stopReason !== "error" && res.stopReason !== "aborted",
							prefixTokens: estimatePrefixTokens(prefixInput),
							minTokens: minCacheablePrefixTokens(model.provider, model.id),
						},
					).catch((err) => {
						if (isAbortError(err, runtime.signal, reqTimeout)) throw err;
						if (reqTimeout.aborted && !runtime.signal.aborted) {
							throw new Error(`compactor request timed out after ${compactor.requestTimeoutMs()} ms`);
						}
						throw err;
					});
					runtime.signal.throwIfAborted();
					const usage = reply.usage;
					const spend = (q: Queue): void => {
						q.usage.calls += 1;
						q.usage.input += usage?.input ?? 0;
						q.usage.output += usage?.output ?? 0;
						q.usage.cacheRead += usage?.cacheRead ?? 0;
						q.usage.cacheWrite += usage?.cacheWrite ?? 0;
					};
					if (reply.stopReason === "error" || reply.stopReason === "aborted") {
						const message = compactor.clean(reply.errorMessage ?? "the provider returned an error");
						// A busy provider (429, 503) is waited out with a longer backoff and no strike, up to MAX_BUSY times for this node.
						const busy = (cp.busy ?? 0) + 1;
						if (isBusy(reply.errorMessage) && busy <= MAX_BUSY) {
							await runtime.commit(async (tx) => {
								const q = await tx.doc(QueueDoc);
								spend(q);
								q.busy = (q.busy ?? 0) + 1;
								q.lastError = message;
								return { status: "sleeping", until: runtime.now() + compactor.busyBackoff(busy), checkpoint: { ...cp, busy } };
							}, context);
							return;
						}
						const errors = cp.errors + 1;
						if (errors >= MAX_ERRORS) return await settle(runtime, context, task.input, spend, { error: `${message} (after ${errors} tries)` });
						await runtime.commit(async (tx) => {
							const q = await tx.doc(QueueDoc);
							spend(q);
							q.retries += 1;
							q.lastError = message;
							return { status: "sleeping", until: runtime.now() + compactor.backoff(errors), checkpoint: { ...cp, errors } };
						}, context);
						return;
					}
					const text = textOf(reply as never);
					const calls = cp.calls + 1;
					const replies = text === "" || utf8Bytes(text) <= NODE_TEXT_MAX ? cp.replies : [...cp.replies, text];
					if (text !== "" && utf8Bytes(text) <= NODE_TEXT_MAX) return await settle(runtime, context, task.input, spend, { text, calls });
					if (calls >= MAX_CALLS) {
						if (replies.length === 0) return await settle(runtime, context, task.input, spend, { error: "the compactor returned no text" });
						return await settle(runtime, context, task.input, spend, { text: clauseCut(shortest(replies)), calls });
					}
					await runtime.commit(async (tx) => {
						const q = await tx.doc(QueueDoc);
						spend(q);
						q.retries += 1;
						return { status: "running", checkpoint: { ...cp, calls, replies } };
					}, context);
				} catch (error) {
					if (isAbortError(error, runtime.signal)) {
						runtime.signal?.throwIfAborted();
						await settle(runtime, context, task.input, () => {}, { aborted: true });
						return;
					}
					await fail(runtime, context, task.input, error instanceof Error ? error.message : String(error));
				}
			},
		},
		abort: async (task, runtime, context) => {
			await settle(runtime, context, task.input, () => {}, { aborted: true });
		},
	});
}
