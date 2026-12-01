import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Type } from "typebox";
import { validateSettings, SettingsError } from "../config.ts";
import {
	createRegistry,
	ctx,
	defineExtension,
	defineTool,
	openHarness,
	type ToolRegistration,
} from "../durable.ts";
import { createGuard } from "../guard.ts";
import { createAppModels, type Models } from "../models.ts";
import { FileCredentialStore } from "../auth.ts";
import { suggest } from "../tui/commands.ts";
import {
	assignCodemodeIdentifiers,
	CodemodeSourceError,
	createCodemodeExtension,
	parseCodemodeSource,
	PiroborosCodemodeSandbox,
	renderDeclarations,
	toCodemodeIdentifier,
	type CodemodeTool,
} from "./index.ts";

test("zero dependency on @earendil-works/pi-codemode in src/codemode", () => {
	const files = ["types.ts", "source.ts", "declarations.ts", "worker-script.ts", "sandbox.ts", "tool.ts", "index.ts"];
	for (const file of files) {
		const content = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
		assert.equal(content.includes("@earendil-works/pi-codemode"), false, `${file} must not reference pi-codemode`);
		assert.equal(content.includes("quickjs-wasi"), false, `${file} must not reference quickjs-wasi`);
	}
});

test("toCodemodeIdentifier & assignCodemodeIdentifiers sanitize names and resolve collisions", () => {
	assert.equal(toCodemodeIdentifier("web-search"), "web_search");
	assert.equal(toCodemodeIdentifier("mcp.dev/read-file"), "mcp_dev_read_file");
	assert.equal(toCodemodeIdentifier("123tool"), "_123tool");
	assert.equal(toCodemodeIdentifier("delete"), "delete_");
	assert.equal(toCodemodeIdentifier("!!!"), "tool");

	const assigned = assignCodemodeIdentifiers([
		{ name: "my-tool" },
		{ name: "my_tool" },
		{ name: "my.tool" },
	]);
	assert.deepEqual(
		assigned.map((t) => t.jsName),
		["my_tool", "my_tool_2", "my_tool_3"],
	);
});

test("parseCodemodeSource parses line-1 @options while preserving line numbers and rejecting invalid forms", () => {
	const parsed = parseCodemodeSource(
		`// @options: {"max_output_tokens": 1500, "timeout_ms": 12000}\nconst x = 1;\nreturn x + 1;`,
	);
	assert.deepEqual(parsed.options, { max_output_tokens: 1500, timeout_ms: 12000 });
	// Line 1 is blanked out so `const x = 1;` stays on line 2
	assert.equal(parsed.code.split("\n")[0], "");
	assert.equal(parsed.code.split("\n")[1], "const x = 1;");

	assert.throws(() => parseCodemodeSource("   \n  "), CodemodeSourceError);
	assert.throws(() => parseCodemodeSource(`// @options: {"unknown": 1}\nreturn 1;`), CodemodeSourceError);
	assert.throws(() => parseCodemodeSource(`// @options: not-json\nreturn 1;`), CodemodeSourceError);
	assert.throws(() => parseCodemodeSource(`// @options: {"timeout_ms": 5000}\n   `), CodemodeSourceError);
	assert.throws(() => parseCodemodeSource(`const a = 1;\n// @options: {"timeout_ms": 5000}`), CodemodeSourceError);
});

test("renderDeclarations turns TypeBox & JSON Schema tools into readable TypeScript declarations", () => {
	const decl = renderDeclarations({
		tools: [
			{
				name: "web-fetch",
				description: "Fetch a web page",
				inputSchema: {
					type: "object",
					properties: {
						url: { type: "string", description: "Target URL" },
						retries: { type: "integer", minimum: 0, maximum: 5, default: 1 },
						mode: { enum: ["text", "markdown"] },
						tags: { type: "array", items: { type: "string" } },
						meta: { $ref: "#/$defs/Meta" },
					},
					required: ["url"],
					$defs: {
						Meta: {
							type: "object",
							properties: {
								source: { type: "string" },
								self: { $ref: "#/$defs/Meta" },
							},
						},
					},
				},
				outputSchema: { type: "string" },
			},
		],
	});
	assert.match(decl, /declare const tools:/);
	assert.match(decl, /\/\*\* Fetch a web page \*\//);
	assert.match(decl, /web_fetch\(args: \{/);
	assert.match(decl, /url: string; \/\/ Target URL/);
	assert.match(decl, /retries\?: number; \/\/ @integer @minimum 0 @maximum 5 @default 1/);
	assert.match(decl, /mode\?: "text" \| "markdown";/);
	assert.match(decl, /tags\?: string\[\];/);
	assert.match(decl, /self\?: unknown;/);
	assert.match(decl, /alias for "web-fetch"/);
	assert.match(decl, /declare function searchTools/);
	assert.match(decl, /declare function store/);
});

test("sandbox runs async scripts, nested tools, concurrency, discovery, console, text, image, exit, and store/load", async () => {
	const callsSeen: string[] = [];
	const tools: CodemodeTool[] = [
		{
			name: "add-nums",
			description: "Add two numbers",
			inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
			execute: async (args) => {
				callsSeen.push(`add:${args.a}+${args.b}`);
				return { sum: Number(args.a) + Number(args.b) };
			},
		},
		{
			name: "fail_tool",
			description: "Always fails",
			execute: async () => {
				throw new Error("boom from host tool");
			},
		},
	];

	const sandbox = new PiroborosCodemodeSandbox({ tools, timeoutMs: 10_000 });
	try {
		const res = await sandbox.execute(
			`
			const found = searchTools("add");
			const desc = describeTool("add_nums");
			const [r1, r2] = await Promise.all([
				tools.add_nums({ a: 2, b: 3 }),
				tools["add-nums"]({ a: 10, b: 20 }),
			]);
			let caught = "";
			try { await tools.fail_tool({}); } catch (e) { caught = e.message; }
			text("first sum=" + r1.sum);
			console.log("second sum", r2.sum);
			image("data:image/png;base64,iVBORw0KGgo=");
			const prev = load("counter") ?? 0;
			store("counter", prev + 1);
			store("obsolete", undefined);
			return { foundCount: found.length, rawName: desc.rawName, total: r1.sum + r2.sum, caught, counter: load("counter") };
			`,
			{ store: { counter: 4, obsolete: "bye" } },
		);

		assert.equal(res.ok, true);
		if (!res.ok) throw new Error("unreachable");
		assert.deepEqual(res.value, {
			foundCount: 1,
			rawName: "add-nums",
			total: 35,
			caught: "boom from host tool",
			counter: 5,
		});
		assert.equal(res.calls.length, 3);
		assert.equal(res.calls[0]?.status, "ok");
		assert.equal(res.calls[2]?.status, "error");
		assert.equal(res.output.length, 3);
		assert.deepEqual(res.output[0], { type: "text", text: "first sum=5" });
		assert.deepEqual(res.output[1], { type: "text", text: "second sum 30", console: true });
		assert.deepEqual(res.output[2], { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
		assert.deepEqual(res.storeWrites, { set: { counter: 5 }, delete: ["obsolete"] });

		// exit() ends immediately while keeping output and store writes
		const exitRes = await sandbox.execute(`
			text("before exit");
			store("k", "v");
			exit();
			text("never reached");
		`);
		assert.equal(exitRes.ok, true);
		assert.deepEqual(exitRes.output, [{ type: "text", text: "before exit" }]);
		assert.deepEqual(exitRes.storeWrites, { set: { k: "v" }, delete: [] });
	} finally {
		await sandbox.close();
	}
});

test("sandbox blocks escape attempts, remote images, prototype pollution, deadlocks, timeouts, and aborts", async () => {
	let slowAborted = false;
	let onSlowEntered: (() => void) | undefined;
	const sandbox = new PiroborosCodemodeSandbox({
		timeoutMs: 5_000,
		maxToolCalls: 2,
		tools: [
			{
				name: "slow",
				execute: (_args, { signal }) =>
					new Promise((_resolve, reject) => {
						onSlowEntered?.();
						signal.addEventListener("abort", () => {
							slowAborted = true;
							reject(new Error("aborted"));
						});
					}),
			},
		],
	});

	try {
		// 1. No host globals & code-generation / dynamic import blocked
		const sec = await sandbox.execute(`
			const checks = {
				hasProcess: typeof process !== "undefined",
				hasRequire: typeof require !== "undefined",
				hasFetch: typeof fetch !== "undefined",
				hasBuffer: typeof Buffer !== "undefined",
				hasTimers: typeof setTimeout !== "undefined",
				evalBlocked: false,
				fnCtorBlocked: false,
				protoCtorBlocked: false,
				importBlocked: false,
				remoteImageBlocked: false,
				protoStoreBlocked: false,
			};
			try { eval("1 + 1"); } catch { checks.evalBlocked = true; }
			try { new Function("return 1")(); } catch { checks.fnCtorBlocked = true; }
			try { ({}).constructor.constructor("return process")(); } catch { checks.protoCtorBlocked = true; }
			try { await import("node:fs"); } catch { checks.importBlocked = true; }
			try { image("https://example.com/pic.png"); } catch { checks.remoteImageBlocked = true; }
			try { store("__proto__", { polluted: true }); } catch { checks.protoStoreBlocked = true; }
			return checks;
		`);
		assert.equal(sec.ok, true);
		if (!sec.ok) throw new Error("unreachable");
		assert.deepEqual(sec.value, {
			hasProcess: false,
			hasRequire: false,
			hasFetch: false,
			hasBuffer: false,
			hasTimers: false,
			evalBlocked: true,
			fnCtorBlocked: true,
			protoCtorBlocked: true,
			importBlocked: true,
			remoteImageBlocked: true,
			protoStoreBlocked: true,
		});

		// 2. Unsettled promise deadlock fails fast instead of hanging until timeout
		const dead = await sandbox.execute(`await new Promise(() => {});`, { timeoutMs: 5_000 });
		assert.equal(dead.ok, false);
		if (dead.ok) throw new Error("unreachable");
		assert.equal(dead.error.kind, "script");
		assert.match(dead.error.message, /unsettled promise/i);
		assert.ok(dead.durationMs < 2_000, `expected fast deadlock detection, took ${dead.durationMs}ms`);

		// 3. Infinite loop is terminated by hard wall-clock timeout
		const loop = await sandbox.execute(`while (true) {}`, { timeoutMs: 120 });
		assert.equal(loop.ok, false);
		if (loop.ok) throw new Error("unreachable");
		assert.equal(loop.error.kind, "timeout");

		// 4. External AbortSignal cancels worker and in-flight tool calls deterministically
		const ac = new AbortController();
		onSlowEntered = () => {
			setTimeout(() => ac.abort(), 15);
		};
		const aborted = await sandbox.execute(`await tools.slow({});`, { signal: ac.signal });
		assert.equal(aborted.ok, false);
		if (aborted.ok) throw new Error("unreachable");
		assert.equal(aborted.error.kind, "aborted");
		assert.equal(slowAborted, true);
		assert.equal(aborted.calls[0]?.status, "cancelled");

		// 5. Failed script produces zero storeWrites
		const failedStore = await sandbox.execute(`store("a", 1); throw new Error("nope");`);
		assert.equal(failedStore.ok, false);
		assert.deepEqual(failedStore.storeWrites, { set: {}, delete: [] });
	} finally {
		await sandbox.close();
	}
});

test("durable codemode tool integrates with Guard hooks, persists CodemodeStoreDoc, and blocks denied paths", async () => {
	const dir = mkdtempSync(join(tmpdir(), "piroboros-cm-test-"));
	const home = join(dir, "home");
	const project = join(dir, "proj");
	const deniedDir = join(dir, "secret-vault");
	mkdirSync(home, { recursive: true });
	mkdirSync(project, { recursive: true });
	mkdirSync(deniedDir, { recursive: true });
	const allowedFile = join(project, "hello.txt");
	const secretFile = join(deniedDir, "creds.txt");
	writeFileSync(allowedFile, "hello from allowed file", "utf8");
	writeFileSync(secretFile, "TOP_SECRET_VALUE", "utf8");

	const credStore = new FileCredentialStore(join(home, "auth.json"), join(home, "auth.lock.sqlite"), () => {});
	const models: Models = createAppModels(credStore);
	const guard = createGuard({
		config: () => ({
			home,
			profile: dir,
			deny: [deniedDir],
			allow: [],
			shellTimeoutMs: 10_000,
			shellEnvAllow: [],
		}),
	});
	const echoTool = defineTool({
		name: "echo_upper",
		description: "Uppercase text",
		parameters: Type.Object({ text: Type.String() }),
		replay: "safe",
		async execute(args) {
			return { output: [{ type: "text" as const, text: args.text.toUpperCase() }] };
		},
	}) as ToolRegistration;

	const guardTools = guard.tools();
	const baseExt = defineExtension({ name: "base", tools: [...guardTools, echoTool] });
	const cm = createCodemodeExtension({
		config: () => ({ enabled: true, timeoutMs: 15_000, memoryLimitMb: 64, maxToolCalls: 32 }),
		tools: [...guardTools, echoTool],
	});

	const registry = createRegistry();
	registry.install(guard.extension);
	registry.install(baseExt);
	registry.install(cm.extension);

	const harness = await openHarness({
		models,
		registry,
		settings: { extensions: [guard.extension, baseExt, cm.extension] },
	});
	guard.bindHarness(harness);

	try {
		const conv = await harness.root(ctx, { agent: { extensions: [guard.extension, baseExt, cm.extension], cwd: project } });
		// Verify codemode tool cannot be invoked recursively (callers: ["model"])
		assert.deepEqual(cm.tool.callers, ["model"]);
		assert.equal(cm.status().tools.some((t) => t.name === "codemode"), false);
		assert.equal(cm.status().tools.some((t) => t.name === "read"), true);
		assert.equal(cm.status().tools.some((t) => t.name === "echo_upper"), true);

		// Drive codemode via a minimal mock api using real harness commit/snapshot + executeTool semantics
		// AND verify direct eval works cleanly too:
		const directRes = await cm.evalDirect(`
			store("ping", "pong");
			const names = searchTools("echo").map(t => t.name);
			text("matched:" + names.join(","));
			return load("ping");
		`);
		assert.equal(directRes.ok, true);
		if (!directRes.ok) throw new Error("unreachable");
		assert.equal(directRes.value, "pong");
		assert.deepEqual(directRes.output, [{ type: "text", text: "matched:echo_upper" }]);

		// Second evalDirect sees persisted directStore value
		const directRes2 = await cm.evalDirect(`return load("ping");`);
		assert.equal(directRes2.ok, true);
		if (!directRes2.ok) throw new Error("unreachable");
		assert.equal(directRes2.value, "pong");

		// Verify real Guard refusal via a harness tool task executing `codemode`
		const runToolTask = async (code: string) => {
			// Run a custom wrapper tool with callers: ["tools"]? No, use a synthetic ToolExecutionApi backed by a real task:
			// Better: execute cm.tool via a real ToolExecutionApi inside a conversation's ToolTask is internal,
			// so verify `guard` + `read` directly through the real registered tool + beforeTool hook via harness:
			return await cm.tool.execute(
				{ code } as never,
				{
					taskId: 1 as never,
					conversationId: conv.id,
					callId: "test_cm_1",
					registry: undefined as never,
					agent: async () => ({ tools: [...guardTools, echoTool, cm.tool], cwd: project }) as never,
					models,
					env: undefined,
					now: () => Date.now(),
					output: () => {},
					outputWindow: undefined,
					retainedOutput: () => ({ text: "", truncated: false }),
					diagnostic: () => {},
					details: async () => {},
					commit: (fn: Parameters<typeof harness.commit>[0], c: Parameters<typeof harness.commit>[1]) => harness.commit(fn, c),
					snapshot: (doc: unknown, ...rest: unknown[]) => (harness.snapshot as (...a: unknown[]) => Promise<unknown>)(doc, ...rest),
					memo: async () => undefined as never,
					createTask: async () => { throw new Error("unused"); },
					getTask: async () => undefined,
					waitForTask: async () => { throw new Error("unused"); },
					conversation: async () => undefined,
					executeTool: async (name: string, args: unknown, c: typeof ctx) => {
						// Run guard's real beforeTool hook to verify guard enforcement on nested calls!
						const hookFn = (guard.extension.hooks?.[0] as { handlers?: { beforeTool?: (call: unknown, api: unknown, c: unknown) => Promise<{ block?: string } | undefined> } } | undefined)?.handlers?.beforeTool;
						if (hookFn) {
							const verdict = await hookFn(
								{ name, arguments: args, id: "nested_1" },
								{ conversationId: conv.id, snapshot: (doc: unknown, ...r: unknown[]) => (harness.snapshot as (...a: unknown[]) => Promise<unknown>)(doc, ...r) },
								c,
							);
							if (verdict?.block) {
								return {
									taskId: 2 as never,
									isError: true,
									diagnostics: [{ severity: "error", message: verdict.block }],
								};
							}
						}
						if (name === "echo_upper") {
							const out = await echoTool.execute(args as never, {} as never, c);
							const firstText = out.output?.find((b) => b.type === "text");
							return { taskId: 2 as never, isError: false, structuredOutput: firstText && "text" in firstText ? firstText.text : "", diagnostics: [] };
						}
						if (name === "read") {
							return { taskId: 2 as never, isError: false, structuredOutput: readFileSync(String((args as { path: string }).path), "utf8"), diagnostics: [] };
						}
						return { taskId: 2 as never, isError: true, diagnostics: [{ severity: "error", message: `unknown ${name}` }] };
					},
				} as never,
				ctx,
			);
		};

		// Step 1: Compose read + echo_upper + durable store write, AND verify Guard blocks secretFile
		const r1 = await runToolTask(`
			const content = await tools.read({ path: ${JSON.stringify(allowedFile)} });
			const upper = await tools.echo_upper({ text: content });
			let blockedMsg = "";
			try {
				await tools.read({ path: ${JSON.stringify(secretFile)} });
			} catch (err) {
				blockedMsg = err.message;
			}
			store("savedUpper", upper);
			text("blocked=" + blockedMsg);
			return upper;
		`);
		assert.equal(r1.isError, false);
		const texts1 = (r1.output ?? []).filter((b) => b.type === "text").map((b) => ("text" in b ? b.text : ""));
		assert.match(texts1.join("\n"), /blocked=blocked by guard:/i);
		assert.match(texts1.join("\n"), /HELLO FROM ALLOWED FILE/);

		// Step 2: Second invocation reads durably persisted CodemodeStoreDoc value
		const r2 = await runToolTask(`return load("savedUpper");`);
		assert.equal(r2.isError, false);
		const texts2 = (r2.output ?? []).filter((b) => b.type === "text").map((b) => ("text" in b ? b.text : ""));
		assert.equal(texts2.join("\n"), "HELLO FROM ALLOWED FILE");
	} finally {
		await harness.close(ctx);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("codemode config validation and /codemode slash suggestions", () => {
	const okCfg = validateSettings({
		codemode: { enabled: false, timeoutMs: 30_000, memoryLimitMb: 48, maxToolCalls: 32 },
	});
	assert.equal(okCfg.codemode?.enabled, false);
	assert.equal(okCfg.codemode?.timeoutMs, 30_000);

	assert.throws(() => validateSettings({ codemode: { timeoutMs: 500 } }), SettingsError);
	assert.throws(() => validateSettings({ codemode: { memoryLimitMb: 8 } }), SettingsError);
	assert.throws(() => validateSettings({ codemode: { bogus: true } }), SettingsError);

	const rootSuggestions = suggest("/code");
	assert.equal(rootSuggestions.some((s) => s.label === "/codemode"), true);
	const subSuggestions = suggest("/codemode ");
	assert.deepEqual(
		subSuggestions.map((s) => s.label),
		["on", "off", "status", "tools", "eval"],
	);
});

test("F-01: codemode VM never receives outer-realm Error instances from import(), formatValue/hostBridge, or finalizeOk", async () => {
	const sandbox = new PiroborosCodemodeSandbox({ timeoutMs: 5_000, memoryLimitMb: 64 });
	try {
		// 1. Dynamic import() rejection must yield a VM-realm Error
		const importRes = await sandbox.execute(`
			try {
				await import("node:fs");
				return { thrown: false };
			} catch (err) {
				return {
					thrown: true,
					isVmError: err instanceof Error,
					name: err && err.name,
				};
			}
		`);
		assert.equal(importRes.ok, true, importRes.ok ? "" : importRes.error.message);
		assert.deepEqual(importRes.value, {
			thrown: true,
			isVmError: true,
			name: "Error",
		});

		// 2. Null-prototype Error.stack + console.log + Object.create(null) must not throw outer TypeError
		const stackRes = await sandbox.execute(`
			const badErr = new Error("null stack");
			badErr.stack = Object.create(null);
			try {
				text(badErr);
				console.log(badErr);
				text(Object.create(null));
				return { leakedOuterError: false };
			} catch (err) {
				return {
					leakedOuterError: !(err instanceof Error),
					isVmError: err instanceof Error,
				};
			}
		`);
		assert.equal(stackRes.ok, true, stackRes.ok ? "" : stackRes.error.message);
		assert.deepEqual(stackRes.value, { leakedOuterError: false });

		// 3. Overriding VM JSON.stringify before store() + exit() and Array.prototype.join before console.log()
		//    must neither crash with outer SyntaxError nor bypass exit semantics
		const poisonRes = await sandbox.execute(`
			Array.prototype.map = () => { throw new Error("poisoned map"); };
			Array.prototype.join = () => { throw new Error("poisoned join"); };
			console.log("hello", "world");
			JSON.stringify = () => "{not-valid-json";
			try {
				store("k", { a: 1 });
				exit();
			} catch (err) {
				return {
					caught: true,
					isVmError: err instanceof Error,
					message: String(err && err.message),
				};
			}
			return { caught: false };
		`);
		assert.equal(poisonRes.ok, true, poisonRes.ok ? "" : poisonRes.error.message);
		const poisonTexts = poisonRes.output.filter((o) => o.type === "text").map((o) => o.text);
		assert.equal(poisonTexts.some((t) => t.includes("hello world")), true);
		assert.deepEqual(poisonRes.storeWrites?.set?.k, { a: 1 });
		const val = poisonRes.value as { caught?: boolean; isVmError?: boolean } | undefined;
		if (val?.caught) {
			assert.equal(val.isVmError, true, "caught error from store()/exit() must be a VM Error");
		}
	} finally {
		await sandbox.close();
	}
});

test("F-22: tool aliases, maxToolCalls cap, valueJson clipping, validateStoreWrites, and unsettled exit store skip", async () => {
	// 1. Alias collision: my-tool -> my_tool, my_tool -> my_tool_2 (must NOT overwrite my_tool)
	const aliasSandbox = new PiroborosCodemodeSandbox({
		timeoutMs: 5_000,
		tools: [
			{ name: "my-tool", execute: () => "from-dash" },
			{ name: "my_tool", execute: () => "from-underscore" },
		],
	});
	try {
		const aliasRes = await aliasSandbox.execute(`
			const a = await tools.my_tool({});
			const b = await tools.my_tool_2({});
			return { a, b };
		`);
		assert.equal(aliasRes.ok, true, aliasRes.ok ? "" : aliasRes.error.message);
		assert.deepEqual(aliasRes.value, { a: "from-dash", b: "from-underscore" });
	} finally {
		await aliasSandbox.close();
	}

	// 2. maxToolCalls enforcement BEFORE pushes to calls[]
	const capSandbox = new PiroborosCodemodeSandbox({
		timeoutMs: 5_000,
		maxToolCalls: 3,
		tools: [{ name: "ping", execute: () => "pong" }],
	});
	try {
		const capRes = await capSandbox.execute(`
			for (let i = 0; i < 503; i++) {
				try { await tools.ping({}); } catch {}
			}
			return true;
		`);
		assert.equal(capRes.ok, true, capRes.ok ? "" : capRes.error.message);
		assert.ok(capRes.calls.length <= 3, `Expected calls.length <= 3, got ${capRes.calls.length}`);
	} finally {
		await capSandbox.close();
	}

	// 3a. Multi-MB return valueJson clipped to maxOutputChars
	const clipSandbox = new PiroborosCodemodeSandbox({ timeoutMs: 5_000, maxOutputChars: 2_048 });
	try {
		const bigStr = await clipSandbox.execute(`return "A".repeat(2_000_000);`);
		assert.equal(bigStr.ok, true, bigStr.ok ? "" : bigStr.error.message);
		assert.ok(JSON.stringify(bigStr.value).length <= 2_048, "string return must be clipped to maxOutputChars");

		const bigObj = await clipSandbox.execute(`return { big: "B".repeat(2_000_000) };`);
		assert.equal(bigObj.ok, true, bigObj.ok ? "" : bigObj.error.message);
		assert.ok(JSON.stringify(bigObj.value).length <= 2_048, "object return must be clipped to maxOutputChars");
	} finally {
		await clipSandbox.close();
	}

	// 3b. Host-boundary storeWrites validation
	const sandboxMod = await import("./sandbox.ts") as Record<string, unknown>;
	assert.equal(typeof sandboxMod.validateStoreWrites, "function", "sandbox.ts must export validateStoreWrites");
	const validateStoreWrites = sandboxMod.validateStoreWrites as (writes: unknown, existing?: Record<string, unknown>) => unknown;
	const protoObj = JSON.parse('{"__proto__":{"polluted":1}}') as Record<string, unknown>;
	assert.throws(() => validateStoreWrites({ set: protoObj, delete: [] }));
	assert.throws(() => validateStoreWrites({ set: { constructor: 1 }, delete: [] }));
	assert.throws(() => validateStoreWrites({ set: { prototype: 1 }, delete: [] }));
	assert.throws(() => validateStoreWrites({ set: { huge: "X".repeat(300_000) }, delete: [] }));

	// 4. Slow un-aborted nested tool on exit() must NOT deadlock and must NOT commit dirty CodemodeStoreDoc
	const ext = createCodemodeExtension({
		config: () => ({ enabled: true, timeoutMs: 5_000, memoryLimitMb: 64, maxToolCalls: 16 }),
		tools: [
			defineTool({
				name: "slow_io",
				description: "Simulates child Task not settling on cancelCall()",
				parameters: Type.Object({}),
				replay: "safe",
				async execute() { return { output: [{ type: "text", text: "ok" }] }; },
			}) as unknown as ToolRegistration,
		],
	});
	const cmTool = ext.tool;
	let commitCount = 0;
	const start = Date.now();
	const toolRes = await cmTool.execute(
		{ code: `void tools.slow_io({}); store("dirty", "must-not-commit"); exit();` } as never,
		{
			conversationId: "conv-f22",
			agent: async () => ({ tools: cmTool ? [] : [] }),
			snapshot: async () => ({ values: { pre: 1 } }),
			commit: async () => { commitCount += 1; },
			executeTool: async () => await new Promise(() => {}), // Deliberately hangs past cancelCall(), modeling pi-durable ToolTask
		} as never,
		ctx,
	);
	const elapsed = Date.now() - start;
	assert.ok(elapsed < 3_000, `codemode.execute() deadlocked (${elapsed} ms)`);
	assert.equal(commitCount, 0, "CodemodeStoreDoc MUST NOT commit when nested call remained unsettled on exit()");
	const details = (toolRes.details ?? {}) as Record<string, unknown>;
	assert.equal(details.storeCommitSkipped, true, "details.storeCommitSkipped must be true");
	const outText = (toolRes.output ?? []).filter((b) => b.type === "text").map((b) => ("text" in b ? b.text : "")).join("\n");
	assert.match(outText, /skipped committing store/i);
});

test("s1 declarations include System One hint only when enabled and bypass api.executeTool", async () => {
	const tools: CodemodeTool[] = [{ name: "ping", description: "Ping tool", execute: () => "pong" }];
	const base = renderDeclarations({ tools, includeBuiltins: true });
	const withS1 = renderDeclarations({ tools, includeBuiltins: true, includeSystemOne: true });
	assert.equal(base, renderDeclarations({ tools, includeBuiltins: true, includeSystemOne: false }));
	assert.equal(base.includes("declare const s1"), false);
	assert.match(withS1, /batch multiple questions on the same state via s1\.evaluate\(\)/);
	assert.match(withS1, /declare const s1:/);

	let nestedToolExecutions = 0;
	const ext = createCodemodeExtension({
		config: () => ({ enabled: true, timeoutMs: 5_000, memoryLimitMb: 64, maxToolCalls: 16 }),
		tools: [
			defineTool({
				name: "ping",
				description: "Ping",
				parameters: Type.Object({}),
				replay: "safe",
				async execute() {
					return { output: [{ type: "text", text: "pong" }] };
				},
			}) as unknown as ToolRegistration,
		],
		systemOne: {
			model: "jev-1.14",
			maxCalls: 4,
			evaluate: async (args) => {
				assert.equal(args.state, "hello");
				return {
					model: "jev-1.14",
					answers: { q: { type: "noul", noul: 0.77 } },
					usage: { inputTokens: 12, outputTokens: 3, cost: 0 },
				};
			},
		},
	});
	assert.match(ext.declarations(), /declare const s1:/);

	const res = await ext.tool.execute(
		{ code: `const r = await s1.noul("hello", "Is it ready?"); return r.prob;` } as never,
		{
			conversationId: 1,
			agent: async () => ({ tools: [] }),
			snapshot: async () => ({ values: {} }),
			commit: async () => {},
			executeTool: async () => {
				nestedToolExecutions += 1;
				return { output: [{ type: "text", text: "should not run" }] };
			},
		} as never,
		ctx,
	);
	assert.equal(res.isError, false);
	assert.equal(nestedToolExecutions, 0, "s1 must use internal __s1_evaluate bridge, not api.executeTool");
	assert.equal((res.output?.[0] as { text?: string })?.text, "0.77");
});
