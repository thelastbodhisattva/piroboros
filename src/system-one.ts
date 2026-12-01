import { readJsonFile } from "./config.ts";
import { REDACTION_MARKER, redactLiterals, redactSensitive } from "./redact.ts";

// Optional zero-dependency System One decision-model client (OpenCode Go System One wire contract).
// Never imports pi-ai/models at runtime so CLI --help and Web startup remain completely isolated.

export const DEFAULT_SYSTEM_ONE_BASE_URL = "https://opencode.ai/inference/go/systemone/v1";
export const DEFAULT_SYSTEM_ONE_API_KEY_ENV = "OPENCODE_API_KEY";
const OPENCODE_AUTH_PROVIDERS = ["opencode-go", "opencode"] as const;
export const DEFAULT_SYSTEM_ONE_MAX_CALLS = 16;
export const HARD_MAX_SYSTEM_ONE_CALLS = 64;
export const DEFAULT_SYSTEM_ONE_MAX_STATE_BYTES = 96_000;
export const DEFAULT_SYSTEM_ONE_TIMEOUT_MS = 5_000;
export const MAX_CHOICE_CRITERIA_KEYS = 255;
export const MIN_SCORE_CRITERIA_LEN = 2;
export const MAX_SCORE_CRITERIA_LEN = 10;
export const MAX_SYSTEM_ONE_RESPONSE_BYTES = 1_048_576;

export type SystemOneState = string | Record<string, unknown> | unknown[];

export type SystemOneQuestion =
	| { type: "noul"; instructions: string }
	| { type: "choice"; instructions: string; criteria: Record<string, string> }
	| { type: "score"; instructions: string; criteria: string[] };

export type SystemOneQuestions = Record<string, SystemOneQuestion>;

export type SystemOneAnswer =
	| { type: "noul"; noul: number }
	| { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
	| { type: "score"; score: number; confidence: number; legend: Record<string, string>; probabilities: Record<string, number> };

export interface SystemOneUsage {
	inputTokens: number;
	outputTokens: number;
	cost: number;
	listCost?: number;
	allowance?: number;
	billingSource?: string;
}

export interface SystemOneEvaluateResponse {
	model: string;
	answers: Record<string, SystemOneAnswer>;
	usage: SystemOneUsage;
}

export interface SystemOneClientConfig {
	baseUrl?: string;
	model: string;
	apiKeyEnv?: string;
	maxCallsPerExec?: number;
	maxStateBytes?: number;
	timeoutMs?: number;
}

export interface SystemOneAuthLike {
	getAuth?: (providerId: string) => Promise<{ auth?: { apiKey?: string; headers?: Record<string, string | null | undefined> } } | undefined>;
}

export interface SystemOneClient {
	readonly endpoint: string;
	readonly model: string;
	readonly maxCallsPerExec: number;
	readonly maxStateBytes: number;
	readonly timeoutMs: number;
	evaluate(state: SystemOneState, questions: SystemOneQuestions, opts?: { signal?: AbortSignal }): Promise<SystemOneEvaluateResponse>;
}

export interface SystemOneTelemetryEvent {
	model: string;
	durationMs: number;
	ok: boolean;
	usage?: SystemOneUsage;
}

export type SystemOneErrorCode =
	| "config"
	| "auth"
	| "validation"
	| "state_too_large"
	| "http"
	| "network"
	| "timeout"
	| "aborted"
	| "response";

export class SystemOneError extends Error {
	readonly code: SystemOneErrorCode;
	constructor(code: SystemOneErrorCode, message: string) {
		super(message);
		this.name = "SystemOneError";
		this.code = code;
	}
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SENSITIVE_JSON_KEY_RE =
	/(?:^|[_-])(?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|authorization|credential|cookie)(?:$|[_-])/iu;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Printable non-whitespace ASCII without CR/LF, safe in an Authorization Bearer header. */
export const isUsableSystemOneKey = (value: unknown): value is string =>
	typeof value === "string" && /^[\x21-\x7e]{1,1024}$/u.test(value);

function isLoopbackHost(hostname: string): boolean {
	const host = hostname.toLowerCase();
	return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(host);
}

/**
 * Normalize a System One base URL into the concrete POST target ending in `/systemone`.
 */
export function normalizeSystemOneEndpoint(baseUrl: string = DEFAULT_SYSTEM_ONE_BASE_URL): string {
	const raw = baseUrl.trim();
	if (raw === "") throw new SystemOneError("config", "System One baseUrl must not be empty");
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new SystemOneError("config", `System One baseUrl is not a valid URL: ${redactSensitive(raw)}`);
	}
	if (url.username !== "" || url.password !== "") {
		throw new SystemOneError("config", "System One baseUrl must not contain embedded credentials");
	}
	if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
		throw new SystemOneError("config", "System One baseUrl must use https:// (or http:// for loopback)");
	}
	const cleanPath = url.pathname.replace(/\/+$/u, "");
	const targetPath = cleanPath.endsWith("/systemone") ? cleanPath : `${cleanPath}/systemone`;
	return `${url.origin}${targetPath}${url.search}`;
}

function extractCredentialSecret(entry: unknown): string | undefined {
	if (!isPlainObject(entry)) return undefined;
	if (entry.type === "api_key" && isUsableSystemOneKey(entry.key)) return entry.key;
	if (entry.type === "oauth" && isUsableSystemOneKey(entry.access)) return entry.access;
	return undefined;
}

function extractBearerHeader(headers: Record<string, string | null | undefined> | undefined): string | undefined {
	if (!headers) return undefined;
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === "authorization" && typeof v === "string") {
			const m = /^Bearer\s+([\x21-\x7e]{1,1024})$/iu.exec(v.trim());
			if (m && isUsableSystemOneKey(m[1])) return m[1];
		}
	}
	return undefined;
}

/**
 * Resolve the Bearer credential for System One:
 *  1. Configured env var (`apiKeyEnv`, default `OPENCODE_API_KEY`)
 *  2. `auth.json` fallback (`opencode-go`, then `opencode`) when using default OpenCode Go env
 *  3. Optional `models.getAuth("opencode-go" | "opencode")` fallback
 */
export async function resolveSystemOneApiKey(opts: {
	apiKeyEnv?: string;
	env?: NodeJS.ProcessEnv;
	authPath?: string;
	models?: SystemOneAuthLike;
}): Promise<{ key: string; source: string } | undefined> {
	const env = opts.env ?? process.env;
	const envName = (opts.apiKeyEnv ?? DEFAULT_SYSTEM_ONE_API_KEY_ENV).trim() || DEFAULT_SYSTEM_ONE_API_KEY_ENV;
	const fromEnv = env[envName];
	if (isUsableSystemOneKey(fromEnv)) {
		return { key: fromEnv, source: `env:${envName}` };
	}

	const allowOpenCodeFallback = opts.apiKeyEnv === undefined || opts.apiKeyEnv === DEFAULT_SYSTEM_ONE_API_KEY_ENV;
	if (!allowOpenCodeFallback) return undefined;

	if (opts.authPath) {
		try {
			const stored = readJsonFile(opts.authPath);
			if (isPlainObject(stored)) {
				for (const providerId of OPENCODE_AUTH_PROVIDERS) {
					const secret = extractCredentialSecret(stored[providerId]);
					if (secret !== undefined) {
						return { key: secret, source: `auth.json:${providerId}` };
					}
				}
			}
		} catch {
			// Fall back to models.getAuth if auth.json is absent or unreadable.
		}
	}

	if (opts.models?.getAuth) {
		for (const providerId of OPENCODE_AUTH_PROVIDERS) {
			try {
				const res = await opts.models.getAuth(providerId);
				const key = res?.auth?.apiKey;
				if (isUsableSystemOneKey(key)) {
					return { key, source: `models:${providerId}` };
				}
				const bearer = extractBearerHeader(res?.auth?.headers);
				if (bearer !== undefined) {
					return { key: bearer, source: `models:${providerId}` };
				}
			} catch {
				// Ignore individual provider auth lookup failures and try next fallback.
			}
		}
	}

	return undefined;
}

function scrubString(value: string, literals: readonly string[]): string {
	return redactSensitive(redactLiterals(value, literals));
}

function redactStateValue(value: unknown, literals: readonly string[], seen = new WeakSet<object>()): unknown {
	if (typeof value === "string") return scrubString(value, literals);
	if (value === null || typeof value === "boolean" || typeof value === "number") {
		if (typeof value === "number" && !Number.isFinite(value)) return null;
		return value;
	}
	if (typeof value !== "object") {
		throw new SystemOneError("validation", `System One state contains unsupported value type "${typeof value}"`);
	}
	if (seen.has(value)) return "[Circular]";
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			return value.map((item) => (item === undefined ? null : redactStateValue(item, literals, seen)));
		}
		const out: Record<string, unknown> = {};
		for (const key of Object.getOwnPropertyNames(value)) {
			if (FORBIDDEN_KEYS.has(key)) {
				throw new SystemOneError("validation", `System One state contains forbidden key "${key}"`);
			}
			const item = (value as Record<string, unknown>)[key];
			if (item === undefined) continue;
			const safeKey = scrubString(key, literals);
			if (FORBIDDEN_KEYS.has(safeKey)) continue;
			if (SENSITIVE_JSON_KEY_RE.test(key) && typeof item === "string" && item.length > 0) {
				out[safeKey] = REDACTION_MARKER;
			} else {
				out[safeKey] = redactStateValue(item, literals, seen);
			}
		}
		return out;
	} finally {
		seen.delete(value);
	}
}

function validateAndScrubQuestions(questions: unknown, literals: readonly string[]): SystemOneQuestions {
	if (!isPlainObject(questions)) {
		throw new SystemOneError("validation", "System One questions must be a non-empty plain object");
	}
	const keys = Object.getOwnPropertyNames(questions);
	if (keys.length === 0) {
		throw new SystemOneError("validation", "System One questions must contain at least one question");
	}

	const clean: SystemOneQuestions = {};
	for (const qKey of keys) {
		if (qKey === "" || FORBIDDEN_KEYS.has(qKey)) {
			throw new SystemOneError("validation", `Invalid question key "${qKey}"`);
		}
		const rawQ = questions[qKey];
		if (!isPlainObject(rawQ)) {
			throw new SystemOneError("validation", `Question "${qKey}" must be an object`);
		}
		const qType = rawQ.type;
		const instructions = rawQ.instructions;
		if (typeof instructions !== "string" || instructions.trim() === "") {
			throw new SystemOneError("validation", `Question "${qKey}" requires non-empty string instructions`);
		}
		const safeInstructions = scrubString(instructions, literals);

		if (qType === "noul") {
			if (rawQ.criteria !== undefined) {
				throw new SystemOneError("validation", `Question "${qKey}" of type "noul" must not define criteria`);
			}
			clean[qKey] = { type: "noul", instructions: safeInstructions };
		} else if (qType === "choice") {
			if (!isPlainObject(rawQ.criteria)) {
				throw new SystemOneError("validation", `Question "${qKey}" of type "choice" requires a criteria object`);
			}
			const cKeys = Object.getOwnPropertyNames(rawQ.criteria);
			if (cKeys.length === 0 || cKeys.length > MAX_CHOICE_CRITERIA_KEYS) {
				throw new SystemOneError(
					"validation",
					`Question "${qKey}" choice criteria must have 1..${MAX_CHOICE_CRITERIA_KEYS} keys (got ${cKeys.length})`,
				);
			}
			const criteria: Record<string, string> = {};
			for (const cKey of cKeys) {
				if (cKey === "" || FORBIDDEN_KEYS.has(cKey)) {
					throw new SystemOneError("validation", `Question "${qKey}" contains forbidden choice criteria key "${cKey}"`);
				}
				const cVal = rawQ.criteria[cKey];
				if (typeof cVal !== "string" || cVal.trim() === "") {
					throw new SystemOneError("validation", `Question "${qKey}" criteria["${cKey}"] must be a non-empty string`);
				}
				criteria[cKey] = scrubString(cVal, literals);
			}
			clean[qKey] = { type: "choice", instructions: safeInstructions, criteria };
		} else if (qType === "score") {
			if (!Array.isArray(rawQ.criteria)) {
				throw new SystemOneError("validation", `Question "${qKey}" of type "score" requires a criteria string array`);
			}
			if (rawQ.criteria.length < MIN_SCORE_CRITERIA_LEN || rawQ.criteria.length > MAX_SCORE_CRITERIA_LEN) {
				throw new SystemOneError(
					"validation",
					`Question "${qKey}" score criteria must have ${MIN_SCORE_CRITERIA_LEN}..${MAX_SCORE_CRITERIA_LEN} entries (got ${rawQ.criteria.length})`,
				);
			}
			const criteria: string[] = [];
			for (let i = 0; i < rawQ.criteria.length; i++) {
				const item = rawQ.criteria[i];
				if (typeof item !== "string" || item.trim() === "") {
					throw new SystemOneError("validation", `Question "${qKey}" criteria[${i}] must be a non-empty string`);
				}
				criteria.push(scrubString(item, literals));
			}
			clean[qKey] = { type: "score", instructions: safeInstructions, criteria };
		} else {
			throw new SystemOneError("validation", `Question "${qKey}" has unsupported type "${String(qType)}"`);
		}
	}
	return clean;
}

/**
 * Redact `state` on the host, enforce `maxStateBytes` (UTF-8), validate `questions`,
 * and return the exact serialized JSON request body before any network I/O occurs.
 */
export function prepareSystemOnePayload(input: {
	model: string;
	state: unknown;
	questions: unknown;
	maxStateBytes?: number;
	redactLiteralKeys?: readonly string[];
}): {
	bodyJson: string;
	stateBytes: number;
	state: SystemOneState;
	questions: SystemOneQuestions;
} {
	const model = typeof input.model === "string" ? input.model.trim() : "";
	if (model === "") {
		throw new SystemOneError("config", "System One model must be a non-empty string");
	}
	const maxStateBytes = Math.max(1_024, Math.floor(input.maxStateBytes ?? DEFAULT_SYSTEM_ONE_MAX_STATE_BYTES));
	const literals = (input.redactLiteralKeys ?? []).filter((s) => typeof s === "string" && s.length > 0);

	const rawState = input.state;
	if (typeof rawState !== "string" && !Array.isArray(rawState) && !isPlainObject(rawState)) {
		throw new SystemOneError("validation", "System One state must be a string, plain object, or array");
	}

	const redactedState = redactStateValue(rawState, literals) as SystemOneState;
	const stateJson = JSON.stringify(redactedState);
	if (stateJson === undefined) {
		throw new SystemOneError("validation", "System One state is not JSON-serializable");
	}
	const stateBytes = Buffer.byteLength(stateJson, "utf8");
	if (stateBytes > maxStateBytes) {
		throw new SystemOneError(
			"state_too_large",
			`System One redacted state exceeds maxStateBytes (${stateBytes} > ${maxStateBytes} bytes)`,
		);
	}

	const cleanQuestions = validateAndScrubQuestions(input.questions, literals);
	const bodyJson = JSON.stringify({
		model,
		state: redactedState,
		questions: cleanQuestions,
	});
	return { bodyJson, stateBytes, state: redactedState, questions: cleanQuestions };
}

function parseNumberMap(raw: unknown, fieldPath: string): Record<string, number> {
	if (!isPlainObject(raw)) {
		throw new SystemOneError("response", `System One response ${fieldPath} must be an object`);
	}
	const out: Record<string, number> = {};
	for (const k of Object.getOwnPropertyNames(raw)) {
		if (FORBIDDEN_KEYS.has(k)) continue;
		const v = raw[k];
		if (typeof v !== "number" || !Number.isFinite(v)) {
			throw new SystemOneError("response", `System One response ${fieldPath}["${k}"] must be a finite number`);
		}
		out[k] = v;
	}
	return out;
}

function parseStringMap(raw: unknown, fieldPath: string): Record<string, string> {
	if (!isPlainObject(raw)) {
		throw new SystemOneError("response", `System One response ${fieldPath} must be an object`);
	}
	const out: Record<string, string> = {};
	for (const k of Object.getOwnPropertyNames(raw)) {
		if (FORBIDDEN_KEYS.has(k)) continue;
		const v = raw[k];
		if (typeof v !== "string") {
			throw new SystemOneError("response", `System One response ${fieldPath}["${k}"] must be a string`);
		}
		out[k] = v;
	}
	return out;
}

/** Validate and normalize a raw System One HTTP JSON payload into canonical camelCase telemetry/answers. */
export function parseSystemOneResponse(
	raw: unknown,
	requestedQuestions: SystemOneQuestions,
	fallbackModel: string,
): SystemOneEvaluateResponse {
	if (!isPlainObject(raw)) {
		throw new SystemOneError("response", "System One response body must be a JSON object");
	}
	const model = typeof raw.model === "string" && raw.model.trim() !== "" ? raw.model : fallbackModel;
	if (!isPlainObject(raw.answers)) {
		throw new SystemOneError("response", "System One response missing answers object");
	}

	const answers: Record<string, SystemOneAnswer> = {};
	for (const [qKey, qSpec] of Object.entries(requestedQuestions)) {
		const rawAns = raw.answers[qKey];
		if (!isPlainObject(rawAns)) {
			throw new SystemOneError("response", `System One response missing answer for "${qKey}"`);
		}
		const ansType = rawAns.type ?? qSpec.type;
		if (ansType !== qSpec.type) {
			throw new SystemOneError("response", `System One answer type mismatch for "${qKey}": expected ${qSpec.type}, got ${String(ansType)}`);
		}
		if (qSpec.type === "noul") {
			if (typeof rawAns.noul !== "number" || !Number.isFinite(rawAns.noul)) {
				throw new SystemOneError("response", `System One noul answer for "${qKey}" missing finite numeric field "noul"`);
			}
			answers[qKey] = { type: "noul", noul: rawAns.noul };
		} else if (qSpec.type === "choice") {
			if (typeof rawAns.choice !== "string" || typeof rawAns.confidence !== "number" || !Number.isFinite(rawAns.confidence)) {
				throw new SystemOneError("response", `System One choice answer for "${qKey}" is missing choice/confidence`);
			}
			answers[qKey] = {
				type: "choice",
				choice: rawAns.choice,
				confidence: rawAns.confidence,
				probabilities: parseNumberMap(rawAns.probabilities, `answers.${qKey}.probabilities`),
			};
		} else {
			if (typeof rawAns.score !== "number" || !Number.isFinite(rawAns.score) || typeof rawAns.confidence !== "number" || !Number.isFinite(rawAns.confidence)) {
				throw new SystemOneError("response", `System One score answer for "${qKey}" is missing score/confidence`);
			}
			answers[qKey] = {
				type: "score",
				score: rawAns.score,
				confidence: rawAns.confidence,
				legend: parseStringMap(rawAns.legend, `answers.${qKey}.legend`),
				probabilities: parseNumberMap(rawAns.probabilities, `answers.${qKey}.probabilities`),
			};
		}
	}

	const rawUsage = isPlainObject(raw.usage) ? raw.usage : {};
	const opencode = isPlainObject(rawUsage.opencode) ? rawUsage.opencode : undefined;
	const ocTokens = opencode && isPlainObject(opencode.tokens) ? opencode.tokens : undefined;

	const numOrZero = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
	const inputTokens = numOrZero(rawUsage.input_tokens ?? ocTokens?.input);
	const outputTokens = numOrZero(rawUsage.output_tokens ?? ocTokens?.output);
	const cost = numOrZero(rawUsage.cost);
	const listCost = opencode && typeof opencode.list_cost === "number" && Number.isFinite(opencode.list_cost) ? opencode.list_cost : undefined;
	const allowance = opencode && typeof opencode.allowance === "number" && Number.isFinite(opencode.allowance) ? opencode.allowance : undefined;
	const billingSource =
		opencode && typeof opencode.billing_source === "string" && opencode.billing_source !== ""
			? opencode.billing_source
			: undefined;

	const usage: SystemOneUsage = {
		inputTokens,
		outputTokens,
		cost,
		...(listCost === undefined ? {} : { listCost }),
		...(allowance === undefined ? {} : { allowance }),
		...(billingSource === undefined ? {} : { billingSource }),
	};

	return { model, answers, usage };
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				throw new SystemOneError("response", `System One response exceeded max size (${maxBytes} bytes)`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks, total).toString("utf8");
}

function scrubErrorText(raw: string, secrets: readonly string[]): string {
	return redactSensitive(redactLiterals(raw, secrets)).replace(/\bBearer\s+\S+/giu, `Bearer ${REDACTION_MARKER}`);
}

/**
 * Create a zero-dependency host-side System One HTTP client bound to the configured model & endpoint.
 */
export function createSystemOneClient(
	config: SystemOneClientConfig & {
		env?: NodeJS.ProcessEnv;
		authPath?: string;
		models?: SystemOneAuthLike;
		fetchImpl?: typeof fetch;
	},
): SystemOneClient {
	const endpoint = normalizeSystemOneEndpoint(config.baseUrl);
	const model = typeof config.model === "string" ? config.model.trim() : "";
	if (model === "") {
		throw new SystemOneError("config", "System One model must be configured");
	}
	const maxCallsPerExec = Math.min(HARD_MAX_SYSTEM_ONE_CALLS, Math.max(1, Math.floor(config.maxCallsPerExec ?? DEFAULT_SYSTEM_ONE_MAX_CALLS)));
	const maxStateBytes = Math.max(1_024, Math.floor(config.maxStateBytes ?? DEFAULT_SYSTEM_ONE_MAX_STATE_BYTES));
	const timeoutMs = Math.max(500, Math.floor(config.timeoutMs ?? DEFAULT_SYSTEM_ONE_TIMEOUT_MS));
	const fetchFn = config.fetchImpl ?? fetch;

	return {
		endpoint,
		model,
		maxCallsPerExec,
		maxStateBytes,
		timeoutMs,
		async evaluate(state, questions, opts) {
			if (opts?.signal?.aborted) {
				throw new SystemOneError("aborted", "System One request aborted");
			}
			const resolved = await resolveSystemOneApiKey({
				apiKeyEnv: config.apiKeyEnv,
				env: config.env,
				authPath: config.authPath,
				models: config.models,
			});
			if (resolved === undefined) {
				const envName = config.apiKeyEnv ?? DEFAULT_SYSTEM_ONE_API_KEY_ENV;
				throw new SystemOneError(
					"auth",
					`System One API key not found (set ${envName} or authenticate OpenCode Go via /login opencode-go)`,
				);
			}

			const secrets = [resolved.key];
			const prepared = prepareSystemOnePayload({
				model,
				state,
				questions,
				maxStateBytes,
				redactLiteralKeys: secrets,
			});

			const timeoutSig = AbortSignal.timeout(timeoutMs);
			const combinedSig = opts?.signal ? AbortSignal.any([opts.signal, timeoutSig]) : timeoutSig;
			const mapTransportError = (error: unknown, prefix: string): SystemOneError => {
				if (opts?.signal?.aborted) {
					return new SystemOneError("aborted", "System One request aborted");
				}
				if (timeoutSig.aborted) {
					return new SystemOneError("timeout", `System One request timed out after ${timeoutMs} ms`);
				}
				if (error instanceof SystemOneError) return error;
				const msg = scrubErrorText(error instanceof Error ? error.message : String(error), secrets);
				return new SystemOneError("network", `${prefix}: ${msg}`);
			};

			let response: Response;
			try {
				response = await fetchFn(endpoint, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json",
						authorization: `Bearer ${resolved.key}`,
					},
					body: prepared.bodyJson,
					signal: combinedSig,
					redirect: "error",
				});
			} catch (error) {
				throw mapTransportError(error, "System One request failed");
			}

			let rawBody: string;
			try {
				rawBody = await readBoundedResponseText(response, MAX_SYSTEM_ONE_RESPONSE_BYTES);
			} catch (error) {
				throw mapTransportError(error, "System One failed reading response");
			}

			if (!response.ok) {
				const snippet = scrubErrorText(rawBody.slice(0, 400).replace(/\s+/gu, " ").trim(), secrets);
				throw new SystemOneError(
					"http",
					snippet === "" ? `System One HTTP ${response.status}` : `System One HTTP ${response.status}: ${snippet}`,
				);
			}

			let parsed: unknown;
			try {
				parsed = JSON.parse(rawBody);
			} catch {
				throw new SystemOneError("response", "System One returned non-JSON response body");
			}
			return parseSystemOneResponse(parsed, prepared.questions, model);
		},
	};
}

/** Telemetry-recorder structural interface compatible with `telemetry?.recorder`. */
export interface SystemOneMetricsRecorder {
	metrics: {
		histogram(name: string, options?: { description?: string; unit?: string }): {
			record(value: number, attributes?: Record<string, string | number | boolean>): void;
		};
		counter(name: string, options?: { description?: string; unit?: string }): {
			add(value: number, attributes?: Record<string, string | number | boolean>): void;
		};
	};
}

/**
 * Record System One latency, token counts, cost, and OpenCode Go allowance metrics into SQLite telemetry.
 * Best-effort: never fails or throws into codemode tool execution.
 */
export function recordSystemOneTelemetry(recorder: SystemOneMetricsRecorder | undefined, event: SystemOneTelemetryEvent): void {
	if (!recorder) return;
	try {
		const baseAttrs = {
			provider: "system-one",
			model: event.model,
			stop: event.ok ? "stop" : "error",
		};
		recorder.metrics.histogram("pi.ai.request.duration", { unit: "ms" }).record(Math.max(0, event.durationMs), baseAttrs);
		if (event.usage) {
			recorder.metrics.counter("pi.ai.tokens", { unit: "tokens" }).add(event.usage.inputTokens, {
				provider: "system-one",
				model: event.model,
				kind: "input",
			});
			recorder.metrics.counter("pi.ai.tokens", { unit: "tokens" }).add(event.usage.outputTokens, {
				provider: "system-one",
				model: event.model,
				kind: "output",
			});
			recorder.metrics.counter("pi.ai.cost", { unit: "usd" }).add(event.usage.cost, {
				provider: "system-one",
				model: event.model,
			});
			if (event.usage.listCost !== undefined) {
				recorder.metrics.counter("piroboros.system_one.list_cost", { unit: "usd" }).add(event.usage.listCost, {
					provider: "system-one",
					model: event.model,
				});
			}
			if (event.usage.allowance !== undefined) {
				recorder.metrics.counter("piroboros.system_one.allowance", { unit: "usd" }).add(event.usage.allowance, {
					provider: "system-one",
					model: event.model,
				});
			}
		}
	} catch {
		// Telemetry recording is best-effort and must never disturb codemode execution.
	}
}
