import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	DEFAULT_HOST,
	isLoopbackHost,
	resolveWebBindConfig,
	startWeb,
} from "./web-server.ts";

// Minimal 1x1 PNG (68 bytes)
const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

async function findFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = createNetServer();
		srv.unref();
		srv.on("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr !== null ? addr.port : 0;
			srv.close(() => resolve(port));
		});
	});
}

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

test("F-02: spawned web-server defaults to 127.0.0.1 and rejects Host rebinding, unauthenticated API reads, and CSRF requests", async () => {
	const port = await findFreePort();
	const home = mkdtempSync(join(tmpdir(), "piro-web-red-"));
	const childEnv: NodeJS.ProcessEnv = { ...process.env, PIROBOROS_PORT: String(port), PIROBOROS_HOME: home };
	delete childEnv.NODE_TEST_CONTEXT;
	delete childEnv.PIROBOROS_WEB_NO_AUTOSTART;
	delete childEnv.PIROBOROS_HOST;
	delete childEnv.PIROBOROS_ALLOW_REMOTE;
	delete childEnv.PIROBOROS_WEB_TOKEN;

	const child = spawn(process.execPath, ["--experimental-strip-types", "src/web-server.ts"], {
		cwd: process.cwd(),
		env: childEnv,
		stdio: ["ignore", "pipe", "pipe"],
	});

	try {
		const listenLine = await new Promise<string>((resolve, reject) => {
			let out = "";
			let err = "";
			const timer = setTimeout(() => {
				reject(new Error(`Timed out waiting for web server listen line. stdout=${out} stderr=${err}`));
			}, 15_000);
			child.stdout.on("data", (chunk: Buffer) => {
				out += chunk.toString("utf8");
				const line = out.split(/\r?\n/).find((l) => l.includes("listening on http://"));
				if (line !== undefined) {
					clearTimeout(timer);
					resolve(line);
				}
			});
			child.stderr.on("data", (chunk: Buffer) => {
				err += chunk.toString("utf8");
			});
			child.on("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`Web server exited early (${code}). stdout=${out} stderr=${err}`));
			});
		});

		assert.match(listenLine, new RegExp(`http://127\\.0\\.0\\.1:${port}\\b`), `Must bind 127.0.0.1 by default, got: ${listenLine}`);

		// Host header DNS rebinding must return 403
		const rebind = await rawRequest({
			port,
			method: "GET",
			path: "/api/state",
			headers: { Host: `evil.example:${port}` },
		});
		assert.equal(rebind.status, 403, `Expected 403 on Host rebind, got ${rebind.status}`);

		// Unauthenticated API access must return 401
		const unauthState = await rawRequest({
			port,
			method: "GET",
			path: "/api/state",
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(unauthState.status, 401, `Expected 401 on unauthenticated GET /api/state, got ${unauthState.status}`);

		const unauthLayer = await rawRequest({
			port,
			method: "POST",
			path: "/api/layers/checkpoint",
			headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
			body: JSON.stringify({ note: "x" }),
		});
		assert.equal(unauthLayer.status, 401, `Expected 401 on unauthenticated POST /api/layers/checkpoint, got ${unauthLayer.status}`);

		// Cross-origin text/plain POST must be rejected (403/415/401 — specifically test with valid session cookie if available)
		const homePage = await rawRequest({
			port,
			method: "GET",
			path: "/",
			headers: { Host: `127.0.0.1:${port}` },
		});
		assert.equal(homePage.status, 200);
		const setCookies = ([] as string[]).concat(homePage.headers["set-cookie"] ?? []);
		const sessionPair = setCookies.map((c) => c.split(";", 1)[0]!).find((c) => c.startsWith("piroboros_session="));
		assert.ok(sessionPair, "GET / on loopback must issue piroboros_session cookie");

		const crossTextPlain = await rawRequest({
			port,
			method: "POST",
			path: "/api/input",
			headers: {
				Host: `127.0.0.1:${port}`,
				Origin: "https://evil.example",
				"Content-Type": "text/plain",
				Cookie: sessionPair,
			},
			body: '{"text":"hi"}',
		});
		assert.ok(crossTextPlain.status === 403 || crossTextPlain.status === 415, `Expected 403/415 on cross-origin text/plain, got ${crossTextPlain.status}`);
	} finally {
		child.kill("SIGKILL");
		await new Promise((r) => child.once("exit", r));
		rmSync(home, { recursive: true, force: true });
	}
});

test("F-02: resolveWebBindConfig enforces remote opt-in and authToken; remote GET / does not auto-mint session cookie", async () => {
	assert.equal(DEFAULT_HOST, "127.0.0.1");
	assert.equal(isLoopbackHost("127.0.0.1"), true);
	assert.equal(isLoopbackHost("localhost"), true);
	assert.equal(isLoopbackHost("::1"), true);
	assert.equal(isLoopbackHost("0.0.0.0"), false);

	const def = resolveWebBindConfig({}, {});
	assert.equal(def.host, "127.0.0.1");
	assert.equal(def.remote, false);

	assert.throws(() => resolveWebBindConfig({ host: "0.0.0.0" }, {}), /allowRemote/i);
	assert.throws(() => resolveWebBindConfig({ host: "0.0.0.0", allowRemote: true }, {}), /authToken/i);
	assert.throws(() => resolveWebBindConfig({ host: "0.0.0.0", allowRemote: true, authToken: "   " }, {}), /authToken/i);

	const remoteOk = resolveWebBindConfig({ host: "0.0.0.0", port: 0, allowRemote: true, authToken: "remote-secret-xyz" }, {});
	assert.equal(remoteOk.remote, true);
	assert.equal(remoteOk.authToken, "remote-secret-xyz");

	const home = mkdtempSync(join(tmpdir(), "piro-web-remote-"));
	const srv = await startWeb({ host: "0.0.0.0", port: 0, allowRemote: true, authToken: "remote-secret-xyz", home });
	try {
		const htmlRes = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/",
			headers: { Host: `127.0.0.1:${srv.port}` },
		});
		assert.equal(htmlRes.status, 200);
		assert.equal(htmlRes.headers["set-cookie"], undefined, "Remote bind must not auto-mint session cookie on unauthenticated GET /");

		const apiNoAuth = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/api/state",
			headers: { Host: `127.0.0.1:${srv.port}` },
		});
		assert.equal(apiNoAuth.status, 401);

		const apiBearer = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/api/state",
			headers: { Host: `127.0.0.1:${srv.port}`, Authorization: "Bearer remote-secret-xyz" },
		});
		assert.equal(apiBearer.status, 200);
	} finally {
		await srv.close();
		rmSync(home, { recursive: true, force: true });
	}
});

test("F-02: loopback cookie + CSRF flow works end-to-end across /api/state, /api/appearance, /api/background, and rejects CSRF bypasses", async () => {
	const home = mkdtempSync(join(tmpdir(), "piro-web-csrf-"));
	const srv = await startWeb({ port: 0, home });
	try {
		const g1 = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/",
			headers: { Host: `127.0.0.1:${srv.port}`, "If-None-Match": '"anything"' },
		});
		assert.equal(g1.status, 200);
		assert.equal(g1.headers["cache-control"], "no-store");
		const cookies = ([] as string[]).concat(g1.headers["set-cookie"] ?? []);
		const sessCookie = cookies.find((c) => c.startsWith("piroboros_session=")) ?? "";
		const csrfCookie = cookies.find((c) => c.startsWith("piroboros_csrf=")) ?? "";
		assert.match(sessCookie, /HttpOnly/i);
		assert.match(sessCookie, /SameSite=Strict/i);
		assert.match(csrfCookie, /SameSite=Strict/i);
		const cookieHeader = `${sessCookie.split(";", 1)[0]}; ${csrfCookie.split(";", 1)[0]}`;
		const csrfToken = csrfCookie.split(";", 1)[0]!.slice("piroboros_csrf=".length);
		const etag = g1.headers.etag as string;

		// With valid cookies + matching ETag -> 304
		const g304 = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/",
			headers: { Host: `127.0.0.1:${srv.port}`, Cookie: cookieHeader, "If-None-Match": etag },
		});
		assert.equal(g304.status, 304);

		// Missing / bad X-Piroboros-Token -> 403
		const noCsrf = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/appearance",
			headers: { Host: `127.0.0.1:${srv.port}`, Cookie: cookieHeader, "Content-Type": "application/json" },
			body: JSON.stringify({ theme: "crimson" }),
		});
		assert.equal(noCsrf.status, 403);

		// Sec-Fetch-Site: cross-site -> 403
		const crossSite = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/appearance",
			headers: {
				Host: `127.0.0.1:${srv.port}`,
				Cookie: cookieHeader,
				"Content-Type": "application/json",
				"X-Piroboros-Token": csrfToken,
				"Sec-Fetch-Site": "cross-site",
			},
			body: JSON.stringify({ theme: "crimson" }),
		});
		assert.equal(crossSite.status, 403);

		// text/plain Content-Type -> 415
		const wrongCt = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/appearance",
			headers: {
				Host: `127.0.0.1:${srv.port}`,
				Cookie: cookieHeader,
				"Content-Type": "text/plain",
				"X-Piroboros-Token": csrfToken,
			},
			body: JSON.stringify({ theme: "crimson" }),
		});
		assert.equal(wrongCt.status, 415);

		// Valid /api/state, /api/appearance, POST /api/background, DELETE /api/background
		const stateRes = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/api/state",
			headers: { Host: `127.0.0.1:${srv.port}`, Cookie: cookieHeader },
		});
		assert.equal(stateRes.status, 200);

		const apRes = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/appearance",
			headers: {
				Host: `127.0.0.1:${srv.port}`,
				Cookie: cookieHeader,
				Origin: `http://127.0.0.1:${srv.port}`,
				"Sec-Fetch-Site": "same-origin",
				"Content-Type": "application/json",
				"X-Piroboros-Token": csrfToken,
			},
			body: JSON.stringify({ theme: "crimson", background: { opacity: 0.5, blur: 4, paneOpacity: 0.88, fit: "cover" } }),
		});
		assert.equal(apRes.status, 200);

		const bgUp = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/background",
			headers: {
				Host: `127.0.0.1:${srv.port}`,
				Cookie: cookieHeader,
				"Content-Type": "application/json",
				"X-Piroboros-Token": csrfToken,
			},
			body: JSON.stringify({ filename: "dot.png", dataBase64: `data:image/png;base64,${TINY_PNG_BASE64}` }),
		});
		assert.equal(bgUp.status, 200);

		const bgDel = await rawRequest({
			port: srv.port,
			method: "DELETE",
			path: "/api/background",
			headers: {
				Host: `127.0.0.1:${srv.port}`,
				Cookie: cookieHeader,
				"X-Piroboros-Token": csrfToken,
			},
		});
		assert.equal(bgDel.status, 200);
	} finally {
		await srv.close();
		rmSync(home, { recursive: true, force: true });
	}
});

test("F-11: SSE handles snapshot build errors without ERR_HTTP_HEADERS_SENT, emits keepalive, and disconnects stalled slow clients", async () => {
	const home = mkdtempSync(join(tmpdir(), "piro-web-sse-"));
	let shouldThrowBuild = false;
	const srv = await startWeb({
		port: 0,
		home,
		sseKeepaliveMs: 35,
		sseMaxBufferedBytes: 512,
		onBuildSnapshot: () => {
			if (shouldThrowBuild) throw new Error("synthetic snapshot build failure");
		},
	});
	try {
		const authHeaders = {
			Host: `127.0.0.1:${srv.port}`,
			Authorization: `Bearer ${srv.sessionToken}`,
		};

		// 1. Trigger snapshot build failure on GET /api/events -> clean 500 JSON, no ERR_HTTP_HEADERS_SENT
		shouldThrowBuild = true;
		srv.coordinator.markDirty("meta", false);
		const errRes = await rawRequest({ port: srv.port, method: "GET", path: "/api/events", headers: authHeaders });
		assert.equal(errRes.status, 500);
		assert.match(errRes.body, /synthetic snapshot build failure/);
		assert.equal(srv.coordinator.state().clientCount, 0);
		shouldThrowBuild = false;

		// 2. Live SSE receives initial snapshot + keepalive comment, then disconnects cleanly
		const keepaliveChunks: string[] = [];
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Timed out waiting for SSE keepalive")), 5_000);
			const req = http.request(
				{ host: "127.0.0.1", port: srv.port, method: "GET", path: "/api/events", headers: authHeaders },
				(res) => {
					assert.equal(res.statusCode, 200);
					res.setEncoding("utf8");
					res.on("data", (chunk: string) => {
						keepaliveChunks.push(chunk);
						if (keepaliveChunks.join("").includes(": keepalive\n\n")) {
							clearTimeout(timer);
							req.destroy();
							resolve();
						}
					});
					res.on("error", () => undefined);
				},
			);
			req.on("error", () => undefined);
			req.end();
		});
		// Wait briefly for close cleanup
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(srv.coordinator.state().clientCount, 0);

		// 3. Slow/stalled client exceeding sseMaxBufferedBytes is dropped cleanly on connect/broadcast
		let destroyed = false;
		let wrote = false;
		const slowStub = {
			writableEnded: false,
			destroyed: false,
			writableLength: 1024, // > sseMaxBufferedBytes (512)
			headersSent: true,
			write: () => {
				wrote = true;
				return true;
			},
			destroy: () => {
				destroyed = true;
				slowStub.destroyed = true;
			},
		} as unknown as http.ServerResponse;
		await srv.coordinator.connect(slowStub, -1);
		assert.equal(destroyed, true, "Stalled slow SSE client must be destroyed");
		assert.equal(wrote, false, "Stalled slow SSE client must not receive writes once over buffer limit");
		assert.equal(srv.coordinator.state().clientCount, 0);
	} finally {
		await srv.close();
		rmSync(home, { recursive: true, force: true });
	}
});

test("F-25: encoding-specific strong ETags, /api/suggest invalidation on /reload, /api/background?v=, appearance meta trust, and random ephemeral home", async () => {
	const home = mkdtempSync(join(tmpdir(), "piro-web-f25-"));
	const srv = await startWeb({ port: 0, home });
	try {
		const authBase = {
			Host: `127.0.0.1:${srv.port}`,
			Authorization: `Bearer ${srv.sessionToken}`,
		};

		// 1. Strong ETags must differ across br vs identity on GET / and GET /api/state (RFC 9110)
		const stateBr = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/api/state",
			headers: { ...authBase, "Accept-Encoding": "br" },
		});
		const stateId = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/api/state",
			headers: { ...authBase, "Accept-Encoding": "identity" },
		});
		assert.equal(stateBr.status, 200);
		assert.equal(stateId.status, 200);
		assert.equal(stateBr.headers["content-encoding"], "br");
		assert.ok(stateBr.headers.etag && stateId.headers.etag);
		assert.notEqual(stateBr.headers.etag, stateId.headers.etag, "Strong ETags MUST differ between br and identity representations");

		// Cross-encoding If-None-Match MUST NOT return 304 when encoding differs
		const crossMatch = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/api/state",
			headers: { ...authBase, "Accept-Encoding": "identity", "If-None-Match": String(stateBr.headers.etag) },
		});
		assert.equal(crossMatch.status, 200, "Identity request with br ETag must not hit 304");

		// 2. /api/suggest?q=/model%20f25 populates suggestCache with empty hit, then /reload invalidates it immediately
		const sugBefore = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/api/suggest?q=%2Fmodel%20f25",
			headers: { ...authBase, "Accept-Encoding": "identity" },
		});
		assert.equal(sugBefore.status, 200);
		assert.equal(sugBefore.headers["cache-control"], "no-cache");
		assert.equal(sugBefore.body.includes("f25-custom/test-chat"), false);

		writeFileSync(
			join(home, "models.json"),
			JSON.stringify({
				providers: {
					"f25-custom": {
						models: [
							{
								id: "test-chat",
								api: "openai-completions",
								baseUrl: "https://llm.example.com/v1",
								contextWindow: 200_000,
								maxTokens: 16_000,
							},
						],
					},
				},
			}),
			"utf8",
		);
		const reloadRes = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/input",
			headers: { ...authBase, "Content-Type": "application/json" },
			body: JSON.stringify({ text: "/reload" }),
		});
		assert.equal(reloadRes.status, 200);
		// Confirm the external models.json integrity prompt opened by /reload
		await new Promise((r) => setTimeout(r, 50));
		const reloadStateRes = await rawRequest({ port: srv.port, method: "GET", path: "/api/state", headers: authBase });
		const reloadReqId = (JSON.parse(reloadStateRes.body) as { overlay?: { request?: { reqId?: number } } }).overlay?.request?.reqId;
		await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/overlay",
			headers: { ...authBase, "Content-Type": "application/json" },
			body: JSON.stringify({ action: "confirm", reqId: reloadReqId, value: true }),
		});
		await new Promise((r) => setTimeout(r, 80));

		const sugAfter = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/api/suggest?q=%2Fmodel%20f25",
			headers: { ...authBase, "Accept-Encoding": "identity" },
		});
		assert.equal(sugAfter.status, 200);
		assert.equal(sugAfter.body.includes("f25-custom/test-chat"), true, "/reload MUST invalidate suggestCache and expose new models immediately");

		// 3. Background cache-busting & POST /api/appearance server metadata authority
		const upRes = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/background",
			headers: { ...authBase, "Content-Type": "application/json" },
			body: JSON.stringify({ filename: "real.png", dataBase64: `data:image/png;base64,${TINY_PNG_BASE64}` }),
		});
		assert.equal(upRes.status, 200);
		const upJson = JSON.parse(upRes.body) as { appearance: { background: { ext?: string; updatedAt?: number; filename?: string } } };
		const actualUpdatedAt = upJson.appearance.background.updatedAt;
		assert.equal(upJson.appearance.background.ext, ".png");
		assert.ok(typeof actualUpdatedAt === "number");

		const wrongV = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/api/background?v=wrong-version",
			headers: authBase,
		});
		assert.equal(wrongV.status, 200);
		assert.equal(wrongV.headers["cache-control"], "no-cache", "Mismatched ?v= MUST NOT emit immutable");

		const rightV = await rawRequest({
			port: srv.port,
			method: "GET",
			path: `/api/background?v=${actualUpdatedAt}`,
			headers: authBase,
		});
		assert.equal(rightV.status, 200);
		assert.match(String(rightV.headers["cache-control"]), /immutable/);

		const spoofRes = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/appearance",
			headers: { ...authBase, "Content-Type": "application/json" },
			body: JSON.stringify({
				theme: "midnight",
				background: { ext: ".jpg", updatedAt: 999, filename: "spoof.jpg", opacity: 0.55 },
			}),
		});
		assert.equal(spoofRes.status, 200);
		const spoofJson = JSON.parse(spoofRes.body) as { appearance: { theme: string; background: { ext?: string; updatedAt?: number; filename?: string; opacity: number } } };
		assert.equal(spoofJson.appearance.theme, "midnight");
		assert.equal(spoofJson.appearance.background.opacity, 0.55);
		assert.equal(spoofJson.appearance.background.ext, ".png", "POST /api/appearance must ignore client ext");
		assert.equal(spoofJson.appearance.background.updatedAt, actualUpdatedAt, "POST /api/appearance must ignore client updatedAt");
		assert.equal(spoofJson.appearance.background.filename, "real.png", "POST /api/appearance must ignore client filename");

		// 4. Busy-lock fallback must create randomized mkdtemp dir instead of predictable tmpdir/piroboros-web-<pid>
		const oldWarn = console.warn;
		console.warn = () => {};
		let srv2: Awaited<ReturnType<typeof startWeb>> | undefined;
		try {
			srv2 = await startWeb({ port: 0, home });
			assert.equal(
				existsSync(join(tmpdir(), `piroboros-web-${process.pid}`)),
				false,
				"Busy lock fallback must never use predictable tmpdir/piroboros-web-<pid>",
			);
		} finally {
			console.warn = oldWarn;
			await srv2?.close();
		}
	} finally {
		await srv.close();
		rmSync(home, { recursive: true, force: true });
	}
});

test("F-21: POST /api/overlay rejects stale/missing reqId with 409, supports no-question OAuth cancel, and preserves overlapping flow notices", async () => {
	const home = mkdtempSync(join(tmpdir(), "piro-web-f21-"));
	const srv = await startWeb({ port: 0, home });
	try {
		const authBase = {
			Host: `127.0.0.1:${srv.port}`,
			Authorization: `Bearer ${srv.sessionToken}`,
		};
		const runFlow = (srv as unknown as {
			runFlow: <T>(fn: (io: { choose: (t: string, o: Array<{ id: string; label: string }>) => Promise<string>; confirm: (m: string, d?: boolean) => Promise<boolean>; notify: (k: "info" | "warn" | "error", t: string) => void }, signal: AbortSignal) => Promise<T>) => Promise<T>;
		}).runFlow;
		assert.equal(typeof runFlow, "function", "WebServerInstance must expose runFlow helper");

		// 1. Overlapping runFlow calls preserve Flow 2's notices when Flow 1 finishes first
		let finishFlow1!: () => void;
		const f1Done = new Promise<void>((r) => { finishFlow1 = r; });
		const f1 = runFlow(async (io) => {
			io.notify("info", "flow-1-info");
			await f1Done;
		});
		const f2 = runFlow(async (io, signal) => {
			io.notify("warn", "flow-2-security-notice");
			// 2. Two-step overlay: answer step 1, replay stale reqId 1 while step 2 is open -> MUST return 409!
			const step1 = await io.confirm("Step 1?", false);
			const step2 = await io.confirm("Step 2?", false);
			return { step1, step2, aborted: signal.aborted };
		});
		await new Promise((r) => setTimeout(r, 30));
		finishFlow1();
		await f1;
		await new Promise((r) => setTimeout(r, 30));

		const st1 = await rawRequest({ port: srv.port, method: "GET", path: "/api/state", headers: authBase });
		const j1 = JSON.parse(st1.body) as { overlay?: { log?: Array<{ text: string }>; request?: { reqId?: number } } };
		assert.ok(j1.overlay?.log?.some((n) => n.text === "flow-2-security-notice"), "Flow 1 completion must NOT wipe Flow 2's active notices");
		const reqId1 = j1.overlay?.request?.reqId;
		assert.equal(typeof reqId1, "number", "Overlay snapshot request must expose numeric reqId");

		// Answer step 1 with valid reqId1
		const ans1 = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/overlay",
			headers: { ...authBase, "Content-Type": "application/json" },
			body: JSON.stringify({ action: "confirm", reqId: reqId1, value: true }),
		});
		assert.equal(ans1.status, 200);
		await new Promise((r) => setTimeout(r, 30));

		// Replay stale reqId1 while step 2 is waiting -> MUST return 409 and NOT resolve step 2
		const staleReplay = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/overlay",
			headers: { ...authBase, "Content-Type": "application/json" },
			body: JSON.stringify({ action: "confirm", reqId: reqId1, value: false }),
		});
		assert.equal(staleReplay.status, 409, "Stale reqId submission MUST return HTTP 409");

		const st2 = await rawRequest({ port: srv.port, method: "GET", path: "/api/state", headers: authBase });
		const j2 = JSON.parse(st2.body) as { overlay?: { request?: { reqId?: number; message?: string } } };
		assert.equal(j2.overlay?.request?.message, "Step 2?", "Prompt #2 must remain active after stale reqId rejection");

		// Answer step 2 with valid reqId2
		const ans2 = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/overlay",
			headers: { ...authBase, "Content-Type": "application/json" },
			body: JSON.stringify({ action: "confirm", reqId: j2.overlay!.request!.reqId, value: true }),
		});
		assert.equal(ans2.status, 200);
		assert.deepEqual(await f2, { step1: true, step2: true, aborted: false });

		// 3. No-question OAuth wait must be exposed in snapshot and cancellable via POST /api/overlay cancel
		let waitAborted = false;
		const oauthWait = runFlow(async (io, signal) => {
			io.notify("info", "Waiting for browser OAuth callback...");
			await new Promise<void>((resolve) => {
				if (signal.aborted) { waitAborted = true; resolve(); return; }
				signal.addEventListener("abort", () => { waitAborted = true; resolve(); }, { once: true });
			});
		});
		await new Promise((r) => setTimeout(r, 30));
		const stWait = await rawRequest({ port: srv.port, method: "GET", path: "/api/state", headers: authBase });
		const jWait = JSON.parse(stWait.body) as { overlay?: { waiting?: boolean; request?: unknown } };
		assert.equal(jWait.overlay?.waiting, true, "No-question active flow MUST expose overlay.waiting=true");

		const cancelWait = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/overlay",
			headers: { ...authBase, "Content-Type": "application/json" },
			body: JSON.stringify({ action: "cancel" }),
		});
		assert.equal(cancelWait.status, 200);
		await oauthWait;
		assert.equal(waitAborted, true, "POST /api/overlay { action: 'cancel' } must abort waiting OAuth flow");
	} finally {
		await srv.close();
		rmSync(home, { recursive: true, force: true });
	}
});

test("GET /api/layers serves fast 304 on unchanged epoch and invalidates on external file write", async () => {
	const home = mkdtempSync(join(tmpdir(), "piro-layers-epoch-home-"));
	const project = mkdtempSync(join(tmpdir(), "piro-layers-epoch-proj-"));
	writeFileSync(join(project, "init.txt"), "base\n", "utf8");
	const srv = await startWeb({ host: "127.0.0.1", port: 0, home, cwd: project, registerSignalHandlers: false });
	try {
		const auth = { Host: `127.0.0.1:${srv.port}`, Authorization: `Bearer ${srv.sessionToken}` };
		const cp = await rawRequest({
			port: srv.port,
			method: "POST",
			path: "/api/layers/checkpoint",
			headers: { ...auth, "Content-Type": "application/json" },
			body: JSON.stringify({ note: "baseline" }),
		});
		assert.equal(cp.status, 200);

		const first = await rawRequest({ port: srv.port, method: "GET", path: "/api/layers", headers: auth });
		assert.equal(first.status, 200);
		const etag1 = String(first.headers.etag ?? "");
		assert.ok(etag1.length > 0, "GET /api/layers must return an ETag");
		const firstBody = JSON.parse(first.body) as { dirtyCount?: number };
		assert.equal(firstBody.dirtyCount, 0);

		// Fast path 304 while unchanged
		const second = await rawRequest({
			port: srv.port,
			method: "GET",
			path: "/api/layers",
			headers: { ...auth, "If-None-Match": etag1 },
		});
		assert.equal(second.status, 304);

		// External write triggers fs.watch dirty-epoch invalidation immediately (poll bounded to 1.5s for CI scheduling).
		writeFileSync(join(project, "external.txt"), "hello\n", "utf8");
		let updated: Awaited<ReturnType<typeof rawRequest>> | undefined;
		const deadline = Date.now() + 1_500;
		while (Date.now() < deadline) {
			const res = await rawRequest({
				port: srv.port,
				method: "GET",
				path: "/api/layers",
				headers: { ...auth, "If-None-Match": etag1 },
			});
			if (res.status === 200) {
				updated = res;
				break;
			}
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.ok(updated, "Expected GET /api/layers to invalidate ETag and return 200 after external file write");
		assert.notEqual(String(updated.headers.etag ?? ""), etag1);
		const body = JSON.parse(updated.body) as { dirty?: Array<{ path: string }> };
		assert.ok(body.dirty?.some((d) => d.path === "external.txt"), `Updated status should include external.txt, got: ${updated.body}`);
	} finally {
		await srv.close();
		rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
