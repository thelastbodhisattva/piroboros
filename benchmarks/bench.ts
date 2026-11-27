import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import type { Entry } from "../src/durable.ts";
import { framedRows, labelPlan, linesOf, type Line } from "../src/tui/app.ts";
import { highlightFrameLine, searchChatLines } from "../src/tui/chat-search.ts";
import { renderMessageSegments } from "../src/tui/highlight.ts";
import { deriveThinkingSteps } from "../src/tui/thinking/parse.ts";
import { AkashicStore } from "../src/memory/akashic/store.ts";
import { openRuntime } from "../src/runtime.ts";
import { startWeb } from "../src/web-server.ts";
import {
	compressDynamic,
	computeSnapshotPatch,
	encodeCompactSegments,
	indexSnapshot,
	type IndexedSnapshot,
	type SnapshotStateRecord,
} from "../src/web-perf.ts";
import { Cas } from "../src/ws/cas.ts";
import { LayerStore } from "../src/ws/layers.ts";
import { getAllCacheStats, resetAllCacheStats, type CacheStatsSnapshot } from "../src/cache-telemetry.ts";
import { newScrubMemo, scrubLines } from "../src/chat/outbound.ts";
import { planAdvance } from "../src/chat/tree.ts";
import { prefixFingerprint, SingleFlightPrefixGate } from "../src/chat/prefix-gate.ts";
import { utf8Bytes } from "../src/chat/view.ts";

interface LatencyStats {
	samples: number;
	p50: number;
	p95: number;
	p99: number;
	mean: number;
	min: number;
	max: number;
}

interface HttpMetric extends LatencyStats {
	status: number;
	reqBytes: number;
	resWireBytes: number;
	encoding: string;
}

export interface BenchmarkReport {
	label: string;
	recordedAt: string;
	nodeVersion: string;
	http: Record<string, HttpMetric>;
	wireSession: {
		turns: number;
		fullSnapshotRawBytes: number;
		fullSnapshotBrBytes: number;
		avgAppendPatchRawBytes: number;
		avgAppendPatchBrBytes: number;
		avgMetaPatchRawBytes: number;
		session20TurnOutboundRawBytes: number;
		session20TurnOutboundBrBytes: number;
		snapshotIndexLatency: LatencyStats;
		snapshotPatchLatency: LatencyStats;
	};
	tui: {
		cold60: LatencyStats & { totalRows: number; firstSampleMs: number };
		cold60WarmJit: LatencyStats & { totalRows: number };
		steady60: LatencyStats & { totalRows: number };
		steady120: LatencyStats & { totalRows: number };
		resize60: LatencyStats & { totalRows: number };
		resizeSweep60: LatencyStats & { totalWidths: number; minRows: number; maxRows: number };
		search60: LatencyStats & { matchedEntries: number };
	};
	layers: {
		briefLatency: LatencyStats;
		statusLatency: LatencyStats;
		diffLatency: LatencyStats;
		checkpointLatency: LatencyStats;
	};
	infra: {
		openRuntimeMs: number;
		startWebMs: number;
		buildSnapshotMetaLatency: LatencyStats;
		buildSnapshotDurableLatency: LatencyStats;
		liveSse20TurnEncoding: string;
		liveSse20TurnWireBytes: number;
		liveSseDeliveryLatency: LatencyStats;
		thinkingParse30ParaLatency: LatencyStats;
		highlightCold4SamplesLatency: LatencyStats;
		akashic50InsertMs: number;
		akashicSearchLatency: LatencyStats;
		akashicListLatency: LatencyStats;
	};
	memoryBounds: {
		gcEnabled: boolean;
		sweepPassesPerWave: number;
		distinctWidths: number;
		turnsSimulated: number;
		warmCapHeapMB: number;
		wave1HeapMB: number;
		wave2HeapMB: number;
		steadyDeltaHeapMB: number;
		warmCapRssMB: number;
		wave1RssMB: number;
		wave2RssMB: number;
		steadyDeltaRssMB: number;
	};
	eventLoopLag: {
		p50Ms: number;
		p95Ms: number;
		p99Ms: number;
		maxMs: number;
		meanMs: number;
	};
	cacheTelemetry: {
		turns: number;
		streamingTicksPerTurn: number;
		overallHits: number;
		overallMisses: number;
		overallHitRatePct: number;
		caches: CacheStatsSnapshot[];
	};
}

const r2 = (n: number): number => Math.round(n * 100) / 100;
const r3 = (n: number): number => Math.round(n * 1000) / 1000;

function stats(values: number[]): LatencyStats {
	const sorted = [...values].sort((a, b) => a - b);
	const n = sorted.length;
	if (n === 0) return { samples: 0, p50: 0, p95: 0, p99: 0, mean: 0, min: 0, max: 0 };
	const pct = (p: number): number => sorted[Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1))]!;
	const sum = sorted.reduce((acc, v) => acc + v, 0);
	return {
		samples: n,
		p50: r3(pct(50)),
		p95: r3(pct(95)),
		p99: r3(pct(99)),
		mean: r3(sum / n),
		min: r3(sorted[0]!),
		max: r3(sorted[n - 1]!),
	};
}

async function httpCall(opts: {
	method: "GET" | "POST";
	path: string;
	headers?: Record<string, string>;
	body?: string;
}): Promise<{ status: number; latencyMs: number; reqBytes: number; resWireBytes: number; etag?: string; encoding: string; setCookie?: string[] }> {
	const bodyBuf = opts.body === undefined ? Buffer.alloc(0) : Buffer.from(opts.body, "utf8");
	const reqHeaders: Record<string, string> = {
		Host: "localhost:3000",
		"Accept-Encoding": "zstd, br, gzip",
		...(opts.body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": String(bodyBuf.length) }),
		...(opts.headers ?? {}),
	};
	const headerBytes =
		Buffer.byteLength(`${opts.method} ${opts.path} HTTP/1.1\r\n`) +
		Object.entries(reqHeaders).reduce((n, [k, v]) => n + Buffer.byteLength(`${k}: ${v}\r\n`), 0) +
		2;
	const reqBytes = headerBytes + bodyBuf.length;

	const start = performance.now();
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: "127.0.0.1",
				port: 3000,
				path: opts.path,
				method: opts.method,
				headers: reqHeaders,
			},
			(res) => {
				let resWireBytes = 0;
				res.on("data", (chunk: Buffer) => {
					resWireBytes += chunk.length;
				});
				res.on("end", () => {
					const latencyMs = performance.now() - start;
					resolve({
						status: res.statusCode ?? 0,
						latencyMs,
						reqBytes,
						resWireBytes,
						etag: typeof res.headers.etag === "string" ? res.headers.etag : undefined,
						encoding: String(res.headers["content-encoding"] ?? "identity"),
						setCookie: Array.isArray(res.headers["set-cookie"]) ? res.headers["set-cookie"] : typeof res.headers["set-cookie"] === "string" ? [res.headers["set-cookie"]] : undefined,
					});
				});
			},
		);
		req.on("error", reject);
		if (bodyBuf.length > 0) req.write(bodyBuf);
		req.end();
	});
}

async function measureHttpEndpoint(
	opts: { method: "GET" | "POST"; path: string; headers?: Record<string, string>; body?: string },
	iterations: number,
	warmup = 5,
): Promise<HttpMetric> {
	for (let i = 0; i < warmup; i++) await httpCall(opts);
	const times: number[] = [];
	let lastStatus = 0;
	let lastReqBytes = 0;
	let lastResBytes = 0;
	let lastEnc = "identity";
	for (let i = 0; i < iterations; i++) {
		const res = await httpCall(opts);
		times.push(res.latencyMs);
		lastStatus = res.status;
		lastReqBytes = res.reqBytes;
		lastResBytes = res.resWireBytes;
		lastEnc = res.encoding;
	}
	return {
		...stats(times),
		status: lastStatus,
		reqBytes: lastReqBytes,
		resWireBytes: lastResBytes,
		encoding: lastEnc,
	};
}

const CODE_SAMPLES = [
	[
		"Here is the incremental state machine transition:",
		"```typescript",
		"export type State = { kind: 'idle' } | { kind: 'running'; rev: number };",
		"export function step(s: State, ev: { type: 'start' | 'done' }): State {",
		"  if (s.kind === 'idle' && ev.type === 'start') return { kind: 'running', rev: 1 };",
		"  if (s.kind === 'running' && ev.type === 'done') return { kind: 'idle' };",
		"  return s;",
		"}",
		"```",
		"Notice how invalid transitions become unrepresentable.",
	].join("\n"),
	[
		"Verified SQL query plan on the shared CAS store:",
		"```sql",
		"SELECT b.name, c.id, c.note, c.changed",
		"FROM layer_branches b",
		"LEFT JOIN layer_commits c ON c.id = b.head",
		"WHERE b.project = ? ORDER BY b.name ASC;",
		"```",
		"Index lookup completes in sub-millisecond time.",
	].join("\n"),
	[
		"Benchmark runner command:",
		"```bash",
		"npx --yes tsx benchmarks/bench.ts --record baseline",
		"# checks p50/p95/p99 latency, wire bytes, frame render, and event-loop lag",
		"```",
	].join("\n"),
	[
		"Diff preview for the row memoizer:",
		"```diff",
		"@@ -1050,6 +1050,8 @@",
		"- const baseRows = rowsOfLine(line, labeled, blank, badge);",
		"+ const baseRows = memo.getOrCompute(line, dims, () => rowsOfLine(line, labeled, blank, badge));",
		"```",
	].join("\n"),
];

/** Build a deterministic, realistic Entry[] fixture matching durable harness entries (newest-first, as entries are stored). */
function buildRealisticEntries(count: number): Entry[] {
	const baseTs = Date.UTC(2026, 10, 23, 14, 0, 0);
	const chronological: Entry[] = [];
	for (let i = 0; i < count; i++) {
		const id = i + 1;
		const at = baseTs + i * 15_000;
		const slot = i % 4;
		if (slot === 0) {
			chronological.push({
				id,
				kind: "message",
				at,
				model: [{ role: "user", content: `Turn #${id}: optimize latency, bytes transferred, and verify state invariants for module ${id % 7}.` }],
			} as unknown as Entry);
		} else if (slot === 1) {
			chronological.push({
				id,
				kind: "message",
				at,
				model: [
					{
						role: "assistant",
						provider: "google",
						model: "gemini-2.5-pro",
						content: [
							{ type: "text", text: CODE_SAMPLES[i % CODE_SAMPLES.length]! },
							{ type: "toolCall", name: "read", arguments: { path: `src/module-${id % 5}.ts` } },
						],
						usage: { input: 12_000 + i * 120, output: 640, cacheRead: 9_800, cacheWrite: 200 },
					},
				],
			} as unknown as Entry);
		} else if (slot === 2) {
			chronological.push({
				id,
				kind: "message",
				at,
				model: [
					{
						role: "toolResult",
						toolName: "read",
						isError: false,
						content: Array.from({ length: 12 }, (_, k) => `line ${k + 1}: export const metric_${id}_${k} = ${k * 42};`).join("\n"),
					},
				],
			} as unknown as Entry);
		} else {
			chronological.push({
				id,
				kind: "message",
				at,
				model: [
					{
						role: "assistant",
						provider: "google",
						model: "gemini-2.5-pro",
						content: `Summary for step ${id}: all invariants hold and wire payload dropped by 42% with deterministic memoization.`,
						usage: { input: 12_500 + i * 120, output: 320, cacheRead: 10_100, cacheWrite: 150 },
					},
				],
			} as unknown as Entry);
		}
	}
	// Piroboros harness stores newest entries first; linesOf() reverses them.
	return chronological.reverse();
}

function serializeLineForSnapshot(line: Line): { key: string } & Record<string, unknown> {
	const rawText = line.role === "assistant" ? (line.body ?? line.text) : line.text;
	const cs = line.role === "assistant" || line.role === "user" || line.role === "report"
		? encodeCompactSegments(renderMessageSegments(rawText))
		: undefined;
	return {
		key: line.key,
		role: line.role,
		...(line.timestamp === undefined ? {} : { ts: line.timestamp }),
		...(line.role === "assistant" ? { body: line.body ?? "", ...(line.calls ? { calls: line.calls } : {}) } : { text: line.text }),
		...(cs === undefined ? {} : { cs }),
	};
}

function buildSnapshotObject(serializedLines: Array<{ key: string } & Record<string, unknown>>, turnIdx: number): SnapshotStateRecord {
	return {
		version: "0.3.4",
		cwd: "/app/applet",
		running: turnIdx % 2 === 1,
		header: { color: "#3DDC97", words: turnIdx % 2 === 1 ? "working" : "ready" },
		membersCount: 8,
		settings: { main: "google/gemini-2.5-pro", thinking: "medium" },
		lines: serializedLines,
		members: [
			{ name: "Samaela", state: "idle", description: "Plans scope and criteria" },
			{ name: "Nytheria", state: "idle", description: "Finds gaps in the plan" },
			{ name: "Elaria", state: "idle", description: "Checks the plan logic" },
			{ name: "Raskreia", state: "idle", description: "Challenges architecture" },
			{ name: "Avaritia", state: "idle", description: "Finds performance costs" },
			{ name: "Vaelia", state: "idle", description: "Checks docs and practice" },
			{ name: "Astrelia", state: "idle", description: "Scouts where code lives" },
			{ name: "Vesperia", state: "idle", description: "Executes, then verifies" },
		],
		session: {
			main: "google/gemini-2.5-pro",
			thinking: "medium",
			viewBytes: 24_500 + turnIdx * 420,
			viewMax: 128_000,
			compactor: "ok",
			memoryText: "ok",
			webText: "off",
			codemode: { enabled: true, toolCount: 11 },
			layers: { branch: "main", branchesCount: 1, commitsCount: 2 + Math.floor(turnIdx / 5), dirtyCount: turnIdx % 3, headId: 2 },
		},
		statusParts: ["google/gemini-2.5-pro", "compactor: ok", "thinking: medium"],
		appearance: { theme: "crimson", background: { opacity: 0.42, blur: 0, paneOpacity: 0.88, fit: "cover" } },
	};
}

function renderTuiFullFrame(entries: readonly Entry[], width: number, query?: string): { totalRows: number; matchedEntries: number } {
	const lines = linesOf(entries);
	const { marks } = labelPlan(lines);
	const search = query ? searchChatLines(lines, query) : undefined;
	let totalRows = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const mark = marks[i]!;
		const baseRows = framedRows(line, { label: mark.label, blank: mark.blank && i > 0, width });
		if (search?.active && search.matchedKeys.has(line.key)) {
			const highlighted = baseRows.map((row) => highlightFrameLine(row, search.query, i === 0));
			totalRows += highlighted.length;
		} else {
			totalRows += baseRows.length;
		}
	}
	return { totalRows, matchedEntries: search?.totalMatches ?? 0 };
}

async function benchLayers(): Promise<BenchmarkReport["layers"]> {
	const root = await fsp.mkdtemp(join(tmpdir(), "piroboros-bench-layers-"));
	const home = join(root, "home");
	const project = join(root, "project");
	await fsp.mkdir(home, { recursive: true });
	await fsp.mkdir(join(project, "src"), { recursive: true });
	for (let i = 0; i < 80; i++) {
		await fsp.writeFile(
			join(project, "src", `file-${String(i).padStart(2, "0")}.ts`),
			`export const item${i} = ${i};\nexport function compute${i}(x: number) { return x + ${i}; }\n`,
		);
	}
	const cas = new Cas(join(root, "store.sqlite"));
	const layers = new LayerStore({
		cas,
		guard: () => ({ home, allow: [], deny: [], shellTimeoutMs: 10_000, shellEnvAllow: [] }),
	});
	try {
		await layers.checkpoint(project, "bench baseline");
		// Warmup
		for (let i = 0; i < 3; i++) {
			await layers.status(project, 20);
			await layers.brief(project);
		}
		const statusTimes: number[] = [];
		for (let i = 0; i < 25; i++) {
			const t0 = performance.now();
			await layers.status(project, 20);
			statusTimes.push(performance.now() - t0);
		}
		const briefTimes: number[] = [];
		for (let i = 0; i < 60; i++) {
			const t0 = performance.now();
			await layers.brief(project);
			briefTimes.push(performance.now() - t0);
		}
		const diffTimes: number[] = [];
		const checkpointTimes: number[] = [];
		for (let i = 0; i < 10; i++) {
			await fsp.writeFile(
				join(project, "src", `file-${String(i % 80).padStart(2, "0")}.ts`),
				`export const item${i} = ${i + 100};\nexport function compute${i}(x: number) { return x + ${i + 100}; }\n`,
			);
			const td0 = performance.now();
			await layers.diff(project, "HEAD");
			diffTimes.push(performance.now() - td0);
			const tc0 = performance.now();
			await layers.checkpoint(project, `bench cp ${i}`);
			checkpointTimes.push(performance.now() - tc0);
		}
		return {
			briefLatency: stats(briefTimes),
			statusLatency: stats(statusTimes),
			diffLatency: stats(diffTimes),
			checkpointLatency: stats(checkpointTimes),
		};
	} finally {
		cas.close();
		await fsp.rm(root, { recursive: true, force: true });
	}
}

async function benchInfra(): Promise<BenchmarkReport["infra"]> {
	// 1. Cold startup latency: openRuntime + startWeb
	const prevNoAutostart = process.env.PIROBOROS_WEB_NO_AUTOSTART;
	process.env.PIROBOROS_WEB_NO_AUTOSTART = "1";
	const rtHome = await fsp.mkdtemp(join(tmpdir(), "piroboros-bench-rt-"));
	const webHome = await fsp.mkdtemp(join(tmpdir(), "piroboros-bench-web-"));
	let openRuntimeMs = 0;
	let startWebMs = 0;
	const metaTimes: number[] = [];
	const durableTimes: number[] = [];
	const sseDeliveryTimes: number[] = [];
	let liveSse20TurnEncoding = "identity";
	let liveSse20TurnWireBytes = 0;

	try {
		const tRt0 = performance.now();
		const rt = await openRuntime({ home: rtHome, cwd: process.cwd(), persistent: true });
		openRuntimeMs = r2(performance.now() - tRt0);
		await rt.close();

		const tWeb0 = performance.now();
		const srv = await startWeb({ home: webHome, port: 0 });
		startWebMs = r2(performance.now() - tWeb0);
		try {
			for (let i = 0; i < 3; i++) {
				srv.coordinator.markDirty("meta", false);
				await srv.coordinator.getSnapshot();
			}
			for (let i = 0; i < 15; i++) {
				srv.coordinator.markDirty("meta", false);
				const t0 = performance.now();
				await srv.coordinator.getSnapshot();
				metaTimes.push(performance.now() - t0);
			}
			for (let i = 0; i < 15; i++) {
				srv.coordinator.markDirty("durable", false);
				const t0 = performance.now();
				await srv.coordinator.getSnapshot();
				durableTimes.push(performance.now() - t0);
			}

			// Live 20-turn SSE wire test over HTTP socket
			await new Promise<void>((resolve, reject) => {
				const sseReq = httpRequest(
					{
						hostname: "127.0.0.1",
						port: srv.port,
						path: "/api/events",
						method: "GET",
						headers: {
							Host: `localhost:${srv.port}`,
							Authorization: `Bearer ${srv.sessionToken}`,
							"Accept-Encoding": "gzip, deflate, br, zstd",
						},
					},
					(res) => {
						liveSse20TurnEncoding = String(res.headers["content-encoding"] ?? "identity");
						let pendingStart = 0;
						let count = 0;
						let sawInitial = false;
						res.on("data", (chunk: Buffer) => {
							liveSse20TurnWireBytes += chunk.length;
							if (!sawInitial) {
								sawInitial = true;
								setTimeout(triggerNext, 25);
								return;
							}
							if (pendingStart > 0) {
								sseDeliveryTimes.push(performance.now() - pendingStart);
								pendingStart = 0;
								setTimeout(triggerNext, 25);
							}
						});
						const triggerNext = () => {
							if (count >= 20) {
								sseReq.destroy();
								resolve();
								return;
							}
							count += 1;
							pendingStart = performance.now();
							httpRequest(
								{
									hostname: "127.0.0.1",
									port: srv.port,
									path: "/api/action",
									method: "POST",
									headers: {
										Host: `localhost:${srv.port}`,
										Authorization: `Bearer ${srv.sessionToken}`,
										"Content-Type": "application/json",
									},
								},
								(r) => { r.resume(); },
							).end(JSON.stringify({ action: "cycle-thinking-steps" }));
						};
					},
				);
				sseReq.on("error", () => { /* destroyed intentionally */ });
				sseReq.end();
			});
		} finally {
			await srv.close();
		}
	} finally {
		if (prevNoAutostart === undefined) delete process.env.PIROBOROS_WEB_NO_AUTOSTART;
		else process.env.PIROBOROS_WEB_NO_AUTOSTART = prevNoAutostart;
		await fsp.rm(rtHome, { recursive: true, force: true });
		await fsp.rm(webHome, { recursive: true, force: true });
	}

	// 2. Thinking parser (30-paragraph reasoning trace)
	const thinkingTrace = Array.from({ length: 30 }, (_, i) =>
		i % 3 === 0
			? `### Step ${i}: Check module-${i}.ts invariants\nI should inspect src/ws/layers.ts and verify \`computeStatus()\` stays under 2ms before changing caching.`
			: i % 3 === 1
				? `Testing passed after updating src/web-perf.ts: compressed SSE wire bytes dropped significantly and 0 regressions were observed.`
				: `- Run npm run test:fsm to verify TLA+ parity across all state transitions in src/state/broadcast.ts.`,
	).join("\n\n");
	for (let i = 0; i < 3; i++) deriveThinkingSteps([{ contentIndex: i, text: `${thinkingTrace} ${i}` }]);
	const thinkingTimes: number[] = [];
	for (let i = 0; i < 15; i++) {
		const txt = `${thinkingTrace}\n\nParagraph suffix #${i} for uncached trace parsing.`;
		const t0 = performance.now();
		deriveThinkingSteps([{ contentIndex: 100 + i, text: txt }]);
		thinkingTimes.push(performance.now() - t0);
	}

	// 3. Cold syntax highlighting across all CODE_SAMPLES (unique suffixes bypass cache)
	for (let i = 0; i < 4; i++) renderMessageSegments(CODE_SAMPLES[i]! + `\n// warm ${i}`);
	const highlightTimes: number[] = [];
	for (let i = 0; i < 20; i++) {
		const t0 = performance.now();
		for (let j = 0; j < CODE_SAMPLES.length; j++) {
			renderMessageSegments(`${CODE_SAMPLES[j]!}\n// cold sample ${i}-${j}`);
		}
		highlightTimes.push(performance.now() - t0);
	}

	// 4. AkashicStore insert / FTS5 search / list
	const akRoot = await fsp.mkdtemp(join(tmpdir(), "piroboros-bench-akashic-"));
	let akashic50InsertMs = 0;
	const akSearchTimes: number[] = [];
	const akListTimes: number[] = [];
	try {
		const store = new AkashicStore(join(akRoot, "akashic.db"));
		const tIns0 = performance.now();
		for (let i = 0; i < 50; i++) {
			store.remember({
				content: `Memory #${i}: module ${i % 8} optimization benchmark target latency wire bytes cache hit rate invariant verification.`,
				kind: "project-state",
				scope: "project",
				project: akRoot,
				tags: ["bench", `mod-${i % 8}`],
				importance: 5 + (i % 5),
			});
		}
		akashic50InsertMs = r2(performance.now() - tIns0);
		for (let i = 0; i < 3; i++) {
			store.searchMemories({ query: "optimization benchmark", scope: "project", project: akRoot, limit: 15 });
			store.listMemories({ scope: "project", project: akRoot, limit: 20 });
		}
		for (let i = 0; i < 30; i++) {
			const ts0 = performance.now();
			store.searchMemories({ query: "latency invariant", scope: "project", project: akRoot, limit: 15 });
			akSearchTimes.push(performance.now() - ts0);
			const tl0 = performance.now();
			store.listMemories({ scope: "project", project: akRoot, limit: 20 });
			akListTimes.push(performance.now() - tl0);
		}
		store.close();
	} finally {
		await fsp.rm(akRoot, { recursive: true, force: true });
	}

	return {
		openRuntimeMs,
		startWebMs,
		buildSnapshotMetaLatency: stats(metaTimes),
		buildSnapshotDurableLatency: stats(durableTimes),
		liveSse20TurnEncoding,
		liveSse20TurnWireBytes,
		liveSseDeliveryLatency: stats(sseDeliveryTimes),
		thinkingParse30ParaLatency: stats(thinkingTimes),
		highlightCold4SamplesLatency: stats(highlightTimes),
		akashic50InsertMs,
		akashicSearchLatency: stats(akSearchTimes),
		akashicListLatency: stats(akListTimes),
	};
}

/**
 * Realistic 220-turn high-cardinality working-set benchmark (zero synthetic pre-warming):
 * exercises TUI streaming ticks, scrollback & search, web snapshot indexing, summary-tree
 * planAdvance reads, outbound scrub memoization, single-flight prefix warming, and LayerStore.
 */
async function benchHighCardCacheSession(): Promise<BenchmarkReport["cacheTelemetry"]> {
	const turns = 220;
	const streamingTicksPerTurn = 5;
	resetAllCacheStats();

	const baseTs = Date.UTC(2026, 10, 23, 15, 0, 0);
	const committedChrono: Entry[] = [];
	const webLines: Array<{ key: string } & Record<string, unknown>> = [];
	let prevWebSnap: IndexedSnapshot | undefined;

	// Fake durable node store for planAdvance (immutable built nodes)
	const nodeStore = new Map<string, string>();
	const fakeHarness = {
		async snapshot(_doc: unknown, key: string) {
			const txt = nodeStore.get(key);
			return txt === undefined ? undefined : { text: txt, bytes: utf8Bytes(txt) };
		},
	};
	let prevView: Awaited<ReturnType<typeof planAdvance>> | undefined;

	// Outbound scrub memo (2-Gen Map) & single-flight prefix gate
	const scrubMemo = newScrubMemo();
	const prefixGate = new SingleFlightPrefixGate({ name: "chat.prefixWarmGate" });
	const fakeLiterals = ["sk-secret-demo-token-999999"];
	const fakeScrub = (s: string): string => s.replaceAll("sk-secret-demo-token-999999", "[redacted]");

	// Real LayerStore on a temp 60-file project
	const root = await fsp.mkdtemp(join(tmpdir(), "piroboros-bench-highcard-"));
	const home = join(root, "home");
	const project = join(root, "project");
	await fsp.mkdir(home, { recursive: true });
	await fsp.mkdir(join(project, "src"), { recursive: true });
	for (let i = 0; i < 60; i++) {
		await fsp.writeFile(join(project, "src", `mod-${i}.ts`), `export const m${i} = ${i};\n`);
	}
	const cas = new Cas(join(root, "store.sqlite"));
	const layers = new LayerStore({
		cas,
		guard: () => ({ home, allow: [], deny: [], shellTimeoutMs: 10_000, shellEnvAllow: [] }),
	});

	try {
		await layers.checkpoint(project, "initial");
		let sharedCviewText = "<chat>\n0+1|Initial session setup.\n</chat>";

		for (let t = 0; t < turns; t++) {
			const id = t + 1;
			const at = baseTs + t * 12_000;
			const isUser = t % 2 === 0;

			if (isUser) {
				const entry = {
					id,
					kind: "message",
					at,
					model: [{ role: "user", content: `Turn #${id}: refine cache bounds and invariants in module ${id % 9}.` }],
				} as unknown as Entry;
				committedChrono.push(entry);
				const newestFirst = [...committedChrono].reverse();
				renderTuiFullFrame(newestFirst, 100);
			} else {
				// Realistic streaming assistant turn: 5 incremental token-append ticks on a fresh Entry[] array copy
				const codeSample = CODE_SAMPLES[t % CODE_SAMPLES.length]!;
				let finalEntry!: Entry;
				for (let tick = 0; tick < streamingTicksPerTurn; tick++) {
					const partial = tick === streamingTicksPerTurn - 1
						? codeSample
						: codeSample.slice(0, Math.max(24, Math.floor((codeSample.length * (tick + 1)) / streamingTicksPerTurn)));
					finalEntry = {
						id,
						kind: "message",
						at,
						model: [
							{
								role: "assistant",
								provider: "anthropic",
								model: "claude-sonnet-4-5",
								content: [{ type: "text", text: `${partial}\n// turn ${id} step ${tick}` }],
								usage: { input: 10_000 + t * 80, output: 120 * (tick + 1), cacheRead: 9_600 + t * 75, cacheWrite: 50 },
							},
						],
					} as unknown as Entry;
					const newestFirst = [finalEntry, ...[...committedChrono].reverse()];
					renderTuiFullFrame(newestFirst, 100, t % 25 === 0 ? "invariants" : undefined);
				}
				committedChrono.push(finalEntry);
			}

			// Web snapshot indexing on growing lines
			const latestLine = linesOf([committedChrono[committedChrono.length - 1]!])[0]!;
			webLines.push(serializeLineForSnapshot(latestLine));
			const nextWebSnap = indexSnapshot(t + 1, buildSnapshotObject(webLines.slice(-80), t));
			if (prevWebSnap !== undefined) computeSnapshotPatch(prevWebSnap, nextWebSnap);
			prevWebSnap = nextWebSnap;

			// Summary-tree node build + planAdvance (re-reads existing committed nodes via chat.nodeTextCache)
			const leafSummary = `Summary of turn ${t}: updated module ${t % 9} and checked invariants.`;
			nodeStore.set(`0:${t}`, leafSummary);
			prevView = await planAdvance(fakeHarness as never, prevView, t + 1, 16_000, 8_000);

			// Outbound scrubbing of cumulative chat view lines
			if (t % 10 === 0) sharedCviewText += `${t}+1|${leafSummary}\n`;
			scrubLines(sharedCviewText, fakeScrub, scrubMemo, fakeLiterals);

			// Concurrent compactor prefix warming burst every 20 turns (4 parallel workers sharing cold/warm prefix)
			if (t % 20 === 0) {
				const pk = prefixFingerprint({
					provider: "anthropic",
					modelId: "claude-haiku-4-5",
					systemPrompt: "piroboros compactor system prompt",
					tools: undefined,
					prefix: sharedCviewText,
				});
				await Promise.all(
					Array.from({ length: 4 }, () => prefixGate.run(pk, async () => true)),
				);
			}

			// LayerStore status/brief/checkpoint cadence
			if (t % 5 === 0) {
				await layers.brief(project);
			}
			if (t % 15 === 0) {
				await fsp.writeFile(join(project, "src", `mod-${t % 60}.ts`), `export const m${t % 60} = ${t};\n`);
				await layers.status(project, 20);
				await layers.checkpoint(project, `turn ${t}`);
			} else if (t % 3 === 0) {
				await layers.status(project, 20);
			}
		}

		const caches = getAllCacheStats().filter((c) => c.hits + c.misses > 0);
		const overallHits = caches.reduce((acc, c) => acc + c.hits, 0);
		const overallMisses = caches.reduce((acc, c) => acc + c.misses, 0);
		const total = overallHits + overallMisses;
		return {
			turns,
			streamingTicksPerTurn,
			overallHits,
			overallMisses,
			overallHitRatePct: total === 0 ? 100 : r2((overallHits / total) * 100),
			caches,
		};
	} finally {
		cas.close();
		await fsp.rm(root, { recursive: true, force: true });
	}
}

async function runBenchmarks(label: string): Promise<BenchmarkReport> {
	// 1. Live HTTP & Wire Efficiency (bootstrap loopback auth cookies + CSRF token)
	const htmlProbe = await httpCall({ method: "GET", path: "/", headers: { "Accept-Encoding": "br, gzip" } });
	const cookiePairs = (htmlProbe.setCookie ?? []).map((c) => c.split(";", 1)[0]!).filter(Boolean);
	const cookieHdr = cookiePairs.join("; ");
	const csrfMatch = /(?:^|;\s*)piroboros_csrf=([^;]+)/.exec(cookieHdr);
	const authHeaders: Record<string, string> = {
		...(cookieHdr ? { Cookie: cookieHdr } : {}),
		...(csrfMatch ? { "X-Piroboros-Token": csrfMatch[1]! } : {}),
	};

	const authedHtmlProbe = await httpCall({ method: "GET", path: "/", headers: { ...authHeaders, "Accept-Encoding": "br, gzip" } });
	const stateProbe = await httpCall({ method: "GET", path: "/api/state", headers: authHeaders });
	const suggestProbe = await httpCall({ method: "GET", path: "/api/suggest?q=%2Flayer%20", headers: authHeaders });
	const layersProbe = await httpCall({ method: "GET", path: "/api/layers", headers: authHeaders });

	const http: Record<string, HttpMetric> = {
		"GET / (br)": await measureHttpEndpoint({ method: "GET", path: "/", headers: { ...authHeaders, "Accept-Encoding": "br, gzip" } }, 40),
		"GET / (304 ETag)": await measureHttpEndpoint(
			{ method: "GET", path: "/", headers: { ...authHeaders, "Accept-Encoding": "br, gzip", ...(authedHtmlProbe.etag ? { "If-None-Match": authedHtmlProbe.etag } : {}) } },
			40,
		),
		"GET /api/state": await measureHttpEndpoint({ method: "GET", path: "/api/state", headers: authHeaders }, 40),
		"GET /api/state (304 ETag)": await measureHttpEndpoint(
			{ method: "GET", path: "/api/state", headers: { ...authHeaders, ...(stateProbe.etag ? { "If-None-Match": stateProbe.etag } : {}) } },
			40,
		),
		"GET /api/suggest (/layer )": await measureHttpEndpoint({ method: "GET", path: "/api/suggest?q=%2Flayer%20", headers: authHeaders }, 40),
		"GET /api/suggest (304 ETag)": await measureHttpEndpoint(
			{ method: "GET", path: "/api/suggest?q=%2Flayer%20", headers: { ...authHeaders, ...(suggestProbe.etag ? { "If-None-Match": suggestProbe.etag } : {}) } },
			40,
		),
		"GET /api/layers": await measureHttpEndpoint({ method: "GET", path: "/api/layers", headers: authHeaders }, 20, 3),
		"GET /api/layers (304 ETag)": await measureHttpEndpoint(
			{ method: "GET", path: "/api/layers", headers: { ...authHeaders, ...(layersProbe.etag ? { "If-None-Match": layersProbe.etag } : {}) } },
			20,
			3,
		),
		"POST /api/input (/status)": await measureHttpEndpoint(
			{ method: "POST", path: "/api/input", headers: authHeaders, body: JSON.stringify({ text: "/status" }) },
			20,
			3,
		),
	};

	// 2. Wire Session (20-turn append + meta tick simulation on realistic 60-line history)
	const entries80 = buildRealisticEntries(80);
	const all80Lines = linesOf(entries80).map(serializeLineForSnapshot);
	const initialLines = all80Lines.slice(0, 60);
	const indexTimes: number[] = [];
	const patchTimes: number[] = [];

	let prevSnap: IndexedSnapshot = indexSnapshot(1, buildSnapshotObject(initialLines, 0));
	const fullSnapshotRawBytes = prevSnap.jsonBuf.length;
	const fullSnapshotBrBytes = compressDynamic(prevSnap.jsonBuf, "br").body.length;

	const appendRawSizes: number[] = [];
	const appendBrSizes: number[] = [];
	const metaRawSizes: number[] = [];
	let sessionOutboundRaw = fullSnapshotRawBytes;
	let sessionOutboundBr = fullSnapshotBrBytes;

	for (let turn = 0; turn < 20; turn++) {
		// Append 1 message (turn progress)
		const grown = all80Lines.slice(0, 60 + turn + 1);
		const snapObj = buildSnapshotObject(grown, turn * 2 + 1);
		const tIdx0 = performance.now();
		const nextSnap = indexSnapshot(turn * 2 + 2, snapObj);
		indexTimes.push(performance.now() - tIdx0);

		const tP0 = performance.now();
		const patch = computeSnapshotPatch(prevSnap, nextSnap);
		patchTimes.push(performance.now() - tP0);

		const patchBuf = Buffer.from(JSON.stringify(patch), "utf8");
		const patchBr = compressDynamic(patchBuf, "br").body;
		appendRawSizes.push(patchBuf.length);
		appendBrSizes.push(patchBr.length);
		sessionOutboundRaw += patchBuf.length;
		sessionOutboundBr += patchBr.length;
		prevSnap = nextSnap;

		// Metadata-only tick (e.g., running: false, header: ready)
		const metaObj = buildSnapshotObject(grown, turn * 2 + 2);
		const tIdx1 = performance.now();
		const metaSnap = indexSnapshot(turn * 2 + 3, metaObj);
		indexTimes.push(performance.now() - tIdx1);

		const tP1 = performance.now();
		const metaPatch = computeSnapshotPatch(prevSnap, metaSnap);
		patchTimes.push(performance.now() - tP1);

		const metaBuf = Buffer.from(JSON.stringify(metaPatch), "utf8");
		const metaBr = compressDynamic(metaBuf, "br").body;
		metaRawSizes.push(metaBuf.length);
		sessionOutboundRaw += metaBuf.length;
		sessionOutboundBr += metaBr.length;
		prevSnap = metaSnap;
	}

	const avg = (arr: number[]): number => Math.round(arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length));

	// 3. TUI Frame Render Benchmarks
	const entries60 = buildRealisticEntries(60);
	const entries120 = buildRealisticEntries(120);

	const cold60Times: number[] = [];
	let cold60Rows = 0;
	for (let i = 0; i < 15; i++) {
		const fresh = buildRealisticEntries(60);
		const t0 = performance.now();
		const res = renderTuiFullFrame(fresh, 100);
		cold60Times.push(performance.now() - t0);
		cold60Rows = res.totalRows;
	}
	const cold60FirstMs = r3(cold60Times[0] ?? 0);

	// Warm-JIT cold 60-entry frame: brand-new Entry[] instances with distinct widths after JIT warmup (true per-frame cold cost)
	const cold60WarmTimes: number[] = [];
	let cold60WarmRows = 0;
	for (let i = 0; i < 20; i++) {
		const fresh = buildRealisticEntries(60);
		const t0 = performance.now();
		const res = renderTuiFullFrame(fresh, 100);
		cold60WarmTimes.push(performance.now() - t0);
		cold60WarmRows = res.totalRows;
	}

	// Steady-state 60: repeated renders of the same immutable entries array (like typing / spinner ticks / scroll)
	renderTuiFullFrame(entries60, 100); // warmup
	const steady60Times: number[] = [];
	let steady60Rows = 0;
	for (let i = 0; i < 50; i++) {
		const t0 = performance.now();
		const res = renderTuiFullFrame(entries60, 100);
		steady60Times.push(performance.now() - t0);
		steady60Rows = res.totalRows;
	}

	// Steady-state 120: larger code-heavy session
	renderTuiFullFrame(entries120, 100); // warmup
	const steady120Times: number[] = [];
	let steady120Rows = 0;
	for (let i = 0; i < 30; i++) {
		const t0 = performance.now();
		const res = renderTuiFullFrame(entries120, 100);
		steady120Times.push(performance.now() - t0);
		steady120Rows = res.totalRows;
	}

	// Viewport resize alternating widths (100 <-> 84, exercises 16-variant per-line LRU)
	const resize60Times: number[] = [];
	let resize60Rows = 0;
	for (let i = 0; i < 30; i++) {
		const w = i % 2 === 0 ? 100 : 84;
		const t0 = performance.now();
		const res = renderTuiFullFrame(entries60, w);
		resize60Times.push(performance.now() - t0);
		resize60Rows = res.totalRows;
	}

	// True uncached viewport resize stress test: monotonic sweep w=120 -> 60 in 1-column steps (61 unique widths)
	const sweepEntries = buildRealisticEntries(60);
	const resizeSweepTimes: number[] = [];
	let sweepMinRows = Number.POSITIVE_INFINITY;
	let sweepMaxRows = 0;
	for (let w = 120; w >= 60; w--) {
		const t0 = performance.now();
		const res = renderTuiFullFrame(sweepEntries, w);
		resizeSweepTimes.push(performance.now() - t0);
		if (res.totalRows < sweepMinRows) sweepMinRows = res.totalRows;
		if (res.totalRows > sweepMaxRows) sweepMaxRows = res.totalRows;
	}

	// Active search highlighting across 60 entries
	const search60Times: number[] = [];
	let searchMatched = 0;
	for (let i = 0; i < 30; i++) {
		const t0 = performance.now();
		const res = renderTuiFullFrame(entries60, 100, "invariants");
		search60Times.push(performance.now() - t0);
		searchMatched = res.matchedEntries;
	}

	// 4. LayerStore incremental scan benchmarks
	const layers = await benchLayers();

	// 5. Bounded-memory check: fill caches to cap, then run two identical high-cardinality waves
	//    (unique per-pass text + monotonic 61-width sweeps + 40-turn snapshot sessions) to confirm flat heap plateau.
	const toMB = (bytes: number): number => r2(bytes / (1024 * 1024));
	const maybeGc = (): void => {
		const g = (globalThis as { gc?: () => void }).gc;
		if (typeof g === "function") g();
	};
	const gcEnabled = typeof (globalThis as { gc?: () => void }).gc === "function";
	const memPassesPerWave = 3;
	const memTurns = 40;
	let memPrevSnap = prevSnap;
	const runMemoryWave = (waveSeed: number): void => {
		for (let pass = 0; pass < memPassesPerWave; pass++) {
			const batch = buildRealisticEntries(60).map((e, idx) => {
				// Vary text slightly so messageRowsCache (cap 512) & WeakMap caches churn continuously.
				if (idx % 4 === 0) {
					return {
						...e,
						model: [{ role: "user", content: `Wave ${waveSeed} pass ${pass} entry ${idx}: bounded cache verification payload.` }],
					} as unknown as Entry;
				}
				return e;
			});
			for (let w = 120; w >= 60; w--) {
				renderTuiFullFrame(batch, w);
			}
		}
		for (let t = 0; t < memTurns; t++) {
			const grown = all80Lines.slice(0, Math.min(all80Lines.length, 40 + t));
			const next = indexSnapshot(500 + waveSeed * 100 + t, buildSnapshotObject(grown, t));
			computeSnapshotPatch(memPrevSnap, next);
			memPrevSnap = next;
		}
	};

	runMemoryWave(0); // Warm caches up to their eviction caps
	maybeGc();
	const memWarmCap = process.memoryUsage();
	runMemoryWave(1);
	maybeGc();
	const memWave1 = process.memoryUsage();
	runMemoryWave(2);
	maybeGc();
	const memWave2 = process.memoryUsage();

	// 6. Event-loop lag during mixed workload burst (TUI frames + snapshot indexing + live HTTP)
	const h = monitorEventLoopDelay({ resolution: 1 });
	h.enable();
	for (let i = 0; i < 20; i++) {
		renderTuiFullFrame(entries60, 100);
		const snap = indexSnapshot(100 + i, buildSnapshotObject(initialLines, i));
		computeSnapshotPatch(prevSnap, snap);
		prevSnap = snap;
		await httpCall({ method: "GET", path: "/api/state", headers: authHeaders });
	}
	h.disable();

	// 7. High-cardinality 220-turn working-set cache telemetry audit (zero synthetic pre-warming)
	const cacheTelemetry = await benchHighCardCacheSession();

	// 8. Core Infrastructure, Startup & Live SSE Wire Metrics
	const infra = await benchInfra();

	const nsToMs = (ns: number): number => r3(ns / 1e6);

	return {
		label,
		recordedAt: new Date().toISOString(),
		nodeVersion: process.version,
		http,
		wireSession: {
			turns: 20,
			fullSnapshotRawBytes,
			fullSnapshotBrBytes,
			avgAppendPatchRawBytes: avg(appendRawSizes),
			avgAppendPatchBrBytes: avg(appendBrSizes),
			avgMetaPatchRawBytes: avg(metaRawSizes),
			session20TurnOutboundRawBytes: sessionOutboundRaw,
			session20TurnOutboundBrBytes: sessionOutboundBr,
			snapshotIndexLatency: stats(indexTimes),
			snapshotPatchLatency: stats(patchTimes),
		},
		tui: {
			cold60: { ...stats(cold60Times), totalRows: cold60Rows, firstSampleMs: cold60FirstMs },
			cold60WarmJit: { ...stats(cold60WarmTimes), totalRows: cold60WarmRows },
			steady60: { ...stats(steady60Times), totalRows: steady60Rows },
			steady120: { ...stats(steady120Times), totalRows: steady120Rows },
			resize60: { ...stats(resize60Times), totalRows: resize60Rows },
			resizeSweep60: { ...stats(resizeSweepTimes), totalWidths: 61, minRows: sweepMinRows, maxRows: sweepMaxRows },
			search60: { ...stats(search60Times), matchedEntries: searchMatched },
		},
		layers,
		infra,
		memoryBounds: {
			gcEnabled,
			sweepPassesPerWave: memPassesPerWave,
			distinctWidths: 61,
			turnsSimulated: memTurns,
			warmCapHeapMB: toMB(memWarmCap.heapUsed),
			wave1HeapMB: toMB(memWave1.heapUsed),
			wave2HeapMB: toMB(memWave2.heapUsed),
			steadyDeltaHeapMB: r2(toMB(memWave2.heapUsed) - toMB(memWarmCap.heapUsed)),
			warmCapRssMB: toMB(memWarmCap.rss),
			wave1RssMB: toMB(memWave1.rss),
			wave2RssMB: toMB(memWave2.rss),
			steadyDeltaRssMB: r2(toMB(memWave2.rss) - toMB(memWarmCap.rss)),
		},
		eventLoopLag: {
			p50Ms: nsToMs(h.percentile(50)),
			p95Ms: nsToMs(h.percentile(95)),
			p99Ms: nsToMs(h.percentile(99)),
			maxMs: nsToMs(h.max),
			meanMs: nsToMs(h.mean),
		},
		cacheTelemetry,
	};
}

function formatMarkdownSection(r: BenchmarkReport): string {
	const lines: string[] = [];
	lines.push(`## Run: \`${r.label}\` (${r.recordedAt}, Node ${r.nodeVersion})`);
	lines.push("");
	lines.push("### 1. End-to-End Authenticated HTTP Latency & Wire Bytes");
	lines.push("| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |");
	lines.push("|---|---:|---|---:|---:|---:|---:|---:|");
	for (const [name, m] of Object.entries(r.http)) {
		lines.push(`| ${name} | ${m.status} | ${m.encoding} | ${r2(m.p50)} | ${r2(m.p95)} | ${r2(m.p99)} | ${m.reqBytes} | ${m.resWireBytes} |`);
	}
	lines.push("");
	lines.push("### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)");
	lines.push("| Metric | Value |");
	lines.push("|---|---:|");
	lines.push(`| Initial full snapshot (raw / br) | ${r.wireSession.fullSnapshotRawBytes} B / ${r.wireSession.fullSnapshotBrBytes} B |`);
	lines.push(`| Avg append-turn SSE patch (raw / br) | ${r.wireSession.avgAppendPatchRawBytes} B / ${r.wireSession.avgAppendPatchBrBytes} B |`);
	lines.push(`| Avg meta-tick SSE patch (raw) | ${r.wireSession.avgMetaPatchRawBytes} B |`);
	lines.push(`| Total 20-turn outbound wire bytes (raw / br) | ${r.wireSession.session20TurnOutboundRawBytes} B / ${r.wireSession.session20TurnOutboundBrBytes} B |`);
	lines.push(`| \`indexSnapshot\` latency (p50 / p95 / p99) | ${r2(r.wireSession.snapshotIndexLatency.p50)} / ${r2(r.wireSession.snapshotIndexLatency.p95)} / ${r2(r.wireSession.snapshotIndexLatency.p99)} ms |`);
	lines.push(`| \`computeSnapshotPatch\` latency (p50 / p95 / p99) | ${r2(r.wireSession.snapshotPatchLatency.p50)} / ${r2(r.wireSession.snapshotPatchLatency.p95)} / ${r2(r.wireSession.snapshotPatchLatency.p99)} ms |`);
	lines.push("");
	lines.push("### 3. TUI Frame Render Time (ms/frame)");
	lines.push("| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |");
	lines.push("|---|---:|---:|---:|---:|---:|");
	lines.push(`| Cold 60-entry frame incl. JIT first-paint (w=100) | ${r2(r.tui.cold60.p50)} | ${r2(r.tui.cold60.p95)} | ${r2(r.tui.cold60.p99)} | ${r2(r.tui.cold60.mean)} | ${r.tui.cold60.totalRows} rows (s0=${r2(r.tui.cold60.firstSampleMs)}ms) |`);
	lines.push(`| Cold 60-entry frame post-JIT (w=100) | ${r2(r.tui.cold60WarmJit.p50)} | ${r2(r.tui.cold60WarmJit.p95)} | ${r2(r.tui.cold60WarmJit.p99)} | ${r2(r.tui.cold60WarmJit.mean)} | ${r.tui.cold60WarmJit.totalRows} rows |`);
	lines.push(`| Steady-state 60-entry tick (w=100) | ${r2(r.tui.steady60.p50)} | ${r2(r.tui.steady60.p95)} | ${r2(r.tui.steady60.p99)} | ${r2(r.tui.steady60.mean)} | ${r.tui.steady60.totalRows} rows |`);
	lines.push(`| Steady-state 120-entry tick (w=100) | ${r2(r.tui.steady120.p50)} | ${r2(r.tui.steady120.p95)} | ${r2(r.tui.steady120.p99)} | ${r2(r.tui.steady120.mean)} | ${r.tui.steady120.totalRows} rows |`);
	lines.push(`| Viewport resize 60-entry cached (w=100↔84) | ${r2(r.tui.resize60.p50)} | ${r2(r.tui.resize60.p95)} | ${r2(r.tui.resize60.p99)} | ${r2(r.tui.resize60.mean)} | ${r.tui.resize60.totalRows} rows |`);
	lines.push(`| Monotonic resize sweep 60-entry uncached (w=120→60) | ${r2(r.tui.resizeSweep60.p50)} | ${r2(r.tui.resizeSweep60.p95)} | ${r2(r.tui.resizeSweep60.p99)} | ${r2(r.tui.resizeSweep60.mean)} | ${r.tui.resizeSweep60.totalWidths} widths (${r.tui.resizeSweep60.minRows}–${r.tui.resizeSweep60.maxRows} rows) |`);
	lines.push(`| Search-highlighted 60-entry frame | ${r2(r.tui.search60.p50)} | ${r2(r.tui.search60.p95)} | ${r2(r.tui.search60.p99)} | ${r2(r.tui.search60.mean)} | ${r.tui.search60.matchedEntries} matches |`);
	lines.push("");
	lines.push("### 4. LayerStore Scan & Event-Loop Lag");
	lines.push("| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |");
	lines.push("|---|---:|---:|---:|---:|");
	lines.push(`| \`LayerStore.brief()\` (80-file project) | ${r2(r.layers.briefLatency.p50)} | ${r2(r.layers.briefLatency.p95)} | ${r2(r.layers.briefLatency.p99)} | ${r2(r.layers.briefLatency.max)} |`);
	lines.push(`| \`LayerStore.status()\` (80-file project) | ${r2(r.layers.statusLatency.p50)} | ${r2(r.layers.statusLatency.p95)} | ${r2(r.layers.statusLatency.p99)} | ${r2(r.layers.statusLatency.max)} |`);
	lines.push(`| \`LayerStore.diff()\` (80-file project) | ${r2(r.layers.diffLatency.p50)} | ${r2(r.layers.diffLatency.p95)} | ${r2(r.layers.diffLatency.p99)} | ${r2(r.layers.diffLatency.max)} |`);
	lines.push(`| \`LayerStore.checkpoint()\` (80-file project) | ${r2(r.layers.checkpointLatency.p50)} | ${r2(r.layers.checkpointLatency.p95)} | ${r2(r.layers.checkpointLatency.p99)} | ${r2(r.layers.checkpointLatency.max)} |`);
	lines.push(`| Event-loop lag (mixed burst) | ${r2(r.eventLoopLag.p50Ms)} | ${r2(r.eventLoopLag.p95Ms)} | ${r2(r.eventLoopLag.p99Ms)} | ${r2(r.eventLoopLag.maxMs)} |`);
	lines.push("");
	lines.push("### 5. Memory & Cache Bounds Check");
	lines.push(`High-cardinality stress (${r.memoryBounds.gcEnabled ? "post-GC" : "no --expose-gc"}): warm-to-cap + 2 waves × (${r.memoryBounds.sweepPassesPerWave} passes × ${r.memoryBounds.distinctWidths} distinct widths = ${r.memoryBounds.sweepPassesPerWave * r.memoryBounds.distinctWidths} uncached 60-entry frames + ${r.memoryBounds.turnsSimulated}-turn snapshot session).`);
	lines.push("| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |");
	lines.push("|---|---:|---:|---:|---:|");
	lines.push(`| V8 \`heapUsed\` | ${r.memoryBounds.warmCapHeapMB} | ${r.memoryBounds.wave1HeapMB} | ${r.memoryBounds.wave2HeapMB} | ${r.memoryBounds.steadyDeltaHeapMB >= 0 ? "+" : ""}${r.memoryBounds.steadyDeltaHeapMB} |`);
	lines.push(`| Process \`rss\` | ${r2(r.memoryBounds.warmCapRssMB)} | ${r2(r.memoryBounds.wave1RssMB)} | ${r2(r.memoryBounds.wave2RssMB)} | ${r.memoryBounds.steadyDeltaRssMB >= 0 ? "+" : ""}${r.memoryBounds.steadyDeltaRssMB} |`);
	lines.push("");
	lines.push(`### 6. High-Cardinality Working-Set Cache Telemetry (${r.cacheTelemetry.turns} Turns × ${r.cacheTelemetry.streamingTicksPerTurn} Streaming Ticks)`);
	lines.push(`Overall weighted hit rate across active caches: **${r.cacheTelemetry.overallHitRatePct}%** (${r.cacheTelemetry.overallHits.toLocaleString()} hits / ${r.cacheTelemetry.overallMisses.toLocaleString()} misses).`);
	lines.push("| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |");
	lines.push("|---|---|---:|---:|---:|---:|---:|---:|");
	for (const c of r.cacheTelemetry.caches) {
		const sizeStr = c.size === null ? "WeakMap" : String(c.size);
		lines.push(`| \`${c.name}\` | ${c.policy} | ${c.maxCap} | ${sizeStr} | ${c.hits} | ${c.misses} | ${c.evictions} | ${c.hitRatePct}% |`);
	}
	lines.push("");
	lines.push("### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore");
	lines.push("| Subsystem Metric | Value / Latency |");
	lines.push("|---|---:|");
	lines.push(`| Cold \`openRuntime()\` | ${r.infra.openRuntimeMs} ms |`);
	lines.push(`| Cold \`startWeb()\` | ${r.infra.startWebMs} ms |`);
	lines.push(`| \`buildSnapshot\` (meta dirty, p50 / p95 / p99) | ${r2(r.infra.buildSnapshotMetaLatency.p50)} / ${r2(r.infra.buildSnapshotMetaLatency.p95)} / ${r2(r.infra.buildSnapshotMetaLatency.p99)} ms |`);
	lines.push(`| \`buildSnapshot\` (durable dirty, p50 / p95 / p99) | ${r2(r.infra.buildSnapshotDurableLatency.p50)} / ${r2(r.infra.buildSnapshotDurableLatency.p95)} / ${r2(r.infra.buildSnapshotDurableLatency.p99)} ms |`);
	lines.push(`| Live SSE \`/api/events\` 20-turn stream (${r.infra.liveSse20TurnEncoding}) | ${r.infra.liveSse20TurnWireBytes} B |`);
	lines.push(`| Live SSE event delivery (p50 / p95 / p99) | ${r2(r.infra.liveSseDeliveryLatency.p50)} / ${r2(r.infra.liveSseDeliveryLatency.p95)} / ${r2(r.infra.liveSseDeliveryLatency.p99)} ms |`);
	lines.push(`| Thinking parser 30-para trace (p50 / p95 / p99) | ${r2(r.infra.thinkingParse30ParaLatency.p50)} / ${r2(r.infra.thinkingParse30ParaLatency.p95)} / ${r2(r.infra.thinkingParse30ParaLatency.p99)} ms |`);
	lines.push(`| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | ${r2(r.infra.highlightCold4SamplesLatency.p50)} / ${r2(r.infra.highlightCold4SamplesLatency.p95)} / ${r2(r.infra.highlightCold4SamplesLatency.p99)} ms |`);
	lines.push(`| \`AkashicStore\` 50 inserts | ${r.infra.akashic50InsertMs} ms |`);
	lines.push(`| \`AkashicStore.searchMemories()\` (p50 / p95 / p99) | ${r2(r.infra.akashicSearchLatency.p50)} / ${r2(r.infra.akashicSearchLatency.p95)} / ${r2(r.infra.akashicSearchLatency.p99)} ms |`);
	lines.push(`| \`AkashicStore.listMemories()\` (p50 / p95 / p99) | ${r2(r.infra.akashicListLatency.p50)} / ${r2(r.infra.akashicListLatency.p95)} / ${r2(r.infra.akashicListLatency.p99)} ms |`);
	lines.push("");
	return lines.join("\n");
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const recordIdx = args.indexOf("--record");
	const label = recordIdx >= 0 && args[recordIdx + 1] ? args[recordIdx + 1]! : "adhoc";
	const report = await runBenchmarks(label);
	const md = formatMarkdownSection(report);
	console.log(md);

	if (recordIdx >= 0) {
		await fsp.mkdir("benchmarks", { recursive: true });
		await fsp.writeFile(join("benchmarks", `${label}.json`), JSON.stringify(report, null, 2) + "\n", "utf8");
		const metricsPath = join("benchmarks", "metrics.md");
		let existing = "";
		try {
			existing = await fsp.readFile(metricsPath, "utf8");
		} catch {
			existing = "# Piroboros Benchmark Metrics Log\n\nReproducible measurements collected via `npx --yes tsx benchmarks/bench.ts --record <label>`.\n\n";
		}
		await fsp.writeFile(metricsPath, existing + md + "\n---\n\n", "utf8");
	}
}

void main().catch((err) => {
	console.error("Benchmark failed:", err);
	process.exit(1);
});
