import { Type } from "typebox";
import {
	defineDoc,
	defineExtension,
	defineTool,
	section,
	withCancel,
	type Context,
	type Extension,
	type ToolExecutionApi,
	type ToolRegistration,
} from "../durable.ts";
import { redactSensitive } from "../redact.ts";
import { beginNestedToolCall, endNestedToolCall } from "../chat/stuck.ts";
import { renderDeclarations } from "./declarations.ts";
import { PiroborosCodemodeSandbox, validateStoreWrites } from "./sandbox.ts";
import { assignCodemodeIdentifiers, CodemodeSourceError, parseCodemodeSource } from "./source.ts";
import {
	DEFAULT_MAX_TOOL_CALLS,
	DEFAULT_MEMORY_LIMIT_MB,
	DEFAULT_TIMEOUT_MS,
	MAX_OUTPUT_CHARS,
	type CodemodeJsonSchema,
	type CodemodeResult,
	type CodemodeSystemOneBridge,
	type CodemodeTool,
	type CodemodeToolContext,
	type CodemodeToolSpec,
} from "./types.ts";

export type CodemodeJsonValue =
	| null
	| boolean
	| number
	| string
	| CodemodeJsonValue[]
	| { [key: string]: CodemodeJsonValue };

/**
 * Durable per-conversation key-value store backing `store(key, value)` and `load(key)` in codemode scripts.
 */
export const CodemodeStoreDoc = defineDoc<{ values: { [key: string]: CodemodeJsonValue } }>({
	scope: "conversation",
	history: "latest",
	fork: "current",
	kind: "piroboros.codemode.store",
	version: 1,
	initial: () => ({ values: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
	migrate: (_value, fromVersion) => {
		throw new Error(`unsupported piroboros.codemode.store v${fromVersion}`);
	},
});

export interface CodemodeConfig {
	enabled: boolean;
	timeoutMs: number;
	memoryLimitMb: number;
	maxToolCalls: number;
}

export interface CodemodeSystemOneRuntime {
	model: string;
	maxCalls: number;
	evaluate: (
		args: { state: unknown; questions: unknown },
		context: CodemodeToolContext,
	) => Promise<{
		model: string;
		answers: Record<string, unknown>;
		usage: {
			inputTokens: number;
			outputTokens: number;
			cost: number;
			listCost?: number;
			allowance?: number;
			billingSource?: string;
		};
	}>;
	onUsage?: (event: {
		conversationId: number | string;
		model: string;
		durationMs: number;
		ok: boolean;
		usage?: {
			inputTokens: number;
			outputTokens: number;
			cost: number;
			listCost?: number;
			allowance?: number;
			billingSource?: string;
		};
	}) => void;
}

export interface CodemodeExtensionDeps {
	/** Live configuration reader (allows `/codemode on|off` and `/reload` without restarting). */
	config: () => CodemodeConfig;
	/** Tools exposed to codemode declarations and direct eval inspection. */
	tools: readonly ToolRegistration[];
	/** Optional direct tool executors for user-invoked `/codemode eval <code>`. */
	directTools?: readonly CodemodeTool[];
	/** Optional System One bridge configured once at session boot. */
	systemOne?: CodemodeSystemOneRuntime;
}

export interface CodemodeController {
	readonly extension: Extension;
	readonly tool: ToolRegistration;
	/** Snapshot of current codemode configuration and exposed tool identifiers. */
	status(): CodemodeConfig & { toolCount: number; tools: Array<{ name: string; jsName: string; description: string }> };
	/** Lightweight `{ enabled, toolCount }` summary without mapping tool descriptors. */
	summary(): { enabled: boolean; toolCount: number };
	/** Render the TypeScript declarations currently offered to the model. */
	declarations(): string;
	/** Execute a JavaScript snippet directly in Piroboros's isolated codemode sandbox (for `/codemode eval`). */
	evalDirect(rawCode: string, options?: { signal?: AbortSignal }): Promise<CodemodeResult>;
}

const CHARS_PER_TOKEN = 4;

function isToolCallableFromCodemode(tool: Pick<ToolRegistration, "name" | "callers">): boolean {
	if (tool.name === "codemode") return false;
	if (tool.callers !== undefined && !tool.callers.includes("tools")) return false;
	return true;
}

function toToolSpec(tool: ToolRegistration): CodemodeToolSpec {
	return {
		name: tool.name,
		description: tool.description,
		inputSchema: tool.parameters as CodemodeJsonSchema,
		outputSchema: (tool.structuredOutputSchema as CodemodeJsonSchema | undefined) ?? { type: "string" },
	};
}

function extractNestedError(nested: {
	structuredOutput?: unknown;
	diagnostics?: ReadonlyArray<{ message?: string; severity?: string }>;
}): string {
	const diagMsgs = (nested.diagnostics ?? [])
		.map((d) => (typeof d.message === "string" ? d.message.trim() : ""))
		.filter((m) => m !== "");
	if (diagMsgs.length > 0) return diagMsgs.join("; ");
	if (typeof nested.structuredOutput === "string" && nested.structuredOutput.trim() !== "") {
		return nested.structuredOutput.trim();
	}
	if (nested.structuredOutput !== undefined) {
		try {
			return JSON.stringify(nested.structuredOutput);
		} catch {
			return String(nested.structuredOutput);
		}
	}
	return "Nested tool call failed";
}

function clipBudget(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	const head = Math.max(0, maxChars - 80);
	return {
		text: `${text.slice(0, head)}\n[codemode output clipped at ${maxChars} characters]`,
		truncated: true,
	};
}

/** Format a `CodemodeResult` into model-ready content blocks (redacted + bounded). */
export function formatCodemodeBlocks(
	result: CodemodeResult,
	maxChars = MAX_OUTPUT_CHARS,
): Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> {
	const blocks: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
	let remainingChars = Math.max(256, maxChars);

	const pushText = (raw: string): void => {
		const clean = redactSensitive(raw);
		if (remainingChars <= 0) return;
		const { text } = clipBudget(clean, remainingChars);
		blocks.push({ type: "text", text });
		remainingChars = Math.max(0, remainingChars - text.length);
	};

	for (const item of result.output) {
		if (item.type === "text") {
			pushText(item.text);
		} else {
			blocks.push({ type: "image", data: item.data, mimeType: item.mimeType });
		}
	}

	if (result.ok) {
		if (result.value !== undefined) {
			const encoded = typeof result.value === "string" ? result.value : JSON.stringify(result.value, null, 2);
			pushText(encoded);
		} else if (blocks.length === 0) {
			pushText(`[codemode ok: ${result.calls.length} tool call${result.calls.length === 1 ? "" : "s"}, ${result.durationMs} ms]`);
		}
	} else {
		const header = `[codemode ${result.error.kind} error] ${result.error.message}`;
		pushText(result.error.stack ? `${header}\n${result.error.stack}` : header);
	}

	return blocks;
}

/** Build the model-facing tool description with embedded TypeScript declarations. */
export function buildCodemodeDescription(specs: readonly CodemodeToolSpec[], includeSystemOne = false): string {
	const decls = renderDeclarations({ tools: specs, includeBuiltins: true, ...(includeSystemOne ? { includeSystemOne: true } : {}) });
	return [
		"Execute an async JavaScript body in Piroboros's isolated Worker+VM codemode sandbox to compose multiple tools in one turn.",
		"Nested tool calls run through Piroboros's guard and do not enter the chat transcript; only `text()`, `image()`, `console.*`, and `return` values are returned.",
		"Optional first line: `// @options: {\"max_output_tokens\": 2000, \"timeout_ms\": 30000}`.",
		"No network, filesystem, timers, `process`, `require`, `eval`, or `import()` exist in the sandbox — use `await tools.<name>(args)`.",
		"",
		"```ts",
		decls,
		"```",
	].join("\n");
}

const CODEMODE_SECTION = [
	"You have the independent `codemode` tool for multi-step exploration, filtering, and tool orchestration.",
	"Prefer `codemode` when reading/searching several files, aggregating results, or chaining 2+ tool calls so intermediate outputs stay out of the conversation context.",
	"Use `store(key, value)` / `load(key)` to persist small JSON values across `codemode` calls in this conversation, and `ALL_TOOLS` / `searchTools(query)` / `describeTool(name)` to inspect tools dynamically.",
].join("\n");

/**
 * Create the independent Piroboros `codemode` durable extension and runtime controller.
 */
export function createCodemodeExtension(deps: CodemodeExtensionDeps): CodemodeController {
	const eligibleStatic = deps.tools.filter(isToolCallableFromCodemode);
	const staticSpecs = eligibleStatic.map(toToolSpec);
	const assignedStatic = assignCodemodeIdentifiers(staticSpecs);
	const directStore: Record<string, unknown> = Object.create(null);
	const systemOneEnabledAtBoot = deps.systemOne !== undefined;
	const buildS1Bridge = (conversationId: number | string): CodemodeSystemOneBridge | undefined => {
		const runtimeS1 = deps.systemOne;
		if (!runtimeS1) return undefined;
		return {
			maxCalls: runtimeS1.maxCalls,
			evaluate: async (args, execCtx) => {
				const started = Date.now();
				try {
					const res = await runtimeS1.evaluate(args, execCtx);
					runtimeS1.onUsage?.({
						conversationId,
						model: res.model || runtimeS1.model,
						durationMs: Date.now() - started,
						ok: true,
						usage: res.usage,
					});
					return res;
				} catch (error) {
					runtimeS1.onUsage?.({
						conversationId,
						model: runtimeS1.model,
						durationMs: Date.now() - started,
						ok: false,
					});
					throw error;
				}
			},
		};
	};

	const tool = defineTool({
		name: "codemode",
		description: buildCodemodeDescription(staticSpecs, systemOneEnabledAtBoot),
		parameters: Type.Object({
			code: Type.String({
				description: "Async JavaScript body (supports top-level `await`, `return`, `tools.*`, `text()`, `image()`, `store()`, `load()`, `exit()`, and optional line-1 `// @options:`).",
			}),
		}),
		callers: ["model"],
		replay: "unsafe",
		async execute(args, api: ToolExecutionApi, context: Context) {
			const cfg = deps.config();
			if (!cfg.enabled) {
				const details: { [key: string]: CodemodeJsonValue } = { ok: false, disabled: true };
				return {
					output: [{ type: "text" as const, text: "codemode is currently disabled (enable with /codemode on or settings.codemode.enabled)." }],
					isError: true,
					details,
				};
			}

			let parsed;
			try {
				parsed = parseCodemodeSource(args.code);
			} catch (error) {
				const msg = error instanceof CodemodeSourceError ? error.message : String(error);
				const details: { [key: string]: CodemodeJsonValue } = { ok: false, errorKind: "source" };
				return {
					output: [{ type: "text" as const, text: `[codemode source error] ${msg}` }],
					isError: true,
					details,
				};
			}

			// Discover tools offered in this conversation (falls back to static list if agent has none).
			const agent = await api.agent(context);
			const activeRegs = (agent.tools.length > 0 ? agent.tools : eligibleStatic).filter(isToolCallableFromCodemode);

			const sandboxTools: CodemodeTool[] = activeRegs.map((reg) => ({
				...toToolSpec(reg),
				execute: async (toolArgs, { signal }) => {
					const { context: callCtx, cancel: cancelCall } = withCancel(context);
					const onSignalAbort = (): void => cancelCall();
					if (signal.aborted) cancelCall();
					else signal.addEventListener("abort", onSignalAbort, { once: true });
					try {
						beginNestedToolCall(api.conversationId as number);
						const nested = await api.executeTool(reg.name, toolArgs as never, callCtx, { progress: false });
						if (nested.isError) {
							throw new Error(extractNestedError(nested));
						}
						return nested.structuredOutput ?? "";
					} finally {
						endNestedToolCall(api.conversationId as number);
						signal.removeEventListener("abort", onSignalAbort);
						cancelCall();
					}
				},
			}));

			const savedDoc = await api.snapshot(CodemodeStoreDoc, api.conversationId, context);
			const initialStore: Record<string, unknown> = savedDoc?.values ? { ...savedDoc.values } : {};

			const maxChars =
				parsed.options.max_output_tokens !== undefined
					? Math.min(MAX_OUTPUT_CHARS, Math.max(256, parsed.options.max_output_tokens * CHARS_PER_TOKEN))
					: MAX_OUTPUT_CHARS;

			const sandboxSystemOne = buildS1Bridge(api.conversationId);
			const sandbox = new PiroborosCodemodeSandbox({
				tools: sandboxTools,
				timeoutMs: cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				memoryLimitMb: cfg.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB,
				maxToolCalls: cfg.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS,
				maxOutputChars: maxChars,
				...(sandboxSystemOne ? { systemOne: sandboxSystemOne } : {}),
			});

			let result: CodemodeResult;
			try {
				result = await sandbox.execute(parsed.code, {
					signal: context.abortSignal,
					timeoutMs: parsed.options.timeout_ms,
					store: initialStore,
					maxOutputChars: maxChars,
				});
			} finally {
				await sandbox.close();
			}

			const hasStoreWrites =
				Object.keys(result.storeWrites.set).length > 0 || result.storeWrites.delete.length > 0;
			const cancelledCount = result.calls.filter((c) => c.status === "cancelled").length;
			const unsettledCalls = result.unsettledCalls ?? cancelledCount;
			const hasUnsettled = unsettledCalls > 0;
			let storeCommitSkipped = false;
			let storeValidationError: string | undefined;

			if (result.ok && hasStoreWrites) {
				if (context.abortSignal?.aborted || hasUnsettled) {
					storeCommitSkipped = true;
				} else {
					try {
						validateStoreWrites(result.storeWrites, initialStore);
						await api.commit(async (tx) => {
							const doc = await tx.doc(CodemodeStoreDoc, api.conversationId);
							const safeWrites = validateStoreWrites(result.storeWrites, doc.values);
							for (const key of safeWrites.delete) {
								delete doc.values[key];
							}
							for (const [key, val] of Object.entries(safeWrites.set)) {
								doc.values[key] = val as CodemodeJsonValue;
							}
						}, context);
					} catch (error) {
						storeCommitSkipped = true;
						storeValidationError = error instanceof Error ? error.message : String(error);
					}
				}
			}

			const output = formatCodemodeBlocks(result, maxChars);
			if (storeCommitSkipped) {
				const reason = storeValidationError
					? storeValidationError
					: `${unsettledCalls} nested tool call(s) were still unsettled on exit/abort`;
				output.push({
					type: "text",
					text: `[codemode warning] skipped committing store writes (${reason}).`,
				});
			}
			const details: { [key: string]: CodemodeJsonValue } = {
				ok: result.ok,
				durationMs: result.durationMs,
				callCount: result.calls.length,
				calls: result.calls.map((c) => {
					const entry: { [key: string]: CodemodeJsonValue } = {
						name: c.name,
						jsName: c.jsName,
						status: c.status,
						durationMs: c.durationMs,
					};
					if (c.error !== undefined) entry.error = c.error;
					return entry;
				}),
			};
			if (storeCommitSkipped) details.storeCommitSkipped = true;
			if (hasUnsettled) details.unsettledCalls = unsettledCalls;
			if (!result.ok) details.errorKind = result.error.kind;
			if (result.s1Usage !== undefined) {
				details.systemOne = {
					calls: result.s1Usage.calls,
					inputTokens: result.s1Usage.inputTokens,
					outputTokens: result.s1Usage.outputTokens,
					cost: result.s1Usage.cost,
					...(result.s1Usage.listCost === undefined ? {} : { listCost: result.s1Usage.listCost }),
					...(result.s1Usage.allowance === undefined ? {} : { allowance: result.s1Usage.allowance }),
					...(result.s1Usage.billingSource === undefined ? {} : { billingSource: result.s1Usage.billingSource }),
				};
			}
			return {
				output,
				isError: !result.ok,
				details,
			};
		},
	}) as ToolRegistration;

	const extension: Extension = defineExtension({
		name: "codemode",
		tools: [tool],
		sections: [
			section("codemode", () => (deps.config().enabled ? CODEMODE_SECTION : undefined)),
		],
	});

	return {
		extension,
		tool,
		status() {
			const cfg = deps.config();
			return {
				...cfg,
				toolCount: assignedStatic.length,
				tools: assignedStatic.map((t) => ({
					name: t.name,
					jsName: t.jsName,
					description: t.description ?? "",
				})),
			};
		},
		summary() {
			return { enabled: deps.config().enabled, toolCount: assignedStatic.length };
		},
		declarations() {
			return renderDeclarations({ tools: staticSpecs, includeBuiltins: true, ...(systemOneEnabledAtBoot ? { includeSystemOne: true } : {}) });
		},
		async evalDirect(rawCode: string, options?: { signal?: AbortSignal }): Promise<CodemodeResult> {
			const cfg = deps.config();
			const startedAt = Date.now();
			if (!cfg.enabled) {
				return {
					ok: false,
					error: {
						kind: "sandbox",
						message: "codemode is currently disabled (enable with /codemode on or settings.codemode.enabled).",
					},
					output: [],
					calls: [],
					storeWrites: { set: {}, delete: [] },
					durationMs: 0,
				};
			}
			let parsed;
			try {
				parsed = parseCodemodeSource(rawCode);
			} catch (error) {
				return {
					ok: false,
					error: {
						kind: "script",
						message: error instanceof Error ? error.message : String(error),
					},
					output: [],
					calls: [],
					storeWrites: { set: {}, delete: [] },
					durationMs: Date.now() - startedAt,
				};
			}

			const directMap = new Map<string, CodemodeTool>();
			for (const dt of deps.directTools ?? []) {
				directMap.set(dt.name, dt);
			}

			const directSandboxTools: CodemodeTool[] = staticSpecs.map((spec) => {
				const provided = directMap.get(spec.name);
				if (provided) return provided;
				return {
					...spec,
					execute: () => {
						throw new Error(
							`Tool "${spec.name}" requires an active agent turn; use /codemode eval for pure JS, store/load, or tool discovery, or ask Piroboros in chat to run tools.${spec.jsName ?? spec.name}().`,
						);
					},
				};
			});

			const maxChars =
				parsed.options.max_output_tokens !== undefined
					? Math.min(MAX_OUTPUT_CHARS, Math.max(256, parsed.options.max_output_tokens * CHARS_PER_TOKEN))
					: MAX_OUTPUT_CHARS;

			const directSystemOne = buildS1Bridge("direct");
			const sandbox = new PiroborosCodemodeSandbox({
				tools: directSandboxTools,
				timeoutMs: cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				memoryLimitMb: cfg.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB,
				maxToolCalls: cfg.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS,
				maxOutputChars: maxChars,
				...(directSystemOne ? { systemOne: directSystemOne } : {}),
			});

			try {
				const result = await sandbox.execute(parsed.code, {
					signal: options?.signal,
					timeoutMs: parsed.options.timeout_ms,
					store: { ...directStore },
					maxOutputChars: maxChars,
				});
				const hasUnsettledDirect = (result.unsettledCalls ?? 0) > 0 || result.calls.some((c) => c.status === "cancelled");
				if (result.ok && !options?.signal?.aborted && !hasUnsettledDirect) {
					try {
						const safeDirect = validateStoreWrites(result.storeWrites, directStore);
						for (const key of safeDirect.delete) delete directStore[key];
						for (const [key, val] of Object.entries(safeDirect.set)) {
							Object.defineProperty(directStore, key, { value: val, enumerable: true, writable: true, configurable: true });
						}
					} catch (storeErr) {
						return {
							...result,
							ok: false,
							error: { kind: "script", message: storeErr instanceof Error ? storeErr.message : String(storeErr) },
						};
					}
				}
				return result;
			} finally {
				await sandbox.close();
			}
		},
	};
}
