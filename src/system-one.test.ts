import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Type } from "typebox";
import {
	createCodemodeExtension,
	PiroborosCodemodeSandbox,
	renderDeclarations,
	buildCodemodeDescription,
	type CodemodeTool,
} from "./codemode/index.ts";
import {
	diffSecurityKeys,
	isSystemOneEnabled,
	SECURITY_KEYS,
	SettingsError,
	validateSettings,
	withDefaults,
	writeJsonFile,
} from "./config.ts";
import { runDoctor } from "./doctor.ts";
import { ctx, defineTool, type ToolRegistration } from "./durable.ts";
import { AgentTreeController } from "./state/agent-tree-fsm.ts";
import {
	createSystemOneClient,
	normalizeSystemOneEndpoint,
	prepareSystemOnePayload,
	recordSystemOneTelemetry,
	resolveSystemOneApiKey,
	SystemOneError,
} from "./system-one.ts";
import { openTelemetry } from "./telemetry.ts";

interface RecordedRequest {
	method: string;
	url: string;
	authorization: string;
	rawBody: string;
	json: Record<string, unknown>;
}

async function startMockServer(
	handler: (req: IncomingMessage, rawBody: string, res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
	const sockets = new Set<import("node:net").Socket>();
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const rawBody = Buffer.concat(chunks).toString("utf8");
			Promise.resolve(handler(req, rawBody, res)).catch((err) => {
				if (!res.headersSent) {
					res.writeHead(500, { "content-type": "text/plain", connection: "close" });
					res.end(String(err));
				}
			});
		});
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${addr.port}`,
		close: async () => {
			for (const s of sockets) s.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

function jevFixtureAnswers(questions: Record<string, { type: string; criteria?: unknown }>, itemProb?: number) {
	const answers: Record<string, unknown> = {};
	for (const [key, q] of Object.entries(questions)) {
		if (q.type === "noul") {
			answers[key] = { type: "noul", noul: itemProb ?? 0.28 };
		} else if (q.type === "choice") {
			answers[key] = {
				type: "choice",
				choice: "inspect_cli",
				confidence: 0.33,
				probabilities: { inspect_cli: 0.55, fix_parser: 0.34, retry: 0.11 },
			};
		} else if (q.type === "score") {
			answers[key] = {
				type: "score",
				score: 1.21,
				confidence: 0.61,
				legend: { "0": "level 0", "1": "level 1", "2": "level 2" },
				probabilities: { "0": 0.03, "1": 0.74, "2": 0.23 },
			};
		}
	}
	return answers;
}

test("1. Disabled-by-default parity & settings validation/security keys", async () => {
	const tools = [
		defineTool({
			name: "ping",
			description: "Ping",
			parameters: Type.Object({ msg: Type.Optional(Type.String()) }),
			replay: "safe",
			async execute() {
				return { output: [{ type: "text", text: "ok" }] };
			},
		}) as unknown as ToolRegistration,
	];

	// Declarations & description are byte-for-byte identical when systemOne is unset/false
	const toolSpecs = tools.map((t) => ({
		name: t.name,
		description: t.description,
		inputSchema: t.parameters as Record<string, unknown>,
		outputSchema: { type: "string" } as Record<string, unknown>,
	}));
	const baseDecls = renderDeclarations({ tools: toolSpecs, includeBuiltins: true });
	const falseDecls = renderDeclarations({ tools: toolSpecs, includeBuiltins: true, includeSystemOne: false });
	assert.equal(baseDecls, falseDecls);
	assert.equal(baseDecls.includes("declare const s1"), false);

	const baseDesc = buildCodemodeDescription(toolSpecs);
	const falseDesc = buildCodemodeDescription(toolSpecs, false);
	assert.equal(baseDesc, falseDesc);

	const unsetCm = createCodemodeExtension({
		config: () => ({ enabled: true, timeoutMs: 5_000, memoryLimitMb: 64, maxToolCalls: 16 }),
		tools,
	});
	const undefCm = createCodemodeExtension({
		config: () => ({ enabled: true, timeoutMs: 5_000, memoryLimitMb: 64, maxToolCalls: 16 }),
		tools,
		systemOne: undefined,
	});
	assert.equal(unsetCm.tool.description, undefCm.tool.description);
	assert.equal(JSON.stringify(unsetCm.tool.parameters), JSON.stringify(undefCm.tool.parameters));
	assert.equal(unsetCm.declarations(), baseDecls);

	// Inside VM, `s1` is completely absent when disabled
	const vmDisabled = await unsetCm.evalDirect(`return { hasS1: "s1" in globalThis, typeS1: typeof s1 };`);
	assert.equal(vmDisabled.ok, true, vmDisabled.ok ? "" : vmDisabled.error.message);
	assert.deepEqual(vmDisabled.value, { hasS1: false, typeS1: "undefined" });

	// settings.json.example carries a valid disabled systemOne snippet
	const example = JSON.parse(readFileSync(new URL("../settings.json.example", import.meta.url), "utf8")) as { systemOne: unknown };
	const validatedExample = validateSettings({ systemOne: example.systemOne });
	assert.equal(isSystemOneEnabled(validatedExample), false);
	assert.equal(withDefaults(validatedExample).systemOne.enabled, false);

	// Setting systemOne with model enables automatically unless enabled: false
	const implicitOn = validateSettings({ systemOne: { model: "jev-1.14" } });
	assert.equal(isSystemOneEnabled(implicitOn), true);
	assert.equal(withDefaults(implicitOn).systemOne.enabled, true);
	assert.equal(withDefaults(implicitOn).systemOne.baseUrl, "https://opencode.ai/inference/go/systemone/v1");

	// Validation errors & security keys
	assert.throws(() => validateSettings({ systemOne: { enabled: true } }), SettingsError);
	assert.throws(() => validateSettings({ systemOne: { baseUrl: "http://example.com/v1", model: "jev-1.14" } }), SettingsError);
	assert.throws(() => validateSettings({ systemOne: { model: "jev-1.14", apiKeyEnv: "1BAD-ENV" } }), SettingsError);
	assert.throws(() => validateSettings({ systemOne: { model: "jev-1.14", maxCallsPerExec: 65 } }), SettingsError);
	assert.ok(SECURITY_KEYS.includes("systemOne.model"));
	assert.ok(diffSecurityKeys({}, { systemOne: { model: "jev-1.14" } }).some((l) => l.includes("systemOne.model")));
});

test("2. Endpoint normalization and OpenCode Go / env credential resolution", async () => {
	assert.equal(normalizeSystemOneEndpoint(), "https://opencode.ai/inference/go/systemone/v1/systemone");
	assert.equal(
		normalizeSystemOneEndpoint("https://opencode.ai/inference/go/systemone/v1/"),
		"https://opencode.ai/inference/go/systemone/v1/systemone",
	);
	assert.equal(
		normalizeSystemOneEndpoint("https://opencode.ai/inference/go/systemone/"),
		"https://opencode.ai/inference/go/systemone",
	);
	assert.equal(normalizeSystemOneEndpoint("http://127.0.0.1:8787"), "http://127.0.0.1:8787/systemone");
	assert.throws(() => normalizeSystemOneEndpoint("http://remote.example.com/v1"), SystemOneError);

	const tmp = mkdtempSync(join(tmpdir(), "piro-s1-auth-"));
	try {
		const authPath = join(tmp, "auth.json");
		writeJsonFile(authPath, {
			"opencode-go": { type: "api_key", key: "go-key-from-auth-json" },
			opencode: { type: "api_key", key: "zen-key" },
		});
		const fromEnv = await resolveSystemOneApiKey({
			env: { OPENCODE_API_KEY: "env-direct-key" },
			authPath,
		});
		assert.deepEqual(fromEnv, { key: "env-direct-key", source: "env:OPENCODE_API_KEY" });

		const fromAuth = await resolveSystemOneApiKey({ env: {}, authPath });
		assert.deepEqual(fromAuth, { key: "go-key-from-auth-json", source: "auth.json:opencode-go" });

		const fromModels = await resolveSystemOneApiKey({
			env: {},
			models: {
				getAuth: async (id) => (id === "opencode-go" ? { auth: { apiKey: "models-resolved-key" } } : undefined),
			},
		});
		assert.deepEqual(fromModels, { key: "models-resolved-key", source: "models:opencode-go" });

		// Custom apiKeyEnv does NOT silently fall back to opencode auth.json
		const customMissing = await resolveSystemOneApiKey({ apiKeyEnv: "CUSTOM_S1_KEY", env: {}, authPath });
		assert.equal(customMissing, undefined);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("3. Batched s1.evaluate (noul + choice + score in 1 call) and bounded s1.triage partitioning", async () => {
	const recorded: RecordedRequest[] = [];
	let currentActive = 0;
	let maxObservedActive = 0;
	const server = await startMockServer(async (req, rawBody, res) => {
		currentActive += 1;
		maxObservedActive = Math.max(maxObservedActive, currentActive);
		const json = JSON.parse(rawBody) as { model: string; state: unknown; questions: Record<string, { type: string }> };
		recorded.push({
			method: req.method ?? "",
			url: req.url ?? "",
			authorization: String(req.headers.authorization ?? ""),
			rawBody,
			json,
		});
		await new Promise((r) => setTimeout(r, 15));
		currentActive -= 1;

		let itemProb: number | undefined;
		if (typeof json.state === "string" && json.state.startsWith("score:")) {
			itemProb = Number(json.state.slice("score:".length));
		}
		res.writeHead(200, { "content-type": "application/json", connection: "close" });
		res.end(
			JSON.stringify({
				model: json.model,
				answers: jevFixtureAnswers(json.questions, itemProb),
				usage: {
					input_tokens: 441,
					output_tokens: 74,
					cost: 0,
					opencode: {
						billing_source: "go",
						list_cost: 0.00001852,
						allowance: 0.00011113,
						tokens: { input: 441, output: 74, reasoning: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 },
					},
				},
			}),
		);
	});

	try {
		const client = createSystemOneClient({
			baseUrl: server.url,
			model: "jev-1.14",
			env: { OPENCODE_API_KEY: "test-opencode-key-123" },
		});
		const sandbox = new PiroborosCodemodeSandbox({
			timeoutMs: 10_000,
			systemOne: {
				maxCalls: client.maxCallsPerExec,
				evaluate: async (args, execCtx) => await client.evaluate(args.state as never, args.questions as never, { signal: execCtx.signal }),
			},
		});
		try {
			const batchRes = await sandbox.execute(`
				const evalRes = await s1.evaluate(
					{ diff: "bin/cli.ts", failures: 2 },
					{
						q_noul: { type: "noul", instructions: "Should we inspect CLI parser first?" },
						q_choice: { type: "choice", instructions: "Next action?", criteria: { inspect_cli: "Check CLI", fix_parser: "Edit parser", retry: "Rerun" } },
						q_score: { type: "score", instructions: "Confidence level", criteria: ["level 0", "level 1", "level 2"] }
					}
				);
				return evalRes;
			`);
			assert.equal(batchRes.ok, true, batchRes.ok ? "" : batchRes.error.message);
			assert.equal(recorded.length, 1, "Batched s1.evaluate must issue exactly 1 HTTP POST");
			assert.equal(recorded[0]!.method, "POST");
			assert.equal(recorded[0]!.url, "/systemone");
			assert.equal(recorded[0]!.authorization, "Bearer test-opencode-key-123");
			const val = batchRes.value as { model: string; answers: Record<string, unknown>; usage: Record<string, unknown> };
			assert.equal(val.model, "jev-1.14");
			assert.deepEqual(val.usage, {
				inputTokens: 441,
				outputTokens: 74,
				cost: 0,
				listCost: 0.00001852,
				allowance: 0.00011113,
				billingSource: "go",
			});

			const triageRes = await sandbox.execute(`
				return await s1.triage(
					[
						{ id: "a", p: 0.92 },
						{ id: "b", p: 0.51 },
						{ id: "c", p: 0.12 },
						{ id: "d", p: 0.85 },
						{ id: "e", p: 0.44 }
					],
					"Keep candidate?",
					{ high: 0.8, low: 0.2, concurrency: 2, toState: (x) => "score:" + x.p }
				);
			`);
			assert.equal(triageRes.ok, true, triageRes.ok ? "" : triageRes.error.message);
			assert.ok(maxObservedActive <= 2, `triage concurrency exceeded limit: ${maxObservedActive}`);
			assert.deepEqual(triageRes.value, {
				keep: [
					{ item: { id: "a", p: 0.92 }, prob: 0.92 },
					{ item: { id: "d", p: 0.85 }, prob: 0.85 },
				],
				uncertain: [
					{ item: { id: "b", p: 0.51 }, prob: 0.51 },
					{ item: { id: "e", p: 0.44 }, prob: 0.44 },
				],
				drop: [{ item: { id: "c", p: 0.12 }, prob: 0.12 }],
			});
		} finally {
			await sandbox.close();
		}
	} finally {
		await server.close();
	}
});

test("4. Host-side redactSensitive() strips secrets from state BEFORE leaving the process", async () => {
	const receivedBodies: string[] = [];
	const apiKey = "oc_live_super_secret_key_value_9988";
	const server = await startMockServer((_req, rawBody, res) => {
		receivedBodies.push(rawBody);
		const json = JSON.parse(rawBody) as { model: string; questions: Record<string, { type: string }> };
		res.writeHead(200, { "content-type": "application/json", connection: "close" });
		res.end(
			JSON.stringify({
				model: json.model,
				answers: jevFixtureAnswers(json.questions, 0.7),
				usage: { input_tokens: 10, output_tokens: 2, cost: 0 },
			}),
		);
	});

	try {
		const client = createSystemOneClient({
			baseUrl: server.url,
			model: "jev-1.14",
			env: { OPENCODE_API_KEY: apiKey },
		});
		const sandbox = new PiroborosCodemodeSandbox({
			timeoutMs: 5_000,
			systemOne: {
				maxCalls: 4,
				evaluate: async (args, execCtx) => await client.evaluate(args.state as never, args.questions as never, { signal: execCtx.signal }),
			},
		});
		try {
			const res = await sandbox.execute(`
				return await s1.noul({
					note: "Authorization: Bearer sk-ant-api03-1234567890abcdef123456",
					jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature123456",
					rawOpenCode: ${JSON.stringify(apiKey)},
					apiKey: "plain-field-secret-xyz",
					pem: "-----BEGIN PRIVATE KEY-----\\nMIIBVQIBADANBgkqhkiG9w0\\n-----END PRIVATE KEY-----"
				}, "Safe to proceed?");
			`);
			assert.equal(res.ok, true, res.ok ? "" : res.error.message);
			assert.equal(receivedBodies.length, 1);
			const body = receivedBodies[0]!;
			assert.equal(body.includes("sk-ant-api03"), false, "Anthropic key must be redacted before HTTP send");
			assert.equal(body.includes("eyJhbGci"), false, "JWT must be redacted before HTTP send");
			assert.equal(body.includes(apiKey), false, "System One API key literal must be redacted before HTTP send");
			assert.equal(body.includes("plain-field-secret-xyz"), false, "Sensitive apiKey JSON field must be redacted");
			assert.equal(body.includes("MIIBVQIBADANBgkqhkiG9w0"), false, "PEM body must be redacted");
			assert.equal(body.includes("[REDACTED]"), true);
		} finally {
			await sandbox.close();
		}
	} finally {
		await server.close();
	}
});

test("5. Bounds, question criteria validation, and independent maxS1Calls FSM cap", async () => {
	let httpCalls = 0;
	const server = await startMockServer((_req, rawBody, res) => {
		httpCalls += 1;
		const json = JSON.parse(rawBody) as { model: string; questions: Record<string, { type: string }> };
		res.writeHead(200, { "content-type": "application/json", connection: "close" });
		res.end(
			JSON.stringify({
				model: json.model,
				answers: jevFixtureAnswers(json.questions, 0.5),
				usage: { input_tokens: 5, output_tokens: 1, cost: 0 },
			}),
		);
	});

	try {
		// Pre-flight validation rejections must happen BEFORE any HTTP request
		assert.throws(
			() => prepareSystemOnePayload({ model: "jev-1.14", state: "x".repeat(2_000), questions: { q: { type: "noul", instructions: "ok" } }, maxStateBytes: 1_024 }),
			(e: unknown) => e instanceof SystemOneError && e.code === "state_too_large",
		);
		assert.throws(
			() => prepareSystemOnePayload({ model: "jev-1.14", state: "ok", questions: {} }),
			(e: unknown) => e instanceof SystemOneError && e.code === "validation",
		);
		const tooManyChoiceKeys = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`k${i}`, `opt ${i}`]));
		assert.throws(
			() => prepareSystemOnePayload({ model: "jev-1.14", state: "ok", questions: { c: { type: "choice", instructions: "pick", criteria: tooManyChoiceKeys } } }),
			(e: unknown) => e instanceof SystemOneError && e.code === "validation",
		);
		assert.throws(
			() => prepareSystemOnePayload({ model: "jev-1.14", state: "ok", questions: { s: { type: "score", instructions: "rate", criteria: ["only one"] } } }),
			(e: unknown) => e instanceof SystemOneError && e.code === "validation",
		);
		assert.throws(
			() =>
				prepareSystemOnePayload({
					model: "jev-1.14",
					state: "ok",
					questions: { s: { type: "score", instructions: "rate", criteria: Array.from({ length: 11 }, (_, i) => `l${i}`) } },
				}),
			(e: unknown) => e instanceof SystemOneError && e.code === "validation",
		);
		assert.equal(httpCalls, 0);

		const client = createSystemOneClient({
			baseUrl: server.url,
			model: "jev-1.14",
			maxCallsPerExec: 2,
			maxStateBytes: 2_048,
			env: { OPENCODE_API_KEY: "cap-test-key" },
		});
		let toolCount = 0;
		const pingTool: CodemodeTool = { name: "ping", execute: () => `pong-${++toolCount}` };
		const sandbox = new PiroborosCodemodeSandbox({
			timeoutMs: 5_000,
			maxToolCalls: 4,
			tools: [pingTool],
			systemOne: {
				maxCalls: 2,
				evaluate: async (args, execCtx) => await client.evaluate(args.state as never, args.questions as never, { signal: execCtx.signal }),
			},
		});
		try {
			// Oversized state rejected cleanly without hitting server
			const bigRes = await sandbox.execute(`
				let bigErr = null;
				try { await s1.noul("Z".repeat(5000), "ok?"); } catch (e) { bigErr = e.message; }
				return bigErr;
			`);
			assert.equal(bigRes.ok, true, bigRes.ok ? "" : bigRes.error.message);
			assert.match(String(bigRes.value), /maxStateBytes/i);
			assert.equal(httpCalls, 0, "Oversized state must reject before HTTP request");

			const res = await sandbox.execute(`
				// First 2 S1 calls succeed
				const a = await s1.noul("s1", "one");
				const b = await s1.noul("s2", "two");
				// 3rd S1 call hits maxS1Calls = 2 cap
				let capErr = null;
				try { await s1.noul("s3", "three"); } catch (e) { capErr = e.message; }

				// Independent tools.* budget (4) still works after S1 cap is exhausted
				const t1 = await tools.ping({});
				const t2 = await tools.ping({});
				const t3 = await tools.ping({});
				return { a, b, capErr, toolResults: [t1, t2, t3] };
			`);
			assert.equal(res.ok, true, res.ok ? "" : res.error.message);
			assert.equal(httpCalls, 2, "Only 2 S1 HTTP calls may ever reach the server");
			const val = res.value as { capErr: string; toolResults: string[] };
			assert.match(val.capErr, /Maximum System One calls \(2\) exceeded/);
			assert.deepEqual(val.toolResults, ["pong-1", "pong-2", "pong-3"]);
		} finally {
			await sandbox.close();
		}
	} finally {
		await server.close();
	}
});

test("6. Outer-realm VM error and return object seals on HTTP 500 & validation failures", async () => {
	const secretKey = "s1_top_secret_bearer_token_do_not_leak";
	const server = await startMockServer((_req, _rawBody, res) => {
		res.writeHead(500, { "content-type": "text/plain", connection: "close" });
		res.end(`upstream failed for Bearer ${secretKey}`);
	});

	try {
		const client = createSystemOneClient({
			baseUrl: server.url,
			model: "jev-1.14",
			env: { OPENCODE_API_KEY: secretKey },
		});
		const sandbox = new PiroborosCodemodeSandbox({
			timeoutMs: 5_000,
			systemOne: {
				maxCalls: 4,
				evaluate: async (args, execCtx) => await client.evaluate(args.state as never, args.questions as never, { signal: execCtx.signal }),
			},
		});
		try {
			const res = await sandbox.execute(`
				let caught = null;
				try {
					await s1.noul("state", "will fail 500");
				} catch (err) {
					let ctorStatus = "unexpected";
					try {
						err.constructor.constructor("return process")();
						ctorStatus = "LEAKED";
					} catch (inner) {
						ctorStatus = inner instanceof EvalError ? "SEALED" : inner.name;
					}
					caught = {
						isVmError: err instanceof Error,
						protoEq: Object.getPrototypeOf(err) === Error.prototype,
						ctorEq: err.constructor === Error,
						message: err.message,
						ctorStatus,
					};
				}
				return caught;
			`);
			assert.equal(res.ok, true, res.ok ? "" : res.error.message);
			const caught = res.value as {
				isVmError: boolean;
				protoEq: boolean;
				ctorEq: boolean;
				message: string;
				ctorStatus: string;
			};
			assert.equal(caught.isVmError, true);
			assert.equal(caught.protoEq, true);
			assert.equal(caught.ctorEq, true);
			assert.equal(caught.ctorStatus, "SEALED");
			assert.equal(caught.message.includes(secretKey), false, "API key must never appear in error message");
			assert.match(caught.message, /HTTP 500/);
		} finally {
			await sandbox.close();
		}
	} finally {
		await server.close();
	}
});

test("7. Deterministic abort & per-call timeout settlement (zero hanging requests)", async () => {
	let abortedOnServer = 0;
	let requestCount = 0;
	let onSecondRequest: (() => void) | undefined;
	const waitFor = async (pred: () => boolean, maxMs = 1_500): Promise<boolean> => {
		const deadline = Date.now() + maxMs;
		while (Date.now() < deadline) {
			if (pred()) return true;
			await new Promise((r) => setTimeout(r, 15));
		}
		return pred();
	};
	const server = await startMockServer((req) => {
		requestCount += 1;
		if (requestCount === 2) onSecondRequest?.();
		req.on("close", () => {
			abortedOnServer += 1;
		});
		// Deliberately hang forever until client aborts or times out.
	});

	try {
		// 7a. Per-call timeout aborts in-flight HTTP request and surfaces cleanly as VM Error
		const timeoutClient = createSystemOneClient({
			baseUrl: server.url,
			model: "gemini-decision-1",
			timeoutMs: 500,
			env: { OPENCODE_API_KEY: "abort-timeout-key" },
		});
		const sandbox = new PiroborosCodemodeSandbox({
			timeoutMs: 5_000,
			systemOne: {
				maxCalls: 4,
				evaluate: async (args, execCtx) =>
					await timeoutClient.evaluate(args.state as never, args.questions as never, { signal: execCtx.signal }),
			},
		});
		try {
			const timeoutRes = await sandbox.execute(`
				try {
					await s1.noul("hang", "will time out");
					return { timedOut: false };
				} catch (e) {
					return { timedOut: true, isVmErr: e instanceof Error, msg: e.message };
				}
			`);
			assert.equal(timeoutRes.ok, true, timeoutRes.ok ? "" : timeoutRes.error.message);
			const val = timeoutRes.value as { timedOut: boolean; isVmErr: boolean; msg: string };
			assert.equal(val.timedOut, true);
			assert.equal(val.isVmErr, true);
			assert.match(val.msg, /timed out/i);
			assert.equal(await waitFor(() => abortedOnServer >= 1), true, "Timeout must abort server HTTP request");

			// 7b. Parent AbortController aborts mid-flight HTTP request and settles without hanging
			const ac = new AbortController();
			let abortFiredAt = 0;
			let abortTimer: ReturnType<typeof setTimeout> | undefined;
			let safetyTimer: ReturnType<typeof setTimeout> | undefined;
			const triggerAbort = () => {
				if (abortFiredAt !== 0) return;
				abortFiredAt = Date.now();
				ac.abort(new Error("parent cancelled"));
			};
			onSecondRequest = () => {
				abortTimer = setTimeout(triggerAbort, 20);
			};
			safetyTimer = setTimeout(triggerAbort, 4_000);
			let abortRes: Awaited<ReturnType<PiroborosCodemodeSandbox["execute"]>>;
			let elapsed = 0;
			try {
				abortRes = await sandbox.execute(`return await s1.noul("hang-abort", "will abort");`, { signal: ac.signal });
				elapsed = abortFiredAt > 0 ? Date.now() - abortFiredAt : 0;
			} finally {
				onSecondRequest = undefined;
				if (abortTimer !== undefined) clearTimeout(abortTimer);
				if (safetyTimer !== undefined) clearTimeout(safetyTimer);
			}
			assert.ok(abortFiredAt > 0, "Expected abort signal to fire");
			assert.equal(abortRes.ok, false);
			if (!abortRes.ok) {
				assert.equal(abortRes.error.kind, "aborted");
			}
			assert.ok(elapsed < 2_000, `Abort took too long to settle (${elapsed} ms)`);
			assert.equal(await waitFor(() => abortedOnServer >= 2), true, "Parent abort must close server HTTP request");
		} finally {
			await sandbox.close();
		}
	} finally {
		await server.close();
	}
});

test("8. Usage accounting (AgentTree + SQLite telemetry + details.systemOne) and doctor diagnostics", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "piro-s1-usage-"));
	const server = await startMockServer((_req, rawBody, res) => {
		const json = JSON.parse(rawBody) as { model: string; questions: Record<string, { type: string }> };
		res.writeHead(200, { "content-type": "application/json", connection: "close" });
		res.end(
			JSON.stringify({
				model: json.model,
				answers: jevFixtureAnswers(json.questions, 0.91),
				usage: {
					input_tokens: 441,
					output_tokens: 74,
					cost: 0,
					opencode: {
						billing_source: "go",
						list_cost: 0.00001852,
						allowance: 0.00011113,
						tokens: { input: 441, output: 74, reasoning: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 },
					},
				},
			}),
		);
	});

	try {
		const telemetry = await openTelemetry(join(tmp, "telemetry.sqlite"));
		try {
			const agentTree = new AgentTreeController();
			agentTree.startRootTurn("root:test");
			const client = createSystemOneClient({
				baseUrl: server.url,
				model: "jev-1.14",
				env: { OPENCODE_API_KEY: "telemetry-secret-key" },
			});
			const cm = createCodemodeExtension({
				config: () => ({ enabled: true, timeoutMs: 5_000, memoryLimitMb: 64, maxToolCalls: 16 }),
				tools: [],
				systemOne: {
					model: client.model,
					maxCalls: client.maxCallsPerExec,
					evaluate: async (args, execCtx) =>
						await client.evaluate(args.state as never, args.questions as never, { signal: execCtx.signal }),
					onUsage: (ev) => {
						agentTree.recordUsage(
							typeof ev.conversationId === "number" ? ev.conversationId : "root",
							1,
							(ev.usage?.inputTokens ?? 0) + (ev.usage?.outputTokens ?? 0),
							ev.usage,
						);
						recordSystemOneTelemetry(telemetry.recorder, ev);
					},
				},
			});

			const execOut = await cm.tool.execute(
				{ code: `const r = await s1.noul("ok", "Ready?"); return r.prob;` } as never,
				{
					conversationId: 1,
					agent: async () => ({ tools: [] }),
					snapshot: async () => ({ values: {} }),
					commit: async () => {},
					executeTool: async () => {
						throw new Error("tools should not be invoked");
					},
				} as never,
				ctx,
			);
			assert.equal(execOut.isError, false);
			assert.deepEqual((execOut.details as Record<string, unknown>).systemOne, {
				calls: 1,
				inputTokens: 441,
				outputTokens: 74,
				cost: 0,
				listCost: 0.00001852,
				allowance: 0.00011113,
				billingSource: "go",
			});
			const outText = (execOut.output ?? []).map((b) => ("text" in b ? b.text : "")).join("\n");
			assert.equal(outText.includes("0.00011113"), false, "Telemetry allowance should not pollute System 2 text output");

			assert.deepEqual(agentTree.systemOneUsage(), {
				calls: 1,
				inputTokens: 441,
				outputTokens: 74,
				cost: 0,
				listCost: 0.00001852,
				allowance: 0.00011113,
			});

			// Flush partial 10-second metric interval cleanly before querying SQLite telemetry
			await telemetry.recorder.close();
			const summary = await telemetry.summary();
			assert.match(summary, /system-one\/jev-1\.14: 1 requests, 0 failed.*441 in \/ 74 out tokens/);
			const allowanceMetrics = await telemetry.recorder.findMetrics({
				name: "piroboros.system_one.allowance",
				startMin: Date.now() - 60_000,
			});
			assert.equal(allowanceMetrics.length > 0, true);
			assert.ok(Math.abs(allowanceMetrics[0]!.sum - 0.00011113) < 1e-9);
		} finally {
			await telemetry.close();
		}

		// Doctor checks: unset -> hidden; enabled + missing key -> warn + curl; enabled + key -> ok without leaking secret
		const doctorEnv = { OPENCODE_API_KEY: "super_secret_doctor_key" };
		const stubModels = {
			getProviders: () => [],
			getModels: () => [],
			getModel: () => undefined,
			getAuth: async () => undefined,
		} as never;
		const stubFff = async () => ({ fff: { ok: true as const } }) as never;

		const unsetReport = await runDoctor({
			home: tmp,
			profile: tmpdir(),
			env: doctorEnv,
			settings: {},
			models: stubModels,
			hasProgram: () => true,
			fffStatus: stubFff,
		});
		assert.equal(unsetReport.checks.some((c) => c.name === "System One"), false);

		const warnReport = await runDoctor({
			home: tmp,
			profile: tmpdir(),
			env: {},
			settings: { systemOne: { model: "jev-1.14" } },
			models: stubModels,
			hasProgram: () => true,
			fffStatus: stubFff,
		});
		const warnCheck = warnReport.checks.find((c) => c.name === "System One");
		assert.equal(warnCheck?.status, "warn");
		assert.match(warnCheck?.fix ?? "", /curl -sS -X POST/);

		const okReport = await runDoctor({
			home: tmp,
			profile: tmpdir(),
			env: doctorEnv,
			settings: { systemOne: { model: "jev-1.14" } },
			models: stubModels,
			hasProgram: () => true,
			fffStatus: stubFff,
		});
		const okCheck = okReport.checks.find((c) => c.name === "System One");
		assert.equal(okCheck?.status, "ok");
		assert.equal((okCheck?.detail ?? "").includes("super_secret_doctor_key"), false);
		assert.match(okCheck?.detail ?? "", /env:OPENCODE_API_KEY/);
	} finally {
		await server.close();
		rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
