import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { writeTextAtomic } from "../atomic-fs.ts";
import { formatReport, REPORT_MAX } from "../conclave/report.ts";
import { UNICODE_SPACES } from "../paths.ts";
import { redactSensitive } from "../redact.ts";
import { splitText } from "../chat/log.ts";

// Explicit Discriminated-Union State Machine & Runtime Controller for the
// Single-Writer Hierarchical Agent Tree (mirrored 1:1 by specs/AgentTree.tla).
//
// Invariants enforced structurally:
//  1. MaxDepthBounded      : depth <= 1 (root is depth 0; subagents cannot spawn subagents)
//  2. MaxFanOutBounded     : concurrent running children <= budgets.maxFanOut (default 4)
//  3. SingleWriterPerBranch: at most 1 active write lease per branch/physical workspace;
//                            read-only modes (scout, verifier) NEVER hold write leases
//  4. BudgetBounded        : per-turn spawns, steps, and tokens strictly capped
//  5. PrefixModeCoherence  : same-model scouts use "forked" (root's exact prefixKey);
//                            verifiers use "clean" (distinct key, zero parent CoT);
//                            different-model scouts use "isolated" (distinct key)
//  6. NoOrphanSubagents    : root abort / error / idle deterministically cancels all active
//                            children and releases every write lease, timer & sandbox
//  7. EventualTermination  : every spawned child reaches completed | failed | cancelled

export type RootStatus = "idle" | "running" | "aborting" | "error";
export type AgentMode = "scout" | "verifier" | "writer";
export type PrefixMode = "forked" | "clean" | "isolated";
export type AgentStatus = "running" | "completed" | "failed" | "cancelled";

export const DEFAULT_MAX_DEPTH = 1;
export const DEFAULT_MAX_FAN_OUT = 4;
export const DEFAULT_MAX_SPAWNS_PER_TURN = 8;
export const DEFAULT_MAX_STEPS_PER_TURN = 128;
export const DEFAULT_MAX_TOKENS_PER_TURN = 2_000_000;
export const MAX_STORED_TRACES = 64;
export const MAX_EVICTED_TRACE_IDS = 512;

/**
 * Fail-closed allow-list of audited read-only tools permitted for read-only subagent roles
 * (`scout`, `verifier`). Any tool NOT in this set (including unknown, future, or MCP tools)
 * defaults to DENIED for read-only roles and requires an active write lease for writers.
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"find",
	"grep",
	"zoom",
	"date",
	"mnemosia_brief",
	"web_fetch",
	"web_search",
	"layer_status",
	"layer_diff",
	"layer_log",
]);

/** Known tools that mutate workspace files, execute shell/code, or persist state (always non-read-only). */
export const MUTATING_TOOLS: ReadonlySet<string> = new Set([
	"write",
	"edit",
	"bash",
	"codemode",
	"akashic_memory",
	"mnemosia_submit_feedback",
	"plan",
	"layer_checkpoint",
	"layer_branch",
	"layer_switch",
	"layer_rewind",
	"layer_merge",
	"layer_delete",
]);

/** Tool names that attempt to spawn nested subagents (always hard-blocked at depth >= 1). */
export const SPAWN_TOOLS: ReadonlySet<string> = new Set([
	"spawn_agent",
	"spawn_subagent",
	"spawn_scout",
	"spawn_verifier",
	"spawn_worker",
	"subagent",
	"delegate",
	"conclave_start",
]);

/** True iff `toolName` is explicitly classified as read-only (fail-closed for unknown/future/MCP tools). */
export function isReadOnlyTool(
	toolName: string,
	opts?: { extraReadOnlyTools?: ReadonlySet<string>; extraMutatingTools?: ReadonlySet<string> },
): boolean {
	if (SPAWN_TOOLS.has(toolName) || MUTATING_TOOLS.has(toolName) || (opts?.extraMutatingTools?.has(toolName) ?? false)) {
		return false;
	}
	return READ_ONLY_TOOLS.has(toolName) || (opts?.extraReadOnlyTools?.has(toolName) ?? false);
}

const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";
const foldPath = (p: string): string => (CASE_INSENSITIVE ? p.toLowerCase() : p);

function normalizeLeasePath(p: string): string {
	const folded = foldPath(p.trim()).replace(/\\/gu, "/");
	if (folded === "/") return "/";
	if (/^[a-z]:\/$/iu.test(folded)) return folded;
	return folded.replace(/\/+$/u, "");
}

/** True iff `ancestor` equals `target` or contains `target` along a strict path segment boundary. */
export function isSameOrAncestorPath(ancestor: string, target: string): boolean {
	const a = normalizeLeasePath(ancestor);
	const t = normalizeLeasePath(target);
	if (a === "" || t === "") return false;
	if (a === t) return true;
	if (a === "/" || /^[a-z]:\/$/iu.test(a)) return t.startsWith(a);
	return t.startsWith(`${a}/`);
}

/** True iff two branch/path keys are equal or one is an ancestor of the other. */
export function branchesOverlap(a: string, b: string): boolean {
	return isSameOrAncestorPath(a, b) || isSameOrAncestorPath(b, a);
}

function realpathBestEffort(path: string): string {
	try {
		return typeof realpathSync.native === "function" ? realpathSync.native(path) : realpathSync(path);
	} catch {
		return realpathSync(path);
	}
}

function lstatExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

function existsSafe(path: string): boolean {
	try {
		return existsSync(path);
	} catch {
		return false;
	}
}

/**
 * Symlink-proof branch/workspace key canonicalizer for `SingleWriterPerBranch`.
 * Resolves filesystem paths (including symlinks and non-existent leaf paths via nearest existing
 * ancestor + relative suffix) using `fs.realpathSync.native` (falling back to `fs.realpathSync`),
 * while preserving pure logical branch identifiers (e.g., `"main"`, `"feat/x"`) when not path-like.
 */
export function canonicalizeBranchKey(input: string, cwd: string = process.cwd()): string {
	const trimmed = input.replace(UNICODE_SPACES, " ").trim();
	if (trimmed === "") return "";

	const looksRelativePath = trimmed === "." || trimmed === ".." || trimmed.startsWith("./") || trimmed.startsWith("../") || trimmed.startsWith(".\\") || trimmed.startsWith("..\\");
	const looksFsPath = isAbsolute(trimmed) || looksRelativePath || lstatExists(trimmed) || (cwd !== "" && lstatExists(resolve(cwd, trimmed)));
	if (!looksFsPath) return trimmed;

	let abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);

	// Fast path: existing path or resolvable symlink directly via realpathSync.native.
	try {
		return foldPath(realpathBestEffort(abs));
	} catch {
		// Fall through to nearest-existing-ancestor resolution (handles non-existent leaves & dangling symlinks).
	}

	// If the target itself is a dangling symlink, resolve its link target (with real ancestor dir) before walking ancestors.
	try {
		const st = lstatSync(abs);
		if (st.isSymbolicLink()) {
			const target = readlinkSync(abs);
			let baseDir = dirname(abs);
			if (!isAbsolute(target)) {
				try {
					baseDir = realpathBestEffort(baseDir);
				} catch {
					// keep lexical parent on failure
				}
			}
			abs = isAbsolute(target) ? resolve(target) : resolve(baseDir, target);
		}
	} catch {
		// Ignore lstat/readlink errors and walk up to nearest existing ancestor.
	}

	let head = abs;
	const tail: string[] = [];
	while (!existsSafe(head)) {
		const parent = dirname(head);
		if (parent === head) break;
		tail.unshift(parse(head).base);
		head = parent;
	}
	let base = head;
	if (existsSafe(head)) {
		try {
			base = realpathBestEffort(head);
		} catch {
			base = head;
		}
	}
	const joined = tail.length === 0 ? base : join(base, ...tail);
	return foldPath(joined);
}

/**
 * Safely remove a temporary worker sandbox directory from disk without following symlinks
 * and without EVER touching `protectedRoot` (the user's primary project directory) or any
 * ancestor of `protectedRoot` / filesystem root.
 */
export function safeRemoveSandboxSync(sandboxPath: string, protectedRoot?: string): boolean {
	if (!sandboxPath || sandboxPath.trim() === "") return false;
	const resolvedSandbox = canonicalizeBranchKey(sandboxPath);
	if (resolvedSandbox === "" || resolvedSandbox === parse(resolvedSandbox).root) return false;
	if (protectedRoot !== undefined && protectedRoot.trim() !== "") {
		const resolvedProtected = canonicalizeBranchKey(protectedRoot);
		if (resolvedProtected !== "" && isSameOrAncestorPath(resolvedSandbox, resolvedProtected)) {
			// Refuse to remove the primary project directory or any ancestor containing it.
			return false;
		}
	}
	if (!lstatExists(resolvedSandbox)) return true;
	const unlinkSymlinks = (dir: string): void => {
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const child = join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				try { unlinkSync(child); } catch { /* ignore */ }
			} else if (entry.isDirectory()) {
				unlinkSymlinks(child);
			}
		}
	};
	try {
		const st = lstatSync(resolvedSandbox);
		if (st.isSymbolicLink()) {
			unlinkSync(resolvedSandbox);
			return true;
		}
		if (st.isDirectory()) unlinkSymlinks(resolvedSandbox);
		rmSync(resolvedSandbox, { recursive: true, force: true, maxRetries: 3 });
		return !lstatExists(resolvedSandbox);
	} catch {
		return false;
	}
}

export interface AgentTreeBudgets {
	/** Hard-clamped to <= 1 (MaxDepthBounded). */
	maxDepth: number;
	maxFanOut: number;
	maxSpawnsPerTurn: number;
	maxStepsPerTurn: number;
	maxTokensPerTurn: number;
}

export interface AgentNodeState {
	id: string;
	parentId: "root";
	depth: 1;
	mode: AgentMode;
	prefixMode: PrefixMode;
	sameModelAsRoot: boolean;
	prefixKey: string;
	status: AgentStatus;
	/** Non-null ONLY while mode === "writer" && status === "running". */
	branchKey: string | null;
	stepsUsed: number;
	tokensUsed: number;
	summary?: string;
	error?: string;
}

export interface AgentTreeState {
	rootStatus: RootStatus;
	rootPrefixKey: string;
	rootWriteBranch: string | null;
	budgets: AgentTreeBudgets;
	spawnsUsed: number;
	stepsUsed: number;
	tokensUsed: number;
	nodes: Record<string, AgentNodeState>;
	/** branchKey -> holderId ("root" or a running writer child id). */
	writeLeases: Record<string, string>;
}

export type AgentTreeEvent =
	| {
			type: "start_root_turn";
			rootPrefixKey: string;
			rootWriteBranch?: string | null;
	  }
	| {
			type: "acquire_root_write_lease";
			branchKey: string;
	  }
	| {
			type: "release_root_write_lease";
			branchKey: string;
	  }
	| {
			type: "spawn_child";
			id: string;
			parentId: string;
			mode: AgentMode;
			prefixMode: PrefixMode;
			sameModelAsRoot: boolean;
			prefixKey: string;
			branchKey?: string | null;
	  }
	| {
			type: "record_usage";
			id: string;
			steps: number;
			tokens: number;
	  }
	| {
			type: "settle_child";
			id: string;
			status: "completed" | "failed" | "cancelled";
			summary?: string;
			error?: string;
	  }
	| {
			type: "abort_root";
			reason?: string;
	  }
	| {
			type: "root_error";
			error?: string;
	  }
	| {
			type: "end_root_turn";
	  }
	| {
			type: "finish_root_abort";
	  };

export interface AgentTreeTransitionResult {
	ok: boolean;
	state: AgentTreeState;
	reason?: string;
	cancelledIds: string[];
}

export function normalizeBudgets(partial?: Partial<AgentTreeBudgets>): AgentTreeBudgets {
	const num = (v: number | undefined, fallback: number, min: number): number =>
		v !== undefined && Number.isFinite(v) ? Math.max(min, Math.floor(v)) : fallback;
	return {
		maxDepth: Math.min(DEFAULT_MAX_DEPTH, num(partial?.maxDepth, DEFAULT_MAX_DEPTH, 0)),
		maxFanOut: num(partial?.maxFanOut, DEFAULT_MAX_FAN_OUT, 1),
		maxSpawnsPerTurn: num(partial?.maxSpawnsPerTurn, DEFAULT_MAX_SPAWNS_PER_TURN, 1),
		maxStepsPerTurn: num(partial?.maxStepsPerTurn, DEFAULT_MAX_STEPS_PER_TURN, 1),
		maxTokensPerTurn: num(partial?.maxTokensPerTurn, DEFAULT_MAX_TOKENS_PER_TURN, 1),
	};
}

export function initialAgentTreeState(budgets?: Partial<AgentTreeBudgets>): AgentTreeState {
	return {
		rootStatus: "idle",
		rootPrefixKey: "",
		rootWriteBranch: null,
		budgets: normalizeBudgets(budgets),
		spawnsUsed: 0,
		stepsUsed: 0,
		tokensUsed: 0,
		nodes: {},
		writeLeases: {},
	};
}

export function activeChildren(state: AgentTreeState): AgentNodeState[] {
	return Object.values(state.nodes).filter((n) => n.status === "running");
}

function validatePrefixCoherence(
	mode: AgentMode,
	prefixMode: PrefixMode,
	sameModelAsRoot: boolean,
	prefixKey: string,
	rootPrefixKey: string,
): string | undefined {
	if (prefixKey === "") return "prefixKey must be non-empty";
	if (mode === "scout") {
		if (sameModelAsRoot) {
			if (prefixMode !== "forked") return "same-model read-only scout must use forked prefix mode";
			if (prefixKey !== rootPrefixKey) return "forked scout must inherit root's byte-identical prefixKey";
		} else {
			if (prefixMode !== "isolated") return "cross-model scout must use isolated prefix mode";
			if (prefixKey === rootPrefixKey) return "cross-model scout prefixKey must not collide with rootPrefixKey";
		}
		return undefined;
	}
	if (mode === "verifier") {
		if (prefixMode !== "clean") return "verifier must use clean prefix mode (zero parent chain-of-thought)";
		if (prefixKey === rootPrefixKey) return "clean-context verifier prefixKey must not collide with rootPrefixKey";
		return undefined;
	}
	// writer
	if (prefixMode === "forked") {
		if (!sameModelAsRoot) return "forked writer must use the same model as root";
		if (prefixKey !== rootPrefixKey) return "forked writer must inherit root's exact prefixKey";
		return undefined;
	}
	if (prefixMode === "isolated") {
		if (prefixKey === rootPrefixKey) return "isolated writer prefixKey must not collide with rootPrefixKey";
		return undefined;
	}
	return "writer must use isolated or forked prefix mode";
}

function cancelAllActive(
	state: AgentTreeState,
	nextRootStatus: Exclude<RootStatus, "running">,
	errorText: string,
): AgentTreeTransitionResult {
	const cancelledIds: string[] = [];
	const nextNodes: Record<string, AgentNodeState> = {};
	for (const [id, node] of Object.entries(state.nodes)) {
		if (node.status === "running") {
			cancelledIds.push(id);
			nextNodes[id] = {
				...node,
				status: "cancelled",
				branchKey: null,
				error: errorText,
			};
		} else {
			nextNodes[id] = node;
		}
	}
	return {
		ok: true,
		state: {
			...state,
			rootStatus: nextRootStatus,
			rootWriteBranch: null,
			nodes: nextNodes,
			writeLeases: {},
		},
		cancelledIds,
	};
}

/** Pure deterministic transition function matching specs/AgentTree.tla 1:1. */
export function transitionAgentTree(state: AgentTreeState, event: AgentTreeEvent): AgentTreeTransitionResult {
	const reject = (reason: string): AgentTreeTransitionResult => ({ ok: false, state, reason, cancelledIds: [] });
	const ok = (next: Partial<AgentTreeState>, cancelledIds: string[] = []): AgentTreeTransitionResult => ({
		ok: true,
		state: { ...state, ...next },
		cancelledIds,
	});

	switch (event.type) {
		case "start_root_turn": {
			if (state.rootStatus !== "idle") return reject(`cannot start root turn from status '${state.rootStatus}'`);
			if (activeChildren(state).length > 0) return reject("cannot start root turn while subagents are still active");
			if (event.rootPrefixKey === "") return reject("rootPrefixKey must be non-empty");
			const branch = event.rootWriteBranch && event.rootWriteBranch.trim() !== "" ? event.rootWriteBranch.trim() : null;
			return ok({
				rootStatus: "running",
				rootPrefixKey: event.rootPrefixKey,
				rootWriteBranch: branch,
				spawnsUsed: 0,
				stepsUsed: 0,
				tokensUsed: 0,
				nodes: {},
				writeLeases: branch === null ? {} : { [branch]: "root" },
			});
		}

		case "acquire_root_write_lease": {
			if (state.rootStatus !== "running") return reject("root must be running to acquire a write lease");
			const branch = event.branchKey.trim();
			if (branch === "") return reject("branchKey must be non-empty");
			for (const [leased, holder] of Object.entries(state.writeLeases)) {
				if (holder !== "root" && branchesOverlap(leased, branch)) {
					return reject(`SingleWriterPerBranch: branch '${branch}' overlaps active write lease '${leased}' held by '${holder}'`);
				}
			}
			const nextLeases = { ...state.writeLeases };
			if (state.rootWriteBranch !== null && state.rootWriteBranch !== branch && nextLeases[state.rootWriteBranch] === "root") {
				delete nextLeases[state.rootWriteBranch];
			}
			nextLeases[branch] = "root";
			return ok({ rootWriteBranch: branch, writeLeases: nextLeases });
		}

		case "release_root_write_lease": {
			const branch = event.branchKey.trim();
			if (state.writeLeases[branch] !== "root") return { ok: true, state, cancelledIds: [] };
			const nextLeases = { ...state.writeLeases };
			delete nextLeases[branch];
			return ok({ rootWriteBranch: state.rootWriteBranch === branch ? null : state.rootWriteBranch, writeLeases: nextLeases });
		}

		case "spawn_child": {
			if (state.rootStatus !== "running") return reject(`cannot spawn subagent while root is '${state.rootStatus}'`);
			if (event.id.trim() === "" || event.id === "root") return reject("child id must be non-empty and not 'root'");
			if (state.nodes[event.id] !== undefined) return reject(`subagent id '${event.id}' already exists in this turn`);

			// 1. MaxDepthBounded: ONLY "root" (depth 0) may spawn children (depth 1).
			if (event.parentId !== "root" || state.budgets.maxDepth < 1) {
				return reject(`MaxDepthBounded: nested spawn from '${event.parentId}' violates depth <= ${state.budgets.maxDepth}`);
			}

			// 2. MaxFanOutBounded
			if (activeChildren(state).length >= state.budgets.maxFanOut) {
				return reject(`MaxFanOutBounded: active subagents reached cap ${state.budgets.maxFanOut}`);
			}

			// 3. BudgetBounded (spawns)
			if (state.spawnsUsed + 1 > state.budgets.maxSpawnsPerTurn) {
				return reject(`BudgetBounded: per-turn spawn cap (${state.budgets.maxSpawnsPerTurn}) reached`);
			}

			// 4. PrefixModeCoherence
			const prefixErr = validatePrefixCoherence(
				event.mode,
				event.prefixMode,
				event.sameModelAsRoot,
				event.prefixKey,
				state.rootPrefixKey,
			);
			if (prefixErr !== undefined) return reject(`PrefixModeCoherence: ${prefixErr}`);

			// 5. SingleWriterPerBranch
			const requestedBranch = event.branchKey && event.branchKey.trim() !== "" ? event.branchKey.trim() : null;
			const nextLeases = { ...state.writeLeases };
			let grantedBranch: string | null = null;
			if (event.mode === "scout" || event.mode === "verifier") {
				if (requestedBranch !== null) {
					return reject(`SingleWriterPerBranch: read-only mode '${event.mode}' cannot acquire write lease '${requestedBranch}'`);
				}
			} else {
				if (requestedBranch === null) {
					return reject("SingleWriterPerBranch: writer subagent requires an explicit target branch/workspace key");
				}
				for (const [leased, holder] of Object.entries(state.writeLeases)) {
					if (branchesOverlap(leased, requestedBranch)) {
						return reject(`SingleWriterPerBranch: branch '${requestedBranch}' overlaps active write lease '${leased}' held by '${holder}'`);
					}
				}
				nextLeases[requestedBranch] = event.id;
				grantedBranch = requestedBranch;
			}

			const node: AgentNodeState = {
				id: event.id,
				parentId: "root",
				depth: 1,
				mode: event.mode,
				prefixMode: event.prefixMode,
				sameModelAsRoot: event.sameModelAsRoot,
				prefixKey: event.prefixKey,
				status: "running",
				branchKey: grantedBranch,
				stepsUsed: 0,
				tokensUsed: 0,
			};

			return {
				ok: true,
				state: {
					...state,
					spawnsUsed: state.spawnsUsed + 1,
					nodes: { ...state.nodes, [event.id]: node },
					writeLeases: nextLeases,
				},
				cancelledIds: [],
			};
		}

		case "record_usage": {
			const node = state.nodes[event.id];
			if (node === undefined || node.status !== "running") return reject(`subagent '${event.id}' is not running`);
			if (!Number.isFinite(event.steps) || !Number.isFinite(event.tokens) || event.steps < 0 || event.tokens < 0) {
				return reject("BudgetBounded: usage steps and tokens must be finite non-negative numbers");
			}
			const steps = Math.floor(event.steps);
			const tokens = Math.floor(event.tokens);
			const nextTotalSteps = state.stepsUsed + steps;
			const nextTotalTokens = state.tokensUsed + tokens;

			// BudgetBounded: exceeding step or token cap deterministically cancels the child & releases its lease.
			if (nextTotalSteps > state.budgets.maxStepsPerTurn || nextTotalTokens > state.budgets.maxTokensPerTurn) {
				const allowedSteps = Math.max(0, state.budgets.maxStepsPerTurn - state.stepsUsed);
				const allowedTokens = Math.max(0, state.budgets.maxTokensPerTurn - state.tokensUsed);
				const nextLeases = { ...state.writeLeases };
				if (node.branchKey !== null && nextLeases[node.branchKey] === node.id) {
					delete nextLeases[node.branchKey];
				}
				const cappedNode: AgentNodeState = {
					...node,
					status: "cancelled",
					branchKey: null,
					stepsUsed: node.stepsUsed + Math.min(steps, allowedSteps),
					tokensUsed: node.tokensUsed + Math.min(tokens, allowedTokens),
					error: "budget_exceeded",
				};
				return {
					ok: false,
					reason: "BudgetBounded: per-turn step or token budget exceeded",
					state: {
						...state,
						stepsUsed: state.stepsUsed + Math.min(steps, allowedSteps),
						tokensUsed: state.tokensUsed + Math.min(tokens, allowedTokens),
						nodes: { ...state.nodes, [event.id]: cappedNode },
						writeLeases: nextLeases,
					},
					cancelledIds: [event.id],
				};
			}

			return {
				ok: true,
				state: {
					...state,
					stepsUsed: nextTotalSteps,
					tokensUsed: nextTotalTokens,
					nodes: {
						...state.nodes,
						[event.id]: {
							...node,
							stepsUsed: node.stepsUsed + steps,
							tokensUsed: node.tokensUsed + tokens,
						},
					},
				},
				cancelledIds: [],
			};
		}

		case "settle_child": {
			const node = state.nodes[event.id];
			if (node === undefined) return reject(`unknown subagent '${event.id}'`);
			if (node.status !== "running") return { ok: true, state, cancelledIds: [] };
			const nextLeases = { ...state.writeLeases };
			if (node.branchKey !== null && nextLeases[node.branchKey] === node.id) {
				delete nextLeases[node.branchKey];
			}
			return {
				ok: true,
				state: {
					...state,
					nodes: {
						...state.nodes,
						[event.id]: {
							...node,
							status: event.status,
							branchKey: null,
							...(event.summary === undefined ? {} : { summary: event.summary }),
							...(event.error === undefined ? {} : { error: event.error }),
						},
					},
					writeLeases: nextLeases,
				},
				cancelledIds: event.status === "cancelled" ? [event.id] : [],
			};
		}

		case "abort_root": {
			if (state.rootStatus === "idle") return { ok: true, state, cancelledIds: [] };
			return cancelAllActive(state, "aborting", event.reason ?? "root aborted");
		}

		case "root_error": {
			if (state.rootStatus === "idle") return { ok: true, state, cancelledIds: [] };
			return cancelAllActive(state, "error", event.error ?? "root error");
		}

		case "end_root_turn": {
			if (state.rootStatus === "idle") return { ok: true, state, cancelledIds: [] };
			return cancelAllActive(state, "idle", "root turn ended");
		}

		case "finish_root_abort": {
			if (state.rootStatus !== "aborting" && state.rootStatus !== "error") {
				return { ok: true, state, cancelledIds: [] };
			}
			return cancelAllActive(state, "idle", "root abort settled");
		}
	}
}

/** Verifies all 6 safety invariants of specs/AgentTree.tla on a state snapshot. */
export function checkAgentTreeInvariants(state: AgentTreeState): { ok: true } | { ok: false; violation: string } {
	// 1. MaxDepthBounded
	if (state.budgets.maxDepth > 1 || state.budgets.maxDepth < 0) {
		return { ok: false, violation: `MaxDepthBounded: maxDepth=${state.budgets.maxDepth}` };
	}
	const nodes = Object.values(state.nodes);
	for (const node of nodes) {
		if (node.depth > 1 || node.depth > state.budgets.maxDepth || node.parentId !== "root") {
			return { ok: false, violation: `MaxDepthBounded: node '${node.id}' depth=${node.depth} parent=${node.parentId}` };
		}
	}

	// 2. MaxFanOutBounded
	const running = nodes.filter((n) => n.status === "running");
	if (running.length > state.budgets.maxFanOut) {
		return { ok: false, violation: `MaxFanOutBounded: running=${running.length} > ${state.budgets.maxFanOut}` };
	}

	// 3. SingleWriterPerBranch
	const leasedByNode = new Map<string, string>();
	const leasedKeys = Object.keys(state.writeLeases);
	for (let i = 0; i < leasedKeys.length; i += 1) {
		for (let j = i + 1; j < leasedKeys.length; j += 1) {
			if (branchesOverlap(leasedKeys[i]!, leasedKeys[j]!)) {
				return { ok: false, violation: `SingleWriterPerBranch: overlapping leases '${leasedKeys[i]}' and '${leasedKeys[j]}'` };
			}
		}
	}
	for (const [branch, holder] of Object.entries(state.writeLeases)) {
		if (holder === "root") {
			if (state.rootStatus !== "running" || state.rootWriteBranch !== branch) {
				return { ok: false, violation: `SingleWriterPerBranch: stale root lease on '${branch}'` };
			}
			continue;
		}
		const node = state.nodes[holder];
		if (node === undefined || node.status !== "running" || node.mode !== "writer" || node.branchKey !== branch) {
			return { ok: false, violation: `SingleWriterPerBranch: invalid lease '${branch}' -> '${holder}'` };
		}
		leasedByNode.set(holder, branch);
	}
	for (const node of nodes) {
		if (node.mode !== "writer" && node.branchKey !== null) {
			return { ok: false, violation: `SingleWriterPerBranch: read-only '${node.id}' holds branch '${node.branchKey}'` };
		}
		if (node.status !== "running" && node.branchKey !== null) {
			return { ok: false, violation: `SingleWriterPerBranch: non-running '${node.id}' holds branch '${node.branchKey}'` };
		}
		if (node.status === "running" && node.mode === "writer") {
			if (node.branchKey === null || state.writeLeases[node.branchKey] !== node.id || leasedByNode.get(node.id) !== node.branchKey) {
				return { ok: false, violation: `SingleWriterPerBranch: running writer '${node.id}' missing matching write lease` };
			}
		}
	}

	// 4. BudgetBounded
	if (!Number.isFinite(state.spawnsUsed) || state.spawnsUsed > state.budgets.maxSpawnsPerTurn || state.spawnsUsed < 0) {
		return { ok: false, violation: `BudgetBounded: spawnsUsed=${state.spawnsUsed}` };
	}
	if (!Number.isFinite(state.stepsUsed) || state.stepsUsed > state.budgets.maxStepsPerTurn || state.stepsUsed < 0) {
		return { ok: false, violation: `BudgetBounded: stepsUsed=${state.stepsUsed}` };
	}
	if (!Number.isFinite(state.tokensUsed) || state.tokensUsed > state.budgets.maxTokensPerTurn || state.tokensUsed < 0) {
		return { ok: false, violation: `BudgetBounded: tokensUsed=${state.tokensUsed}` };
	}
	const sumSteps = nodes.reduce((acc, n) => acc + n.stepsUsed, 0);
	const sumTokens = nodes.reduce((acc, n) => acc + n.tokensUsed, 0);
	if (sumSteps !== state.stepsUsed || sumTokens !== state.tokensUsed) {
		return { ok: false, violation: `BudgetBounded: aggregate counters mismatch (steps ${sumSteps}/${state.stepsUsed}, tokens ${sumTokens}/${state.tokensUsed})` };
	}

	// 5. PrefixModeCoherence
	for (const node of nodes) {
		const err = validatePrefixCoherence(node.mode, node.prefixMode, node.sameModelAsRoot, node.prefixKey, state.rootPrefixKey);
		if (err !== undefined) {
			return { ok: false, violation: `PrefixModeCoherence (${node.id}): ${err}` };
		}
	}

	// 6. NoOrphanSubagents
	if (state.rootStatus !== "running") {
		if (running.length > 0) {
			return { ok: false, violation: `NoOrphanSubagents: ${running.length} active child(ren) while rootStatus='${state.rootStatus}'` };
		}
		if (Object.keys(state.writeLeases).length > 0) {
			return { ok: false, violation: `NoOrphanSubagents: leaked write leases while rootStatus='${state.rootStatus}'` };
		}
	}

	return { ok: true };
}

/* --- Runtime Capability Firewall & Controller ---------------------------------------------------------------- */

export interface CapabilityVerdict {
	allowed: boolean;
	reason?: string;
}

export interface ChildTraceNode {
	nodeId: number;
	kind: "prompt" | "assistant" | "tool_call" | "tool_result" | "summary" | "error";
	label: string;
	text: string;
	at: number;
}

export interface ChildTraceRecord {
	agentId: string;
	displayName: string;
	mode: AgentMode;
	prefixMode: PrefixMode;
	status: AgentStatus;
	summary: string;
	nodes: ChildTraceNode[];
	createdAt: number;
	endedAt?: number;
}

export interface SpawnHandle {
	id: string;
	signal: AbortSignal;
	node: AgentNodeState;
	/** Register a timer tied to this child so settlement/abort always clears it (0 leaked timers). */
	trackTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void;
	/** Register a temporary sandbox directory owned by this worker; auto-removed on abort/failure/close unless kept or externalOwned. */
	registerSandbox(sandboxPath: string, opts?: { protectedRoot?: string; remove?: () => Promise<void> | void; externalOwned?: boolean }): void;
	/** Mark the registered sandbox as intentionally retained (e.g., ready to merge after clean completion). */
	keepSandbox(): void;
	/** Append a verbatim trace node retrievable via zoom(agentId, nodeId) or zoom(agentId, page). */
	recordTrace(kind: ChildTraceNode["kind"], label: string, text: string): number;
	/** Record step/token usage against turn budgets; auto-aborts child if budget exceeded. */
	recordUsage(steps: number, tokens: number): boolean;
	/** Settle child and store compact bounded summary for root; releases write lease, timers & unkept sandbox. */
	settle(status: "completed" | "failed" | "cancelled", opts?: { summary?: string; error?: string; reportMax?: number }): string;
}

/**
 * Pure fail-closed runtime capability firewall check.
 * Enforces read-only safety strictly via `READ_ONLY_TOOLS` allow-list at tool dispatch time
 * so forked-prefix scouts can inherit the root's byte-identical `tools` JSON array without
 * busting Anthropic's prompt-cache hash, while ANY unknown/future/MCP tool defaults to DENIED.
 */
export function checkAgentToolCapability(
	state: AgentTreeState,
	agentId: string,
	toolName: string,
	opts?: {
		branchKey?: string;
		extraMutatingTools?: ReadonlySet<string>;
		extraReadOnlyTools?: ReadonlySet<string>;
	},
): CapabilityVerdict {
	const isSpawn = SPAWN_TOOLS.has(toolName);
	const readOnly = isReadOnlyTool(toolName, opts);
	const canonicalBranch = opts?.branchKey ? canonicalizeBranchKey(opts.branchKey) : undefined;

	if (agentId === "root") {
		if (!readOnly && canonicalBranch) {
			for (const [leased, holder] of Object.entries(state.writeLeases)) {
				if (holder !== "root" && branchesOverlap(leased, canonicalBranch)) {
					return {
						allowed: false,
						reason: `SingleWriterPerBranch: root cannot run '${toolName}' on '${canonicalBranch}' while writer '${holder}' holds lease on '${leased}'`,
					};
				}
			}
		}
		return { allowed: true };
	}

	const node = state.nodes[agentId];
	if (node === undefined) {
		return { allowed: false, reason: `unknown subagent '${agentId}' (fail closed)` };
	}
	if (node.status !== "running") {
		return { allowed: false, reason: `subagent '${agentId}' is '${node.status}' and may not execute '${toolName}'` };
	}
	// MaxDepthBounded: depth-1 children can NEVER invoke any spawn tool.
	if (isSpawn) {
		return { allowed: false, reason: `MaxDepthBounded: subagent '${agentId}' (depth 1) cannot invoke spawn tool '${toolName}'` };
	}
	// Fail-closed read-only runtime capability firewall for scouts and verifiers:
	// ONLY explicitly allow-listed READ_ONLY_TOOLS may execute; unknown/future/MCP tools are denied.
	if (node.mode === "scout" || node.mode === "verifier") {
		if (!readOnly) {
			return {
				allowed: false,
				reason: `CapabilityFirewall (fail-closed): read-only ${node.mode} '${agentId}' is hard-blocked from non-read-only or unclassified tool '${toolName}'`,
			};
		}
		return { allowed: true };
	}
	// Writer child: any non-read-only tool (including unknown/future/MCP tools) requires the active exclusive lease.
	if (!readOnly) {
		const target = canonicalBranch ?? node.branchKey;
		if (!target || node.branchKey === null || state.writeLeases[node.branchKey] !== agentId || !isSameOrAncestorPath(node.branchKey, target)) {
			return {
				allowed: false,
				reason: `SingleWriterPerBranch: writer '${agentId}' does not hold an active write lease covering '${target ?? "unknown"}'`,
			};
		}
		for (const [leased, holder] of Object.entries(state.writeLeases)) {
			if (holder !== agentId && branchesOverlap(leased, target)) {
				return {
					allowed: false,
					reason: `SingleWriterPerBranch: writer '${agentId}' conflicts with active write lease '${leased}' held by '${holder}'`,
				};
			}
		}
	}
	return { allowed: true };
}

interface TrackedSandbox {
	sandboxPath: string;
	protectedRoot?: string;
	remove?: () => Promise<void> | void;
	kept: boolean;
	externalOwned: boolean;
}

interface PersistedTraceStore {
	version: 1;
	traces: ChildTraceRecord[];
	evictedIds: string[];
}

let traceWriteSeq = 0;

/**
 * Runtime controller wrapping the pure `AgentTree` FSM with:
 * - Deterministic root-to-child AbortController propagation
 * - Zero-leak timer & temporary sandbox cleanup per child
 * - Symlink-proof realpath branch/workspace lease canonicalization
 * - Conversation-ID <-> Agent-ID mapping for `guard.ts` dispatch integration
 * - Bounded LRU child trace store (with optional atomic disk persistence & explicit eviction tracking)
 */
export class AgentTreeController {
	private current: AgentTreeState;
	private spawnSeq = 0;
	private readonly controllers = new Map<string, AbortController>();
	private readonly activeTokens = new Map<string, number>();
	private readonly timers = new Map<string, Set<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>>();
	private readonly sandboxes = new Map<string, TrackedSandbox>();
	private readonly pendingCleanups = new Set<Promise<void>>();
	private readonly convToAgent = new Map<number, string>();
	private readonly durableIds = new Set<string>();
	private interactiveRootActive = false;
	private interactiveRootEndedPending = false;
	private readonly traces = new Map<string, ChildTraceRecord>();
	private readonly evictedIds = new Set<string>();
	private readonly maxTraces: number;
	private readonly traceFile?: string;
	private readonly now: () => number;
	private s1Usage = { calls: 0, inputTokens: 0, outputTokens: 0, cost: 0, listCost: 0, allowance: 0 };

	constructor(opts?: {
		budgets?: Partial<AgentTreeBudgets>;
		now?: () => number;
		maxTraces?: number;
		traceFile?: string;
	}) {
		this.current = initialAgentTreeState(opts?.budgets);
		this.now = opts?.now ?? Date.now;
		this.maxTraces = Math.max(1, Math.floor(opts?.maxTraces ?? MAX_STORED_TRACES));
		this.traceFile = opts?.traceFile;
		if (this.traceFile) this.loadPersistedTraces();
	}

	state(): AgentTreeState {
		return this.current;
	}

	traceCap(): number {
		return this.maxTraces;
	}

	systemOneUsage(): { calls: number; inputTokens: number; outputTokens: number; cost: number; listCost: number; allowance: number } {
		return { ...this.s1Usage };
	}

	/**
	 * Charge auxiliary (e.g. System One) step/token usage against a conversation or root turn,
	 * accumulating System One counters without mutating root AgentTreeState transitions.
	 */
	recordUsage(
		conversationId: number | "root",
		steps: number,
		tokens: number,
		s1Meta?: { inputTokens?: number; outputTokens?: number; cost?: number; listCost?: number; allowance?: number },
	): boolean {
		if (s1Meta !== undefined) {
			const num = (v: number | undefined): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
			this.s1Usage.calls += 1;
			this.s1Usage.inputTokens += Math.floor(num(s1Meta.inputTokens));
			this.s1Usage.outputTokens += Math.floor(num(s1Meta.outputTokens));
			this.s1Usage.cost += num(s1Meta.cost);
			this.s1Usage.listCost += num(s1Meta.listCost);
			this.s1Usage.allowance += num(s1Meta.allowance);
		}
		if (typeof conversationId !== "number") return true;
		const childId = this.convToAgent.get(conversationId);
		if (childId === undefined) return true;
		const node = this.current.nodes[childId];
		if (node === undefined || node.status !== "running") return true;
		const u = transitionAgentTree(this.current, { type: "record_usage", id: childId, steps, tokens });
		this.current = u.state;
		if (!u.ok && u.cancelledIds.includes(childId)) {
			this.abortAndCleanup(childId, u.reason ?? "budget_exceeded");
			const trace = this.traces.get(childId);
			if (trace) {
				trace.status = "cancelled";
				trace.endedAt = this.now();
			}
			this.persistTraces();
			return false;
		}
		return u.ok;
	}

	startRootTurn(rootPrefixKey: string, rootWriteBranch?: string | null): AgentTreeTransitionResult {
		const canonicalBranch = rootWriteBranch ? canonicalizeBranchKey(rootWriteBranch) : rootWriteBranch;
		const res = transitionAgentTree(this.current, { type: "start_root_turn", rootPrefixKey, rootWriteBranch: canonicalBranch });
		this.current = res.state;
		if (res.ok) {
			this.interactiveRootEndedPending = false;
			this.s1Usage = { calls: 0, inputTokens: 0, outputTokens: 0, cost: 0, listCost: 0, allowance: 0 };
		}
		return res;
	}

	startInteractiveRootTurn(rootPrefixKey: string, rootWriteBranch?: string | null): AgentTreeTransitionResult {
		this.interactiveRootActive = true;
		this.interactiveRootEndedPending = false;
		if (this.current.rootStatus === "idle") {
			return this.startRootTurn(rootPrefixKey, rootWriteBranch);
		}
		return { ok: true, state: this.current, cancelledIds: [] };
	}

	hasPendingInteractiveRootEnd(): boolean {
		return this.interactiveRootEndedPending;
	}

	isInteractiveRootActive(): boolean {
		return this.interactiveRootActive;
	}

	acquireRootWriteLease(branchKey: string): AgentTreeTransitionResult {
		const canonical = canonicalizeBranchKey(branchKey);
		const res = transitionAgentTree(this.current, { type: "acquire_root_write_lease", branchKey: canonical });
		this.current = res.state;
		return res;
	}

	releaseRootWriteLease(branchKey: string): AgentTreeTransitionResult {
		const canonical = canonicalizeBranchKey(branchKey);
		const res = transitionAgentTree(this.current, { type: "release_root_write_lease", branchKey: canonical });
		this.current = res.state;
		return res;
	}

	/** Bind a durable child conversation ID to an AgentTree child ID so `guard.ts` enforces its firewall & lease. */
	bindConversation(conversationId: number, agentId: string): void {
		this.convToAgent.set(conversationId, agentId);
	}

	unbindConversation(conversationId: number): void {
		this.convToAgent.delete(conversationId);
	}

	agentIdForConversation(conversationId: number): string | undefined {
		return this.convToAgent.get(conversationId);
	}

	spawn(input: {
		id: string;
		displayName?: string;
		parentId?: string;
		mode: AgentMode;
		prefixMode: PrefixMode;
		sameModelAsRoot: boolean;
		prefixKey: string;
		branchKey?: string | null;
		conversationId?: number;
		durable?: boolean;
	}): { ok: true; handle: SpawnHandle } | { ok: false; reason: string } {
		const canonicalBranch = input.branchKey ? canonicalizeBranchKey(input.branchKey) : input.branchKey;
		const res = transitionAgentTree(this.current, {
			type: "spawn_child",
			id: input.id,
			parentId: input.parentId ?? "root",
			mode: input.mode,
			prefixMode: input.prefixMode,
			sameModelAsRoot: input.sameModelAsRoot,
			prefixKey: input.prefixKey,
			branchKey: canonicalBranch,
		});
		if (!res.ok) return { ok: false, reason: res.reason ?? "spawn rejected" };
		this.current = res.state;
		if (input.durable === true) this.durableIds.add(input.id);

		const ac = new AbortController();
		const token = ++this.spawnSeq;
		this.controllers.set(input.id, ac);
		this.activeTokens.set(input.id, token);
		this.timers.set(input.id, new Set());
		if (input.conversationId !== undefined) this.convToAgent.set(input.conversationId, input.id);

		const isStale = (): boolean => this.controllers.get(input.id) !== ac || this.activeTokens.get(input.id) !== token;

		const displayName = redactSensitive(input.displayName ?? input.id);
		this.upsertTrace({
			agentId: input.id,
			displayName,
			mode: input.mode,
			prefixMode: input.prefixMode,
			status: "running",
			summary: "",
			nodes: [],
			createdAt: this.now(),
		});
		this.persistTraces();

		const node = this.current.nodes[input.id]!;
		const handle: SpawnHandle = {
			id: input.id,
			signal: ac.signal,
			node,
			trackTimer: (timer) => {
				if (isStale()) {
					clearTimeout(timer as ReturnType<typeof setTimeout>);
					clearInterval(timer as ReturnType<typeof setInterval>);
					return;
				}
				const set = this.timers.get(input.id);
				if (set === undefined) {
					clearTimeout(timer as ReturnType<typeof setTimeout>);
					clearInterval(timer as ReturnType<typeof setInterval>);
					return;
				}
				set.add(timer);
			},
			registerSandbox: (sandboxPath, opts) => {
				if (ac.signal.aborted || isStale()) {
					// Already aborted/settled before registration completed — remove only if owned by AgentTree!
					if (opts?.externalOwned !== true) {
						this.runSandboxRemoval({ sandboxPath, protectedRoot: opts?.protectedRoot, remove: opts?.remove, kept: false, externalOwned: false });
					}
					return;
				}
				this.sandboxes.set(input.id, {
					sandboxPath,
					protectedRoot: opts?.protectedRoot,
					remove: opts?.remove,
					kept: false,
					externalOwned: opts?.externalOwned === true,
				});
			},
			keepSandbox: () => {
				if (isStale()) return;
				const sb = this.sandboxes.get(input.id);
				if (sb !== undefined) sb.kept = true;
			},
			recordTrace: (kind, label, text) => {
				if (isStale()) return -1;
				const trace = this.traces.get(input.id);
				if (trace === undefined) return -1;
				const nodeId = trace.nodes.length;
				trace.nodes.push({ nodeId, kind, label: redactSensitive(label), text: redactSensitive(text), at: this.now() });
				this.persistTraces();
				return nodeId;
			},
			recordUsage: (steps, tokens) => {
				if (isStale()) return false;
				const u = transitionAgentTree(this.current, { type: "record_usage", id: input.id, steps, tokens });
				this.current = u.state;
				if (!u.ok) {
					if (!u.cancelledIds.includes(input.id)) return false;
					this.abortAndCleanup(input.id, u.reason ?? "budget_exceeded");
					const trace = this.traces.get(input.id);
					if (trace) {
						trace.status = "cancelled";
						trace.endedAt = this.now();
					}
					this.persistTraces();
					return false;
				}
				return true;
			},
			settle: (status, opts) => {
				if (isStale()) return "";
				const rawSummary = opts?.summary ?? "";
				const bounded = rawSummary === ""
					? ""
					: redactSensitive(formatReport(displayName, rawSummary, opts?.reportMax ?? REPORT_MAX));
				const cleanError = opts?.error === undefined ? undefined : redactSensitive(opts.error);
				const s = transitionAgentTree(this.current, {
					type: "settle_child",
					id: input.id,
					status,
					summary: bounded,
					...(cleanError === undefined ? {} : { error: cleanError }),
				});
				this.current = s.state;
				const removeSandbox = status !== "completed";
				this.cleanupChild(input.id, status === "cancelled" ? (cleanError ?? "cancelled") : undefined, removeSandbox);
				const trace = this.traces.get(input.id);
				if (trace) {
					trace.status = status;
					trace.summary = bounded;
					trace.endedAt = this.now();
				}
				this.persistTraces();
				return bounded;
			},
		};
		return { ok: true, handle };
	}

	/** Runtime tool-dispatch capability firewall (called by `guard.ts` before executing any tool). */
	checkToolDispatch(
		agentId: string,
		toolName: string,
		opts?: {
			branchKey?: string;
			extraMutatingTools?: ReadonlySet<string>;
			extraReadOnlyTools?: ReadonlySet<string>;
		},
	): CapabilityVerdict {
		const canonicalBranch = opts?.branchKey ? canonicalizeBranchKey(opts.branchKey) : undefined;
		return checkAgentToolCapability(this.current, agentId, toolName, {
			...opts,
			...(canonicalBranch === undefined ? {} : { branchKey: canonicalBranch }),
		});
	}

	private cancelChildren(ids: readonly string[], reason: string, dropDurable = false, removeSandbox = true): void {
		for (const id of ids) {
			if (dropDurable) this.durableIds.delete(id);
			this.abortAndCleanup(id, reason, removeSandbox);
			const trace = this.traces.get(id);
			if (trace) {
				trace.status = "cancelled";
				trace.endedAt = this.now();
			}
		}
		if (ids.length > 0) this.persistTraces();
	}

	/** Deterministically abort root & all active children, releasing all write leases, timers, and unkept sandboxes. */
	abortRoot(reason = "root aborted"): string[] {
		this.interactiveRootActive = false;
		this.interactiveRootEndedPending = false;
		const res = transitionAgentTree(this.current, { type: "abort_root", reason });
		this.current = res.state;
		this.cancelChildren(res.cancelledIds, reason);
		for (const [id, sb] of [...this.sandboxes.entries()]) {
			if (!sb.kept && !sb.externalOwned) {
				this.sandboxes.delete(id);
				this.runSandboxRemoval(sb);
			}
		}
		this.current = transitionAgentTree(this.current, { type: "finish_root_abort" }).state;
		return res.cancelledIds;
	}

	/** End root turn cleanly, deterministically cancelling any lingering child & releasing all leases & sandboxes. */
	endRootTurn(): string[] {
		this.interactiveRootActive = false;
		this.interactiveRootEndedPending = false;
		const res = transitionAgentTree(this.current, { type: "end_root_turn" });
		this.current = res.state;
		this.cancelChildren(res.cancelledIds, "root turn ended", true);
		return res.cancelledIds;
	}

	/** End an interactive root turn without killing active background durable Conclave seats. */
	endInteractiveRootTurn(): string[] {
		this.interactiveRootActive = false;
		const cancelled: string[] = [];
		const hasLiveDurable = Object.values(this.current.nodes).some((n) => n.status === "running" && this.durableIds.has(n.id));
		if (!hasLiveDurable) {
			this.interactiveRootEndedPending = false;
			return this.endRootTurn();
		}
		this.interactiveRootEndedPending = true;
		for (const [id, node] of Object.entries(this.current.nodes)) {
			if (node.status === "running" && !this.durableIds.has(id)) {
				this.current = transitionAgentTree(this.current, {
					type: "settle_child",
					id,
					status: "cancelled",
					summary: "",
					error: "interactive root turn ended",
				}).state;
				cancelled.push(id);
			}
		}
		this.cancelChildren(cancelled, "interactive root turn ended");
		return cancelled;
	}

	/** Abort interactive root and non-durable subagents without killing active background durable Conclave seats. */
	abortInteractiveRoot(reason = "root aborted"): string[] {
		this.interactiveRootActive = false;
		const hasLiveDurable = Object.values(this.current.nodes).some((n) => n.status === "running" && this.durableIds.has(n.id));
		if (!hasLiveDurable) {
			this.interactiveRootEndedPending = false;
			return this.abortRoot(reason);
		}
		this.interactiveRootEndedPending = true;
		const cancelled: string[] = [];
		for (const [id, node] of Object.entries(this.current.nodes)) {
			if (node.status === "running" && !this.durableIds.has(id)) {
				this.current = transitionAgentTree(this.current, {
					type: "settle_child",
					id,
					status: "cancelled",
					summary: "",
					error: reason,
				}).state;
				cancelled.push(id);
			}
		}
		this.cancelChildren(cancelled, reason);
		return cancelled;
	}

	/** Wait for any async sandbox removal callbacks scheduled during abort/settlement (never rejects). */
	async drainCleanups(): Promise<void> {
		if (this.pendingCleanups.size === 0) return;
		await Promise.allSettled([...this.pendingCleanups]);
	}

	activeTimerCount(): number {
		let total = 0;
		for (const set of this.timers.values()) total += set.size;
		return total;
	}

	activeAbortControllerCount(): number {
		return this.controllers.size;
	}

	activeSandboxCount(): number {
		return this.sandboxes.size;
	}

	/** Lookup a child trace record by exact agentId or case-insensitive displayName (LRU-refreshed). */
	getTrace(query: string): ChildTraceRecord | undefined {
		const direct = this.traces.get(query);
		if (direct !== undefined) {
			// Refresh LRU position so recently inspected traces survive eviction.
			this.traces.delete(query);
			this.traces.set(query, direct);
			return direct;
		}
		const needle = query.trim().toLowerCase();
		let found: ChildTraceRecord | undefined;
		for (const rec of this.traces.values()) {
			if (rec.agentId.toLowerCase() === needle || rec.displayName.toLowerCase() === needle) {
				found = rec;
			}
		}
		if (found !== undefined) {
			this.traces.delete(found.agentId);
			this.traces.set(found.agentId, found);
		}
		return found;
	}

	/** True when `query` was previously stored in this trace store (or persisted history) and evicted past `maxTraces`. */
	isTraceEvicted(query: string): boolean {
		const trimmed = query.trim();
		if (trimmed === "") return false;
		return this.evictedIds.has(trimmed) || this.evictedIds.has(trimmed.toLowerCase());
	}

	listTraceIds(): string[] {
		return [...this.traces.keys()];
	}

	/** Explicitly flush the bounded LRU trace store to `traceFile` (atomic write + rename). */
	flushTraces(): void {
		this.persistTraces();
	}

	/**
	 * Render a child's verbatim trace for `zoom(agentId, nodeId)` or `zoom(agentId, page)`.
	 * Returns undefined if no live dynamic subagent matches `query` (letting `zoom` check eviction or Conclave seats).
	 */
	zoomTrace(query: string, opts?: { nodeId?: number; page?: number }): string | undefined {
		const rec = this.getTrace(query);
		if (rec === undefined) return undefined;
		const safeDisplay = redactSensitive(rec.displayName);
		if (opts?.nodeId !== undefined) {
			const node = rec.nodes[opts.nodeId];
			if (node === undefined) {
				const max = rec.nodes.length - 1;
				throw new Error(
					rec.nodes.length === 0
						? `${safeDisplay} (${rec.agentId}) has no recorded trace nodes yet`
						: `node ${opts.nodeId} does not exist for ${safeDisplay} (${rec.agentId}); valid nodeIds: 0..${max}`,
				);
			}
			return `[${safeDisplay} (${rec.agentId}), node ${node.nodeId} of ${rec.nodes.length}, ${node.kind}]\n${redactSensitive(node.label)}: ${redactSensitive(node.text)}`;
		}
		if (rec.nodes.length === 0) {
			return rec.summary !== ""
				? `[${safeDisplay} (${rec.agentId}), status=${rec.status}]\n${redactSensitive(rec.summary)}`
				: `${safeDisplay} (${rec.agentId}) has no trace messages yet`;
		}
		const body = rec.nodes.map((n) => `#${n.nodeId} ${n.kind} (${redactSensitive(n.label)}): ${redactSensitive(n.text)}`).join("\n");
		const pages = splitText(redactSensitive(body));
		const at = opts?.page ?? 1;
		if (at > pages.length) {
			throw new Error(`page ${at} does not exist: the trace of ${safeDisplay} (${rec.agentId}) has ${pages.length} page${pages.length === 1 ? "" : "s"}`);
		}
		return `[${safeDisplay} (${rec.agentId}), mode=${rec.mode}, prefix=${rec.prefixMode}, page ${at} of ${pages.length}]\n${pages[at - 1]}`;
	}

	private upsertTrace(rec: ChildTraceRecord): void {
		this.evictedIds.delete(rec.agentId);
		this.evictedIds.delete(rec.agentId.toLowerCase());
		if (this.traces.has(rec.agentId)) {
			this.traces.delete(rec.agentId);
		} else {
			while (this.traces.size >= this.maxTraces) {
				const oldestKey = this.traces.keys().next().value;
				if (oldestKey === undefined) break;
				const oldestRec = this.traces.get(oldestKey);
				this.traces.delete(oldestKey);
				this.recordEvictedId(oldestKey);
				if (oldestRec && oldestRec.displayName.toLowerCase() !== oldestKey.toLowerCase()) {
					this.recordEvictedId(oldestRec.displayName);
				}
			}
		}
		this.traces.set(rec.agentId, rec);
	}

	private recordEvictedId(id: string): void {
		const norm = id.trim().toLowerCase();
		if (norm === "") return;
		this.evictedIds.delete(norm);
		this.evictedIds.add(norm);
		while (this.evictedIds.size > MAX_EVICTED_TRACE_IDS) {
			const first = this.evictedIds.values().next().value;
			if (first === undefined) break;
			this.evictedIds.delete(first);
		}
	}

	private loadPersistedTraces(): void {
		if (!this.traceFile || !existsSafe(this.traceFile)) return;
		try {
			const raw = JSON.parse(readFileSync(this.traceFile, "utf8")) as Partial<PersistedTraceStore>;
			if (raw.version !== 1) return;
			if (Array.isArray(raw.evictedIds)) {
				for (const id of raw.evictedIds.slice(-MAX_EVICTED_TRACE_IDS)) {
					if (typeof id === "string") this.recordEvictedId(id);
				}
			}
			if (Array.isArray(raw.traces)) {
				const kept = raw.traces.slice(-this.maxTraces);
				for (const rec of kept) {
					if (rec && typeof rec.agentId === "string" && Array.isArray(rec.nodes)) {
						this.traces.set(rec.agentId, rec);
					}
				}
			}
		} catch {
			// Corrupt or unreadable trace file starts clean rather than failing runtime startup.
		}
	}

	private persistTraces(): void {
		if (!this.traceFile) return;
		try {
			const payload: PersistedTraceStore = {
				version: 1,
				traces: [...this.traces.values()].slice(-this.maxTraces),
				evictedIds: [...this.evictedIds].slice(-MAX_EVICTED_TRACE_IDS),
			};
			writeTextAtomic(this.traceFile, JSON.stringify(payload), 0o600);
		} catch {
			// Best-effort persistence: never crash an agent turn on trace-store I/O errors.
		}
	}

	private runSandboxRemoval(sb: TrackedSandbox): void {
		// Synchronous safe removal guarantees `existsSync(sandboxPath) === false` immediately on abort/close.
		safeRemoveSandboxSync(sb.sandboxPath, sb.protectedRoot);
		if (sb.remove) {
			const p = Promise.resolve()
				.then(() => sb.remove!())
				.catch(() => undefined);
			this.pendingCleanups.add(p);
			void p.finally(() => { this.pendingCleanups.delete(p); });
		}
	}

	private abortAndCleanup(id: string, reason: string, removeSandbox = true): void {
		const ac = this.controllers.get(id);
		if (ac !== undefined && !ac.signal.aborted) {
			ac.abort(new Error(reason));
		}
		this.cleanupChild(id, undefined, removeSandbox);
	}

	private cleanupChild(id: string, abortReason?: string, forceRemoveSandbox = false): void {
		if (abortReason !== undefined) {
			const ac = this.controllers.get(id);
			if (ac !== undefined && !ac.signal.aborted) ac.abort(new Error(abortReason));
		}
		this.controllers.delete(id);
		this.activeTokens.delete(id);
		this.durableIds.delete(id);
		const set = this.timers.get(id);
		if (set !== undefined) {
			for (const t of set) {
				clearTimeout(t as ReturnType<typeof setTimeout>);
				clearInterval(t as ReturnType<typeof setInterval>);
			}
			set.clear();
			this.timers.delete(id);
		}
		const sb = this.sandboxes.get(id);
		if (sb !== undefined) {
			this.sandboxes.delete(id);
			if (!sb.externalOwned && (forceRemoveSandbox || !sb.kept)) {
				this.runSandboxRemoval(sb);
			}
		}
		for (const [convId, mapped] of this.convToAgent) {
			if (mapped === id) this.convToAgent.delete(convId);
		}
	}
}
