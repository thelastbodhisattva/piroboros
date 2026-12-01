// Mnemosia agent tools: mnemosia_brief and mnemosia_submit_feedback (MIT; see NOTICE).
import { Type } from "typebox";
import { defineTool, type ToolExecutionApi, type ToolRegistration } from "../../durable.ts";
import { StringEnum } from "../../models.ts";
import type { Foundations } from "./open.ts";
import { flushTraces, newRunId, newSession, runBriefing, submitFeedback, type OrchestrationResult, type SessionState } from "./orchestrator.ts";
import { OPERATIONAL_MODES, TASK_TYPES, type BriefingRequest } from "./task.ts";

export type Caller = (api: ToolExecutionApi) => Promise<{ role: string; cwd: string }>;
export const RUNS_KEPT = 64;

const BriefParams = Type.Object({
	task: Type.String({ description: "Your objective in your own words. Do not paraphrase it: task analysis reads the original text." }),
	requesting_agent: Type.Optional(Type.String({ description: "Your Conclave agent name (samaela, nytheria, elaria, raskreia, avaritia, vaelia, astrelia or vesperia). Defaults to the agent you are." })),
	mode: Type.Optional(StringEnum(OPERATIONAL_MODES)),
	context_budget: Type.Optional(Type.Integer({ minimum: 1, description: "Hard token limit on the briefing. Default 6000." })),
	project: Type.Optional(Type.String({ description: "Project path. Defaults to the working directory. Empty string gives global-only briefing." })),
	requested_projects: Type.Optional(Type.Array(Type.String(), { description: "Other projects to read explicitly." })),
	task_type: Type.Optional(StringEnum(TASK_TYPES)),
});

const FeedbackParams = Type.Object({
	run_id: Type.String({ description: "The run id the briefing reported." }),
	agent: Type.Optional(Type.String({ description: "Your agent name." })),
	briefing_id: Type.Optional(Type.String()),
	used_item_ids: Type.Optional(Type.Array(Type.String())),
	ignored_item_ids: Type.Optional(Type.Array(Type.String())),
	stale_claim_ids: Type.Optional(Type.Array(Type.String())),
	missing_evidence: Type.Optional(Type.String()),
	additional_retrieval_requested: Type.Optional(Type.Boolean()),
	downstream_success: Type.Optional(Type.Boolean()),
	validator_disagreement: Type.Optional(Type.String()),
	sections_that_mattered: Type.Optional(Type.Array(Type.String())),
	external_findings: Type.Optional(Type.Array(Type.Object({ source: Type.String(), finding: Type.String(), version: Type.Optional(Type.String()) }))),
	cost_observations: Type.Optional(Type.Array(Type.Object({ metric: Type.String(), value: Type.Number(), unit: Type.String() }))),
	comment: Type.Optional(Type.String()),
});

export const BRIEF_DESCRIPTION = "Ask Mnemosia for a briefing from curated akashic memories before acting on a task. Returns claim/evidence ids, gaps, and untrusted evidence within a hard token budget.";
export const FEEDBACK_DESCRIPTION = "Report on a briefing you received (used/ignored items, stale claims, missing evidence, downstream outcome). Stored for offline evaluation.";

const text = (value: string) => [{ type: "text" as const, text: value }];
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const fail = (message: string, details: Record<string, unknown> = {}) => ({ output: text(`Mnemosia error: ${message}`), details: plain({ ...details, error: true, message }) as never, isError: true });

export function earlyExitText(result: OrchestrationResult): string {
	const gaps = result.gaps.length === 0 ? "" : `\n\nNamed gaps:\n${result.gaps.map((g) => `- ${g.sourceId} (${g.reason}${g.code === null ? "" : `/${g.code}`}): ${g.detail}`).join("\n")}`;
	const header = `Mnemosia returned ${result.outcome} for run ${result.runId} (stopped in ${result.finalState}).`;
	const why = `\n\nWhy:\n${result.reasons.map((r) => `- ${r}`).join("\n")}`;
	switch (result.outcome) {
		case "NO_MEMORY_REQUIRED": return `${header}${why}\n\nThis is a valid outcome, not a failure. Go on without retrieved context.`;
		case "CLARIFICATION_REQUIRED": return `${header}${why}\n\nAsk again with a more specific task, or a larger context_budget.`;
		case "INSUFFICIENT_AUTHORIZATION": return `${header}${why}${gaps}\n\nName the project in requested_projects if cross-project read is intended.`;
		case "RETRIEVAL_UNAVAILABLE": return `${header}${why}${gaps}\n\nNo source answered.`;
		default: return `${header}${why}${gaps}`;
	}
}

export function briefingText(result: OrchestrationResult): string {
	if (!result.delivered || result.markdown === null) return earlyExitText(result);
	const status = result.outcome === "PARTIAL_BRIEFING" ? "PARTIAL, some material could not be retrieved or afforded" : "complete";
	return `Mnemosia briefing for run ${result.runId} (${status}).\nTrace: ${result.tracePath}\n\n${result.markdown}`;
}

export interface MnemosiaTools {
	brief: ToolRegistration;
	feedback: ToolRegistration;
	newSession(): void;
	run(runId: string): OrchestrationResult | undefined;
	close(): void;
}

export function createMnemosiaTools(foundations: Foundations, caller: Caller): MnemosiaTools {
	let session: SessionState = newSession();
	const runs = new Map<string, OrchestrationResult>();
	const remember = (result: OrchestrationResult): void => {
		runs.delete(result.runId);
		runs.set(result.runId, result);
		while (runs.size > RUNS_KEPT) runs.delete(runs.keys().next().value as string);
	};

	const brief = defineTool({
		name: "mnemosia_brief",
		description: BRIEF_DESCRIPTION,
		parameters: BriefParams,
		replay: "safe",
		executionMode: "sequential",
		async execute(args, api) {
			try {
				const who = await caller(api);
				const effectiveProject = who.role !== "root" ? who.cwd : (args.project === undefined ? who.cwd : args.project.trim().length === 0 ? null : args.project);
				const effectiveAgent = who.role !== "root" ? who.role : (args.requesting_agent ?? "unknown");
				const request: BriefingRequest = {
					runId: newRunId(),
					task: args.task,
					requestingAgent: effectiveAgent,
					project: effectiveProject,
					contextBudget: args.context_budget ?? 6_000,
					mode: args.mode ?? "standard",
					...(who.role === "root" && args.requested_projects !== undefined ? { requestedProjects: args.requested_projects } : {}),
					...(args.task_type === undefined ? {} : { taskTypeHint: args.task_type }),
				};
				const result = runBriefing(request, { api: foundations.api, scan: foundations.scan, tokenize: foundations.tokenize, redact: foundations.redact, session, traceRoot: foundations.traceRoot });
				flushTraces();
				remember(result);
				return { output: text(briefingText(result)), details: plain({ runId: result.runId, outcome: result.outcome, delivered: result.delivered, tracePath: result.tracePath, briefingId: result.briefing?.briefing_id ?? null, stats: result.stats }) as never };
			} catch (error) {
				return fail(error instanceof Error ? error.message : String(error));
			}
		},
	});

	const feedback = defineTool({
		name: "mnemosia_submit_feedback",
		description: FEEDBACK_DESCRIPTION,
		parameters: FeedbackParams,
		async execute(args, api) {
			try {
				const who = await caller(api);
				const prior = runs.get(args.run_id);
				const agent = args.agent ?? prior?.analysis.requestingAgent ?? (who.role === "root" ? "unknown" : who.role);
				const report = {
					...(args.used_item_ids === undefined ? {} : { usedItemIds: args.used_item_ids }),
					...(args.ignored_item_ids === undefined ? {} : { ignoredItemIds: args.ignored_item_ids }),
					...(args.stale_claim_ids === undefined ? {} : { staleClaimIds: args.stale_claim_ids }),
					...(args.missing_evidence === undefined ? {} : { missingEvidence: args.missing_evidence }),
					...(args.additional_retrieval_requested === undefined ? {} : { additionalRetrievalRequested: args.additional_retrieval_requested }),
					...(args.downstream_success === undefined ? {} : { downstreamSuccess: args.downstream_success }),
					...(args.validator_disagreement === undefined ? {} : { validatorDisagreement: args.validator_disagreement }),
					...(args.sections_that_mattered === undefined ? {} : { sectionsThatMattered: args.sections_that_mattered }),
					...(args.external_findings === undefined ? {} : { externalFindings: args.external_findings }),
					...(args.cost_observations === undefined ? {} : { costObservations: args.cost_observations }),
					...(args.comment === undefined ? {} : { comment: args.comment }),
				};
				const entry = submitFeedback({ runId: args.run_id, briefingId: args.briefing_id ?? prior?.briefing?.briefing_id ?? `mnemosia-brief:${args.run_id}`, agent, ...report }, foundations.feedbackPath);
				const lines = [
					`Recorded feedback from ${agent} for run ${args.run_id}.`,
					entry.validation.detail,
					entry.validation.missing.length === 0 ? "" : `Not reported: ${entry.validation.missing.join(", ")}.`,
				].filter(Boolean);
				return { output: text(lines.join("\n")), details: plain({ entry }) as never };
			} catch (error) {
				return fail(error instanceof Error ? error.message : String(error));
			}
		},
	});

	return {
		brief: brief as ToolRegistration,
		feedback: feedback as ToolRegistration,
		newSession: () => { session = newSession(); },
		run: (runId) => runs.get(runId),
		close: () => { flushTraces(); runs.clear(); },
	};
}
