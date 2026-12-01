// Consolidated Mnemosia task analysis, scope authorization, and Conclave agent profiles (MIT; see NOTICE).
import { resolve } from "node:path";

export const SCHEMA_VERSION = {
	taskAnalysis: "mnemosia/task-analysis@1",
	scopeAuthorization: "mnemosia/scope-authorization@1",
	contextItem: "mnemosia/context-item@1",
	briefing: "mnemosia/briefing@1",
	feedback: "mnemosia/feedback@2",
	traceEvent: "mnemosia/trace-event@1",
} as const;

export const OPERATIONAL_MODES = ["fast", "standard", "deep", "high_assurance"] as const;
export type OperationalMode = (typeof OPERATIONAL_MODES)[number];

export const TASK_TYPES = ["plan", "implement", "debug", "review", "research", "recall", "status"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export const TEMPORAL_NEEDS = ["current_state", "recent", "historical", "any"] as const;
export type TemporalNeed = (typeof TEMPORAL_NEEDS)[number];

export type Certainty = "CONFIRMED" | "PROBABLE" | "SPECULATIVE" | "UNKNOWN";

export type ConclaveAgent = "samaela" | "vesperia" | "nytheria" | "elaria" | "raskreia" | "avaritia" | "astrelia" | "vaelia";
export const CONCLAVE_AGENTS: readonly ConclaveAgent[] = ["samaela", "vesperia", "nytheria", "elaria", "raskreia", "avaritia", "astrelia", "vaelia"] as const;

export type SearchTokenizer = (value: string) => string[];

export interface Scope {
	level: "global" | "project";
	project: string | null;
}

export function scopeKey(scope: Scope): string {
	return scope.level === "global" ? "global" : `project:${scope.project ?? ""}`;
}

export function normalizeProjectPath(project: string): string {
	return resolve(project).replace(/[\\/]+$/u, "") || project;
}

export interface BriefingRequest {
	runId: string;
	task: string;
	requestingAgent: string;
	project: string | null;
	contextBudget: number;
	mode?: OperationalMode;
	requestedProjects?: readonly string[];
	taskTypeHint?: TaskType;
	now?: number;
}

export interface Extracted<T> {
	value: T;
	certainty: Certainty;
	basis: string;
}

export interface TaskEntity {
	text: string;
	kind: "path" | "symbol" | "keyword";
}

export interface KnowledgeRequirement {
	id: string;
	category: string;
	priority: "high" | "medium" | "low";
	queryHints: string[];
}

export interface TaskAnalysis {
	schemaVersion: typeof SCHEMA_VERSION.taskAnalysis;
	runId: string;
	objective: string;
	requestingAgent: string;
	taskType: Extracted<TaskType>;
	entities: Extracted<TaskEntity[]>;
	terms: Extracted<string[]>;
	temporal: Extracted<TemporalNeed>;
	contextBudget: Extracted<number>;
	mode: Extracted<OperationalMode>;
	assurance: Extracted<"standard" | "high">;
	project: Extracted<string | null>;
	requestedProjects: Extracted<string[]>;
	outcome: "PROCEED" | "CLARIFICATION_REQUIRED";
	reasons: string[];
	analyzedAt: number;
}

export interface ScopeAuthorization {
	schemaVersion: typeof SCHEMA_VERSION.scopeAuthorization;
	runId: string;
	outcome: "AUTHORIZED" | "INSUFFICIENT_AUTHORIZATION";
	granted: Array<{ scope: Scope; ruleId: string; detail: string }>;
	refused: Array<{ scope: Scope; ruleId: string; detail: string }>;
	authorizedKeys: string[];
	reasons: string[];
}

export interface AgentBriefingProfile {
	agent: ConclaveAgent | null;
	displayName: string;
	verification: "required" | "optional";
	conflictPresentation: "resolved" | "both_with_qualification";
	feedbackProducer: boolean;
	feedbackExpected: readonly string[];
	sectionBoosts: Partial<Record<string, number>>;
}

const DISPATCH_ALIASES: Record<string, ConclaveAgent> = {
	samaela: "samaela",
	vesperia: "vesperia",
	nytheria: "nytheria",
	elaria: "elaria",
	raskreia: "raskreia",
	avaritia: "avaritia",
	astrelia: "astrelia",
	vaelia: "vaelia",
};

const DISPLAY_NAMES: Record<ConclaveAgent, string> = {
	samaela: "Samaela",
	vesperia: "Vesperia",
	nytheria: "Nytheria",
	elaria: "Elaria",
	raskreia: "Raskreia",
	avaritia: "Avaritia",
	astrelia: "Astrelia",
	vaelia: "Vaelia",
};

export const AGENT_PROFILES: Readonly<Record<ConclaveAgent, AgentBriefingProfile>> = {
	samaela: { agent: "samaela", displayName: "Samaela", verification: "optional", conflictPresentation: "resolved", feedbackProducer: true, feedbackExpected: ["usedItemIds", "ignoredItemIds", "downstreamSuccess", "sectionsThatMattered"], sectionBoosts: { previous_decisions: 1.15, constraints: 1.1 } },
	vesperia: { agent: "vesperia", displayName: "Vesperia", verification: "optional", conflictPresentation: "resolved", feedbackProducer: true, feedbackExpected: ["usedItemIds", "ignoredItemIds", "staleClaimIds", "missingEvidence", "additionalRetrievalRequested", "downstreamSuccess", "sectionsThatMattered"], sectionBoosts: { current_state: 1.15, known_failures_or_rejected: 1.15 } },
	nytheria: { agent: "nytheria", displayName: "Nytheria", verification: "required", conflictPresentation: "both_with_qualification", feedbackProducer: true, feedbackExpected: ["missingEvidence", "additionalRetrievalRequested", "sectionsThatMattered"], sectionBoosts: { confirmed_facts: 1.15, previous_decisions: 1.1 } },
	elaria: { agent: "elaria", displayName: "Elaria", verification: "required", conflictPresentation: "resolved", feedbackProducer: true, feedbackExpected: ["validatorDisagreement", "staleClaimIds", "missingEvidence", "sectionsThatMattered"], sectionBoosts: { conflicts: 1.2, known_failures_or_rejected: 1.15 } },
	raskreia: { agent: "raskreia", displayName: "Raskreia", verification: "required", conflictPresentation: "both_with_qualification", feedbackProducer: true, feedbackExpected: ["validatorDisagreement", "downstreamSuccess", "sectionsThatMattered"], sectionBoosts: { constraints: 1.25, known_failures_or_rejected: 1.2 } },
	avaritia: { agent: "avaritia", displayName: "Avaritia", verification: "optional", conflictPresentation: "resolved", feedbackProducer: true, feedbackExpected: ["costObservations", "downstreamSuccess", "sectionsThatMattered"], sectionBoosts: { constraints: 1.1, open_tasks: 1.1 } },
	astrelia: { agent: "astrelia", displayName: "Astrelia", verification: "optional", conflictPresentation: "resolved", feedbackProducer: true, feedbackExpected: ["usedItemIds", "staleClaimIds", "sectionsThatMattered"], sectionBoosts: { preferences: 1.15, previous_decisions: 1.1 } },
	vaelia: { agent: "vaelia", displayName: "Vaelia", verification: "required", conflictPresentation: "resolved", feedbackProducer: true, feedbackExpected: ["externalFindings", "missingEvidence", "additionalRetrievalRequested"], sectionBoosts: { uncertainties_or_gaps: 1.15, confirmed_facts: 1.1 } },
};

export const DEFAULT_PROFILE: AgentBriefingProfile = {
	agent: null,
	displayName: "Agent",
	verification: "optional",
	conflictPresentation: "resolved",
	feedbackProducer: false,
	feedbackExpected: [],
	sectionBoosts: {},
};

export function resolveAgent(requested: string): { agent: ConclaveAgent | null; detail: string } {
	const key = requested.trim().toLowerCase();
	const found = DISPATCH_ALIASES[key] ?? null;
	return { agent: found, detail: found === null ? `unrecognized requesting agent "${requested}"` : `resolved ${DISPLAY_NAMES[found]}` };
}

export function profileFor(agent: ConclaveAgent | null): AgentBriefingProfile {
	return agent === null ? DEFAULT_PROFILE : AGENT_PROFILES[agent];
}

const TASK_TYPE_KEYWORDS: ReadonlyArray<{ type: TaskType; pattern: RegExp }> = [
	{ type: "debug", pattern: /\b(?:debug\w*|bugs?|errors?|fail(?:s|ed|ing|ure)?|crash\w*|broken|regression|stack ?trace|exceptions?|reproduce|root cause|fix(?:es|ed|ing)?|why (?:is|does|did|are))\b/iu },
	{ type: "review", pattern: /\b(?:review\w*|audit\w*|critique|assess\w*|evaluat\w*|verif\w*|validat\w*|inspect\w*|security review)\b/iu },
	{ type: "plan", pattern: /\b(?:plan\w*|design\w*|architect\w*|roadmap|strateg\w*|approach|propos\w*|outline|decompos\w*|should we)\b/iu },
	{ type: "implement", pattern: /\b(?:implement\w*|build\w*|write|refactor\w*|migrat\w*|wire (?:up|in)|ship|integrat\w*|add (?:a|an|the)|create (?:a|an|the))\b/iu },
	{ type: "research", pattern: /\b(?:research\w*|investigat\w*|explor\w*|compar\w*|understand|how does|look up)\b/iu },
	{ type: "status", pattern: /\b(?:status|progress|where are we|open loops?)\b/iu },
	{ type: "recall", pattern: /\b(?:recall|remember|what did we|history|earlier|summary|context)\b/iu },
];

// Linear-time path & referent checks (no nested/exponential quantifiers).
const ABS_PATH_RE = /(?:[A-Za-z]:[\\/][^\s,;:"'<>()[\]{}]+|\/(?:[^\s,;:"'<>()[\]{}/]+\/)*[^\s,;:"'<>()[\]{}]+)/gu;
const BARE_REFERENT_RE = /^(?:this|that|it|these|those|the (?:bug|fix|issue|file|change|problem|task))(?:\s+(?:thing|one|issue|bug))?[?.!]*$/iu;

const STOPWORDS = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "about", "what", "when", "where", "which", "your", "have", "will", "should", "could", "would", "before", "after"]);

export function analyzeTask(request: BriefingRequest, deps: { tokenize: SearchTokenizer }): TaskAnalysis {
	const now = request.now ?? Date.now();
	const mode: OperationalMode = request.mode ?? "standard";
	const rawTask = request.task.trim();
	const reasons: string[] = [];

	let detectedType: Extracted<TaskType>;
	if (request.taskTypeHint !== undefined) {
		detectedType = { value: request.taskTypeHint, certainty: "CONFIRMED", basis: "explicit task_type hint" };
	} else {
		const hit = TASK_TYPE_KEYWORDS.find((entry) => entry.pattern.test(rawTask));
		detectedType = hit !== undefined
			? { value: hit.type, certainty: "PROBABLE", basis: `matched ${hit.type} keyword` }
			: { value: "recall", certainty: "SPECULATIVE", basis: "no keyword matched; defaulted to recall" };
	}

	const entities: TaskEntity[] = [];
	const seenEntity = new Set<string>();
	for (const match of rawTask.matchAll(ABS_PATH_RE)) {
		const path = match[0];
		if (!seenEntity.has(path)) {
			seenEntity.add(path);
			entities.push({ text: path, kind: "path" });
		}
		if (entities.length >= 16) break;
	}

	const tokens = deps.tokenize(rawTask).filter((t) => t.length >= 2 && !STOPWORDS.has(t));
	const terms = [...new Set(tokens)].slice(0, 12);

	const temporal: Extracted<TemporalNeed> = /\b(?:history|historical|previously|ago|last week|earlier)\b/iu.test(rawTask)
		? { value: "historical", certainty: "PROBABLE", basis: "historical cue" }
		: /\b(?:current|now|latest|today|right now)\b/iu.test(rawTask)
			? { value: "current_state", certainty: "PROBABLE", basis: "current-state cue" }
			: { value: "any", certainty: "SPECULATIVE", basis: "no temporal cue" };

	let outcome: TaskAnalysis["outcome"] = "PROCEED";
	if (rawTask.length === 0 || (rawTask.length <= 160 && BARE_REFERENT_RE.test(rawTask)) || request.contextBudget < 1_150) {
		outcome = "CLARIFICATION_REQUIRED";
		if (request.contextBudget < 1_150) reasons.push(`context_budget ${request.contextBudget} is below minimum useful briefing budget (1150)`);
		else reasons.push("task contains only a bare referent without concrete subject or objective");
	}

	const projNorm = request.project === null ? null : normalizeProjectPath(request.project);
	const reqProjs = (request.requestedProjects ?? []).map(normalizeProjectPath);
	if (outcome === "PROCEED") reasons.push(`task analyzed as ${detectedType.value} with ${terms.length} search term(s)`);

	return {
		schemaVersion: SCHEMA_VERSION.taskAnalysis,
		runId: request.runId,
		objective: rawTask,
		requestingAgent: request.requestingAgent,
		taskType: detectedType,
		entities: { value: entities, certainty: "PROBABLE", basis: "extracted path and lexical entities" },
		terms: { value: terms, certainty: terms.length > 0 ? "PROBABLE" : "UNKNOWN", basis: "search tokenizer output" },
		temporal,
		contextBudget: { value: request.contextBudget, certainty: "CONFIRMED", basis: "caller supplied" },
		mode: request.mode === undefined ? { value: mode, certainty: "SPECULATIVE", basis: "defaulted to standard" } : { value: mode, certainty: "CONFIRMED", basis: "caller supplied" },
		assurance: { value: mode === "high_assurance" ? "high" : "standard", certainty: "CONFIRMED", basis: "derived from mode" },
		project: { value: projNorm, certainty: "CONFIRMED", basis: "caller supplied" },
		requestedProjects: { value: reqProjs, certainty: "CONFIRMED", basis: "explicit requested_projects" },
		outcome,
		reasons,
		analyzedAt: now,
	};
}

const looksLikeProjectRoot = (text: string): boolean => /^[A-Za-z]:[\\/]/u.test(text) || text.startsWith("/");

export function authorizeScope(analysis: TaskAnalysis): ScopeAuthorization {
	const granted: ScopeAuthorization["granted"] = [{ scope: { level: "global", project: null }, ruleId: "global_scope", detail: "global memory is always readable" }];
	const refused: ScopeAuthorization["refused"] = [];
	const reasons: string[] = [];

	const own = analysis.project.value;
	if (own !== null) granted.push({ scope: { level: "project", project: own }, ruleId: "own_project", detail: `working project (${own})` });

	const requested = new Set(analysis.requestedProjects.value);
	for (const project of analysis.requestedProjects.value) {
		if (project !== own) granted.push({ scope: { level: "project", project }, ruleId: "explicitly_requested", detail: `explicitly requested (${project})` });
	}

	const mentioned = new Set<string>();
	for (const entity of analysis.entities.value) {
		if (entity.kind === "path" && looksLikeProjectRoot(entity.text)) mentioned.add(normalizeProjectPath(entity.text));
	}
	for (const project of [...mentioned].sort()) {
		if (project === own || requested.has(project)) continue;
		if (own !== null && (project.startsWith(`${own}\\`) || project.startsWith(`${own}/`))) continue;
		refused.push({ scope: { level: "project", project }, ruleId: "cross_project_not_requested", detail: `${project} appeared in task text without explicit requested_projects` });
	}

	const projectGrants = granted.filter((g) => g.scope.level === "project");
	const outcome: ScopeAuthorization["outcome"] = refused.length > 0 && projectGrants.length === 0 ? "INSUFFICIENT_AUTHORIZATION" : "AUTHORIZED";
	if (outcome === "INSUFFICIENT_AUTHORIZATION") {
		reasons.push(`task references unrequested project(s): ${refused.map((r) => r.scope.project).join(", ")}`);
	} else {
		reasons.push(`${granted.length} scope(s) granted, ${refused.length} refused`);
	}

	return {
		schemaVersion: SCHEMA_VERSION.scopeAuthorization,
		runId: analysis.runId,
		outcome,
		granted,
		refused,
		authorizedKeys: outcome === "AUTHORIZED" ? granted.map((g) => scopeKey(g.scope)) : [],
		reasons,
	};
}

export function deriveKnowledgeRequirements(analysis: TaskAnalysis): KnowledgeRequirement[] {
	const terms = analysis.terms.value;
	if (terms.length === 0) return [];
	const top = terms.slice(0, 4);
	return [
		{ id: "req:domain-facts", category: analysis.taskType.value, priority: "high", queryHints: top },
	];
}
