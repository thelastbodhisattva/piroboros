import { ctx, recentEntries, type Conversation, type HarnessType } from "../durable.ts";
import type { Compactor } from "./compactor.ts";
import { CursorDoc } from "./log.ts";
import { TurnStateDoc, ViewDoc } from "./tree.ts";
import { viewBanner, type CompactorLabel } from "./view.ts";

async function fetchStatusDocs(harness: HarnessType, root: Conversation) {
	return Promise.all([
		harness.snapshot(CursorDoc, ctx),
		harness.snapshot(ViewDoc, ctx),
		harness.snapshot(TurnStateDoc, ctx),
		recentEntries(root, 400),
	]);
}

type StatusDocsTuple = Awaited<ReturnType<typeof fetchStatusDocs>>;

interface StatusDocCacheEntry {
	counter: { gen: number };
	snapGen: number;
	root?: Conversation;
	docs?: StatusDocsTuple;
	textLabel?: CompactorLabel;
	textReport?: Awaited<ReturnType<Compactor["report"]>>;
	textOut?: string;
}

const statusDocCache = new WeakMap<HarnessType, StatusDocCacheEntry>();

async function loadStatusDocs(harness: HarnessType, root: Conversation): Promise<StatusDocsTuple> {
	let entry = statusDocCache.get(harness);
	if (entry !== undefined && entry.docs !== undefined && entry.snapGen === entry.counter.gen && entry.root === root) {
		return entry.docs;
	}
	if (entry === undefined && typeof harness.subscribeCommits === "function") {
		const counter = { gen: 0 };
		harness.subscribeCommits(() => {
			counter.gen += 1;
		});
		entry = { counter, snapGen: -1 };
		statusDocCache.set(harness, entry);
	}
	const startGen = entry?.counter.gen ?? 0;
	const docs = await fetchStatusDocs(harness, root);
	if (entry !== undefined && entry.counter.gen === startGen) {
		entry.snapGen = startGen;
		entry.root = root;
		entry.docs = docs;
	}
	return docs;
}

/** Text of `/status`: messages saved, summary view size, lines waiting for a summary, the model's window, and the cache use of recent responses. */
export async function statusText(harness: HarnessType, root: Conversation, label: CompactorLabel, compactor?: Pick<Compactor, "report">): Promise<string> {
	const [report, [cursor, view, turn, recent]] = await Promise.all([
		compactor?.report(),
		loadStatusDocs(harness, root),
	]);
	const cacheEntry = statusDocCache.get(harness);
	if (
		cacheEntry !== undefined &&
		cacheEntry.snapGen === cacheEntry.counter.gen &&
		cacheEntry.root === root &&
		cacheEntry.textLabel === label &&
		cacheEntry.textReport === report &&
		cacheEntry.textOut !== undefined
	) {
		return cacheEntry.textOut;
	}
	const unbuilt = view?.lines.filter((line) => line[2] === null).length ?? 0;
	const out = [
		`messages saved: ${cursor?.T ?? 0}; the summary view covers ${view?.T ?? 0}`,
		`summary view: ${view?.lines.length ?? 0} lines, ${view?.bytes ?? 0} bytes, built in ${view?.batchSeq ?? 0} batches${view?.shrinking ? ", still shrinking" : ""}`,
		`lines waiting for a summary: ${unbuilt}`,
		`compactor: ${label}${label === "disabled" && report?.reason !== undefined ? ` (${report.reason})` : ""}${label !== "configured" ? `; the model sees messages from ${turn?.windowStart ?? 0} on` : ""}`,
	];
	if (report !== undefined && label === "configured") {
		out.push(
			`compactor model: ${report.model ?? "none"}, up to ${report.maxConcurrent} requests at once`,
			`compactor work: ${report.waiting} waiting, ${report.inFlight} running, ${report.built} done, ${report.retries} retries, ${report.busyRetries} retries while the provider was busy`,
			`compactor paused after errors: ${report.breaker === "open" ? "yes" : "no"}${report.breakerReason === undefined ? "" : ` (${report.breakerReason})`}`,
		);
	}
	if (report?.lastError != null) out.push(`last compactor error: ${report.lastError}`);
	const banner = viewBanner(label, view?.bytes ?? 0);
	if (banner !== undefined) out.push(banner);
	const usage: string[] = [];
	for (const entry of recent) {
		const message = entry.model?.[0] as { role?: string; provider?: string; model?: string; usage?: { input?: number; cacheRead?: number; cacheWrite?: number } } | undefined;
		if (message?.role !== "assistant" || message.usage === undefined) continue;
		usage.push(`  ${message.provider}/${message.model}: input ${message.usage.input ?? 0}, cache read ${message.usage.cacheRead ?? 0}, cache write ${message.usage.cacheWrite ?? 0}`);
		if (usage.length === 5) break;
	}
	out.push(usage.length === 0 ? "no responses yet" : `last responses, newest first:\n${usage.join("\n")}`);
	const result = out.join("\n");
	if (cacheEntry !== undefined && cacheEntry.snapGen === cacheEntry.counter.gen && cacheEntry.root === root) {
		cacheEntry.textLabel = label;
		cacheEntry.textReport = report;
		cacheEntry.textOut = result;
	}
	return result;
}
