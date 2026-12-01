import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import http, { type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { indexSnapshot, computeSnapshotPatch } from "./web-perf.ts";
import { renderWebHtml } from "./web-ui.ts";

function resolveChromeExecutable(): string {
	const searched: string[] = [];
	const pushCandidate = (candidate: string | undefined): void => {
		if (candidate && candidate.length > 0 && !searched.includes(candidate)) {
			searched.push(candidate);
		}
	};

	pushCandidate(process.env.CHROME_PATH);
	pushCandidate(process.env.PUPPETEER_EXECUTABLE_PATH);

	if (process.platform === "win32") {
		pushCandidate("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
		pushCandidate("C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe");
		if (process.env.LOCALAPPDATA) {
			pushCandidate(join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"));
		}
		pushCandidate("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe");
		pushCandidate("C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe");
	} else if (process.platform === "darwin") {
		pushCandidate("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
		pushCandidate("/Applications/Chromium.app/Contents/MacOS/Chromium");
	} else {
		pushCandidate("/usr/bin/google-chrome");
		pushCandidate("/usr/bin/google-chrome-stable");
		pushCandidate("/usr/bin/chromium");
		pushCandidate("/usr/bin/chromium-browser");
		pushCandidate("/snap/bin/chromium");
	}

	const pathNames =
		process.platform === "win32"
			? ["chrome.exe", "msedge.exe"]
			: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		for (const name of pathNames) {
			pushCandidate(join(dir, name));
		}
	}

	const pwBase = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), ".cache", "ms-playwright");
	if (existsSync(pwBase)) {
		try {
			const dirs = readdirSync(pwBase)
				.filter((d) => d.startsWith("chromium-"))
				.sort()
				.reverse();
			for (const d of dirs) {
				pushCandidate(join(pwBase, d, "chrome-linux64", "chrome"));
				pushCandidate(join(pwBase, d, "chrome-linux", "chrome"));
				pushCandidate(join(pwBase, d, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"));
				pushCandidate(join(pwBase, d, "chrome-win", "chrome.exe"));
			}
		} catch {
			// Ignore unreadable cache directory.
		}
	}

	for (const candidate of searched) {
		if (existsSync(candidate)) return candidate;
	}
	throw new Error(`Chrome executable not found; searched: ${searched.join(", ")}`);
}

interface CdpSession {
	send(method: string, params?: Record<string, unknown>): Promise<unknown>;
	eval<T = unknown>(expression: string): Promise<T>;
	consoleErrors: string[];
	consoleWarnings: string[];
	pageErrors: string[];
}

async function withChromePage(url: string, fn: (cdp: CdpSession) => Promise<void>): Promise<void> {
	const chromePath = resolveChromeExecutable();
	const userDir = mkdtempSync(join(tmpdir(), "piro-cdp-webui-"));
	const chrome = spawn(
		chromePath,
		[
			"--headless=new",
			"--disable-gpu",
			"--disable-extensions",
			"--disable-background-networking",
			...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
			"--no-first-run",
			"--no-default-browser-check",
			"--remote-debugging-port=0",
			`--user-data-dir=${userDir}`,
			"about:blank",
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);

	let ws: WebSocket | undefined;
	try {
		const wsBrowserUrl = await new Promise<string>((resolve, reject) => {
			let stderr = "";
			const timer = setTimeout(() => reject(new Error(`Chrome CDP timeout: ${stderr}`)), 30_000);
			chrome.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString("utf8");
				const m = /DevTools listening on (ws:\/\/[^\s]+)/u.exec(stderr);
				if (m !== null) {
					clearTimeout(timer);
					resolve(m[1]!);
				}
			});
			chrome.on("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`Chrome exited prematurely (${code}): ${stderr}`));
			});
		});

		const cdpPort = new URL(wsBrowserUrl).port;
		let pageTarget: { type: string; webSocketDebuggerUrl?: string } | undefined;
		let lastTargets: Array<{ type: string; webSocketDebuggerUrl?: string }> = [];
		const targetDeadline = Date.now() + 5_000;
		while (Date.now() < targetDeadline) {
			const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
			if (res.ok) {
				lastTargets = (await res.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
				pageTarget = lastTargets.find((t) => t.type === "page" && Boolean(t.webSocketDebuggerUrl))
					?? lastTargets.find((t) => Boolean(t.webSocketDebuggerUrl));
				if (pageTarget?.webSocketDebuggerUrl) break;
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		if (!pageTarget?.webSocketDebuggerUrl) {
			const created = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" })
				.then((r) => (r.ok ? r.json() : undefined))
				.catch(() => undefined) as { type: string; webSocketDebuggerUrl?: string } | undefined;
			if (created?.webSocketDebuggerUrl) pageTarget = created;
		}
		assert.ok(pageTarget?.webSocketDebuggerUrl, `Expected CDP page target; got ${JSON.stringify(lastTargets)}`);

		ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
		await new Promise<void>((resolve, reject) => {
			ws!.onopen = () => resolve();
			ws!.onerror = (err) => reject(err);
		});

		let nextId = 1;
		const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
		const consoleErrors: string[] = [];
		const consoleWarnings: string[] = [];
		const pageErrors: string[] = [];
		let loadResolve: (() => void) | undefined;

		ws.onmessage = (evt) => {
			const msg = JSON.parse(String(evt.data)) as {
				id?: number;
				result?: unknown;
				error?: { message?: string };
				method?: string;
				params?: Record<string, unknown>;
			};
			if (msg.id !== undefined) {
				const slot = pending.get(msg.id);
				if (slot !== undefined) {
					pending.delete(msg.id);
					if (msg.error !== undefined) slot.reject(new Error(msg.error.message ?? "CDP error"));
					else slot.resolve(msg.result);
				}
				return;
			}
			if (msg.method === "Page.loadEventFired") {
				loadResolve?.();
			} else if (msg.method === "Runtime.consoleAPICalled") {
				const type = String(msg.params?.type ?? "");
				const args = ((msg.params?.args as Array<{ value?: unknown; description?: string }>) ?? [])
					.map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? "")))
					.join(" ");
				if (type === "error") consoleErrors.push(args);
				else if (type === "warning") consoleWarnings.push(args);
			} else if (msg.method === "Runtime.exceptionThrown") {
				const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
				pageErrors.push(details?.exception?.description ?? details?.text ?? "Uncaught page exception");
			}
		};

		const send = (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
			const id = nextId++;
			return new Promise((resolve, reject) => {
				pending.set(id, { resolve, reject });
				ws!.send(JSON.stringify({ id, method, params }));
			});
		};

		const evalJs = async <T = unknown>(expression: string): Promise<T> => {
			const res = (await send("Runtime.evaluate", {
				expression,
				awaitPromise: true,
				returnByValue: true,
			})) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
			if (res.exceptionDetails !== undefined) {
				throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Eval error");
			}
			return res.result?.value as T;
		};

		await send("Page.enable");
		await send("Runtime.enable");
		const loaded = new Promise<void>((resolve) => {
			loadResolve = resolve;
		});
		await send("Page.navigate", { url });
		await loaded;
		await new Promise((r) => setTimeout(r, 80));

		await fn({ send, eval: evalJs, consoleErrors, consoleWarnings, pageErrors });
	} finally {
		ws?.close();
		if (chrome.exitCode === null) {
			chrome.kill();
			await new Promise<void>((resolve) => {
				const t = setTimeout(() => {
					if (chrome.exitCode === null) {
						try {
							chrome.kill("SIGKILL");
						} catch {
							// Already exited.
						}
					}
					resolve();
				}, 2_000);
				chrome.once("close", () => {
					clearTimeout(t);
					resolve();
				});
			});
		}
		try {
			rmSync(userDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		} catch {
			// Best-effort temp cleanup: Chrome helper processes may briefly race rmdir on tmpdir.
		}
	}
}

async function waitUntil(pred: () => Promise<boolean> | boolean, timeoutMs = 4_000): Promise<void> {
	const start = Date.now();
	while (true) {
		if (await pred()) return;
		if (Date.now() - start > timeoutMs) {
			throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
		}
		await new Promise((r) => setTimeout(r, 20));
	}
}

test("F-09, F-10 & F-21: live Chrome Web UI handles renderChat in-place mutation, SSE epoch/null round-trip, and unified Escape/overlay/search/slider flows", async () => {
	const html = renderWebHtml();
	const sseClients = new Set<ServerResponse>();
	const overlayPosts: Array<Record<string, unknown>> = [];
	const appearancePosts: Array<Record<string, unknown>> = [];
	let latestSnap = indexSnapshot<Record<string, unknown>>(1, {
		version: "0.3.4",
		cwd: "/tmp/proj",
		running: false,
		header: { color: "#3DDC97", words: "ready" },
		membersCount: 8,
		settings: { main: "anthropic/claude-sonnet-4-5", thinking: "medium" },
		lines: [
			{ key: "u0", role: "user", text: "first message" },
			{ key: "a0", role: "assistant", body: "initial reply", tl: ["step A"] },
		],
		session: {
			main: "anthropic/claude-sonnet-4-5",
			thinking: "medium",
			viewBytes: 1000,
			viewMax: 128000,
			compactor: "configured",
			memoryText: "ok",
			webText: "off",
			layers: { branch: "main", commitsCount: 2, dirtyCount: 0, headId: 2 },
		},
		members: [],
		statusParts: ["anthropic/claude-sonnet-4-5", "thinking medium"],
		appearance: { theme: "crimson", background: { opacity: 0.42, blur: 0, paneOpacity: 0.88, fit: "cover" } },
	});
	let currentEpoch = "epoch-boot-1";

	const pushSse = (obj: unknown) => {
		const frame = `data: ${JSON.stringify(obj)}\n\n`;
		for (const res of sseClients) res.write(frame);
	};

	const srv = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const readJson = async () => {
			const chunks: Buffer[] = [];
			for await (const c of req) chunks.push(c as Buffer);
			return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
		};
		if (req.method === "GET" && url.pathname === "/") {
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Set-Cookie": "piroboros_csrf=test-csrf-token; Path=/; SameSite=Strict",
			});
			res.end(html);
			return;
		}
		if (req.method === "GET" && url.pathname === "/api/events") {
			res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
			sseClients.add(res);
			req.on("close", () => sseClients.delete(res));
			res.write(`data: ${JSON.stringify({ t: "f", rev: latestSnap.rev, epoch: currentEpoch, s: latestSnap.snapshot })}\n\n`);
			return;
		}
		if (req.method === "GET" && url.pathname === "/api/state") {
			res.writeHead(200, {
				"Content-Type": "application/json; charset=utf-8",
				"X-Piroboros-Rev": String(latestSnap.rev),
				"X-Piroboros-Epoch": currentEpoch,
			});
			res.end(latestSnap.jsonBuf);
			return;
		}
		if (req.method === "POST" && url.pathname === "/api/overlay") {
			overlayPosts.push(await readJson());
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end('{"ok":true}');
			return;
		}
		if (req.method === "POST" && url.pathname === "/api/appearance") {
			const body = await readJson();
			appearancePosts.push(body);
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true, appearance: body }));
			return;
		}
		if (req.method === "GET" && url.pathname === "/api/layers") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({
				branch: "main",
				headId: latestSnap.snapshot.session && (latestSnap.snapshot.session as { layers?: { headId?: number | null } }).layers?.headId,
				trackedFiles: 1,
				casObjects: 1,
				dirty: [],
				commits: [],
				branches: [{ name: "main", head: null, active: true }],
			}));
			return;
		}
		if (req.method === "GET" && url.pathname === "/api/suggest") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end('{"items":[]}');
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end('{"ok":true}');
	});

	await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
	const port = (srv.address() as { port: number }).port;

	try {
		await withChromePage(`http://127.0.0.1:${port}/`, async (cdp) => {
			await waitUntil(async () => {
				const txt = await cdp.eval<string>('document.querySelector("#chat-scroll")?.textContent || ""');
				return txt.includes("initial reply");
			});

			// 1. F-09: In-place line mutation on cursor node + side/notice update (must NOT throw NotFoundError!)
			const snap2 = indexSnapshot<Record<string, unknown>>(2, {
				...latestSnap.snapshot,
				lines: [
					{ key: "u0", role: "user", text: "first message mutated" },
					{ key: "a0", role: "assistant", body: "updated reply", tl: ["step A", "step B"] },
					{ key: "u1", role: "user", text: "third arrived" },
				],
				notes: ["Rendered after in-place edit"],
			});
			const patch2 = computeSnapshotPatch(latestSnap, snap2)!;
			latestSnap = snap2;
			pushSse({ ...patch2, b: 1, epoch: currentEpoch });

			await waitUntil(async () => {
				const chat = await cdp.eval<string>('document.querySelector("#chat-scroll")?.textContent || ""');
				const notices = await cdp.eval<string>('document.querySelector("#notices")?.textContent || ""');
				return chat.includes("third arrived") && chat.includes("step B") && notices.includes("Rendered after in-place edit");
			});
			assert.deepEqual(cdp.pageErrors, [], "F-09: renderChat mutation must throw 0 uncaught errors");

			// 2. F-10: headId: 2 -> null preserves null ("no baseline", NOT clean/#undefined) AND new server epoch resets rev=1
			const snap3 = indexSnapshot<Record<string, unknown>>(3, {
				...latestSnap.snapshot,
				session: {
					...(latestSnap.snapshot.session as Record<string, unknown>),
					layers: { branch: "main", commitsCount: 0, dirtyCount: 0, headId: null },
				},
			});
			const patch3 = computeSnapshotPatch(latestSnap, snap3)!;
			latestSnap = snap3;
			pushSse({ ...patch3, b: 2, epoch: currentEpoch });

			await waitUntil(async () => {
				const layerRow = await cdp.eval<string>('document.querySelector("#side-layers-row")?.textContent || ""');
				return layerRow.includes("no baseline");
			});

			currentEpoch = "epoch-boot-2";
			latestSnap = indexSnapshot<Record<string, unknown>>(1, {
				...latestSnap.snapshot,
				notes: ["Post-restart boot2 rev1"],
			});
			pushSse({ t: "f", rev: 1, epoch: currentEpoch, s: latestSnap.snapshot });
			await waitUntil(async () => {
				const notices = await cdp.eval<string>('document.querySelector("#notices")?.textContent || ""');
				return notices.includes("Post-restart boot2 rev1");
			});

			// 3. F-21: cmdInput Escape respects InputOwner (search > picker) when BOTH search & picker are open
			await cdp.eval(`(() => {
				const inp = document.getElementById("cmd-input");
				inp.focus();
				inp.value = "/th";
				inp.dispatchEvent(new Event("input", { bubbles: true }));
				document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
				inp.focus();
				inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			})()`);
			const escapeResult = await cdp.eval<{ searchHidden: boolean; pickerHidden: boolean }>(`({
				searchHidden: document.getElementById("chat-search-bar").classList.contains("hidden"),
				pickerHidden: document.getElementById("picker").classList.contains("hidden"),
			})`);
			assert.equal(escapeResult.searchHidden, true, "F-21: Escape inside cmdInput MUST close search bar first");
			assert.equal(escapeResult.pickerHidden, false, "F-21: Picker must stay open when Escape consumes search layer");

			// Cleanly close picker with second Escape
			await cdp.eval(`document.getElementById("cmd-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);

			// 4. F-21: Two-step Escape on choose overlay filter (1st Escape clears filter, 2nd sends cancel + reqId)
			overlayPosts.length = 0;
			latestSnap = indexSnapshot<Record<string, unknown>>(2, {
				...latestSnap.snapshot,
				overlay: {
					log: [],
					request: {
						kind: "choose",
						reqId: 77,
						title: "Select Model",
						options: [
							{ id: "m1", label: "Alpha Model" },
							{ id: "m2", label: "Beta Model" },
						],
					},
				},
			});
			pushSse({ t: "f", rev: 2, epoch: currentEpoch, s: latestSnap.snapshot });
			await waitUntil(async () => !(await cdp.eval<boolean>('document.getElementById("overlay-pane").classList.contains("hidden")')));

			await cdp.eval(`(() => {
				const f = document.querySelector("#overlay-body input");
				f.value = "Alpha";
				f.dispatchEvent(new Event("input", { bubbles: true }));
				document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			})()`);
			const filterAfterFirstEsc = await cdp.eval<{ filterVal: string; optionsText: string }>(`({
				filterVal: document.querySelector("#overlay-body input").value,
				optionsText: document.querySelector("#overlay-body").textContent || "",
			})`);
			assert.equal(filterAfterFirstEsc.filterVal, "", "F-21: First Escape must clear choose filter");
			assert.ok(filterAfterFirstEsc.optionsText.includes("Beta Model"), "All options must be visible after filter clears");
			assert.equal(overlayPosts.length, 0, "F-21: First Escape clearing filter must NOT post cancel to /api/overlay");

			await cdp.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
			await waitUntil(() => overlayPosts.length === 1);
			assert.equal(overlayPosts[0]!.action, "cancel");
			assert.equal(overlayPosts[0]!.reqId, 77, "Overlay cancel MUST carry reqId");

			// Clear overlay on server
			latestSnap = indexSnapshot<Record<string, unknown>>(3, { ...latestSnap.snapshot, overlay: undefined });
			pushSse({ t: "f", rev: 3, epoch: currentEpoch, s: latestSnap.snapshot });
			await waitUntil(async () => await cdp.eval<boolean>('document.getElementById("overlay-pane").classList.contains("hidden")'));

			// 5. F-21: openLayersDrawer commits dirty Appearance slider edits before hiding Appearance drawer
			appearancePosts.length = 0;
			await cdp.eval(`(() => {
				document.getElementById("appearance-btn").click();
				const sl = document.getElementById("bg-opacity-slider");
				sl.value = "73";
				sl.dispatchEvent(new Event("input", { bubbles: true }));
				document.getElementById("layers-btn").click();
			})()`);
			await waitUntil(() => appearancePosts.length === 1);
			assert.equal((appearancePosts[0]!.background as { opacity?: number }).opacity, 0.73, "openLayersDrawer must flush dirty Appearance sliders");
			await cdp.eval(`document.getElementById("layers-close").click()`);

			// 6. F-21: Editing search query resets searchIndex to 0 instead of preserving previous match offset
			latestSnap = indexSnapshot<Record<string, unknown>>(4, {
				...latestSnap.snapshot,
				lines: [
					{ key: "k0", role: "user", text: "a0 match" },
					{ key: "k1", role: "user", text: "ab1 match" },
					{ key: "k2", role: "user", text: "ab2 match" },
				],
			});
			pushSse({ t: "f", rev: 4, epoch: currentEpoch, s: latestSnap.snapshot });
			await waitUntil(async () => (await cdp.eval<string>('document.querySelector("#chat-scroll")?.textContent || ""')).includes("ab2 match"));

			const searchAfterEdit = await cdp.eval<{ count: string; activeKey: string | null }>(`(() => {
				document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
				const si = document.getElementById("chat-search-input");
				si.value = "ab";
				si.dispatchEvent(new Event("input", { bubbles: true }));
				// Step to 2nd match (k2)
				document.getElementById("chat-search-next").click();
				// Edit query to broader "a" -> searchIndex MUST reset to 0 (k0)
				si.value = "a";
				si.dispatchEvent(new Event("input", { bubbles: true }));
				const activeEl = document.querySelector(".chat-entry.search-active");
				return {
					count: document.getElementById("chat-search-count").textContent || "",
					activeKey: activeEl ? activeEl.dataset.key : null,
				};
			})()`);
			assert.equal(searchAfterEdit.count, "1 / 3");
			assert.equal(searchAfterEdit.activeKey, "k0", "Editing search query must reset active match index to 0");

			// 7. Truthful cache % + cumulative session % in both Resource Usage pane and stat strip
			latestSnap = indexSnapshot<Record<string, unknown>>(5, {
				...latestSnap.snapshot,
				lastReply: {
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					input: 3,
					output: 20,
					cacheRead: 997,
					cacheWrite: 0,
					contextWindow: 100_000,
					session: { turns: 11, input: 10_000, output: 1_500, cacheRead: 90_000, cacheWrite: 5_000 },
				},
			});
			pushSse({ t: "f", rev: 5, epoch: currentEpoch, s: latestSnap.snapshot });
			await waitUntil(async () => (await cdp.eval<string>('document.getElementById("stat-strip")?.textContent || ""')).includes("99.7% (ses 85.7%)"));
			const telemetryUi = await cdp.eval<{ sideText: string; stripText: string; stripHidden: boolean }>(`({
				sideText: document.getElementById("side-pane")?.textContent || "",
				stripText: document.getElementById("stat-strip")?.textContent || "",
				stripHidden: document.getElementById("stat-strip")?.classList.contains("hidden") ?? true,
			})`);
			assert.equal(telemetryUi.stripHidden, false);
			assert.ok(telemetryUi.sideText.includes("99.7% (ses 85.7%)"), `Expected truthful cache + session % in side pane, got: ${telemetryUi.sideText}`);
			assert.ok(telemetryUi.stripText.includes("99.7% (ses 85.7%)"), `Expected truthful cache + session % in stat strip, got: ${telemetryUi.stripText}`);
			assert.equal(telemetryUi.sideText.includes("100%"), false, "Must not round 99.7% to 100% in side pane");

			assert.deepEqual(cdp.consoleErrors, [], `Expected 0 console errors, got: ${cdp.consoleErrors.join("; ")}`);
			assert.deepEqual(cdp.consoleWarnings, [], `Expected 0 console warnings, got: ${cdp.consoleWarnings.join("; ")}`);
			assert.deepEqual(cdp.pageErrors, [], `Expected 0 page errors, got: ${cdp.pageErrors.join("; ")}`);
		});
	} finally {
		for (const res of sseClients) res.end();
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	}
});
