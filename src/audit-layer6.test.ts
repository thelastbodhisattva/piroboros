import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import { BroadcastCoordinator } from "./state/broadcast.ts";
import { transitionSseClient } from "./state/sse-client-fsm.ts";
import { tokenizeCode } from "./tui/highlight.ts";
import { deriveThinkingSteps, inferThinkingRole } from "./tui/thinking/parse.ts";
import { MEMO_MAX, StepMemo, ThinkingState } from "./tui/thinking/state.ts";
import { applySnapshotPatch, minifyJs, PATCH_DELETE_KEY } from "./web-perf.ts";
import { resolveWebBindConfig, startWeb } from "./web-server.ts";
import { renderWebHtml } from "./web-ui.ts";

function rawRequest(opts: {
	port: number;
	method: string;
	path: string;
	headers?: Record<string, string>;
	body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				host: "127.0.0.1",
				port: opts.port,
				method: opts.method,
				path: opts.path,
				headers: opts.headers,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
			},
		);
		req.on("error", reject);
		if (opts.body !== undefined) req.write(opts.body);
		req.end();
	});
}

describe("Layer 6 Security, Performance & FSM Divergence Hardening", () => {
	it("L6-C1 & L6-H1: cookie-safe authToken validation, ephemeral loopback session cookie (no static token leak), and security headers", async () => {
		assert.throws(
			() => resolveWebBindConfig({ host: "127.0.0.1", authToken: "bad; Path=/; Secure" }, {}),
			/authToken|token/i,
			"Cookie-unsafe authToken characters must be rejected",
		);

		const home = mkdtempSync(join(tmpdir(), "piro-l6-c1-"));
		const srv = await startWeb({ host: "127.0.0.1", port: 0, authToken: "loopback-secret-token", home });
		try {
			// Unauthenticated GET / when authToken is explicitly set must NOT mint session cookies
			const unauthRoot = await rawRequest({ port: srv.port, method: "GET", path: "/", headers: { Host: `127.0.0.1:${srv.port}` } });
			assert.equal(unauthRoot.status, 200);
			assert.equal(unauthRoot.headers["set-cookie"], undefined, "Unauthenticated GET / with configured authToken must NOT auto-mint session cookie");
			assert.equal(unauthRoot.headers["x-content-type-options"], "nosniff");
			assert.equal(unauthRoot.headers["x-frame-options"], "DENY");
			assert.equal(unauthRoot.headers["referrer-policy"], "no-referrer");
			assert.ok(typeof unauthRoot.headers["content-security-policy"] === "string" && unauthRoot.headers["content-security-policy"].length > 0);

			// Unauthenticated /api/state must fail closed (401)
			const unauthApi = await rawRequest({ port: srv.port, method: "GET", path: "/api/state", headers: { Host: `127.0.0.1:${srv.port}` } });
			assert.equal(unauthApi.status, 401);
			assert.equal(unauthApi.headers["x-content-type-options"], "nosniff");
			assert.equal(unauthApi.headers["x-frame-options"], "DENY");

			// Authenticated GET / with Bearer authToken mints an EPHEMERAL session cookie (never static authToken)
			const authRoot = await rawRequest({
				port: srv.port,
				method: "GET",
				path: "/",
				headers: { Host: `127.0.0.1:${srv.port}`, Authorization: "Bearer loopback-secret-token" },
			});
			assert.equal(authRoot.status, 200);
			const cookies = ([] as string[]).concat(authRoot.headers["set-cookie"] ?? []);
			const sess = cookies.find((c) => c.startsWith("piroboros_session=")) ?? "";
			assert.ok(sess.length > 0, "Bearer-authenticated GET / must issue session cookie");
			assert.equal(sess.includes("loopback-secret-token"), false, "Set-Cookie must NEVER leak raw static authToken");
		} finally {
			await srv.close();
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("L6-C2 & L6-L1: server & client merge-patch delete $del keys safely, reject prototype pollution, and minifyJs handles nested template braces", () => {
		// Server-side prototype pollution guard in applySnapshotPatch
		const cleanBase = { lines: [], running: false } as Record<string, unknown>;
		const protoDelta = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
		applySnapshotPatch(cleanBase as never, {
			t: "p",
			rev: 2,
			b: 1,
			p: JSON.parse('{"__proto__":{"pollutedTop":true}}'),
			m: { nested: protoDelta },
		} as never);
		assert.equal(({} as Record<string, unknown>).polluted, undefined, "Server applySnapshotPatch must not pollute Object.prototype");
		assert.equal(({} as Record<string, unknown>).pollutedTop, undefined, "Server applySnapshotPatch p must not pollute Object.prototype");

		// Client HTML JS must extract and run applyMergePatch & embed shared FSM transitions cleanly
		const html = renderWebHtml();
		assert.ok(html.includes(PATCH_DELETE_KEY));
		// Check that client applyMergePatch deletes array keys under delta[DELETE_SENTINEL] rather than checking val === DELETE_SENTINEL
		const fnMatch = /function applyMergePatch\s*\([^)]*\)\s*\{[\s\S]*?\n      \}/u.exec(html);
		assert.ok(fnMatch !== null, "Expected applyMergePatch in rendered HTML");
		const sandbox = {
			DELETE_SENTINEL: PATCH_DELETE_KEY,
			isSafePatchKey: (k: string) => k !== "__proto__" && k !== "constructor" && k !== "prototype",
		};
		vm.createContext(sandbox);
		const applyMergePatch = vm.runInContext(`(${fnMatch[0]})`, sandbox) as (t: Record<string, unknown>, d: Record<string, unknown>) => Record<string, unknown>;
		const merged = applyMergePatch({ a: 1, b: 2 }, { [PATCH_DELETE_KEY]: ["a"], c: 3 });
		assert.equal("a" in merged, false, "Client applyMergePatch must delete keys listed in $del array");
		assert.equal(PATCH_DELETE_KEY in merged, false, "Client applyMergePatch must not copy $del sentinel array as property");
		assert.equal(merged.b, 2);
		assert.equal(merged.c, 3);

		// minifyJs nested object inside template literal
		const src = "const x = `${fn({ a: 1 })} after`; const y = 2;";
		const minified = minifyJs(src);
		assert.ok(minified.includes("`${fn({a:1})} after`") || minified.includes("`${fn({ a: 1 })} after`"), `minifyJs broke template literal braces: ${minified}`);
	});

	it("L6-H2: eliminate O(N^2) CPU/ReDoS freezes in thinking parse.ts and highlight.ts", () => {
		const t0 = performance.now();
		deriveThinkingSteps([{ contentIndex: 0, text: "passed after ".repeat(4_000) }]);
		deriveThinkingSteps([{ contentIndex: 0, text: "error ".repeat(4_000) }]);
		inferThinkingRole("list ".repeat(4_000));
		const parseMs = performance.now() - t0;
		assert.ok(parseMs < 200, `Thinking parser took ${parseMs.toFixed(1)}ms on adversarial input (expected <200ms linear time)`);

		const t1 = performance.now();
		tokenizeCode("${".repeat(12_000), "bash");
		const hlMs = performance.now() - t1;
		assert.ok(hlMs < 150, `Shell syntax highlighter took ${hlMs.toFixed(1)}ms on adversarial input (expected <150ms linear time)`);
	});

	it("L6-H3 & L6-M1: malformed JSON returns 400 (not 500), oversized checkpoint note rejected, and oversized body returns 413", async () => {
		const home = mkdtempSync(join(tmpdir(), "piro-l6-h3-"));
		const srv = await startWeb({ port: 0, home });
		try {
			const g1 = await rawRequest({ port: srv.port, method: "GET", path: "/", headers: { Host: `127.0.0.1:${srv.port}` } });
			const cookies = ([] as string[]).concat(g1.headers["set-cookie"] ?? []);
			const sess = cookies.find((c) => c.startsWith("piroboros_session="))!.split(";", 1)[0]!;
			const csrf = cookies.find((c) => c.startsWith("piroboros_csrf="))!.split(";", 1)[0]!;
			const csrfTok = csrf.slice("piroboros_csrf=".length);
			const headers = {
				Host: `127.0.0.1:${srv.port}`,
				Cookie: `${sess}; ${csrf}`,
				"X-Piroboros-Token": csrfTok,
				"Content-Type": "application/json",
			};

			const badJson = await rawRequest({ port: srv.port, method: "POST", path: "/api/input", headers, body: "{not json" });
			assert.equal(badJson.status, 400, "Malformed JSON POST must return 400 Bad Request, not 500");

			const hugeNote = await rawRequest({
				port: srv.port,
				method: "POST",
				path: "/api/layers/checkpoint",
				headers,
				body: JSON.stringify({ note: "x".repeat(5_000) }),
			});
			assert.equal(hugeNote.status, 400, "Oversized checkpoint note must return 400");

			const hugeBody = await rawRequest({
				port: srv.port,
				method: "POST",
				path: "/api/input",
				headers,
				body: JSON.stringify({ text: "a".repeat(300_000) }),
			});
			assert.equal(hugeBody.status, 413, "Oversized POST body must return 413 Payload Too Large");
		} finally {
			await srv.close();
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("L6-M2 & ThinkingStreamCache & UiDrawerSync: fix existing FSM divergences & enforce ThinkingStreamCache/UiDrawerSync invariants", async () => {
		// 1. SseClientSync: reject negative rev in resync_ok
		const negResync = transitionSseClient(
			{ phase: "resyncing", rev: -1, epoch: "e1", requestId: 1, nextRequestId: 2 },
			{ type: "resync_ok", requestId: 1, rev: -5, epoch: "e1" },
		);
		assert.equal(negResync.effect.kind, "none");
		assert.notEqual(negResync.state.phase, "synced");

		// 2. Web UI embeds shared ChatSearch / History / Drawer FSMs and avoids null->0 rev / missing baseRev coercions
		const html = renderWebHtml();
		assert.ok(html.includes("function transitionChatSearch"), "Web UI must embed shared transitionChatSearch FSM");
		assert.ok(html.includes("function transitionHistory"), "Web UI must embed shared transitionHistory FSM");
		assert.ok(html.includes("function transitionDrawer"), "Web UI must embed shared transitionDrawer FSM");
		assert.ok(html.includes("function transitionUiDrawer"), "Web UI must embed shared transitionUiDrawer FSM");
		assert.equal(html.includes("const baseRev = typeof msg.b === \"number\" ? msg.b : sseState.rev;"), false, "Missing msg.b must not coerce to sseState.rev");

		// 3. BroadcastCoordinator: cachedRev never lags behind clientRev after mid-build invalidation + connect()
		let buildCount = 0;
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((r) => { releaseFirst = r; });
		const sent: string[] = [];
		const bc = new BroadcastCoordinator<{ rev: number; snapshot: Record<string, unknown> }, string>({
			minIntervalMs: 5,
			build: async () => {
				buildCount += 1;
				if (buildCount === 1) await firstGate;
				return { rev: buildCount, snapshot: { n: buildCount } };
			},
			diff: (prev, next) => (prev && prev.snapshot.n === next.snapshot.n ? null : { t: "p", rev: next.rev, p: next.snapshot }),
			send: (_c, f) => { sent.push(f); return true; },
		});
		const pConnect = bc.connect("c1");
		await new Promise((r) => setTimeout(r, 5));
		bc.markDirty("durable", true);
		releaseFirst();
		await pConnect;
		assert.ok(bc.state().cachedRev >= 1, "BroadcastCoordinator cachedRev must stay coherent across mid-build invalidation");
		bc.close();

		// 4. ThinkingStreamCache: LiveNeverEvictsFinal + ClearGlobalInherits + ContentAddressedCache
		let now = 1_000;
		const memo = new StepMemo(() => now);
		memo.steps(1, "entry-1", [{ contentIndex: 0, text: "First I should verify foo.ts passes." }], false);
		// Flood live streaming cache beyond MEMO_MAX without evicting final entry-1!
		for (let i = 0; i < MEMO_MAX + 50; i += 1) {
			now += 200;
			memo.steps(1, `live:attempt-${i}`, [{ contentIndex: 0, text: `Streaming step ${i} reading bar.ts.` }], true);
		}
		const afterFloodDerives = memo.derives;
		memo.steps(1, "entry-1", [{ contentIndex: 0, text: "First I should verify foo.ts passes." }], false);
		assert.equal(memo.derives, afterFloodDerives, "Live streaming churn must NEVER evict final cached entries");

		// Equal-length different content at same (conv, id, blockIndex) must NOT collide!
		memo.steps(1, "entry-len", [{ contentIndex: 0, text: "Check alpha.ts now." }], false);
		const dLen1 = memo.derives;
		memo.steps(1, "entry-len", [{ contentIndex: 0, text: "Check omega.ts now." }], false);
		assert.equal(memo.derives, dLen1 + 1, "Equal-length distinct thinking text must be content-addressed and never collide");

		// setGlobal('clear') must clear session override so subsequent global read applies
		let globalVal: "collapsed" | "summary" | "expanded" | undefined = "summary";
		const ts = new ThinkingState({
			global: () => globalVal,
			write: (v) => { globalVal = v === "clear" ? undefined : v; },
		});
		ts.set("expanded");
		ts.setGlobal("clear");
		globalVal = "collapsed";
		assert.equal(ts.mode(), "collapsed", "setGlobal('clear') must clear session override so updated global applies");
	});
});
