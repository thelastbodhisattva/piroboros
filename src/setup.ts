import { BASH_HINT, findBash } from "./shell.ts";
import { probeSearch } from "./search.ts";
import { spawnSync } from "node:child_process";
import { THINKING_LEVELS, THINKING_STEP_MODES, ensureHome, homePaths, mergeSettings, profileDir, readJsonFile, recordIntegrity, splitModelRef, writeJsonFile, ConfigError, type Settings } from "./config.ts";
import { redactSensitive } from "./redact.ts";
import { initialSetupWizardState, transitionSetupWizard } from "./state/setup-wizard-fsm.ts";
import {
	apiKeyEnvName, contextCheck, customProviders, deriveCustomProviderId, hasAuth, inferCustomModelLimits, loginAndStore, modelChoices, normalizeCustomBaseUrl, providerChoices, removeCustomModelConfig, removeCustomProviderConfig, upsertCustomModelConfig, type AuthEvent, type AuthInteraction, type AuthPrompt, type AuthType, type CredentialStore, type CustomModel, type CustomProviderDef, type CustomProviders, type ModelChoice, type ModelRole, type Models, type MutableModels, type ProviderChoice, type ProviderMethod,
} from "./models.ts";
import { safeAuthUrl } from "./tui/sanitize-text.ts";
import { SEARCH_KEYS, isUsableKey, searchKey, type SearchProvider } from "./web.ts";

// Guided setup (D24). The flow is a sequence of steps that talk to the user only through SetupIO, so the
// Ink layer and the tests drive the same code. Nothing is written to settings.json until the summary step
// is confirmed, and then in one merged write. Credentials stored by a completed login stay if the user cancels.

export const EXIT_SETUP_REQUIREMENT = 2;

export class SetupCancelled extends Error {
	constructor() {
		super("setup cancelled");
		this.name = "SetupCancelled";
	}
}

export class SetupError extends Error {
	readonly exitCode = EXIT_SETUP_REQUIREMENT;
	constructor(message: string) {
		super(message);
		this.name = "SetupError";
	}
}

export interface Option {
	id: string;
	label: string;
	/** Optional searchable terms (e.g. provider id / model slug) used by filterByLabel. */
	keywords?: string;
	/** A disabled option is listed with its reason and cannot be picked. */
	disabled?: string;
}

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface SetupIO {
	/** Pick one option. Resolves with its id. Rejects with SetupCancelled on Esc or Ctrl+C. */
	choose(title: string, options: readonly Option[], defaultId?: string): Promise<string>;
	/** Masked entry. */
	secret(message: string, signal: AbortSignal): Promise<string>;
	/** `initial` is the starting text of the entry, which the user can edit. */
	text(message: string, signal: AbortSignal, placeholder?: string, initial?: string): Promise<string>;
	confirm(message: string, defaultValue: boolean): Promise<boolean>;
	/** Informational lines, warnings and errors. The caller sanitizes at render time. */
	notify(kind: "info" | "warn" | "error", message: string): void;
	/** Show and open a login URL that already passed safeAuthUrl(). */
	openUrl(href: string, instructions?: string): void;
}

export interface SetupEnv {
	home: string;
	models: Models;
	store: CredentialStore;
	deviceId: () => string;
	existing: Settings;
	nodeVersion?: string;
	/** Soft-check probes; return true when the program starts. */
	hasProgram?: (name: string) => boolean;
	/** Why fff cannot be used, or undefined when it can. */
	fffStatus?: () => Promise<string | undefined>;
	env?: NodeJS.ProcessEnv;
	/** models.json handle; the "create models.json" option reloads through it. */
	custom?: CustomProviders;
	/** Optional probe seam used when testing a custom endpoint connection. */
	testCustomConnection?: (opts: {
		baseUrl: string;
		api: CustomModel["api"];
		apiKey: string;
		modelId: string;
		signal?: AbortSignal;
	}) => Promise<{ ok: true; detail: string } | { ok: false; error: string }>;
}

export type SetupResult = { status: "done"; settings: Settings } | { status: "cancelled" };

const MIN_NODE = [22, 0, 0] as const;

export function nodeAtLeast(version: string, min: readonly [number, number, number] = MIN_NODE): boolean {
	const [major = 0, minor = 0, patch = 0] = version.replace(/^v/u, "").split(".").map(Number);
	if (major !== min[0]) return major > min[0];
	if (minor !== min[1]) return minor > min[1];
	return patch >= min[2];
}

function programExists(name: string): boolean {
	if (name === "bash") return findBash() !== undefined;
	const result = spawnSync(name, ["--version"], { stdio: "ignore", windowsHide: true });
	return result.error === undefined;
}

export const isLoopbackHost = (host: string): boolean => host === "localhost" || host === "::1" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(host);

function hostOf(baseUrl: string | undefined): string | undefined {
	if (baseUrl === undefined) return undefined;
	try {
		return new URL(baseUrl).hostname;
	} catch {
		return undefined;
	}
}

/** Step 1. Hard checks stop setup with exit code 2; soft checks only warn. */
export async function checkRequirements(env: SetupEnv, io: SetupIO): Promise<void> {
	const version = env.nodeVersion ?? process.versions.node;
	if (!nodeAtLeast(version)) throw new SetupError(`Node ${MIN_NODE.join(".")} or newer is required (found ${version}).`);
	try {
		ensureHome(env.home, env.env);
	} catch (error) {
		throw new SetupError(error instanceof ConfigError ? error.message : `the home directory is not writable: ${(error as Error).message}`);
	}
	const has = env.hasProgram ?? programExists;
	if (!has("bash")) throw new SetupError(`bash was not found. piroboros runs every shell command through bash (Git Bash on Windows). ${BASH_HINT}`);
	io.notify("info", `Data directory: ${env.home}`);
	if (!has("git")) io.notify("warn", "git was not found. The memory vault needs it.");
	if (!has("rg")) io.notify("warn", "rg (ripgrep) was not found. Exact search needs it, and file search falls back to it when the fff library cannot load.");
	// Soft: without fff the find and grep tools use ripgrep, and without both they return an error.
	const fff = await (env.fffStatus ?? defaultFffStatus)();
	if (fff === undefined) io.notify("info", "File search: fff is available.");
	else io.notify("warn", `File search: fff is unavailable (${fff}). find and grep use ripgrep${has("rg") ? "" : ", which is also missing, so they will return an error"}.`);
}

/** The reason fff cannot be used, or undefined when it can. */
async function defaultFffStatus(): Promise<string | undefined> {
	const status = await probeSearch();
	return status.fff.ok ? undefined : status.fff.reason;
}

/** Adapts SetupIO to the interaction object pi-ai login flows expect. */
function interactionFor(io: SetupIO, signal: AbortSignal): AuthInteraction {
	return {
		signal,
		async prompt(prompt: AuthPrompt): Promise<string> {
			const aborted = prompt.signal ?? signal;
			switch (prompt.type) {
				case "select":
					return io.choose(prompt.message, prompt.options.map((option) => ({ id: option.id, label: option.description ? `${option.label} (${option.description})` : option.label })));
				case "secret":
					return io.secret(prompt.message, aborted);
				case "text":
				case "manual_code":
					return io.text(prompt.message, aborted, prompt.placeholder);
			}
		},
		notify(event: AuthEvent): void {
			switch (event.type) {
				case "auth_url": {
					const href = safeAuthUrl(event.url);
					if (href === undefined) {
						io.notify("error", "The sign-in address was refused because it is not an https address. Nothing was opened.");
						throw new Error("the provider returned an unsafe sign-in address");
					}
					io.openUrl(href, event.instructions);
					return;
				}
				case "device_code":
					io.notify("info", `Open ${event.verificationUri} and enter the code ${event.userCode}.`);
					return;
				case "info":
				case "progress":
					io.notify("info", event.message);
			}
		},
	};
}

export type Entry = { id: string; label: string; provider: ProviderChoice; method: ProviderMethod };

export function entriesFor(models: Models): Entry[] {
	const out: Entry[] = [];
	for (const provider of providerChoices(models)) for (const method of provider.methods) out.push({ id: `${provider.id}|${method.type}`, label: method.label, provider, method });
	return out;
}

const MODELS_JSON = "models-json";
const MANAGE_CUSTOM = "manage-custom-providers";
const ADD_NEW_CUSTOM = "add-new-custom-provider";
const ADD_CUSTOM_MODEL = "add-custom-model";
const FIND_ALL_MODELS = "find-all-models";
const BACK_TO_PROVIDERS = "back-to-providers";

async function defaultTestCustomConnection(opts: {
	baseUrl: string;
	api: CustomModel["api"];
	apiKey: string;
	modelId: string;
	signal?: AbortSignal;
}): Promise<{ ok: true; detail: string } | { ok: false; error: string }> {
	const base = opts.baseUrl.replace(/\/+$/u, "");
	const endpoint = opts.api === "anthropic-messages" ? `${base}/v1/models` : `${base}/models`;
	const headers: Record<string, string> = { accept: "application/json" };
	if (opts.api === "anthropic-messages") {
		headers["x-api-key"] = opts.apiKey;
		headers["anthropic-version"] = "2023-06-01";
	} else if (opts.apiKey !== "") {
		headers.authorization = `Bearer ${opts.apiKey}`;
	}
	const timeoutSignal = AbortSignal.timeout(8_000);
	const signal = opts.signal === undefined ? timeoutSignal : AbortSignal.any([opts.signal, timeoutSignal]);
	try {
		const res = await fetch(endpoint, { method: "GET", headers, signal });
		if (!res.ok) {
			return { ok: false, error: redactSensitive(`HTTP ${res.status} ${res.statusText} from ${new URL(endpoint).host}`) };
		}
		let foundModel: boolean | undefined;
		try {
			const payload = (await res.json()) as { data?: Array<{ id?: unknown }> };
			if (Array.isArray(payload?.data)) {
				const ids = payload.data.map((m) => (typeof m?.id === "string" ? m.id : "")).filter((s) => s !== "");
				if (ids.length > 0) foundModel = ids.includes(opts.modelId);
			}
		} catch {
			// Non-JSON or omitted list still indicates reachable HTTP 2xx endpoint.
		}
		const note =
			foundModel === true
				? `verified model "${opts.modelId}" in /models list`
				: foundModel === false
					? `endpoint reachable (HTTP ${res.status}), but "${opts.modelId}" was not listed in /models`
					: `endpoint reachable (HTTP ${res.status})`;
		return { ok: true, detail: note };
	} catch (error) {
		return { ok: false, error: redactSensitive(error instanceof Error ? error.message : String(error)) };
	}
}

function builtInIdsExcluding(models: Models, customKeys: ReadonlySet<string>): Set<string> {
	return new Set(models.getProviders().map((p) => p.id).filter((id) => !customKeys.has(id)));
}

function saveAndReloadCustomModels(env: SetupEnv, file: { providers: Record<string, CustomProviderDef> }): ReturnType<CustomProviders["reload"]> {
	writeJsonFile(homePaths(env.home).models, file, 0o600);
	recordIntegrity(env.home, ["models"]);
	return reloadCustomProviders(env);
}

async function readyProviderMap(models: Models, providerIds: Iterable<string>): Promise<Map<string, boolean>> {
	const ids = [...new Set(providerIds)];
	const flags = await Promise.all(ids.map((id) => hasAuth(models, id)));
	return new Map(ids.map((id, i) => [id, flags[i]!]));
}

function readCustomProvidersSummary(env: SetupEnv): { providers: Record<string, CustomProviderDef>; builtInIds: Set<string> } | undefined {
	try {
		const raw = readJsonFile(homePaths(env.home).models);
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
		const rawProviders = (raw as { providers?: unknown }).providers;
		if (typeof rawProviders !== "object" || rawProviders === null || Array.isArray(rawProviders)) return undefined;
		const existingKeys = new Set(Object.keys(rawProviders));
		if (existingKeys.size === 0) return undefined;
		const builtInIds = builtInIdsExcluding(env.models, existingKeys);
		const probe = upsertCustomModelConfig(raw, {
			baseUrl: "https://probe.invalid/v1",
			api: "openai-completions",
			modelId: "__probe__",
			reasoning: false,
			contextWindow: 200_000,
			maxTokens: 16_000,
		}, builtInIds);
		const providers: Record<string, CustomProviderDef> = {};
		for (const id of existingKeys) {
			if (probe.file.providers[id] !== undefined) providers[id] = probe.file.providers[id]!;
		}
		return Object.keys(providers).length === 0 ? undefined : { providers, builtInIds };
	} catch {
		return undefined;
	}
}

async function promptRemoteKeyIfNeeded(
	env: SetupEnv,
	io: SetupIO,
	signal: AbortSignal,
	providerId: string,
	host: string,
	initialKey: string,
): Promise<string> {
	const procEnv = env.env ?? process.env;
	const hasAmbientEnv = typeof procEnv[apiKeyEnvName(providerId)] === "string" && procEnv[apiKeyEnvName(providerId)] !== "";
	if (initialKey !== "" || isLoopbackHost(host) || (await hasAuth(env.models, providerId)) || hasAmbientEnv) {
		return initialKey;
	}
	io.notify("info", `${host} is a remote endpoint and has no stored credential or ${apiKeyEnvName(providerId)} set.`);
	for (;;) {
		const remoteKey = (await io.secret(`API key for ${host}`, signal)).trim();
		if (isValidCustomKey(remoteKey)) return remoteKey;
		io.notify("error", "Enter a valid non-empty API key (no spaces or control characters).");
	}
}

async function manageCustomProviders(
	env: SetupEnv,
	io: SetupIO,
	role: ModelRole,
	signal: AbortSignal,
): Promise<{ ref: string; thinking?: ThinkingLevel } | undefined> {
	const modelsPath = homePaths(env.home).models;
	for (;;) {
		const summary = readCustomProvidersSummary(env);
		if (summary === undefined) {
			io.notify("info", `No custom providers configured in ${modelsPath}.`);
			return undefined;
		}
		const { providers, builtInIds } = summary;
		const providerId = await io.choose("Manage custom provider", [
			...Object.entries(providers).map(([id, def]) => ({
				id,
				label: `${def.name || id} (${def.models.length} model${def.models.length === 1 ? "" : "s"})`,
				keywords: `${id} ${def.models.map((m) => m.id).join(" ")}`,
			})),
			{ id: ADD_NEW_CUSTOM, label: "+ Add a new custom provider (generate models.json)", keywords: "add new custom provider models.json" },
			{ id: BACK_TO_PROVIDERS, label: "← Back to providers", keywords: "back return" },
		]);
		if (providerId === BACK_TO_PROVIDERS) return undefined;
		if (providerId === ADD_NEW_CUSTOM) {
			const created = await addCustomProvider(env, io, role, signal);
			if (created !== undefined) return created;
			continue;
		}
		const def = providers[providerId];
		if (def === undefined) continue;

		const action = await io.choose(`Custom provider: ${def.name || providerId}`, [
			{ id: "use-model", label: "Use a model from this provider", keywords: "use select pick choose model" },
			{ id: "add-model", label: "Add another model to this provider", keywords: "add new model slug" },
			{ id: "test", label: "Test connection (/models)", keywords: "ping verify health test" },
			{ id: "key", label: "Update API key", keywords: "secret token auth" },
			{ id: "rm-model", label: "Remove a model", keywords: "delete model" },
			{ id: "rm-provider", label: "Remove entire provider", keywords: "delete provider" },
			{ id: BACK_TO_PROVIDERS, label: "← Back", keywords: "back" },
		]);
		if (action === BACK_TO_PROVIDERS) continue;

		if (action === "use-model") {
			const choices = modelChoices(env.models, providerId, role);
			if (choices.length === 0) {
				io.notify("error", `${def.name || providerId} lists no models.`);
				continue;
			}
			const pickedModel = await io.choose(
				`Model for ${def.name || providerId}`,
				[
					...choices.map((choice) => ({
						id: choice.ref,
						label: formatModelLabel(choice, false),
						keywords: `${choice.ref} ${choice.model.id}`,
						...(choice.check.ok ? {} : { disabled: choice.check.reason }),
					})),
					{ id: BACK_TO_PROVIDERS, label: "← Back", keywords: "back return" },
				],
				choices.find((c) => c.check.ok)?.ref,
			);
			if (pickedModel === BACK_TO_PROVIDERS) continue;
			const chosen = choices.find((c) => c.ref === pickedModel);
			if (chosen === undefined || !chosen.check.ok) {
				io.notify("error", chosen?.check.reason ?? "That model cannot be used.");
				continue;
			}
			const host = hostOf(chosen.model.baseUrl) ?? "";
			const key = await promptRemoteKeyIfNeeded(env, io, signal, providerId, host, "");
			const keyToStore = key !== "" ? key : isLoopbackHost(host) && !(await hasAuth(env.models, providerId)) ? "local" : "";
			if (keyToStore !== "") await env.store.modify(providerId, async () => ({ type: "api_key", key: keyToStore }));
			if (!(await hasAuth(env.models, providerId))) {
				io.notify("error", `Credential for ${providerId} did not resolve. Try updating its API key.`);
				continue;
			}
			return { ref: chosen.ref };
		}

		if (action === "add-model") {
			const created = await addModelToCustomProvider(env, io, role, signal, providerId, def);
			if (created !== undefined) return created;
			continue;
		}

		if (action === "test") {
			const targetModelId =
				def.models.length === 1
					? def.models[0]!.id
					: await io.choose(
							"Test which model endpoint?",
							def.models.map((m) => ({ id: m.id, label: m.id })),
						);
			const model = def.models.find((m) => m.id === targetModelId) ?? def.models[0]!;
			const resolved = await env.models.getAuth(providerId).catch(() => undefined);
			const credKey =
				resolved !== undefined && typeof (resolved as { auth?: { apiKey?: unknown } }).auth?.apiKey === "string"
					? (resolved as { auth: { apiKey: string } }).auth.apiKey
					: "";
			const tester = env.testCustomConnection ?? defaultTestCustomConnection;
			const probeRes = await tester({ baseUrl: model.baseUrl, api: model.api, apiKey: credKey, modelId: model.id, signal });
			if (probeRes.ok) io.notify("info", `${providerId}: ${probeRes.detail}`);
			else io.notify("error", `${providerId}: connection check failed — ${probeRes.error}`);
			continue;
		}

		if (action === "key") {
			const nextKey = (await io.secret(`New API key for ${providerId}`, signal)).trim();
			if (!isValidCustomKey(nextKey)) {
				io.notify("error", "API key must be 1 to 2048 printable non-whitespace characters.");
				continue;
			}
			await env.store.modify(providerId, async () => ({ type: "api_key", key: nextKey }));
			io.notify("info", `Updated API key for ${providerId}.`);
			continue;
		}

		if (action === "rm-model") {
			const modelId = await io.choose(
				`Remove which model from ${providerId}?`,
				[...def.models.map((m) => ({ id: m.id, label: m.id })), { id: BACK_TO_PROVIDERS, label: "← Cancel" }],
			);
			if (modelId === BACK_TO_PROVIDERS) continue;
			const next = removeCustomModelConfig(readJsonFile(modelsPath), providerId, modelId, builtInIds);
			if (next.removedProvider) await env.store.delete(providerId).catch(() => {});
			const reloaded = saveAndReloadCustomModels(env, next.file);
			if (!reloaded.ok) io.notify("error", reloaded.error);
			else io.notify("info", next.removedProvider ? `Removed ${providerId}/${modelId} and empty provider ${providerId}.` : `Removed ${providerId}/${modelId}.`);
			continue;
		}

		if (action === "rm-provider") {
			if (!(await io.confirm(`Remove custom provider "${providerId}" and all ${def.models.length} model(s)?`, false))) continue;
			const next = removeCustomProviderConfig(readJsonFile(modelsPath), providerId, builtInIds);
			await env.store.delete(providerId).catch(() => {});
			const reloaded = saveAndReloadCustomModels(env, next.file);
			if (!reloaded.ok) io.notify("error", reloaded.error);
			else io.notify("info", `Removed custom provider ${providerId}.`);
		}
	}
}

const fallbackCustomHandles = new WeakMap<object, CustomProviders>();

function isMutableModels(models: Models): models is MutableModels {
	const m = models as Partial<MutableModels>;
	return typeof m.setProvider === "function" && typeof m.deleteProvider === "function";
}

function reloadCustomProviders(env: SetupEnv): ReturnType<CustomProviders["reload"]> {
	if (env.custom !== undefined) return env.custom.reload();
	if (isMutableModels(env.models)) {
		let handle = fallbackCustomHandles.get(env.models);
		if (handle === undefined) {
			handle = customProviders(env.models, env.home);
			fallbackCustomHandles.set(env.models, handle);
		}
		return handle.reload();
	}
	return { ok: false, error: "custom providers are not available in this run" };
}

function formatTokensShort(tokens: number): string {
	if (tokens >= 1_000_000) {
		const m = tokens / 1_000_000;
		return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
	}
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
	return String(tokens);
}

function formatModelLabel(choice: ModelChoice, showProvider = false): string {
	const name = choice.model.name ?? choice.model.id;
	const slug = showProvider ? choice.ref : choice.model.id;
	const base = name.toLowerCase() === slug.toLowerCase() ? slug : `${name} (${slug})`;
	const thinkingTag = choice.model.reasoning ? " [thinking]" : "";
	return `${base} · ${formatTokensShort(choice.model.contextWindow)}${thinkingTag}`;
}

const isValidCustomKey = (raw: string): boolean => raw.length > 0 && raw.length <= 2048 && !/[\s\u0000-\u001f\u007f]/u.test(raw);

const THINKING_DESCRIPTIONS: Record<ThinkingLevel, string> = {
	off: "off (disable reasoning tokens)",
	minimal: "minimal (fastest reasoning)",
	low: "low",
	medium: "medium (balanced default)",
	high: "high (deeper reasoning)",
	xhigh: "xhigh (maximum standard reasoning)",
	max: "max (extended budget)",
};

async function promptSlugAndThinking(
	env: SetupEnv,
	io: SetupIO,
	role: ModelRole,
	signal: AbortSignal,
): Promise<{ modelSlug: string; thinking: ThinkingLevel }> {
	let modelSlug = "";
	for (;;) {
		const rawSlug = (await io.text(
			"Model slug name (e.g. deepseek-reasoner, anthropic/claude-sonnet-4-5, qwen3-coder)",
			signal,
			"deepseek-reasoner",
		)).trim();
		if (rawSlug !== "" && !/[\s\u0000-\u001f\u007f]/u.test(rawSlug)) {
			modelSlug = rawSlug;
			break;
		}
		io.notify("error", "Model slug is required and cannot contain whitespace.");
	}

	const defaultThinking: ThinkingLevel = role === "compactor"
		? "off"
		: ((THINKING_LEVELS as readonly string[]).includes(env.existing.thinking ?? "")
			? (env.existing.thinking as ThinkingLevel)
			: "medium");
	const thinking = (await io.choose(
		`Thinking effort for ${modelSlug}`,
		THINKING_LEVELS.map((level) => ({ id: level, label: THINKING_DESCRIPTIONS[level], keywords: level })),
		defaultThinking,
	)) as ThinkingLevel;

	return { modelSlug, thinking };
}

async function commitCustomModel(
	env: SetupEnv,
	io: SetupIO,
	role: ModelRole,
	opts: {
		validatedExisting: unknown;
		builtInIds: ReadonlySet<string>;
		baseUrl: string;
		api: CustomModel["api"];
		host: string;
		apiKey: string;
		modelSlug: string;
		thinking: ThinkingLevel;
	},
): Promise<{ ref: string; thinking: ThinkingLevel } | undefined> {
	const modelsPath = homePaths(env.home).models;
	const limits = inferCustomModelLimits(env.models, opts.modelSlug, role);
	const upserted = upsertCustomModelConfig(
		opts.validatedExisting,
		{
			baseUrl: opts.baseUrl,
			api: opts.api,
			modelId: opts.modelSlug,
			reasoning: opts.thinking !== "off",
			contextWindow: limits.contextWindow,
			maxTokens: limits.maxTokens,
			inputModalities: limits.input,
		},
		opts.builtInIds,
	);

	const reloaded = saveAndReloadCustomModels(env, upserted.file);
	if (!reloaded.ok) {
		io.notify("error", reloaded.error);
		return undefined;
	}
	for (const warning of reloaded.warnings ?? []) io.notify("warn", warning);

	const keyToStore =
		opts.apiKey !== ""
			? opts.apiKey
			: isLoopbackHost(opts.host) && !(await hasAuth(env.models, upserted.providerId))
				? "local"
				: "";
	if (keyToStore !== "") {
		await env.store.modify(upserted.providerId, async () => ({ type: "api_key", key: keyToStore }));
	}

	if (env.models.getModel(upserted.providerId, opts.modelSlug) === undefined) {
		io.notify("error", `Generated ${upserted.ref}, but it could not be loaded from ${modelsPath}.`);
		return undefined;
	}
	if (!(await hasAuth(env.models, upserted.providerId))) {
		io.notify("error", `Credential for ${upserted.providerId} did not resolve. Try again.`);
		return undefined;
	}

	io.notify(
		"info",
		`Configured ${upserted.ref} in models.json (${opts.api}, context ${formatTokensShort(limits.contextWindow)}, max output ${formatTokensShort(limits.maxTokens)}, thinking ${opts.thinking}).`,
	);
	return { ref: upserted.ref, thinking: opts.thinking };
}

async function readValidatedExistingModels(
	env: SetupEnv,
	io: SetupIO,
	probeUrl: string,
	probeApi: CustomModel["api"],
): Promise<{ ok: true; existing: unknown; builtInIds: Set<string> } | { ok: false }> {
	const modelsPath = homePaths(env.home).models;
	let existingRaw: unknown;
	let existingLoadFailed = false;
	try {
		existingRaw = readJsonFile(modelsPath);
	} catch (error) {
		existingLoadFailed = true;
		io.notify("warn", `Existing ${modelsPath} could not be parsed: ${error instanceof Error ? error.message : String(error)}`);
	}
	const rawProvidersObj =
		typeof existingRaw === "object" && existingRaw !== null && !Array.isArray(existingRaw)
			? (existingRaw as { providers?: unknown }).providers
			: undefined;
	const existingCustomKeys = new Set(
		typeof rawProvidersObj === "object" && rawProvidersObj !== null && !Array.isArray(rawProvidersObj)
			? Object.keys(rawProvidersObj)
			: [],
	);
	const builtInIds = builtInIdsExcluding(env.models, existingCustomKeys);

	let validatedExisting: unknown = existingRaw;
	if (!existingLoadFailed && existingRaw !== undefined) {
		try {
			upsertCustomModelConfig(existingRaw, {
				baseUrl: probeUrl,
				api: probeApi,
				modelId: "__probe__",
				reasoning: false,
				contextWindow: 200_000,
				maxTokens: 16_000,
			}, builtInIds);
		} catch (error) {
			existingLoadFailed = true;
			io.notify("warn", `Existing ${modelsPath} has validation errors: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (existingLoadFailed) {
		const replace = await io.confirm(`Existing ${modelsPath} is invalid. Replace it with a fresh generated file?`, false);
		if (!replace) return { ok: false };
		validatedExisting = undefined;
	}
	return { ok: true, existing: validatedExisting, builtInIds };
}

/** Add another model slug to an existing custom provider without re-entering its Base URL or API key. */
async function addModelToCustomProvider(
	env: SetupEnv,
	io: SetupIO,
	role: ModelRole,
	signal: AbortSignal,
	providerId: string,
	def: CustomProviderDef,
): Promise<{ ref: string; thinking: ThinkingLevel } | undefined> {
	const seedModel = def.models[0];
	if (seedModel === undefined) return addCustomProvider(env, io, role, signal);

	const checked = await readValidatedExistingModels(env, io, seedModel.baseUrl, seedModel.api);
	if (!checked.ok) return undefined;

	const host = hostOf(seedModel.baseUrl) ?? "";
	const apiKey = await promptRemoteKeyIfNeeded(env, io, signal, providerId, host, "");
	const { modelSlug, thinking } = await promptSlugAndThinking(env, io, role, signal);
	return commitCustomModel(env, io, role, {
		validatedExisting: checked.existing,
		builtInIds: checked.builtInIds,
		baseUrl: seedModel.baseUrl,
		api: seedModel.api,
		host,
		apiKey,
		modelSlug,
		thinking,
	});
}

/**
 * Guided custom provider setup (inspired by /model selection):
 * sequentially asks API key -> base URL -> model slug -> thinking effort,
 * auto-sets contextWindow & maxTokens, writes/merges models.json atomically,
 * stores the API key in auth.json, and returns the selected ref + thinking effort.
 */
async function addCustomProvider(
	env: SetupEnv,
	io: SetupIO,
	role: ModelRole,
	signal: AbortSignal,
): Promise<{ ref: string; thinking: ThinkingLevel } | undefined> {
	// 1. API key (allow blank to reuse an existing key, local server, or env var)
	let apiKey = "";
	for (;;) {
		const rawKey = (await io.secret("API key (leave blank to reuse existing key, local server, or env var)", signal)).trim();
		if (rawKey === "" || isValidCustomKey(rawKey)) {
			apiKey = rawKey;
			break;
		}
		io.notify("error", "API key must not contain spaces or control characters. Try again.");
	}

	// 2. Base URL
	let parsedUrl!: { baseUrl: string; api: CustomProviderDef["models"][number]["api"]; host: string; port: string };
	for (;;) {
		const rawUrl = await io.text(
			"Base URL (https://api.example.com/v1 or http://localhost:11434/v1)",
			signal,
			"https://openrouter.ai/api/v1",
		);
		const checked = normalizeCustomBaseUrl(rawUrl);
		if (checked.ok) {
			parsedUrl = checked;
			break;
		}
		io.notify("error", checked.error);
	}

	const checkedExisting = await readValidatedExistingModels(env, io, parsedUrl.baseUrl, parsedUrl.api);
	if (!checkedExisting.ok) return undefined;

	const probeExistingProviders =
		typeof checkedExisting.existing === "object" &&
		checkedExisting.existing !== null &&
		!Array.isArray(checkedExisting.existing) &&
		typeof (checkedExisting.existing as { providers?: unknown }).providers === "object" &&
		(checkedExisting.existing as { providers?: unknown }).providers !== null
			? ((checkedExisting.existing as { providers: Record<string, CustomProviderDef> }).providers)
			: {};
	const candidateProviderId = deriveCustomProviderId(parsedUrl.baseUrl, parsedUrl.api, probeExistingProviders, checkedExisting.builtInIds);
	apiKey = await promptRemoteKeyIfNeeded(env, io, signal, candidateProviderId, parsedUrl.host, apiKey);

	// 3 & 4. Model slug & thinking effort
	const { modelSlug, thinking } = await promptSlugAndThinking(env, io, role, signal);
	return commitCustomModel(env, io, role, {
		validatedExisting: checkedExisting.existing,
		builtInIds: checkedExisting.builtInIds,
		baseUrl: parsedUrl.baseUrl,
		api: parsedUrl.api,
		host: parsedUrl.host,
		apiKey,
		modelSlug,
		thinking,
	});
}

/** Let the user search/filter across every provider's models at once. */
async function findModelAcrossProviders(
	env: SetupEnv,
	io: SetupIO,
	role: ModelRole,
	signal: AbortSignal,
): Promise<string | undefined> {
	const providers = providerChoices(env.models);
	const readyMap = await readyProviderMap(env.models, providers.map((p) => p.id));

	const items: Array<{ choice: ModelChoice; provider: ProviderChoice; ready: boolean }> = [];
	for (const provider of providers) {
		const ready = readyMap.get(provider.id) ?? false;
		for (const choice of modelChoices(env.models, provider.id, role)) {
			items.push({ choice, provider, ready });
		}
	}
	items.sort((a, b) => {
		const rank = (x: typeof a): number => (!x.choice.check.ok ? 2 : x.ready ? 0 : 1);
		const dRank = rank(a) - rank(b);
		if (dRank !== 0) return dRank;
		return a.choice.ref.localeCompare(b.choice.ref);
	});

	const options: Option[] = items.map((item) => ({
		id: item.choice.ref,
		label: `${formatModelLabel(item.choice, true)}${item.ready ? " [ready]" : ""}`,
		keywords: `${item.provider.id} ${item.provider.name} ${item.choice.ref}`,
		...(item.choice.check.ok ? {} : { disabled: item.choice.check.reason }),
	}));
	options.push({ id: BACK_TO_PROVIDERS, label: "← Back to providers", keywords: "back return" });

	for (;;) {
		const picked = await io.choose("Find a model (type name, slug, or provider)", options);
		if (picked === BACK_TO_PROVIDERS) return undefined;
		const hit = items.find((item) => item.choice.ref === picked);
		if (hit === undefined || !hit.choice.check.ok) {
			io.notify("error", hit?.choice.check.reason ?? "That model cannot be used.");
			continue;
		}
		if (!(await hasAuth(env.models, hit.provider.id))) {
			let method = hit.provider.methods[0]!;
			if (hit.provider.methods.length > 1) {
				const pickedMethod = await io.choose(
					`How do you want to sign in to ${hit.provider.name}?`,
					hit.provider.methods.map((m) => ({ id: m.type, label: m.label })),
				);
				method = hit.provider.methods.find((m) => m.type === pickedMethod) ?? method;
			}
			const entry: Entry = { id: `${hit.provider.id}|${method.type}`, label: method.label, provider: hit.provider, method };
			if (!(await signIn(env, io, entry, signal))) continue;
		}
		return hit.choice.ref;
	}
}

/**
 * Sign in to one provider method and check that the credential resolves. Returns false after telling the user why not.
 * An existing credential counts as signed in unless `force` asks for a new login. SetupCancelled passes through.
 */
export async function signIn(env: Pick<SetupEnv, "models" | "store" | "deviceId">, io: SetupIO, entry: Entry, signal: AbortSignal, options: { force?: boolean } = {}): Promise<boolean> {
	if (options.force !== true && (await hasAuth(env.models, entry.provider.id))) return true;
	if (!entry.method.interactive) {
		io.notify("error", `${entry.provider.name} has no sign-in step. Set its API key in the environment and try again.`);
		return false;
	}
	try {
		await loginAndStore(env.models, env.store, entry.provider.id, entry.method.type as AuthType, interactionFor(io, signal), env.deviceId);
	} catch (error) {
		if (error instanceof SetupCancelled) throw error;
		io.notify("error", `Sign-in failed: ${redactSensitive(error instanceof Error ? error.message : String(error))}`);
		return false;
	}
	if (!(await hasAuth(env.models, entry.provider.id))) {
		io.notify("error", "Sign-in finished but the credential does not resolve. Try again.");
		return false;
	}
	return true;
}

/**
 * Pick a provider and model, signing in when the provider does not already resolve. Returns the model ref.
 * `keep` offers the current value on a re-run. `skipLabel` renames the skip option, for callers where it means a reset.
 */
export async function pickModel(
	env: SetupEnv,
	io: SetupIO,
	role: ModelRole,
	title: string,
	keep: string | undefined,
	allowSkip: boolean,
	signal: AbortSignal,
	skipLabel = "Skip",
	onCustomThinking?: (thinking: ThinkingLevel) => void,
): Promise<string | "skip" | "keep"> {
	for (;;) {
		const entries = entriesFor(env.models);
		const customSummary = readCustomProvidersSummary(env);
		const customIds = new Set(Object.keys(customSummary?.providers ?? {}));
		const options: Option[] = [];
		if (keep !== undefined) options.push({ id: "keep", label: `Keep ${keep}` });
		if (allowSkip) options.push({ id: "skip", label: skipLabel });
		options.push({ id: FIND_ALL_MODELS, label: "Find a model across all providers...", keywords: "search find filter model all" });
		options.push({ id: MODELS_JSON, label: "Add a custom provider (generate models.json)", keywords: "custom provider models.json openai compatible local ollama openrouter" });
		if (customSummary !== undefined) {
			options.push({ id: MANAGE_CUSTOM, label: "Use or manage custom providers (select / add model / test / remove)", keywords: "custom manage use add model test remove delete key" });
		}
		const readyMap = await readyProviderMap(env.models, entries.map((e) => e.provider.id));
		const customEntries = entries.filter((entry) => customIds.has(entry.provider.id));
		const builtinEntries = entries.filter((entry) => !customIds.has(entry.provider.id));
		for (const entry of customEntries) {
			const ready = readyMap.get(entry.provider.id) === true;
			const modelSlugs = (customSummary?.providers[entry.provider.id]?.models ?? []).map((m) => m.id).join(" ");
			options.push({
				id: entry.id,
				label: `${entry.label} [custom${ready ? ", ready" : ""}]`,
				keywords: `custom provider ${entry.provider.id} ${modelSlugs}`,
			});
		}
		for (const entry of builtinEntries) {
			options.push({ id: entry.id, label: `${entry.label}${readyMap.get(entry.provider.id) ? " [ready]" : ""}`, keywords: entry.provider.id });
		}
		const defaultId = keep === undefined ? undefined : "keep";
		const picked = await io.choose(title, options, defaultId);
		if (picked === "keep") return "keep";
		if (picked === "skip") return "skip";
		if (picked === FIND_ALL_MODELS) {
			const found = await findModelAcrossProviders(env, io, role, signal);
			if (found !== undefined) return found;
			continue;
		}
		if (picked === MANAGE_CUSTOM) {
			const managed = await manageCustomProviders(env, io, role, signal);
			if (managed !== undefined) {
				if (managed.thinking !== undefined) onCustomThinking?.(managed.thinking);
				return managed.ref;
			}
			continue;
		}
		if (picked === MODELS_JSON) {
			const created = await addCustomProvider(env, io, role, signal);
			if (created !== undefined) {
				onCustomThinking?.(created.thinking);
				return created.ref;
			}
			continue;
		}
		const entry = entries.find((candidate) => candidate.id === picked)!;

		if (!(await signIn(env, io, entry, signal))) continue;

		const choices = modelChoices(env.models, entry.provider.id, role);
		if (choices.length === 0) {
			io.notify("error", `${entry.provider.name} lists no models.`);
			continue;
		}
		const isCustomProvider = customIds.has(entry.provider.id);
		const modelOptions: Option[] = [
			...choices.map((choice) => ({
				id: choice.ref,
				label: formatModelLabel(choice, false),
				keywords: `${choice.ref} ${choice.model.id}`,
				...(choice.check.ok ? {} : { disabled: choice.check.reason }),
			})),
			...(isCustomProvider ? [{ id: ADD_CUSTOM_MODEL, label: "+ Add another model to this provider", keywords: "add new model custom" }] : []),
			{ id: BACK_TO_PROVIDERS, label: "← Back to providers", keywords: "back return" },
		];
		const firstOk = choices.find((choice) => choice.check.ok)?.ref;
		for (;;) {
			const model = await io.choose(`Model for ${entry.provider.name}`, modelOptions, firstOk);
			if (model === BACK_TO_PROVIDERS) break;
			if (model === ADD_CUSTOM_MODEL) {
				const def = customSummary?.providers[entry.provider.id];
				if (def !== undefined) {
					const created = await addModelToCustomProvider(env, io, role, signal, entry.provider.id, def);
					if (created !== undefined) {
						onCustomThinking?.(created.thinking);
						return created.ref;
					}
				}
				break;
			}
			const chosen = choices.find((choice) => choice.ref === model);
			if (chosen !== undefined && chosen.check.ok) return chosen.ref;
			io.notify("error", chosen?.check.reason ?? "That model cannot be used.");
		}
	}
}

export function resolveBaseHost(models: Models, ref: string): string | undefined {
	const { provider, modelId } = splitModelRef(ref);
	return hostOf(models.getModel(provider, modelId)?.baseUrl);
}

/** True when a key for the search provider is stored or set in its environment variable. */
export const hasSearchKey = (env: Pick<SetupEnv, "home" | "env">, provider: SearchProvider): boolean => searchKey(provider, homePaths(env.home).auth, env.env ?? process.env) !== undefined;

/**
 * Ask for a web search key and store it in auth.json; it is never printed. A key that is already stored or set is kept
 * unless `force` asks for a new one. Returns true when a key is in place afterwards.
 */
export async function webKeyStep(env: Pick<SetupEnv, "home" | "env" | "store">, io: SetupIO, provider: SearchProvider, signal: AbortSignal, options: { force?: boolean } = {}): Promise<boolean> {
	const names = SEARCH_KEYS[provider];
	io.notify("info", `Queries are sent to ${names.label}, which may keep them under its own terms. You use your own ${names.label} key and accept its terms.`);
	if (options.force !== true && hasSearchKey(env, provider)) {
		io.notify("info", `A ${names.label} key is already stored or set in ${names.env}; it is kept.`);
		return true;
	}
	for (;;) {
		const key = (await io.secret(`${names.label} API key`, signal)).trim();
		if (isUsableKey(key)) {
			await env.store.modify(names.auth, async () => ({ type: "api_key", key }));
			return true;
		}
		io.notify("error", "That is not a usable key (8 to 512 printable characters, no spaces). Try again.");
	}
}

/** The optional web search step. Returns the chosen provider, or undefined for off. */
export async function pickWebSearch(env: SetupEnv, io: SetupIO, signal: AbortSignal): Promise<SearchProvider | undefined> {
	const picked = await io.choose("Web search for the Vaelia seat (optional)", [
		{ id: "off", label: "Off" },
		{ id: "tinyfish", label: "TinyFish (recommended, free tier)" },
		{ id: "exa", label: "Exa (paid per search, monthly free credit)" },
	], "off");
	if (picked !== "tinyfish" && picked !== "exa") return undefined;
	await webKeyStep(env, io, picked, signal);
	return picked;
}

export type LoginResult = { status: "signed-in" | "web-key" | "unchanged" | "failed"; message: string };

/**
 * /login: pick a provider (or web-tinyfish, web-exa), pick the method when the provider has an OAuth and an API key
 * method, then sign in. `target` skips the provider pick. A provider that already resolves is signed in again only after
 * the user agrees, or when `force` is set. Never runs the wizard.
 */
export async function runLogin(env: SetupEnv, plain: SetupIO, signal: AbortSignal, options: { target?: string; force?: boolean } = {}): Promise<LoginResult> {
	// The notices of a flow disappear when it ends, so the last error is kept for the result.
	let lastError = "";
	const io: SetupIO = { ...plain, notify: (kind, message) => { if (kind === "error") lastError = message; plain.notify(kind, message); } };
	const failed = (what: string): LoginResult => ({ status: "failed", message: lastError === "" ? what : `${what}: ${lastError}` });
	const providers = providerChoices(env.models);
	let target = options.target;
	if (target === undefined) {
		const readyMap = await readyProviderMap(env.models, providers.map((p) => p.id));
		const choices: Option[] = providers.map((provider) => ({
			id: provider.id,
			label: `${provider.name}${readyMap.get(provider.id) ? " [ready]" : ""}`,
		}));
		for (const name of ["tinyfish", "exa"] as const) choices.push({ id: `web-${name}`, label: `${SEARCH_KEYS[name].label} web search key${hasSearchKey(env, name) ? " [ready]" : ""}` });
		target = await io.choose("Sign in to", choices);
	}
	const web = /^web-(tinyfish|exa)$/u.exec(target);
	if (web !== null) {
		const provider = web[1] as SearchProvider;
		const label = SEARCH_KEYS[provider].label;
		const force = options.force === true || (hasSearchKey(env, provider) && (await io.confirm(`A ${label} key is already stored or set. Enter a new one?`, false)));
		if (hasSearchKey(env, provider) && !force) return { status: "unchanged", message: `${label} key kept` };
		return (await webKeyStep(env, io, provider, signal, { force })) ? { status: "web-key", message: `${label} key stored` } : failed(`${label} key not stored`);
	}
	const provider = providers.find((candidate) => candidate.id === target);
	if (provider === undefined) return failed(`unknown provider ${target}; use /login to see the list, or /reload after editing models.json`);
	let method = provider.methods[0]!;
	if (provider.methods.length > 1) {
		const pickedMethod = await io.choose(`How do you want to sign in to ${provider.name}?`, provider.methods.map((candidate) => ({ id: candidate.type, label: candidate.label })));
		method = provider.methods.find((candidate) => candidate.type === pickedMethod) ?? method;
	}
	const entry: Entry = { id: `${provider.id}|${method.type}`, label: method.label, provider, method };
	const force = options.force === true || ((await hasAuth(env.models, provider.id)) && (await io.confirm(`${provider.name} already has a credential. Sign in again?`, false)));
	if (!force && (await hasAuth(env.models, provider.id))) return { status: "unchanged", message: `${provider.name} kept as it is` };
	return (await signIn(env, io, entry, signal, { force })) ? { status: "signed-in", message: `signed in to ${provider.name}` } : failed(`sign-in to ${provider.name} did not finish`);
}

/** Run the wizard. Throws SetupError for a missing hard requirement; returns `cancelled` and writes nothing on cancel. */
export async function runSetup(env: SetupEnv, io: SetupIO, signal: AbortSignal = new AbortController().signal): Promise<SetupResult> {
	let fsm = transitionSetupWizard(initialSetupWizardState(), { type: "start" }).state;
	try {
		signal.throwIfAborted();
		// Step 1
		await checkRequirements(env, io);
		if (!(await io.confirm("Continue with setup?", true))) throw new SetupCancelled();

		// Step 2: compactor
		let compactor: Settings["compactor"] | undefined;
		let compactorThinking: ThinkingLevel | undefined;
		const existingCompactor = env.existing.compactor?.model;
		const compactorPick = await pickModel(env, io, "compactor", "Compactor model (summarizes old chat in the background)", existingCompactor, true, signal, "Skip", (t) => {
			compactorThinking = t;
		});
		if (compactorPick === "keep") compactor = undefined;
		else if (compactorPick === "skip") {
			io.notify("warn", "compactor: not configured");
			compactor = undefined;
		} else {
			const host = resolveBaseHost(env.models, compactorPick);
			let allow = false;
			if (host !== undefined && !isLoopbackHost(host)) allow = await io.confirm(`The compactor will send chat text to ${host}. Allow it?`, false);
			compactor = allow || (host !== undefined && isLoopbackHost(host))
				? { enabled: true, model: compactorPick, allowThirdParty: allow, ...(compactorThinking === undefined ? {} : { thinking: compactorThinking }) }
				: undefined;
			if (compactor === undefined) io.notify("warn", existingCompactor === undefined ? "compactor: not configured" : `compactor: kept ${existingCompactor}`);
		}

		// Step 3: main
		let mainThinking: ThinkingLevel | undefined;
		const mainPick = await pickModel(env, io, "main", "Main model", env.existing.main, false, signal, "Skip", (t) => {
			mainThinking = t;
		});
		const main = mainPick === "keep" ? env.existing.main! : (mainPick as string);

		// Step 4: optional values (Enter accepts the default)
		const defaultMember = env.existing.conclave?.defaultModel ?? main;
		const memberOptions: Option[] = [{ id: "main", label: `Same as main (${main})` }];
		if (defaultMember !== main) memberOptions.push({ id: "current", label: `Keep ${defaultMember}` });
		const memberPick = await io.choose("Conclave default model", memberOptions, defaultMember === main ? "main" : "current");
		const conclaveDefault = memberPick === "current" ? defaultMember : main;
		const stepsPick = await io.choose("Thinking display", THINKING_STEP_MODES.map((mode) => ({ id: mode, label: mode })), env.existing.tui?.thinkingSteps ?? "summary");

		// Step 5: optional web search for the Vaelia seat. Off changes nothing; a provider turns web access on.
		const webProvider = await pickWebSearch(env, io, signal);
		fsm = transitionSetupWizard(fsm, { type: "ready_to_confirm" }).state;

		// Step 6: summary and one atomic write
		const patch: Settings = { main, ...(mainThinking === undefined ? {} : { thinking: mainThinking }), tui: { thinkingSteps: stepsPick } };
		if (webProvider !== undefined) patch.web = { enabled: true, search: { provider: webProvider } };
		if (compactor !== undefined) patch.compactor = compactor;
		if (conclaveDefault !== main) patch.conclave = { defaultModel: conclaveDefault };
		const lines = [
			`main: ${main}${mainThinking === undefined ? "" : ` (thinking: ${mainThinking})`}`,
			`compactor: ${compactor?.model ?? env.existing.compactor?.model ?? "not configured"}${compactor?.thinking === undefined ? "" : ` (thinking: ${compactor.thinking})`}`,
			`conclave default: ${conclaveDefault}`,
			`thinking display: ${stepsPick}`,
			...(webProvider === undefined ? [] : [`web search: ${webProvider}`]),
		];
		io.notify("info", lines.join("\n"));
		const approved = await io.confirm("Write these settings?", true);
		const confirmRes = transitionSetupWizard(fsm, { type: "confirm", approved });
		fsm = confirmRes.state;
		if (!approved || signal.aborted || !confirmRes.ok) throw new SetupCancelled();
		const unsets = conclaveDefault === main && env.existing.conclave?.defaultModel !== undefined ? ["conclave.defaultModel"] : [];
		const settings = mergeSettings(env.home, patch, profileDir(), unsets);
		fsm = transitionSetupWizard(fsm, { type: "write_committed" }).state;
		return { status: "done", settings };
	} catch (error) {
		fsm = transitionSetupWizard(fsm, { type: "abort_signal" }).state;
		if (error instanceof SetupCancelled) return { status: "cancelled" };
		throw error;
	}
}

/** Used by --print and the TUI when no main model is set. */
export const SETUP_HINT = 'run "piroboros setup" first';

export { contextCheck };
