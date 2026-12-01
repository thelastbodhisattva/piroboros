// Consolidated Mnemosia retrieval orchestrator, session circuit breaker, trace persistence, and feedback logging (MIT; see NOTICE).
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { AkashicMemoryReader } from "./open.ts";
import { runProgressiveRetrieval, type ProgressiveConfig, type ProgressiveRetrievalResult } from "./progressive.ts";
import { filterAndExtractClaims, rankClaims, resolveConflicts, selectAndAssemble, type ArtifactEnvelope, type Briefing, type Claim, type ConflictResolution, type RankedCandidate, type RetrievalGap, type SelectionResult } from "./select.ts";
import { analyzeTask, authorizeScope, deriveKnowledgeRequirements, profileFor, resolveAgent, SCHEMA_VERSION, type BriefingRequest, type ConclaveAgent, type KnowledgeRequirement, type ScopeAuthorization, type SearchTokenizer, type TaskAnalysis } from "./task.ts";
import { redactSensitive } from "../../redact.ts";

export type RetrievalState =
	| "RECEIVE_REQUEST"
	| "ANALYZE_TASK"
	| "AUTHORIZE_SCOPE"
	| "PLAN_RETRIEVAL"
	| "EXECUTE_SOURCE_QUERIES"
	| "SELECT_CONTEXT_SET"
	| "DELIVER"
	| "COLLECT_FEEDBACK";

export type EarlyExit = "NO_MEMORY_REQUIRED" | "CLARIFICATION_REQUIRED" | "INSUFFICIENT_AUTHORIZATION" | "PARTIAL_BRIEFING" | "RETRIEVAL_UNAVAILABLE" | "DELIVERED";
export type RunOutcome = EarlyExit;
export const CIRCUIT_FAILURE_THRESHOLD = 2;
export const FEEDBACK_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_ESCALATION_CONFIG: ProgressiveConfig = { maxRounds: 2, budgetPerRoundRatio: 0.5 };

export interface SessionState {
	failures: Map<string, number>;
	openedAt: Map<string, number>;
	startedAt: number;
	runs: number;
}

export function newSession(now = Date.now()): SessionState {
	return { failures: new Map(), openedAt: new Map(), startedAt: now, runs: 0 };
}

export interface OrchestrationResult {
	runId: string;
	outcome: RunOutcome;
	finalState: RetrievalState;
	delivered: boolean;
	briefing: Briefing | null;
	markdown: string | null;
	analysis: TaskAnalysis;
	authorization: ScopeAuthorization | null;
	gaps: RetrievalGap[];
	claims: Claim[];
	candidates: RankedCandidate[];
	graph: null;
	conflicts: ConflictResolution | null;
	selection: SelectionResult | null;
	requirements: KnowledgeRequirement[];
	progressive?: ProgressiveRetrievalResult | null;
	stats: { envelopes: number; accepted: number; quarantined: number; rejected: number; selected: number; conflicts: number; elapsedMs: number };
	tracePath: string;
	reasons: string[];
}

export interface OrchestratorDeps {
	api: AkashicMemoryReader;
	scan: (value: unknown) => string;
	tokenize: SearchTokenizer;
	redact: (value: string) => string;
	now?: () => number;
	wallNow?: () => number;
	traceRoot?: string;
	session?: SessionState;
	persistTrace?: boolean;
	conflictDetection?: "on" | "off";
	progressive?: ProgressiveConfig;
}

const MODE_DEADLINE_MS: Record<TaskAnalysis["mode"]["value"], number> = { fast: 1_500, standard: 8_000, deep: 40_000, high_assurance: 40_000 };
export const runDeadlineFor = (mode: TaskAnalysis["mode"]["value"], startedAt: number): number => startedAt + MODE_DEADLINE_MS[mode];

let traceBuffer: Array<{ path: string; line: string }> = [];
export function flushTraces(): void {
	if (traceBuffer.length === 0) return;
	const byFile = new Map<string, string[]>();
	for (const item of traceBuffer) {
		const list = byFile.get(item.path) ?? [];
		list.push(item.line);
		byFile.set(item.path, list);
	}
	traceBuffer = [];
	for (const [path, lines] of byFile) {
		try {
			mkdirSync(dirname(path), { recursive: true });
			appendFileSync(path, lines.join(""), "utf8");
		} catch {
			// Trace persistence is best-effort audit data.
		}
	}
}

export function newRunId(): string {
	return `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function safeTracePath(runId: string, root: string): string {
	const safe = runId.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 120) || "run";
	return join(root, `${safe}.jsonl`);
}

function queryEnvelopes(
	api: AkashicMemoryReader,
	terms: readonly string[],
	auth: ScopeAuthorization,
	deadlineAt: number,
	wallNow: () => number,
	session: SessionState,
	gaps: RetrievalGap[],
): ArtifactEnvelope[] {
	const sourceId = "akashic_memories";
	if ((session.failures.get(sourceId) ?? 0) >= CIRCUIT_FAILURE_THRESHOLD) {
		gaps.push({ sourceId, reason: "circuit_open", code: "circuit_open", detail: "source tripped session circuit breaker" });
		return [];
	}
	if (wallNow() > deadlineAt) {
		gaps.push({ sourceId, reason: "deadline", code: "timeout", detail: "retrieval deadline reached" });
		return [];
	}

	const rows = new Map<string, ArtifactEnvelope>();
	const rungs = terms.length === 0 ? [[]] : terms.length >= 3 ? [terms.slice(0, 3), terms.slice(0, 2), [terms[0]!]] : [terms.slice(0, 2), [terms[0]!]];
	try {
		for (const grant of auth.granted) {
			if (wallNow() > deadlineAt) {
				gaps.push({ sourceId, reason: "deadline", code: "timeout", detail: "deadline reached mid-query" });
				break;
			}
			for (const rung of rungs) {
				const q = rung.join(" ").trim();
				const page = api.getMemories({
					...(q ? { query: q } : {}),
					scope: grant.scope.level,
					...(grant.scope.project === null ? {} : { project: grant.scope.project }),
					limit: 30,
				});
				for (const m of page.memories) {
					if (rows.has(m.id)) continue;
					const actualHash = createHash("sha256").update(m.content, "utf8").digest("hex");
					const integrityStatus = m.contentHash === undefined ? "unverified" : m.contentHash === actualHash ? "verified" : "failed";
					if (integrityStatus === "failed") continue;
					rows.set(m.id, {
						envelopeId: `env:${m.id}`,
						sourceId,
						recordId: m.id,
						kind: m.kind,
						content: m.content,
						contentHash: actualHash,
						integrityStatus,
						scope: { level: m.scope, project: m.project },
						importance: m.importance,
						state: m.state,
						version: m.version,
						tags: m.tags,
						expiresAt: m.expiresAt,
						supersedes: m.supersedes,
						createdAt: m.createdAt,
						updatedAt: m.updatedAt,
						rank: m.rank,
					});
				}
				if (page.memories.length > 0 || !q) break;
			}
		}
	} catch (error) {
		const count = (session.failures.get(sourceId) ?? 0) + 1;
		session.failures.set(sourceId, count);
		if (count >= CIRCUIT_FAILURE_THRESHOLD) session.openedAt.set(sourceId, wallNow());
		gaps.push({ sourceId, reason: "error", code: "internal", detail: error instanceof Error ? error.message : String(error) });
	}
	return [...rows.values()];
}

function runSinglePass(request: BriefingRequest, deps: OrchestratorDeps, extraTerms: readonly string[] = [], runIdOverride?: string): OrchestrationResult {
	const startedWall = (deps.wallNow ?? Date.now)();
	const clock = deps.now ?? Date.now;
	const now = clock();
	const runId = runIdOverride ?? request.runId;
	const tracePath = safeTracePath(runId, deps.traceRoot ?? ".");
	const session = deps.session ?? newSession(now);
	session.runs += 1;

	const analysis = analyzeTask({ ...request, runId, now }, { tokenize: deps.tokenize });
	const emitTrace = (state: RetrievalState, payload: Record<string, unknown>) => {
		if (deps.persistTrace === false || !deps.traceRoot) return;
		traceBuffer.push({ path: tracePath, line: `${JSON.stringify({ schemaVersion: SCHEMA_VERSION.traceEvent, runId, state, at: now, payload })}\n` });
	};
	emitTrace("ANALYZE_TASK", { outcome: analysis.outcome, taskType: analysis.taskType.value, mode: analysis.mode.value });

	if (analysis.outcome === "CLARIFICATION_REQUIRED") {
		return {
			runId, outcome: "CLARIFICATION_REQUIRED", finalState: "ANALYZE_TASK", delivered: false, briefing: null, markdown: null,
			analysis, authorization: null, gaps: [], claims: [], candidates: [], graph: null, conflicts: null, selection: null, requirements: [],
			stats: { envelopes: 0, accepted: 0, quarantined: 0, rejected: 0, selected: 0, conflicts: 0, elapsedMs: Math.max(0, (deps.wallNow ?? Date.now)() - startedWall) },
			tracePath, reasons: analysis.reasons,
		};
	}

	const auth = authorizeScope(analysis);
	emitTrace("AUTHORIZE_SCOPE", { outcome: auth.outcome, granted: auth.granted.length, refused: auth.refused.length });
	if (auth.outcome === "INSUFFICIENT_AUTHORIZATION") {
		return {
			runId, outcome: "INSUFFICIENT_AUTHORIZATION", finalState: "AUTHORIZE_SCOPE", delivered: false, briefing: null, markdown: null,
			analysis, authorization: auth, gaps: [], claims: [], candidates: [], graph: null, conflicts: null, selection: null, requirements: [],
			stats: { envelopes: 0, accepted: 0, quarantined: 0, rejected: 0, selected: 0, conflicts: 0, elapsedMs: Math.max(0, (deps.wallNow ?? Date.now)() - startedWall) },
			tracePath, reasons: auth.reasons,
		};
	}

	const requirements = deriveKnowledgeRequirements(analysis);
	const mergedTerms = [...new Set([...analysis.terms.value, ...extraTerms])].slice(0, 8);
	const gaps: RetrievalGap[] = [];
	const deadlineAt = runDeadlineFor(analysis.mode.value, startedWall);
	const envelopes = queryEnvelopes(deps.api, mergedTerms, auth, deadlineAt, deps.wallNow ?? Date.now, session, gaps);

	if (envelopes.length === 0 && gaps.some((g) => g.reason === "error" || g.reason === "circuit_open")) {
		return {
			runId, outcome: "RETRIEVAL_UNAVAILABLE", finalState: "EXECUTE_SOURCE_QUERIES", delivered: false, briefing: null, markdown: null,
			analysis, authorization: auth, gaps, claims: [], candidates: [], graph: null, conflicts: null, selection: null, requirements,
			stats: { envelopes: 0, accepted: 0, quarantined: 0, rejected: 0, selected: 0, conflicts: 0, elapsedMs: Math.max(0, (deps.wallNow ?? Date.now)() - startedWall) },
			tracePath, reasons: gaps.map((g) => g.detail),
		};
	}

	const filtered = filterAndExtractClaims(envelopes, auth, deps.scan, now);
	if (filtered.accepted.length === 0) {
		return {
			runId, outcome: "NO_MEMORY_REQUIRED", finalState: "DELIVER", delivered: false, briefing: null, markdown: null,
			analysis, authorization: auth, gaps, claims: [], candidates: [], graph: null, conflicts: null, selection: null, requirements,
			stats: { envelopes: envelopes.length, accepted: 0, quarantined: filtered.quarantined, rejected: filtered.rejected, selected: 0, conflicts: 0, elapsedMs: Math.max(0, (deps.wallNow ?? Date.now)() - startedWall) },
			tracePath, reasons: ["no relevant curated memories matched authorized scopes"],
		};
	}

	const profile = profileFor(resolveAgent(analysis.requestingAgent).agent);
	const maxCand = analysis.mode.value === "fast" ? 20 : 50;
	const candidates = rankClaims(filtered.accepted, mergedTerms, profile, now, maxCand);
	const conflicts = deps.conflictDetection === "off" ? { records: [], demoted: new Set<string>(), presented: new Set<string>(), byClaimId: new Map() } : resolveConflicts(candidates, profile);
	const { selection, briefing } = selectAndAssemble({ runId, objective: analysis.objective, candidates, conflicts, budget: request.contextBudget, mode: analysis.mode.value, gaps });
	const outcome: RunOutcome = selection.partial ? "PARTIAL_BRIEFING" : "DELIVERED";
	emitTrace("DELIVER", { outcome, selected: selection.items.length, tokensUsed: briefing.tokens_used });

	return {
		runId, outcome, finalState: "COLLECT_FEEDBACK", delivered: true, briefing, markdown: briefing.markdown,
		analysis, authorization: auth, gaps, claims: filtered.accepted, candidates, graph: null, conflicts, selection, requirements,
		stats: { envelopes: envelopes.length, accepted: filtered.accepted.length, quarantined: filtered.quarantined, rejected: filtered.rejected, selected: selection.items.length, conflicts: conflicts.records.length, elapsedMs: Math.max(0, (deps.wallNow ?? Date.now)() - startedWall) },
		tracePath, reasons: [`delivered ${selection.items.length} memory item(s) within ${request.contextBudget}-token budget`],
	};
}

export function runBriefing(request: BriefingRequest, deps: OrchestratorDeps): OrchestrationResult {
	const round0 = runSinglePass(request, deps);
	let progCfg = deps.progressive;
	if (progCfg === undefined) {
		const verificationRequired = profileFor(resolveAgent(round0.analysis.requestingAgent).agent).verification === "required";
		if (!verificationRequired || round0.requirements.length === 0) return round0;
		progCfg = DEFAULT_ESCALATION_CONFIG;
	}
	if (round0.requirements.length === 0 || round0.selection === null) return round0;

	const memo = new Map<number, OrchestrationResult>([[0, round0]]);
	const progressive = runProgressiveRetrieval((round, gapTerms = []) => {
		const hit = memo.get(round);
		if (hit !== undefined) return hit;
		const res = runSinglePass(request, deps, gapTerms, `${request.runId}-r${round}`);
		memo.set(round, res);
		return res;
	}, round0.requirements, progCfg);

	let best = round0;
	for (const r of memo.values()) if (r.briefing !== null && r.briefing === progressive.finalBriefing) best = r;
	return { ...best, progressive };
}

export interface FeedbackEntry {
	schemaVersion: typeof SCHEMA_VERSION.feedback;
	runId: string;
	briefingId: string;
	agent: string;
	resolvedAgent: ConclaveAgent | null;
	at: number;
	usedItemIds?: string[];
	ignoredItemIds?: string[];
	staleClaimIds?: string[];
	missingEvidence?: string;
	additionalRetrievalRequested?: boolean;
	downstreamSuccess?: boolean;
	validatorDisagreement?: string;
	sectionsThatMattered?: string[];
	externalFindings?: Array<{ source: string; finding: string; version?: string }>;
	costObservations?: Array<{ metric: string; value: number; unit: string }>;
	comment?: string;
	validation: { complete: boolean; expected: string[]; missing: string[]; unexpected: string[]; producer: boolean; detail: string };
}

const isPresent = (v: unknown): boolean => v !== undefined && v !== null && (Array.isArray(v) ? v.length > 0 : typeof v === "string" ? v.trim().length > 0 : true);

export function submitFeedback(entry: Omit<FeedbackEntry, "schemaVersion" | "at" | "resolvedAgent" | "validation"> & { at?: number }, path: string): FeedbackEntry {
	const { agent, ...raw } = entry;
	const rest = {
		...raw,
		runId: redactSensitive(raw.runId),
		briefingId: redactSensitive(raw.briefingId),
		...(raw.missingEvidence === undefined ? {} : { missingEvidence: redactSensitive(raw.missingEvidence) }),
		...(raw.validatorDisagreement === undefined ? {} : { validatorDisagreement: redactSensitive(raw.validatorDisagreement) }),
		...(raw.comment === undefined ? {} : { comment: redactSensitive(raw.comment) }),
		...(raw.externalFindings === undefined ? {} : { externalFindings: raw.externalFindings.map((it) => ({ ...it, source: redactSensitive(it.source), finding: redactSensitive(it.finding), ...(it.version === undefined ? {} : { version: redactSensitive(it.version) }) })) }),
		...(raw.costObservations === undefined ? {} : { costObservations: raw.costObservations.map((it) => ({ ...it, metric: redactSensitive(it.metric), unit: redactSensitive(it.unit) })) }),
	};
	const resolved = resolveAgent(agent);
	const profile = profileFor(resolved.agent);
	const expected = [...profile.feedbackExpected];
	const missing = expected.filter((k) => !isPresent((rest as Record<string, unknown>)[k]));
	const full: FeedbackEntry = {
		schemaVersion: SCHEMA_VERSION.feedback,
		at: entry.at ?? Date.now(),
		agent,
		resolvedAgent: resolved.agent,
		...rest,
		validation: {
			complete: missing.length === 0,
			expected,
			missing,
			unexpected: [],
			producer: profile.feedbackProducer,
			detail: missing.length === 0 ? `${profile.displayName} reported all expected signals` : `${profile.displayName} omitted ${missing.length} signal(s): ${missing.join(", ")}`,
		},
	};
	mkdirSync(dirname(path), { recursive: true });
	try {
		const size = statSync(path).size;
		if (size > FEEDBACK_MAX_BYTES) {
			const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
			let kept = 0;
			let from = lines.length;
			while (from > 0 && kept + Buffer.byteLength(lines[from - 1]!) + 1 <= size / 2) kept += Buffer.byteLength(lines[--from]!) + 1;
			const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
			writeFileSync(tmp, lines.slice(from).map((l) => `${l}\n`).join(""), "utf8");
			renameSync(tmp, path);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	appendFileSync(path, `${JSON.stringify(full)}\n`, "utf8");
	return full;
}
