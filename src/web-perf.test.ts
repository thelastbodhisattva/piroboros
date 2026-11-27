import test from "node:test";
import assert from "node:assert/strict";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
	applySnapshotPatch,
	compressDynamic,
	compressStatic,
	computeSnapshotPatch,
	decodeCompactCode,
	encodeCompactSegments,
	etagMatches,
	indexSnapshot,
	LruCache,
	makeEtag,
	minifyCss,
	minifyJs,
	minifyWebHtml,
	negotiateEncoding,
	SegmentedLruCache,
} from "./web-perf.ts";
import { getCacheStats, resetAllCacheStats } from "./cache-telemetry.ts";
import { renderMessageSegments } from "./tui/highlight.ts";
import { renderWebHtml } from "./web-ui.ts";

test("LruCache evicts least-recently-used entry and refreshes on get", () => {
	const cache = new LruCache<string, number>(2);
	cache.set("a", 1);
	cache.set("b", 2);
	assert.equal(cache.get("a"), 1); // 'a' becomes MRU, 'b' is LRU
	cache.set("c", 3); // evicts 'b'
	assert.equal(cache.get("b"), undefined);
	assert.equal(cache.get("a"), 1);
	assert.equal(cache.get("c"), 3);
	assert.equal(cache.size, 2);
});

test("negotiateEncoding prefers br > gzip > identity and respects q=0", () => {
	assert.equal(negotiateEncoding("gzip, deflate, br"), "br");
	assert.equal(negotiateEncoding("gzip, deflate"), "gzip");
	assert.equal(negotiateEncoding("br;q=0, gzip;q=0.8"), "gzip");
	assert.equal(negotiateEncoding("br;q=0.5, gzip;q=1.0"), "gzip");
	assert.equal(negotiateEncoding("br;q=0, gzip;q=0"), "identity");
	assert.equal(negotiateEncoding(undefined), "identity");
});

test("etagMatches handles strong, weak, wildcard, and comma lists", () => {
	const tag = makeEtag(Buffer.from("hello world"));
	assert.equal(etagMatches(tag, tag), true);
	assert.equal(etagMatches(`W/${tag}`, tag), true);
	assert.equal(etagMatches(`"other", ${tag}`, tag), true);
	assert.equal(etagMatches("*", tag), true);
	assert.equal(etagMatches('"mismatch"', tag), false);
	assert.equal(etagMatches(undefined, tag), false);
});

test("compressStatic and compressDynamic round-trip cleanly", () => {
	const raw = Buffer.from("piroboros ".repeat(200), "utf8");
	const asset = compressStatic(raw);
	assert.ok(asset.br.length < raw.length);
	assert.ok(asset.gzip.length < raw.length);
	assert.deepEqual(brotliDecompressSync(asset.br), raw);
	assert.deepEqual(gunzipSync(asset.gzip), raw);

	const dynBr = compressDynamic(raw, "br");
	assert.equal(dynBr.encoding, "br");
	assert.deepEqual(brotliDecompressSync(dynBr.body), raw);

	// Tiny payloads skip compression
	const tiny = Buffer.from('{"ok":true}');
	const dynTiny = compressDynamic(tiny, "br");
	assert.equal(dynTiny.encoding, "identity");
	assert.deepEqual(dynTiny.body, tiny);
});

test("minifyCss and minifyJs preserve semantics and regexes/strings", () => {
	const css = "/* comment */\n.a {\n  color: var(--fg);\n  width: calc(100% - 10px);\n}\n";
	assert.equal(minifyCss(css), ".a{color:var(--fg);width:calc(100% - 10px)}");

	const js = [
		"// top comment",
		"const re = /https?:\\/\\/[^/]+/g; /* inline */",
		'const url = "http://localhost:3000//keep";',
		"const tpl = `a ${1 + 2} // keep`;",
		"const ratio = 10 / 2;",
		"return [re.test(url), tpl, ratio];",
	].join("\n");
	const min = minifyJs(js);
	assert.ok(!min.includes("top comment"));
	assert.ok(!min.includes("inline"));
	assert.ok(min.includes("http://localhost:3000//keep"));
	const fn = new Function(min);
	assert.deepEqual(fn(), [true, "a 3 // keep", 5]);
});

test("minifyWebHtml produces valid executable inline scripts and reduces HTML size substantially", () => {
	const rawHtml = renderWebHtml();
	const minHtml = minifyWebHtml(rawHtml);
	assert.ok(minHtml.length < rawHtml.length * 0.85, `expected minHtml (${minHtml.length}) < 85% of rawHtml (${rawHtml.length})`);

	const scripts = [...minHtml.matchAll(/<script>([\s\S]*?)<\/script>/gu)].map((m) => m[1]!);
	assert.ok(scripts.length >= 2, "expected inline scripts to remain intact");
	for (const script of scripts) {
		assert.doesNotThrow(() => new Function(script), "minified script must parse as valid JS");
	}
});

test("encodeCompactSegments shrinks payload dramatically and round-trips exact code text", () => {
	const sample = [
		"Review this snippet:",
		"```ts",
		"// comment line",
		'export function greet(name: string, n = 42): string {',
		'  return `${name}: ${n}`;',
		"}",
		"```",
	].join("\n");
	const segments = renderMessageSegments(sample);
	const compact = encodeCompactSegments(segments);
	const rawJsonLen = JSON.stringify(segments).length;
	const compactJsonLen = JSON.stringify(compact).length;
	assert.ok(compactJsonLen < rawJsonLen * 0.45, `expected compact (${compactJsonLen}) < 45% of raw (${rawJsonLen})`);

	const codeTuple = compact.find((s) => Array.isArray(s));
	assert.ok(Array.isArray(codeTuple));
	assert.equal(codeTuple[0], "typescript");
	const reconstructed = decodeCompactCode(codeTuple[1]);
	assert.equal(
		reconstructed,
		'// comment line\nexport function greet(name: string, n = 42): string {\n  return `${name}: ${n}`;\n}',
	);
});

test("computeSnapshotPatch detects no-op, minimal single-field patch, and append-only lines delta", () => {
	const base = {
		header: { words: "ready", color: "#3DDC97" },
		notes: ["note 1"],
		lines: [
			{ key: "k1", role: "user", text: "hello" },
			{ key: "k2", role: "assistant", body: "hi" },
		],
		overlay: { request: { kind: "confirm" } } as unknown,
	};
	const idx1 = indexSnapshot(1, base);
	const idx1Clone = indexSnapshot(2, structuredClone(base));
	assert.equal(computeSnapshotPatch(idx1, idx1Clone), null);

	// Change only notes and remove overlay
	const next2 = { ...base, notes: ["note 1", "note 2"], overlay: undefined };
	const idx2 = indexSnapshot(3, next2);
	const patch2 = computeSnapshotPatch(idx1, idx2);
	assert.ok(patch2 !== null);
	assert.equal(patch2.t, "p");
	assert.equal(patch2.rev, 3);
	assert.deepEqual(patch2.p, { notes: ["note 1", "note 2"] });
	assert.deepEqual(patch2.d, ["overlay"]);
	assert.equal(patch2.la, undefined);
	assert.equal("overlay" in applySnapshotPatch(base, patch2), false);

	// Append a new chat line (pure append -> la delta, no full lines resend!)
	const next3 = {
		...next2,
		lines: [...base.lines, { key: "k3", role: "user", text: "follow-up" }],
	};
	const idx3 = indexSnapshot(4, next3);
	const patch3 = computeSnapshotPatch(idx2, idx3);
	assert.ok(patch3 !== null);
	assert.deepEqual(patch3.p, {});
	assert.deepEqual(patch3.la, [{ key: "k3", role: "user", text: "follow-up" }]);
});

test("single-pass indexSnapshot matches JSON.stringify byte-for-byte and nested merge-patch round-trips cleanly", () => {
	const s1 = {
		header: { color: "#3DDC97", words: "ready" },
		session: {
			main: "google/gemini-2.5-pro",
			thinking: "medium",
			viewBytes: 24_500,
			viewMax: 128_000,
			layers: { branch: "main", commitsCount: 2, dirtyCount: 0, headId: 2 },
		},
		lines: [
			{ key: "1", role: "user", text: "hi" },
			{ key: "2", role: "assistant", body: "hello" },
		],
	};
	const i1 = indexSnapshot(1, s1);
	assert.equal(i1.jsonBuf.toString("utf8"), JSON.stringify(s1));

	const s2 = {
		header: { color: "#3DDC97", words: "working" },
		session: {
			main: "google/gemini-2.5-pro",
			thinking: "medium",
			viewBytes: 24_920,
			viewMax: 128_000,
			layers: { branch: "main", commitsCount: 2, dirtyCount: 1, headId: 2 },
		},
		lines: s1.lines,
	};
	const i2 = indexSnapshot(2, s2);
	assert.equal(i2.jsonBuf.toString("utf8"), JSON.stringify(s2));

	const patch = computeSnapshotPatch(i1, i2);
	assert.ok(patch !== null);
	assert.ok(patch.m?.session !== undefined, "expected nested merge-patch for session");
	assert.deepEqual(patch.m?.session, { viewBytes: 24_920, layers: { dirtyCount: 1 } });
	assert.deepEqual(applySnapshotPatch(s1, patch), s2);
});

test("F-10: computeSnapshotPatch & applySnapshotPatch preserve explicit JSON null values while deleting removed keys", () => {
	const s1 = {
		session: {
			layers: { branch: "main", headId: 2 as number | null },
			workspace: { hold: "abc" as string | null, holdLabel: "Held note" as string | null },
			ephemeral: "remove-me",
		},
		topNull: "initial" as string | null,
		topRemoved: 42,
	};
	const s2 = {
		session: {
			layers: { branch: "main", headId: null },
			workspace: { hold: null, holdLabel: null },
		},
		topNull: null,
	};

	const idx1 = indexSnapshot<Record<string, unknown>>(1, s1);
	const idx2 = indexSnapshot<Record<string, unknown>>(2, s2);
	const patch = computeSnapshotPatch(idx1, idx2);
	assert.ok(patch !== null);

	const merged = applySnapshotPatch(s1, patch) as unknown as typeof s2 & Record<string, unknown>;
	assert.equal("headId" in merged.session.layers, true, "Explicit headId: null key must remain present");
	assert.equal(merged.session.layers.headId, null, "headId: 2 -> null must remain null (never undefined)");
	assert.equal("hold" in merged.session.workspace && merged.session.workspace.hold, null);
	assert.equal("holdLabel" in merged.session.workspace && merged.session.workspace.holdLabel, null);
	assert.equal("topNull" in merged && merged.topNull, null);
	assert.equal("ephemeral" in merged.session, false, "Deleted nested key must still be removed");
	assert.equal("topRemoved" in merged, false, "Deleted top-level key must still be removed");
	assert.deepEqual(merged, s2);
});

test("F-25.1: SegmentedLruCache(4) holds 4 entries and records exactly 1 eviction across 5 distinct inserts", () => {
	resetAllCacheStats();
	const slru = new SegmentedLruCache<string, number>(4, { name: "test.f25.slru4", file: "src/web-perf.test.ts" });
	for (let i = 1; i <= 5; i++) {
		slru.set(`k${i}`, i);
	}
	const stats = getCacheStats("test.f25.slru4");
	assert.equal(slru.size, 4, `SegmentedLruCache(4) must retain full capacity 4, got ${slru.size}`);
	assert.equal(stats?.evictions, 1, `Expected exactly 1 eviction for 5 inserts into cap 4, got ${stats?.evictions}`);
});

test("F-25.2: indexSnapshot reflects badge/tl changes on mutated & fresh lines and reuses cache on fresh identical lines", () => {
	resetAllCacheStats();
	const lineObj: { key: string } & Record<string, unknown> = {
		key: "r1",
		role: "report",
		member: "samaela",
		text: "Review complete",
		badge: { state: "done", duration: "10s" },
		tl: ["step 1"],
	};
	const idx1 = indexSnapshot(1, { lines: [lineObj] });

	// Mutate badge and tl on same object AND verify fresh copy with edited badge/tl
	lineObj.badge = { state: "failed", duration: "22s" };
	lineObj.tl = ["step 1", "step 2"];
	const idx2 = indexSnapshot(2, { lines: [lineObj] });
	assert.notEqual(computeSnapshotPatch(idx1, idx2), null, "Mutating badge/tl must produce a non-null snapshot patch");
	assert.match(idx2.jsonBuf.toString("utf8"), /"failed"/);
	assert.match(idx2.jsonBuf.toString("utf8"), /step 2/);

	// Fresh cloned object with identical fields MUST hit web.lineJsonMemo rather than always missing!
	const clonedLine = {
		key: "r1",
		role: "report",
		member: "samaela",
		text: "Review complete",
		badge: { state: "failed", duration: "22s" },
		tl: ["step 1", "step 2"],
	};
	const beforeHits = getCacheStats("web.lineJsonMemo")?.hits ?? 0;
	const idx3 = indexSnapshot(3, { lines: [clonedLine] });
	const afterHits = getCacheStats("web.lineJsonMemo")?.hits ?? 0;
	assert.equal(idx3.jsonBuf.toString("utf8"), idx2.jsonBuf.toString("utf8"));
	assert.ok(afterHits > beforeHits, `Expected fresh cloned WebLine to hit web.lineJsonMemo (${beforeHits} -> ${afterHits})`);
});

test("Zero shadow FSMs: web-ui.ts embeds shared sse-client-fsm.ts and input-fsm.ts functions directly", () => {
	const html = renderWebHtml();
	assert.equal(html.includes("function stepSseClient"), false, "web-ui.ts must NOT maintain a hand-copied stepSseClient shadow FSM");
	assert.equal(html.includes("function transitionSseClient"), true, "web-ui.ts MUST embed transitionSseClient from sse-client-fsm.ts");
	assert.equal(html.includes("function resolveEscapeAction"), true, "web-ui.ts MUST embed resolveEscapeAction from input-fsm.ts");
});

test("F-28: minifyCss preserves descendant pseudo-selectors, quoted strings, and url() payloads", () => {
	assert.equal(
		minifyCss('.foo :hover, .bar ::before { content: "a : b"; background: url("x : y.png"); }'),
		'.foo :hover,.bar ::before{content:"a : b";background:url("x : y.png")}',
	);
	assert.equal(
		minifyCss("@media (max-width: 900px) { .nav :focus { margin: calc(100% - 10px); content: 'k : v'; } }"),
		"@media (max-width:900px){.nav :focus{margin:calc(100% - 10px);content:'k : v'}}",
	);
});

