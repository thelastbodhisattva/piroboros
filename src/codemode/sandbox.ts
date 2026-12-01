import { Worker } from "node:worker_threads";
import { initialCodemodeExecState, transitionCodemodeExec } from "../state/codemode-fsm.ts";
import { assignCodemodeIdentifiers } from "./source.ts";
import {
	ALLOWED_IMAGE_MIMES,
	DEFAULT_MAX_TOOL_CALLS,
	DEFAULT_MEMORY_LIMIT_MB,
	DEFAULT_TIMEOUT_MS,
	HARD_MAX_S1_CALLS,
	MAX_MEMORY_LIMIT_MB,
	MAX_OUTPUT_CHARS,
	MAX_OUTPUT_ITEMS,
	MAX_STORE_KEYS,
	MAX_STORE_TOTAL_CHARS,
	MAX_STORE_VALUE_CHARS,
	MAX_TIMEOUT_MS,
	type CodemodeCallRecord,
	type CodemodeErrorKind,
	type CodemodeExecuteOptions,
	type CodemodeOutputItem,
	type CodemodeResult,
	type CodemodeSandboxOptions,
	type CodemodeStoreWrites,
	type CodemodeSystemOneBridge,
	type CodemodeSystemOneUsage,
	type CodemodeTool,
} from "./types.ts";
import {
	WORKER_SCRIPT,
	type HostToWorkerMessage,
	type WorkerInitData,
	type WorkerToHostMessage,
	type WorkerToolMeta,
} from "./worker-script.ts";

interface AssignedTool extends CodemodeTool {
	jsName: string;
}

const MAX_CONCURRENT_TOOL_CALLS = 8;

export const FORBIDDEN_STORE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Clip JSON-serialized `valueJson` to at most `maxChars` without splitting surrogate pairs. */
export function clipValueJson(raw: string, maxChars: number): string {
	if (raw.length <= maxChars) return raw;
	const suffix = `\n[codemode output clipped at ${maxChars} characters]`;
	let parsed: unknown = raw;
	try {
		parsed = JSON.parse(raw);
	} catch {
		// Fall back to clipping the raw JSON representation directly.
	}
	const text = typeof parsed === "string" ? parsed : raw;
	const minSuffix = JSON.stringify(suffix);
	if (minSuffix.length > maxChars) {
		return JSON.stringify(suffix.slice(0, Math.max(0, maxChars - 2)));
	}
	let lo = 0;
	let hi = text.length;
	let best = minSuffix;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		let head = text.slice(0, mid);
		if (head.length > 0) {
			const code = head.charCodeAt(head.length - 1);
			if (code >= 0xd800 && code <= 0xdbff) head = head.slice(0, -1);
		}
		const candidate = JSON.stringify(head + suffix);
		if (candidate.length <= maxChars) {
			best = candidate;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return best;
}

/** Validate host-side store writes from worker/sandbox boundaries against forbidden keys and size bounds. */
export function validateStoreWrites(
	writes: unknown,
	existingStore: Readonly<Record<string, unknown>> = {},
	limits: { maxKeyChars?: number; maxValueChars?: number; maxTotalChars?: number; maxKeys?: number } = {},
): CodemodeStoreWrites {
	const maxKeyChars = limits.maxKeyChars ?? 256;
	const maxValueChars = limits.maxValueChars ?? MAX_STORE_VALUE_CHARS;
	const maxTotalChars = limits.maxTotalChars ?? MAX_STORE_TOTAL_CHARS;
	const maxKeys = limits.maxKeys ?? MAX_STORE_KEYS;

	if (typeof writes !== "object" || writes === null || Array.isArray(writes)) {
		throw new Error("Invalid storeWrites: expected object");
	}
	const w = writes as { set?: unknown; delete?: unknown };
	if (typeof w.set !== "object" || w.set === null || Array.isArray(w.set)) {
		throw new Error("Invalid storeWrites.set: expected plain object");
	}
	if (!Array.isArray(w.delete)) {
		throw new Error("Invalid storeWrites.delete: expected string array");
	}

	const finalSizes = new Map<string, number>();
	if (existingStore && typeof existingStore === "object") {
		for (const key of Object.getOwnPropertyNames(existingStore)) {
			if (FORBIDDEN_STORE_KEYS.has(key)) continue;
			try {
				const s = JSON.stringify(existingStore[key]);
				if (s !== undefined) finalSizes.set(key, key.length + s.length);
			} catch {
				// Ignore non-serializable prior entries.
			}
		}
	}

	const cleanDelete: string[] = [];
	for (const key of w.delete) {
		if (typeof key !== "string" || key.length === 0 || key.length > maxKeyChars || FORBIDDEN_STORE_KEYS.has(key)) {
			throw new Error(`Invalid store delete key: ${String(key)}`);
		}
		finalSizes.delete(key);
		cleanDelete.push(key);
	}

	const cleanSet: Record<string, unknown> = {};
	const rawSet = w.set as Record<string, unknown>;
	for (const key of Object.getOwnPropertyNames(rawSet)) {
		if (key.length === 0 || key.length > maxKeyChars || FORBIDDEN_STORE_KEYS.has(key)) {
			throw new Error(`Invalid store key: ${key}`);
		}
		const val = rawSet[key];
		let serialized: string | undefined;
		try {
			serialized = JSON.stringify(val);
		} catch {
			throw new Error(`Store value for key "${key}" is not JSON-serializable`);
		}
		if (serialized === undefined) {
			throw new Error(`Store value for key "${key}" must not be undefined`);
		}
		if (serialized.length > maxValueChars) {
			throw new Error(`Store value for key "${key}" exceeds max size (${maxValueChars} chars)`);
		}
		finalSizes.set(key, key.length + serialized.length);
		Object.defineProperty(cleanSet, key, { value: val, enumerable: true, writable: true, configurable: true });
	}

	if (finalSizes.size > maxKeys) {
		throw new Error(`Store key count exceeds max limit (${maxKeys})`);
	}
	let totalChars = 0;
	for (const size of finalSizes.values()) totalChars += size;
	if (totalChars > maxTotalChars) {
		throw new Error(`Total store size exceeds max limit (${maxTotalChars} chars)`);
	}
	return { set: cleanSet, delete: cleanDelete };
}

/**
 * Independent Piroboros Codemode Sandbox.
 *
 * Runs model-written async JavaScript in an ephemeral `node:worker_threads` Worker with a hardened
 * `node:vm` capability membrane, hard memory caps, hard timeouts, AbortSignal propagation, nested
 * tool call orchestration, and transactional key-value store writes.
 */
export class PiroborosCodemodeSandbox {
	readonly tools: readonly AssignedTool[];
	readonly timeoutMs: number;
	readonly memoryLimitMb: number;
	readonly maxToolCalls: number;
	readonly maxOutputChars: number;
	readonly maxOutputItems: number;
	readonly maxS1Calls: number;

	private readonly systemOne?: CodemodeSystemOneBridge;
	private readonly toolsByName = new Map<string, AssignedTool>();
	private readonly activeWorkers = new Set<{ abort: () => Promise<void> }>();
	private closed = false;

	constructor(options: CodemodeSandboxOptions = {}) {
		this.tools = assignCodemodeIdentifiers(options.tools ?? []);
		for (const tool of this.tools) {
			this.toolsByName.set(tool.jsName, tool);
		}
		for (const tool of this.tools) {
			if (!this.toolsByName.has(tool.name)) {
				this.toolsByName.set(tool.name, tool);
			}
		}
		this.timeoutMs = clampLimit(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS, true);
		this.memoryLimitMb = clampLimit(options.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB, 16, MAX_MEMORY_LIMIT_MB, false);
		this.maxToolCalls = Math.max(1, Math.floor(options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS));
		this.maxOutputChars = Math.max(1_024, Math.floor(options.maxOutputChars ?? MAX_OUTPUT_CHARS));
		this.maxOutputItems = Math.max(1, Math.floor(options.maxOutputItems ?? MAX_OUTPUT_ITEMS));
		this.systemOne = options.systemOne;
		this.maxS1Calls = options.systemOne ? clampLimit(options.systemOne.maxCalls, 1, HARD_MAX_S1_CALLS, false) : 0;
	}

	/**
	 * Execute an async JavaScript function body inside an isolated worker sandbox.
	 * Never rejects for script errors, timeouts, or aborts; always returns a structured `CodemodeResult`.
	 */
	async execute(code: string, options: CodemodeExecuteOptions = {}): Promise<CodemodeResult> {
		const startedAt = Date.now();
		if (this.closed) {
			return failResult("aborted", "Sandbox is closed", [], [], startedAt);
		}
		if (options.signal?.aborted) {
			return failResult("aborted", "Execution aborted before start", [], [], startedAt);
		}

		const effectiveTimeout = resolveTimeout(this.timeoutMs, options.timeoutMs);
		const effectiveMaxOutputChars =
			options.maxOutputChars !== undefined && Number.isFinite(options.maxOutputChars) && options.maxOutputChars > 0
				? Math.min(this.maxOutputChars, Math.floor(options.maxOutputChars))
				: this.maxOutputChars;

		const toolMeta: WorkerToolMeta[] = this.tools.map((t) => ({
			name: t.name,
			jsName: t.jsName,
			description: t.description ?? "",
			...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
			...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
		}));

		const workerData: WorkerInitData = {
			code,
			tools: toolMeta,
			store: options.store ? { ...options.store } : {},
			maxOutputChars: effectiveMaxOutputChars,
			maxOutputItems: this.maxOutputItems,
			maxStoreValueChars: MAX_STORE_VALUE_CHARS,
			maxStoreTotalChars: MAX_STORE_TOTAL_CHARS,
			allowedImageMimes: Array.from(ALLOWED_IMAGE_MIMES),
			...(this.systemOne ? { systemOneEnabled: true } : {}),
		};

		return new Promise<CodemodeResult>((resolve) => {
			let settled = false;
			let worker: Worker | undefined;
			let terminatePromise: Promise<void> | undefined;
			const calls: CodemodeCallRecord[] = [];
			const inFlight = new Map<number, { controller: AbortController; record: CodemodeCallRecord; started: number }>();
			const inFlightS1 = new Map<number, { controller: AbortController; started: number }>();
			let timer: NodeJS.Timeout | undefined;
			let callCount = 0;
			let s1CallCount = 0;
			let s1InputTokens = 0;
			let s1OutputTokens = 0;
			let s1Cost = 0;
			let s1ListCost: number | undefined;
			let s1Allowance: number | undefined;
			let s1BillingSource: string | undefined;
			const buildS1Usage = (): CodemodeSystemOneUsage | undefined =>
				s1CallCount === 0
					? undefined
					: {
							calls: s1CallCount,
							inputTokens: s1InputTokens,
							outputTokens: s1OutputTokens,
							cost: s1Cost,
							...(s1ListCost === undefined ? {} : { listCost: s1ListCost }),
							...(s1Allowance === undefined ? {} : { allowance: s1Allowance }),
							...(s1BillingSource === undefined ? {} : { billingSource: s1BillingSource }),
						};
			let fsmState = initialCodemodeExecState(this.maxToolCalls, MAX_CONCURRENT_TOOL_CALLS, this.maxS1Calls);
			const stepFsm = (ev: Parameters<typeof transitionCodemodeExec>[1]): boolean => {
				const tr = transitionCodemodeExec(fsmState, ev);
				fsmState = tr.state;
				return tr.ok;
			};

			const activePromises = new Set<Promise<void>>();
			const waitingQueue: Array<() => void> = [];
			let runningSlots = 0;
			const s1WaitingQueue: Array<() => void> = [];
			let runningS1Slots = 0;

			const acquireSlot = (signal: AbortSignal): Promise<boolean> => {
				if (signal.aborted || settled) return Promise.resolve(false);
				if (runningSlots < MAX_CONCURRENT_TOOL_CALLS) {
					runningSlots += 1;
					return Promise.resolve(true);
				}
				return new Promise<boolean>((res) => {
					const releaseWaiter = (): void => {
						signal.removeEventListener("abort", onWaitAbort);
						if (signal.aborted || settled) {
							res(false);
							return;
						}
						runningSlots += 1;
						res(true);
					};
					const onWaitAbort = (): void => {
						const idx = waitingQueue.indexOf(releaseWaiter);
						if (idx >= 0) waitingQueue.splice(idx, 1);
						res(false);
					};
					signal.addEventListener("abort", onWaitAbort, { once: true });
					waitingQueue.push(releaseWaiter);
				});
			};

			const releaseSlot = (): void => {
				runningSlots = Math.max(0, runningSlots - 1);
				const next = waitingQueue.shift();
				if (next) next();
			};

			const acquireS1Slot = (signal: AbortSignal): Promise<boolean> => {
				if (signal.aborted || settled) return Promise.resolve(false);
				if (runningS1Slots < MAX_CONCURRENT_TOOL_CALLS) {
					runningS1Slots += 1;
					return Promise.resolve(true);
				}
				return new Promise<boolean>((res) => {
					const releaseWaiter = (): void => {
						signal.removeEventListener("abort", onWaitAbort);
						if (signal.aborted || settled) {
							res(false);
							return;
						}
						runningS1Slots += 1;
						res(true);
					};
					const onWaitAbort = (): void => {
						const idx = s1WaitingQueue.indexOf(releaseWaiter);
						if (idx >= 0) s1WaitingQueue.splice(idx, 1);
						res(false);
					};
					signal.addEventListener("abort", onWaitAbort, { once: true });
					s1WaitingQueue.push(releaseWaiter);
				});
			};

			const releaseS1Slot = (): void => {
				runningS1Slots = Math.max(0, runningS1Slots - 1);
				const next = s1WaitingQueue.shift();
				if (next) next();
			};

			const cancelInFlight = (): number => {
				const count = inFlight.size + inFlightS1.size;
				while (waitingQueue.length > 0) {
					waitingQueue.shift()!();
				}
				while (s1WaitingQueue.length > 0) {
					s1WaitingQueue.shift()!();
				}
				for (const [id, entry] of inFlight.entries()) {
					inFlight.delete(id);
					entry.record.status = "cancelled";
					entry.record.durationMs = Date.now() - entry.started;
					entry.controller.abort();
				}
				for (const [id, entry] of inFlightS1.entries()) {
					inFlightS1.delete(id);
					entry.controller.abort();
				}
				return count;
			};

			const cleanup = (terminateWorker: boolean): Promise<void> => {
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
				options.signal?.removeEventListener("abort", onAbort);
				this.activeWorkers.delete(activeHandle);
				cancelInFlight();
				const drainTools = activePromises.size > 0
					? new Promise<void>((r) => {
						const t = setTimeout(r, 50);
						void Promise.allSettled([...activePromises]).then(() => {
							clearTimeout(t);
							r();
						});
					})
					: Promise.resolve();
				if (terminateWorker && worker) {
					if (!terminatePromise) {
						terminatePromise = worker.terminate().then(() => undefined, () => undefined);
					}
					return Promise.all([terminatePromise, drainTools]).then(() => undefined);
				}
				return drainTools;
			};

			const finish = (result: CodemodeResult, terminateWorker: boolean): Promise<void> => {
				if (settled) return terminatePromise ?? Promise.resolve();
				settled = true;
				const s1Usage = buildS1Usage();
				const finalResult: CodemodeResult = s1Usage !== undefined && result.s1Usage === undefined
					? { ...result, s1Usage }
					: result;
				stepFsm({
					type: "begin_finish",
					ok: finalResult.ok,
					hasStoreWrites: Object.keys(finalResult.storeWrites.set).length > 0 || finalResult.storeWrites.delete.length > 0,
					aborted: options.signal?.aborted === true,
				});
				const done = cleanup(terminateWorker).then(() => {
					stepFsm({ type: "finish_drain", remainingUnsettled: inFlight.size + inFlightS1.size });
				});
				void done.then(() => resolve(finalResult));
				return done;
			};

			const onAbort = (): void => {
				void finish(failResult("aborted", "Execution aborted", [], calls, startedAt), true);
			};

			const activeHandle = {
				abort: () => finish(failResult("aborted", "Sandbox closed", [], calls, startedAt), true),
			};
			this.activeWorkers.add(activeHandle);

			try {
				worker = new Worker(WORKER_SCRIPT, {
					eval: true,
					env: {},
					...(process.versions.bun ? {} : { execArgv: ["--experimental-vm-modules"] }),
					workerData,
					resourceLimits: {
						maxOldGenerationSizeMb: this.memoryLimitMb,
						maxYoungGenerationSizeMb: Math.min(16, Math.max(4, Math.floor(this.memoryLimitMb / 4))),
						stackSizeMb: 4,
					},
				});
			} catch (error) {
				void finish(
					failResult(
						"sandbox",
						`Failed to start codemode worker: ${error instanceof Error ? error.message : String(error)}`,
						[],
						calls,
						startedAt,
					),
					false,
				);
				return;
			}
			stepFsm({ type: "start_worker" });

			if (options.signal) {
				options.signal.addEventListener("abort", onAbort, { once: true });
			}

			if (Number.isFinite(effectiveTimeout)) {
				timer = setTimeout(() => {
					void finish(
						failResult(
							"timeout",
							`Codemode script timed out after ${effectiveTimeout} ms`,
							[],
							calls,
							startedAt,
						),
						true,
					);
				}, effectiveTimeout);
				timer.unref();
			}

			const postResult = (msg: HostToWorkerMessage): void => {
				if (settled || !worker) return;
				try {
					worker.postMessage(msg);
				} catch {
					// Worker already exited.
				}
			};

			worker.on("message", (msg: WorkerToHostMessage) => {
				if (settled || !msg) return;
				if (msg.type === "done") {
					const unsettledCalls = cancelInFlight();
					if (msg.ok) {
						let safeWrites: CodemodeStoreWrites;
						try {
							safeWrites = validateStoreWrites(msg.storeWrites, options.store);
						} catch (error) {
							void finish(
								failResult(
									"sandbox",
									`Invalid codemode store writes: ${error instanceof Error ? error.message : String(error)}`,
									msg.output,
									calls,
									startedAt,
								),
								true,
							);
							return;
						}
						let value: unknown = undefined;
						if (msg.valueJson !== undefined) {
							const boundedJson = clipValueJson(msg.valueJson, effectiveMaxOutputChars);
							try {
								value = JSON.parse(boundedJson);
							} catch {
								value = boundedJson;
							}
						}
						void finish(
							{
								ok: true,
								value,
								output: msg.output,
								calls,
								storeWrites: safeWrites,
								durationMs: Date.now() - startedAt,
								...(unsettledCalls > 0 ? { unsettledCalls } : {}),
							},
							true,
						);
					} else {
						void finish(
							{
								ok: false,
								error: msg.error,
								output: msg.output,
								calls,
								storeWrites: { set: {}, delete: [] },
								durationMs: Date.now() - startedAt,
								...(unsettledCalls > 0 ? { unsettledCalls } : {}),
							},
							true,
						);
					}
					return;
				}

				if (msg.type === "call") {
					callCount += 1;
					const callStarted = Date.now();
					if (callCount > this.maxToolCalls) {
						const errMsg = `Maximum nested tool calls (${this.maxToolCalls}) exceeded`;
						postResult({ type: "call_result", id: msg.id, ok: false, error: errMsg });
						return;
					}
					const record: CodemodeCallRecord = {
						id: msg.id,
						name: msg.name,
						jsName: msg.jsName,
						status: "ok",
						durationMs: 0,
					};
					calls.push(record);

					const tool = this.toolsByName.get(msg.jsName) ?? this.toolsByName.get(msg.name);
					if (!tool) {
						const errMsg = `Unknown tool "${msg.name}"`;
						record.status = "error";
						record.error = errMsg;
						record.durationMs = Date.now() - callStarted;
						postResult({ type: "call_result", id: msg.id, ok: false, error: errMsg });
						return;
					}

					let parsedArgs: Record<string, unknown>;
					try {
						const raw = JSON.parse(msg.argsJson);
						parsedArgs = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
					} catch {
						const errMsg = `Invalid arguments JSON for tool "${msg.name}"`;
						record.status = "error";
						record.error = errMsg;
						record.durationMs = Date.now() - callStarted;
						postResult({ type: "call_result", id: msg.id, ok: false, error: errMsg });
						return;
					}

					const controller = new AbortController();
					inFlight.set(msg.id, { controller, record, started: callStarted });
					stepFsm({ type: "dispatch_call" });

					const execPromise = Promise.resolve()
						.then(async () => {
							const granted = await acquireSlot(controller.signal);
							if (!granted) throw new Error("Tool call cancelled before execution");
							try {
								return await tool.execute(parsedArgs, { signal: controller.signal, callId: `cm_${msg.id}` });
							} finally {
								releaseSlot();
							}
						})
						.then(
							(value) => {
								if (!inFlight.has(msg.id)) return;
								inFlight.delete(msg.id);
								stepFsm({ type: "settle_call" });
								record.status = "ok";
								record.durationMs = Date.now() - callStarted;
								let valueJson = "";
								if (value !== undefined) {
									try {
										valueJson = JSON.stringify(value) ?? "";
									} catch {
										valueJson = JSON.stringify(String(value));
									}
								}
								postResult({ type: "call_result", id: msg.id, ok: true, valueJson });
							},
							(error: unknown) => {
								if (!inFlight.has(msg.id)) return;
								inFlight.delete(msg.id);
								stepFsm({ type: "settle_call" });
								const errMsg = error instanceof Error ? error.message : String(error);
								record.status = "error";
								record.error = errMsg;
								record.durationMs = Date.now() - callStarted;
								postResult({ type: "call_result", id: msg.id, ok: false, error: errMsg });
							},
						);
					activePromises.add(execPromise);
					void execPromise.finally(() => activePromises.delete(execPromise));
				}

				if (msg.type === "s1_evaluate") {
					if (!this.systemOne) {
						postResult({ type: "call_result", id: msg.id, ok: false, error: "System One is not configured" });
						return;
					}
					if (s1CallCount >= this.maxS1Calls) {
						postResult({
							type: "call_result",
							id: msg.id,
							ok: false,
							error: `Maximum System One calls (${this.maxS1Calls}) exceeded`,
						});
						return;
					}
					let parsedArgs: { state?: unknown; questions?: unknown };
					try {
						const raw = JSON.parse(msg.argsJson);
						if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
							throw new Error("expected object");
						}
						parsedArgs = raw as { state?: unknown; questions?: unknown };
					} catch {
						postResult({ type: "call_result", id: msg.id, ok: false, error: "Invalid arguments JSON for s1.evaluate()" });
						return;
					}
					s1CallCount += 1;
					const callStarted = Date.now();
					const controller = new AbortController();
					inFlightS1.set(msg.id, { controller, started: callStarted });
					stepFsm({ type: "dispatch_s1" });
					const s1Bridge = this.systemOne;
					const s1Promise = Promise.resolve()
						.then(async () => {
							const granted = await acquireS1Slot(controller.signal);
							if (!granted) throw new Error("System One call cancelled before execution");
							try {
								return await s1Bridge.evaluate(
									{ state: parsedArgs.state, questions: parsedArgs.questions },
									{ signal: controller.signal, callId: `cm_s1_${msg.id}` },
								);
							} finally {
								releaseS1Slot();
							}
						})
						.then(
							(value) => {
								if (!inFlightS1.has(msg.id)) return;
								inFlightS1.delete(msg.id);
								stepFsm({ type: "settle_s1" });
								if (value && typeof value === "object" && "usage" in value) {
									const u = (value as { usage?: Partial<CodemodeSystemOneUsage> }).usage;
									if (u && typeof u === "object") {
										if (typeof u.inputTokens === "number" && Number.isFinite(u.inputTokens)) s1InputTokens += u.inputTokens;
										if (typeof u.outputTokens === "number" && Number.isFinite(u.outputTokens)) s1OutputTokens += u.outputTokens;
										if (typeof u.cost === "number" && Number.isFinite(u.cost)) s1Cost += u.cost;
										if (typeof u.listCost === "number" && Number.isFinite(u.listCost)) {
											s1ListCost = (s1ListCost ?? 0) + u.listCost;
										}
										if (typeof u.allowance === "number" && Number.isFinite(u.allowance)) {
											s1Allowance = u.allowance;
										}
										if (typeof u.billingSource === "string" && u.billingSource !== "") {
											s1BillingSource = u.billingSource;
										}
									}
								}
								let valueJson = "";
								if (value !== undefined) {
									valueJson = JSON.stringify(value) ?? "";
								}
								postResult({ type: "call_result", id: msg.id, ok: true, valueJson });
							},
							(error: unknown) => {
								if (!inFlightS1.has(msg.id)) return;
								inFlightS1.delete(msg.id);
								stepFsm({ type: "settle_s1" });
								const errMsg = error instanceof Error ? error.message : String(error);
								postResult({ type: "call_result", id: msg.id, ok: false, error: errMsg });
							},
						);
					activePromises.add(s1Promise);
					void s1Promise.finally(() => activePromises.delete(s1Promise));
				}
			});

			worker.on("error", (error: Error) => {
				const isOom = /out of memory|heap limit/iu.test(error.message);
				finish(
					failResult(
						isOom ? "script" : "sandbox",
						isOom ? `Memory limit exceeded (${this.memoryLimitMb} MB)` : error.message,
						[],
						calls,
						startedAt,
					),
					false,
				);
			});

			worker.on("exit", (exitCode) => {
				if (!settled) {
					finish(
						failResult(
							"sandbox",
							exitCode === 0
								? "Codemode worker exited before returning a result"
								: `Codemode worker exited unexpectedly (code ${exitCode})`,
							[],
							calls,
							startedAt,
						),
						false,
					);
				}
			});
		});
	}

	/** Terminate all active worker runs immediately. */
	async close(): Promise<void> {
		this.closed = true;
		await Promise.all([...this.activeWorkers].map((active) => active.abort()));
	}
}

function clampLimit(value: number, min: number, max: number, allowInfinity: boolean): number {
	if (allowInfinity && value === Infinity) return Infinity;
	if (!Number.isFinite(value)) return min;
	return Math.min(max, Math.max(min, Math.floor(value)));
}

function resolveTimeout(defaultTimeout: number, override?: number): number {
	if (override === undefined) return defaultTimeout;
	if (override === Infinity) return defaultTimeout;
	if (!Number.isFinite(override) || override <= 0) return defaultTimeout;
	// Script `@options.timeout_ms` can shorten the deadline, never exceed host cap.
	return Number.isFinite(defaultTimeout) ? Math.min(defaultTimeout, Math.floor(override)) : Math.min(MAX_TIMEOUT_MS, Math.floor(override));
}

function failResult(
	kind: CodemodeErrorKind,
	message: string,
	output: CodemodeOutputItem[],
	calls: CodemodeCallRecord[],
	startedAt: number,
	stack?: string,
): CodemodeResult {
	return {
		ok: false,
		error: { kind, message, ...(stack ? { stack } : {}) },
		output,
		calls,
		storeWrites: { set: {}, delete: [] },
		durationMs: Date.now() - startedAt,
	};
}
