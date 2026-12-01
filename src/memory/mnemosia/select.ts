// Consolidated Mnemosia filtering, claim/conflict analysis, scoring, budget-hard MMR selection & rendering (MIT; see NOTICE).
import { createHash } from "node:crypto";
import { SCHEMA_VERSION, scopeKey, type AgentBriefingProfile, type Certainty, type OperationalMode, type Scope, type ScopeAuthorization } from "./task.ts";

export type ClaimType = "FACT" | "DECISION" | "PREFERENCE" | "CONSTRAINT" | "OBSERVATION" | "PLAN" | "HYPOTHESIS";
export type BriefingSection = "confirmed_facts" | "previous_decisions" | "preferences" | "constraints" | "current_state" | "known_failures_or_rejected" | "open_tasks" | "uncertainties_or_gaps" | "conflicts";
export type ContextItemKind = "fact" | "decision" | "preference" | "constraint" | "observation" | "tool_observation" | "user_claim" | "inference" | "plan" | "hypothesis" | "conflict";

export interface ArtifactEnvelope {
	envelopeId: string;
	sourceId: string;
	recordId: string;
	kind: string;
	content: string;
	contentHash: string;
	integrityStatus: "verified" | "unverified" | "failed";
	scope: Scope;
	importance: number;
	state: string;
	version: number;
	tags: string[];
	expiresAt: number | null;
	supersedes: string | null;
	createdAt: number;
	updatedAt: number;
	rank?: number;
}

export interface Claim {
	claimId: string;
	text: string;
	normalized: string;
	claimType: ClaimType;
	certainty: Certainty;
	scope: Scope;
	effectiveAt: number;
	authorityClasses: string[];
	directness: string[];
	evidenceIds: string[];
	integrityStatus: ArtifactEnvelope["integrityStatus"];
	importance: number;
	supersedes: string | null;
	state: string;
}

export interface RankedCandidate {
	claim: Claim;
	basis: { authorityClasses: string[]; directness: string[] };
	score: { utility: number; authority: number; relevance: number; freshness: number };
}

export interface RetrievalGap {
	sourceId: string;
	reason: string;
	code: string | null;
	detail: string;
}

export interface ConflictRecord {
	claimId: string;
	otherClaimId: string;
	kind: "SUPERSESSION" | "CONTRADICTION";
	unresolved: boolean;
	qualification: string;
}

export interface ConflictResolution {
	records: ConflictRecord[];
	demoted: Set<string>;
	presented: Set<string>;
	byClaimId: Map<string, ConflictRecord[]>;
}

export interface SelectedItem {
	item: {
		schemaVersion: string;
		itemId: string;
		kind: ContextItemKind;
		channel: string;
		text: string;
		claimIds: string[];
		evidenceIds: string[];
		scope: Scope;
		effectiveAt: number;
		tokenCost: number;
		section: BriefingSection;
		score: RankedCandidate["score"];
		mandatory: boolean;
	};
	candidate: RankedCandidate;
	qualifications: string[];
	superseded: boolean;
	conflicts: ConflictRecord[];
}

export interface Briefing {
	schemaVersion: string;
	briefing_id: string;
	run_id: string;
	status: "complete" | "partial";
	markdown: string;
	items: SelectedItem["item"][];
	tokens_used: number;
	token_budget: number;
}

export interface SelectionResult {
	items: SelectedItem[];
	excluded: Array<{ claimId: string; reason: string; utility: number }>;
	budget: { limit: number; used: number; remaining: number };
	partial: boolean;
	gaps: RetrievalGap[];
	stats: { stopReason: "pool_exhausted" | "below_floor" | "budget" };
}

export interface FilterResult {
	accepted: Claim[];
	quarantined: number;
	rejected: number;
}

export const FAILURE_MARKERS = /\b(?:fail(?:s|ed|ing|ure|ures)?|errors?|broke|broken|crash(?:ed|es|ing)?|regressions?|does\s?n[o']?t work|did\s?n[o']?t work|timed out|timeout|blocked|blocker)\b/iu;
export const REJECTED_MARKERS = /\b(?:rejected|reject|instead of|decided against|ruled out|abandoned|discarded|prohibited|do not use|don'?t use|won'?t|will not|not going to|dropped in favou?r)\b/iu;

const RETRIEVABLE_STATES = new Set(["ACTIVE", "DISPUTED", "PROPOSED"]);
const flattenXml = (text: string): string => text.replace(/\r\n|[\r\n\u0085\u2028\u2029\s]+/gu, " ").replaceAll("<", "&lt;").replaceAll(">", "&gt;").trim();
export const normalizeClaimText = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/gu, " ").trim();
export const estimateTokens = (text: string): number => (text.length === 0 ? 0 : Math.ceil(text.length / 4));

export function shingleSet(normalized: string, size = 3): Set<string> {
	const toks = normalized.split(" ").filter(Boolean);
	if (toks.length === 0) return new Set();
	if (toks.length <= size) return new Set([toks.join(" ")]);
	const out = new Set<string>();
	for (let i = 0; i <= toks.length - size; i += 1) out.add(toks.slice(i, i + size).join(" "));
	return out;
}

export function tokenSet(text: string): Set<string> {
	return new Set(normalizeClaimText(text).split(" ").filter((t) => t.length >= 2));
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
	if (a.size === 0 && b.size === 0) return 0;
	let inter = 0;
	for (const x of a) if (b.has(x)) inter += 1;
	const union = a.size + b.size - inter;
	return union === 0 ? 0 : inter / union;
}

export function renderContextItemLine(selected: SelectedItem): string {
	const { item, candidate } = selected;
	const auth = candidate?.basis?.authorityClasses?.join("/") || "unknown";
	const util = candidate?.score?.utility ?? 0;
	const label = `${candidate.claim.claimType} · ${candidate.claim.certainty} · ${auth}`;
	const scope = item.scope.level === "global" ? "global" : `project ${flattenXml(item.scope.project ?? "-")}`;
	const claims = item.claimIds.map((id) => id.slice(0, 12)).join(", ");
	const evidence = item.evidenceIds.map((id) => id.slice(0, 12)).join(", ");
	const lines = [
		`- [${label}] ${flattenXml(item.text)}`,
		`  ↳ claim ${claims} · evidence ${evidence} · ${scope} · effective ${new Date(item.effectiveAt).toISOString().slice(0, 10)} · utility ${util.toFixed(3)}`,
	];
	for (const q of selected.qualifications) lines.push(`  ⚠ ${flattenXml(q)}`);
	return lines.join("\n");
}

function mapClaimType(kind: string): ClaimType {
	switch (kind) {
		case "decisions": return "DECISION";
		case "preferences": return "PREFERENCE";
		case "procedures": return "CONSTRAINT";
		case "open-loops": return "PLAN";
		default: return "FACT";
	}
}

export function filterAndExtractClaims(
	envelopes: readonly ArtifactEnvelope[],
	auth: ScopeAuthorization,
	scan: (value: unknown) => string,
	now: number,
): FilterResult {
	const allowed = new Set(auth.authorizedKeys);
	const accepted: Claim[] = [];
	const seenNorm = new Map<string, Claim>();
	let quarantined = 0;
	let rejected = 0;

	for (const env of envelopes) {
		if (!allowed.has(scopeKey(env.scope))) {
			rejected += 1;
			continue;
		}
		if (!RETRIEVABLE_STATES.has(env.state)) {
			rejected += 1;
			continue;
		}
		if (env.expiresAt !== null && env.expiresAt <= now) {
			rejected += 1;
			continue;
		}
		let safeText: string;
		try {
			safeText = scan(env.content);
		} catch {
			quarantined += 1;
			continue;
		}
		const norm = normalizeClaimText(safeText);
		if (!norm) {
			rejected += 1;
			continue;
		}
		const key = `${scopeKey(env.scope)}|${norm}`;
		const claimType = mapClaimType(env.kind);
		const claimId = `clm:${createHash("sha256").update(`${env.recordId}|${norm}`).digest("hex").slice(0, 16)}`;
		const existing = seenNorm.get(key);
		if (existing) {
			if (!existing.evidenceIds.includes(env.recordId)) existing.evidenceIds.push(env.recordId);
			existing.importance = Math.max(existing.importance, env.importance);
			continue;
		}
		const claim: Claim = {
			claimId,
			text: safeText,
			normalized: norm,
			claimType,
			certainty: env.state === "DISPUTED" ? "SPECULATIVE" : env.integrityStatus === "verified" ? "CONFIRMED" : "PROBABLE",
			scope: env.scope,
			effectiveAt: env.updatedAt,
			authorityClasses: [env.tags.some((t) => t.startsWith("source=")) ? "user_message" : "tool_output"],
			directness: ["direct"],
			evidenceIds: [env.recordId],
			integrityStatus: env.integrityStatus,
			importance: env.importance,
			supersedes: env.supersedes,
			state: env.state,
		};
		seenNorm.set(key, claim);
		accepted.push(claim);
	}
	return { accepted, quarantined, rejected };
}

export function rankClaims(
	claims: readonly Claim[],
	queryTerms: readonly string[],
	profile: AgentBriefingProfile,
	now: number,
	maxCandidates: number,
): RankedCandidate[] {
	const termSet = new Set(queryTerms.map((t) => t.toLowerCase()));
	const ranked = claims.map((claim): RankedCandidate => {
		const cToks = claim.normalized.split(" ");
		let overlap = 0;
		for (const t of termSet) if (cToks.includes(t)) overlap += 1;
		const relevance = termSet.size === 0 ? 0.5 : Math.min(1, overlap / Math.min(termSet.size, 4));
		const ageDays = Math.max(0, (now - claim.effectiveAt) / 86_400_000);
		const freshness = Math.exp(-ageDays / 30);
		const authority = (claim.importance / 10) * (claim.integrityStatus === "verified" ? 1 : 0.85);
		const section = sectionForClaim(claim, claim.state === "DISPUTED");
		const boost = profile.sectionBoosts[section] ?? 1;
		const utility = Math.min(1, (0.35 * relevance + 0.35 * authority + 0.2 * freshness + 0.1) * boost);
		return {
			claim,
			basis: { authorityClasses: claim.authorityClasses, directness: claim.directness },
			score: { utility, authority, relevance, freshness },
		};
	});
	ranked.sort((a, b) => b.score.utility - a.score.utility || b.claim.effectiveAt - a.claim.effectiveAt || a.claim.claimId.localeCompare(b.claim.claimId));
	return ranked.slice(0, maxCandidates);
}

export function resolveConflicts(candidates: readonly RankedCandidate[], profile: AgentBriefingProfile): ConflictResolution {
	const records: ConflictRecord[] = [];
	const demoted = new Set<string>();
	const presented = new Set<string>();
	const byClaimId = new Map<string, ConflictRecord[]>();
	const byEvidenceId = new Map<string, string>();
	for (const c of candidates) for (const eid of c.claim.evidenceIds) byEvidenceId.set(eid, c.claim.claimId);

	for (const c of candidates) {
		if (c.claim.state === "DISPUTED") {
			const rec: ConflictRecord = { claimId: c.claim.claimId, otherClaimId: c.claim.claimId, kind: "CONTRADICTION", unresolved: true, qualification: "marked DISPUTED in Akashic store" };
			records.push(rec);
			(byClaimId.get(c.claim.claimId) ?? (() => { const a: ConflictRecord[] = []; byClaimId.set(c.claim.claimId, a); return a; })()).push(rec);
		}
		if (c.claim.supersedes !== null) {
			const older = byEvidenceId.get(c.claim.supersedes);
			if (older && older !== c.claim.claimId) {
				const unresolved = profile.conflictPresentation === "both_with_qualification";
				demoted.add(older);
				if (unresolved) presented.add(c.claim.claimId);
				const rec: ConflictRecord = { claimId: older, otherClaimId: c.claim.claimId, kind: "SUPERSESSION", unresolved, qualification: `superseded by ${c.claim.claimId.slice(0, 12)}` };
				records.push(rec);
				(byClaimId.get(older) ?? (() => { const a: ConflictRecord[] = []; byClaimId.set(older, a); return a; })()).push(rec);
			}
		}
	}
	return { records, demoted, presented, byClaimId };
}

function sectionForClaim(claim: Claim, conflicted: boolean): BriefingSection {
	if (conflicted) return "conflicts";
	switch (claim.claimType) {
		case "CONSTRAINT": return "constraints";
		case "PREFERENCE": return "preferences";
		case "PLAN": return "open_tasks";
		case "DECISION": return REJECTED_MARKERS.test(claim.text) ? "known_failures_or_rejected" : "previous_decisions";
		default: return FAILURE_MARKERS.test(claim.text) ? "known_failures_or_rejected" : "confirmed_facts";
	}
}

function kindForClaim(claim: Claim, conflicted: boolean): ContextItemKind {
	if (conflicted) return "conflict";
	switch (claim.claimType) {
		case "CONSTRAINT": return "constraint";
		case "PREFERENCE": return "preference";
		case "PLAN": return "plan";
		case "DECISION": return "decision";
		default: return "fact";
	}
}

export function selectAndAssemble(input: {
	runId: string;
	objective: string;
	candidates: readonly RankedCandidate[];
	conflicts: ConflictResolution;
	budget: number;
	mode: OperationalMode;
	gaps: readonly RetrievalGap[];
}): { selection: SelectionResult; briefing: Briefing } {
	const FRAME_OVERHEAD = 180 + estimateTokens(input.objective);
	const limit = Math.max(0, input.budget - FRAME_OVERHEAD);
	let used = 0;
	const items: SelectedItem[] = [];
	const excluded: SelectionResult["excluded"] = [];
	const pool = [...input.candidates];
	const selectedShingles: Array<Set<string>> = [];
	let stopReason: SelectionResult["stats"]["stopReason"] = "pool_exhausted";
	let partial = input.gaps.length > 0;

	while (pool.length > 0) {
		let bestIdx = -1;
		let bestScore = -Infinity;
		for (let i = 0; i < pool.length; i += 1) {
			const c = pool[i]!;
			const sh = shingleSet(c.claim.normalized, 3);
			let maxSim = 0;
			for (const prev of selectedShingles) maxSim = Math.max(maxSim, jaccard(sh, prev));
			const mmr = c.score.utility - 0.5 * maxSim;
			if (mmr > bestScore) {
				bestScore = mmr;
				bestIdx = i;
			}
		}
		const picked = pool.splice(bestIdx, 1)[0]!;
		if (picked.score.utility < 0.05) {
			excluded.push({ claimId: picked.claim.claimId, reason: "below_floor", utility: picked.score.utility });
			stopReason = "below_floor";
			continue;
		}
		const cConflicts = input.conflicts.byClaimId.get(picked.claim.claimId) ?? [];
		const conflicted = input.conflicts.demoted.has(picked.claim.claimId) || input.conflicts.presented.has(picked.claim.claimId) || cConflicts.some((r) => r.unresolved);
		const section = sectionForClaim(picked.claim, conflicted);
		const sel: SelectedItem = {
			item: {
				schemaVersion: SCHEMA_VERSION.contextItem,
				itemId: `itm:${picked.claim.claimId.slice(4, 16)}`,
				kind: kindForClaim(picked.claim, conflicted),
				channel: "curated_memory",
				text: picked.claim.text,
				claimIds: [picked.claim.claimId],
				evidenceIds: picked.claim.evidenceIds,
				scope: picked.claim.scope,
				effectiveAt: picked.claim.effectiveAt,
				tokenCost: 0,
				section,
				score: picked.score,
				mandatory: section === "constraints" || conflicted,
			},
			candidate: picked,
			qualifications: cConflicts.map((c) => c.qualification),
			superseded: input.conflicts.demoted.has(picked.claim.claimId),
			conflicts: cConflicts,
		};
		const cost = estimateTokens(renderContextItemLine(sel));
		sel.item.tokenCost = cost;
		if (used + cost > limit) {
			excluded.push({ claimId: picked.claim.claimId, reason: "budget", utility: picked.score.utility });
			stopReason = "budget";
			partial = true;
			continue;
		}
		used += cost;
		items.push(sel);
		selectedShingles.push(shingleSet(picked.claim.normalized, 3));
	}

	const briefingId = `mnemosia-brief:${input.runId}`;
	const sections = new Map<string, string[]>();
	for (const s of items) {
		const list = sections.get(s.item.section) ?? [];
		list.push(renderContextItemLine(s));
		sections.set(s.item.section, list);
	}
	const mdParts: string[] = [
		`## Mnemosia Briefing (${partial ? "partial" : "complete"})`,
		`Objective: ${flattenXml(input.objective)}`,
		items.length === 0 ? "\n_No matching curated memories selected._" : "",
	];
	for (const [sec, lines] of sections) mdParts.push(`\n### ${sec}\n${lines.join("\n")}`);
	if (input.gaps.length > 0) mdParts.push(`\n### gaps\n${input.gaps.map((g) => `- ${g.sourceId}: ${flattenXml(g.detail)}`).join("\n")}`);
	const markdown = mdParts.filter(Boolean).join("\n");

	return {
		selection: {
			items,
			excluded,
			budget: { limit, used, remaining: Math.max(0, limit - used) },
			partial,
			gaps: [...input.gaps],
			stats: { stopReason },
		},
		briefing: {
			schemaVersion: SCHEMA_VERSION.briefing,
			briefing_id: briefingId,
			run_id: input.runId,
			status: partial ? "partial" : "complete",
			markdown,
			items: items.map((s) => s.item),
			tokens_used: used + FRAME_OVERHEAD,
			token_budget: input.budget,
		},
	};
}
