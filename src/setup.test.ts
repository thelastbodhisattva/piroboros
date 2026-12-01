import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { FileCredentialStore } from "./auth.ts";
import { checkIntegrity, homePaths, readJsonFile } from "./config.ts";
import {
	createAppModels,
	customProviders,
	deriveCustomProviderId,
	hasAuth,
	inferCustomModelLimits,
	normalizeCustomBaseUrl,
	upsertCustomModelConfig,
	validateModelsFile,
} from "./models.ts";
import { pickModel, runSetup, type Option, type SetupIO } from "./setup.ts";
import { applyOverlay, buildFrame, createSetupDriver, overlayKey } from "./tui/setup.ts";
import { filterByLabel } from "./tui/viewport.ts";

describe("Model selector filter/find UX", () => {
	it("filterByLabel supports multi-token queries across label, id, keywords, and leading '/'", () => {
		const options: Option[] = [
			{ id: "anthropic/claude-sonnet-4-5", label: "Claude Sonnet 4.5 (claude-sonnet-4-5) · 200k [thinking]", keywords: "anthropic" },
			{ id: "openai/gpt-4.1", label: "GPT-4.1 (gpt-4.1) · 1M", keywords: "openai" },
			{ id: "openrouter/deepseek/deepseek-r1", label: "DeepSeek R1 (deepseek/deepseek-r1) · 128k [thinking]", keywords: "openrouter" },
		];

		assert.deepEqual(
			filterByLabel(options, "sonnet 4.5").map((o) => o.id),
			["anthropic/claude-sonnet-4-5"],
		);
		assert.deepEqual(
			filterByLabel(options, "/gpt 4.1").map((o) => o.id),
			["openai/gpt-4.1"],
		);
		assert.deepEqual(
			filterByLabel(options, "openrouter deepseek/deepseek-r1").map((o) => o.id),
			["openrouter/deepseek/deepseek-r1"],
		);
		assert.equal(filterByLabel(options, "/").length, 3);
	});

	it("TUI buildFrame shows Find count, empty-match guidance, placeholder, and Ctrl+U clear", () => {
		const driver = createSetupDriver();
		void driver.io.choose("Main model", [
			{ id: "a", label: "Claude Sonnet 4.5", keywords: "anthropic" },
			{ id: "b", label: "GPT-4.1", keywords: "openai" },
		]).catch(() => {});

		let frame = buildFrame(driver.state(), 80, 12);
		assert.ok(frame.some((line) => line.text.includes("Find: (type to filter 2 items)")));

		applyOverlay(driver, { t: "type", text: "sonnet" }, 5);
		frame = buildFrame(driver.state(), 80, 12);
		assert.ok(frame.some((line) => line.text.includes("Find: sonnet (1/2)")));

		applyOverlay(driver, { t: "type", text: "zzz" }, 5);
		frame = buildFrame(driver.state(), 80, 12);
		assert.ok(frame.some((line) => line.text.includes('No matches for "sonnetzzz"')));

		const emptyKeys = {
			upArrow: false, downArrow: false, pageUp: false, pageDown: false, home: false, end: false,
			return: false, escape: false, backspace: false, delete: false, tab: false, ctrl: true, meta: false,
		};
		assert.deepEqual(overlayKey("choose", "u", emptyKeys), { t: "clear" });
		applyOverlay(driver, { t: "clear" }, 5);
		assert.equal((driver.state().request as { filter: string }).filter, "");
		driver.cancelAll();

		void driver.io.text("Base URL", new AbortController().signal, "https://openrouter.ai/api/v1").catch(() => {});
		frame = buildFrame(driver.state(), 80, 10);
		assert.ok(frame.some((line) => line.text.includes("https://openrouter.ai/api/v1")));
		driver.cancelAll();
	});
});

describe("Custom provider normalization, auto-limits, and models.json generation", () => {
	it("normalizes OpenAI, OpenRouter, custom subpath, /responses, and Anthropic endpoints cleanly", () => {
		const bare = normalizeCustomBaseUrl("https://api.example.com");
		assert.deepEqual(bare, { ok: true, baseUrl: "https://api.example.com/v1", api: "openai-completions", host: "api.example.com", port: "" });

		const chatPath = normalizeCustomBaseUrl("https://openrouter.ai/api/v1/chat/completions/");
		assert.equal(chatPath.ok, true);
		if (chatPath.ok) {
			assert.equal(chatPath.baseUrl, "https://openrouter.ai/api/v1");
			assert.equal(chatPath.api, "openai-completions");
		}

		const responsesPath = normalizeCustomBaseUrl("https://proxy.example.com/v1/responses");
		assert.equal(responsesPath.ok, true);
		if (responsesPath.ok) {
			assert.equal(responsesPath.baseUrl, "https://proxy.example.com/v1");
			assert.equal(responsesPath.api, "openai-responses");
		}

		const antRoot = normalizeCustomBaseUrl("https://claude-proxy.example.com/anthropic/v1/messages");
		assert.equal(antRoot.ok, true);
		if (antRoot.ok) {
			assert.equal(antRoot.baseUrl, "https://claude-proxy.example.com/anthropic");
			assert.equal(antRoot.api, "anthropic-messages");
		}

		const antWithV1 = normalizeCustomBaseUrl("https://api.anthropic.com/v1");
		assert.equal(antWithV1.ok, true);
		if (antWithV1.ok) {
			assert.equal(antWithV1.baseUrl, "https://api.anthropic.com");
			assert.equal(antWithV1.api, "anthropic-messages");
		}

		assert.equal(normalizeCustomBaseUrl("ftp://example.com").ok, false);
		assert.equal(normalizeCustomBaseUrl("https://user:pass@example.com/v1").ok, false);
	});

	it("derives collision-free provider ids and reuses existing matching endpoints", () => {
		const builtIn = new Set(["openai", "anthropic", "openrouter", "deepseek"]);
		const id1 = deriveCustomProviderId("https://openrouter.ai/api/v1", "openai-completions", {}, builtIn);
		assert.equal(id1, "custom-openrouter");

		const id2 = deriveCustomProviderId(
			"http://localhost:11434/v1",
			"openai-completions",
			{
				"custom-openrouter": {
					name: "custom-openrouter",
					models: [{
						id: "qwen3",
						name: "qwen3",
						api: "openai-completions",
						baseUrl: "https://openrouter.ai/api/v1",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 200_000,
						maxTokens: 16_000,
					}],
				},
			},
			builtIn,
		);
		assert.equal(id2, "localhost-11434");

		const reused = deriveCustomProviderId(
			"https://openrouter.ai/api/v1",
			"openai-completions",
			{
				"custom-openrouter": {
					name: "custom-openrouter",
					models: [{
						id: "qwen3",
						name: "qwen3",
						api: "openai-completions",
						baseUrl: "https://openrouter.ai/api/v1",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 200_000,
						maxTokens: 16_000,
					}],
				},
			},
			builtIn,
		);
		assert.equal(reused, "custom-openrouter");
	});

	it("auto-infers contextWindow and maxTokens from catalog, family heuristics, and safe fallbacks", () => {
		const models = createAppModels(new InMemoryCredentialStore());

		const catalogHit = inferCustomModelLimits(models, "anthropic/claude-sonnet-4-5:free", "main");
		assert.equal(catalogHit.source, "catalog");
		assert.ok(catalogHit.contextWindow >= 200_000);
		assert.ok(catalogHit.maxTokens >= 16_000);

		const heuristicHit = inferCustomModelLimits(models, "my-org/qwen3-custom-finetune", "main");
		assert.ok(heuristicHit.contextWindow >= 128_000);
		assert.ok(heuristicHit.maxTokens >= 16_384);

		const fallbackHit = inferCustomModelLimits(models, "brand-new-model-v99", "main");
		assert.equal(fallbackHit.source, "default");
		assert.equal(fallbackHit.contextWindow, 200_000);
		assert.equal(fallbackHit.maxTokens, 16_384);

		// Upsert preserves sibling models and removes thinkingLevelMap if reasoning flips false
		const first = upsertCustomModelConfig(undefined, {
			baseUrl: "https://llm.example.com/v1",
			api: "openai-completions",
			modelId: "model-a",
			reasoning: true,
			contextWindow: 200_000,
			maxTokens: 16_384,
		}, new Set(["openai"]));
		const second = upsertCustomModelConfig(first.file, {
			baseUrl: "https://llm.example.com/v1",
			api: "openai-completions",
			modelId: "model-b",
			reasoning: false,
			contextWindow: 200_000,
			maxTokens: 16_384,
		}, new Set(["openai"]));
		assert.equal(second.providerId, first.providerId);
		assert.equal(second.file.providers[first.providerId]!.models.length, 2);
	});
});

describe("End-to-end guided custom provider & cross-provider search in runSetup / pickModel", () => {
	it("generates models.json and stores API key for BOTH compactor and main models sequentially", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-setup-custom-"));
		try {
			const home = join(root, "home");
			mkdirSync(home, { recursive: true });
			const paths = homePaths(home);
			const store = new FileCredentialStore(paths.auth, paths.authLock);
			const models = createAppModels(store);
			const custom = customProviders(models, home);

			const notices: string[] = [];
			// Two sequential custom setups:
			//  1. Compactor (local Ollama/vLLM loopback, blank key -> "local", url http://localhost:11434, slug qwen3-coder, thinking off)
			//  2. Main (remote endpoint, secret key -> sk-custom-secret-key-987654, url https://my-proxy.example.com/v1, slug claude-sonnet-4-5, thinking high)
			const secrets = ["", "sk-custom-secret-key-987654"];
			const texts = ["http://localhost:11434", "qwen3-coder", "https://my-proxy.example.com/v1", "claude-sonnet-4-5"];
			const compactorRefExpected = "localhost-11434/qwen3-coder";
			const mainRefExpected = "my-proxy/claude-sonnet-4-5";

			let phase: "compactor" | "main" = "compactor";
			const io: SetupIO = {
				notify: (_kind, msg) => {
					notices.push(msg);
				},
				confirm: async () => true,
				secret: async () => secrets.shift() ?? "",
				text: async () => texts.shift() ?? "",
				choose: async (title, opts, def) => {
					if (title.startsWith("Compactor model")) {
						phase = "compactor";
						return "models-json";
					}
					if (title === "Main model") {
						phase = "main";
						return "models-json";
					}
					if (title.startsWith("Thinking effort")) {
						return phase === "compactor" ? "off" : "high";
					}
					if (opts.some((o) => o.id === "main")) return "main";
					if (opts.some((o) => o.id === "off")) return "off";
					return def ?? opts[0]!.id;
				},
				openUrl: () => undefined,
			};

			const result = await runSetup(
				{ home, models, store, deviceId: () => "dev-custom", existing: {}, env: {}, custom, hasProgram: () => true, fffStatus: async () => undefined },
				io,
			);
			assert.equal(result.status, "done");
			if (result.status === "done") {
				assert.equal(result.settings.compactor?.model, compactorRefExpected);
				assert.equal(result.settings.compactor?.thinking, "off");
				assert.equal(result.settings.compactor?.enabled, true);
				assert.equal(result.settings.main, mainRefExpected);
				assert.equal(result.settings.thinking, "high");
			}

			// Verify generated models.json is valid and free of secrets
			const rawModelsText = readFileSync(paths.models, "utf8");
			assert.equal(rawModelsText.includes("sk-custom-secret-key-987654"), false, "models.json must never contain the API key");
			for (const msg of notices) {
				assert.equal(msg.includes("sk-custom-secret-key-987654"), false, "notify output must never contain the API key");
			}
			const parsedModels = readJsonFile(paths.models);
			const validated = validateModelsFile(parsedModels, new Set(models.getProviders().map((p) => p.id).filter((id) => id !== "localhost-11434" && id !== "my-proxy")));
			assert.ok(validated["localhost-11434"]);
			assert.ok(validated["my-proxy"]);
			assert.equal(validated["localhost-11434"]!.models[0]!.baseUrl, "http://localhost:11434/v1");
			assert.equal(validated["localhost-11434"]!.models[0]!.reasoning, false);
			assert.equal(validated["my-proxy"]!.models[0]!.baseUrl, "https://my-proxy.example.com/v1");
			assert.equal(validated["my-proxy"]!.models[0]!.reasoning, true);
			assert.ok(validated["my-proxy"]!.models[0]!.contextWindow >= 200_000);
			assert.ok(validated["my-proxy"]!.models[0]!.maxTokens >= 16_384);

			// Verify credentials resolve and integrity is recorded cleanly
			assert.equal(await hasAuth(models, "localhost-11434"), true);
			assert.equal(await hasAuth(models, "my-proxy"), true);
			assert.equal(checkIntegrity(home).tampered, false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("supports finding and selecting a model across all providers directly", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-setup-find-"));
		try {
			const home = join(root, "home");
			mkdirSync(home, { recursive: true });
			const store = new InMemoryCredentialStore();
			await store.modify("anthropic", async () => ({ type: "api_key", key: "sk-ant-find-test" }) as never);
			const models = createAppModels(store);
			const target = models.getProvider("anthropic")!.getModels().find((m) => m.contextWindow >= 200_000)!;

			const io: SetupIO = {
				notify: () => undefined,
				confirm: async () => true,
				secret: async () => "",
				text: async () => "",
				choose: async (title, opts) => {
					if (title === "Pick main") return "find-all-models";
					const hit = filterByLabel(opts, `anthropic ${target.id}`)[0];
					assert.ok(hit, `Expected to find anthropic/${target.id} in cross-provider search`);
					return hit.id;
				},
				openUrl: () => undefined,
			};

			const ref = await pickModel({ home, models, store, deviceId: () => "dev-find", existing: {}, env: {} }, io, "main", "Pick main", undefined, false, new AbortController().signal);
			assert.equal(ref, `anthropic/${target.id}`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("lets users reuse or add models to a custom provider across compactor -> main setup steps", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-setup-reuse-custom-"));
		try {
			const home = join(root, "home");
			mkdirSync(home, { recursive: true });
			const paths = homePaths(home);
			const store = new FileCredentialStore(paths.auth, paths.authLock);
			const models = createAppModels(store);
			const custom = customProviders(models, home);

			// Scenario A: Compactor creates custom provider (model x), Main reuses it via manage-custom-providers -> use-model
			const ioReuse: SetupIO = {
				notify: () => undefined,
				confirm: async () => true,
				secret: async () => "sk-reuse-secret-key",
				text: async (msg) => (msg.startsWith("Base URL") ? "https://reuse-gw.example.com/v1" : "model-x"),
				choose: async (title, opts, def) => {
					if (title.startsWith("Compactor model")) return "models-json";
					if (title === "Main model") {
						assert.ok(opts.some((o) => o.label.includes("[custom, ready]")), "custom provider must be surfaced at top with [custom, ready]");
						return "manage-custom-providers";
					}
					if (title === "Manage custom provider") return "reuse-gw";
					if (title.startsWith("Custom provider:")) return "use-model";
					if (title.startsWith("Model for")) return "reuse-gw/model-x";
					if (title.startsWith("Thinking effort")) return "off";
					if (opts.some((o) => o.id === "main")) return "main";
					if (opts.some((o) => o.id === "off")) return "off";
					return def ?? opts[0]!.id;
				},
				openUrl: () => undefined,
			};

			const reused = await runSetup(
				{ home, models, store, deviceId: () => "dev-reuse", existing: {}, env: {}, custom, hasProgram: () => true, fffStatus: async () => undefined },
				ioReuse,
			);
			assert.equal(reused.status, "done");
			if (reused.status === "done") {
				assert.equal(reused.settings.compactor?.model, "reuse-gw/model-x");
				assert.equal(reused.settings.main, "reuse-gw/model-x");
			}

			// Scenario B: Main step selects existing [custom, ready] provider and clicks "+ Add another model to this provider"
			let secretCalls = 0;
			let baseUrlCalls = 0;
			const ioAddModel: SetupIO = {
				notify: () => undefined,
				confirm: async () => true,
				secret: async () => { secretCalls += 1; return ""; },
				text: async (msg) => {
					if (msg.startsWith("Base URL")) baseUrlCalls += 1;
					return "model-y";
				},
				choose: async (title, opts, def) => {
					if (title === "Pick main") {
						const customEntry = opts.find((o) => o.label.includes("[custom, ready]"));
						assert.ok(customEntry, "Expected custom provider entry with [custom, ready]");
						return customEntry.id;
					}
					if (title.startsWith("Model for")) {
						assert.ok(opts.some((o) => o.id === "add-custom-model"), "Expected + Add another model option");
						return "add-custom-model";
					}
					if (title.startsWith("Thinking effort")) return "high";
					return def ?? opts[0]!.id;
				},
				openUrl: () => undefined,
			};

			const added = await pickModel(
				{ home, models, store, deviceId: () => "dev-add", existing: {}, env: {}, custom },
				ioAddModel,
				"main",
				"Pick main",
				undefined,
				false,
				new AbortController().signal,
			);
			assert.equal(added, "reuse-gw/model-y");
			assert.equal(secretCalls, 0, "Adding another model to an existing custom provider must reuse stored API key");
			assert.equal(baseUrlCalls, 0, "Adding another model to an existing custom provider must reuse Base URL");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
