// Consolidated Mnemosia bounded progressive multi-round retrieval (MIT; see NOTICE).
import { jaccard, shingleSet, tokenSet, type Briefing, type ConflictResolution, type SelectedItem } from "./select.ts";
import type { KnowledgeRequirement } from "./task.ts";
import type { OrchestrationResult } from "./orchestrator.ts";

export const RETRIEVAL_STOP_REASONS = [
	"SUFFICIENT_EVIDENCE",
	"SUFFICIENT_WITH_CAVEATS",
	"NO_ADDITIONAL_INFORMATION_GAIN",
	"BUDGET_EXHAUSTED",
	"DEADLINE_REACHED",
	"SOURCE_EXHAUSTED",
	"AUTHORIZATION_BLOCKED",
	"CLARIFICATION_REQUIRED",
] as const;
export type RetrievalStopReason = (typeof RETRIEVAL_STOP_REASONS)[number];
export type EvidenceCoverageLevel = "sufficient" | "partial" | "insufficient" | "not_required";
export type EvidenceCoverage = Record<string, EvidenceCoverageLevel>;

export interface EvidenceSufficiencyReport {
	overall_status: "sufficient" | "sufficient_with_caveats" | "insufficient";
	coverage: EvidenceCoverage;
	unresolved_gaps: string[];
	risk_of_proceeding: "low" | "medium" | "high";
	rounds_completed: number;
	total_tokens_spent: number;
}

export interface RetrievalRoundRecord {
	round: number;
	candidatesEvaluated: number;
	newClaims: number;
	infoGainScore: number;
	stopCheck: { shouldStop: boolean; reason?: RetrievalStopReason };
}

export interface ProgressiveRetrievalResult {
	finalBriefing: Briefing;
	sufficiency: EvidenceSufficiencyReport;
	rounds: RetrievalRoundRecord[];
	totalCandidates: number;
}

export interface ProgressiveConfig {
	maxRounds: number;
	budgetPerRoundRatio: number;
}

export const INFO_GAIN_FLOOR = 0.02;

export function evaluateCoverage(requirements: readonly KnowledgeRequirement[], selectedItems: readonly SelectedItem[]): EvidenceCoverage {
	const coverage: EvidenceCoverage = {};
	const texts = selectedItems.map((s) => s.item.text.toLowerCase());
	for (const req of requirements) {
		if (req.queryHints.length === 0) {
			coverage[req.id] = "not_required";
			continue;
		}
		const hintHit = req.queryHints.some((hint) => {
			const h = hint.toLowerCase();
			return texts.some((t) => t.includes(h));
		});
		coverage[req.id] = hintHit ? "sufficient" : "insufficient";
	}
	return coverage;
}

export function evaluateSufficiency(
	requirements: readonly KnowledgeRequirement[],
	selectedItems: readonly SelectedItem[],
	conflicts: ConflictResolution | null,
): EvidenceSufficiencyReport {
	const coverage = evaluateCoverage(requirements, selectedItems);
	const unresolvedGaps = requirements.filter((r) => coverage[r.id] === "insufficient").map((r) => r.id);
	const hasUnresolvedHigh = requirements.some((r) => r.priority === "high" && coverage[r.id] === "insufficient");
	const hasConflicts = conflicts !== null && conflicts.records.some((r) => r.unresolved);
	const overall: EvidenceSufficiencyReport["overall_status"] = hasUnresolvedHigh
		? "insufficient"
		: unresolvedGaps.length > 0 || hasConflicts
			? "sufficient_with_caveats"
			: "sufficient";
	return {
		overall_status: overall,
		coverage,
		unresolved_gaps: unresolvedGaps,
		risk_of_proceeding: overall === "sufficient" ? "low" : overall === "sufficient_with_caveats" ? "medium" : "high",
		rounds_completed: 0,
		total_tokens_spent: 0,
	};
}

export function estimateInformationGain(newText: string, existingTexts: readonly string[]): number {
	const trimmed = newText.trim();
	if (!trimmed) return 0;
	if (existingTexts.length === 0) return 1;
	const newShingles = shingleSet(trimmed, 3);
	let maxOverlap = 0;
	for (const ex of existingTexts) maxOverlap = Math.max(maxOverlap, jaccard(newShingles, shingleSet(ex, 3)));
	const novelty = 1 - maxOverlap;
	const existingTokens = new Set<string>();
	for (const ex of existingTexts) for (const t of tokenSet(ex)) existingTokens.add(t);
	const newTokens = tokenSet(trimmed);
	let unseen = 0;
	for (const t of newTokens) if (!existingTokens.has(t)) unseen += 1;
	return Number(((novelty * 0.7) + ((newTokens.size === 0 ? 0 : unseen / newTokens.size) * 0.3)).toFixed(6));
}

export function runProgressiveRetrieval(
	orchestrateFn: (round: number, gapTerms?: string[], traversalTerms?: string[]) => OrchestrationResult,
	requirements: readonly KnowledgeRequirement[],
	config: ProgressiveConfig,
): ProgressiveRetrievalResult {
	const rawMax = Number.isFinite(config.maxRounds) ? Math.floor(config.maxRounds) : 1;
	const maxRounds = Math.min(8, Math.max(1, rawMax));
	const rounds: RetrievalRoundRecord[] = [];
	const results: OrchestrationResult[] = [];
	const statuses: EvidenceSufficiencyReport["overall_status"][] = [];
	const mergedItems = new Map<string, SelectedItem>();
	const seenClaims = new Map<string, string>();
	let totalCandidates = 0;
	let totalTokensSpent = 0;
	let bestIndex = -1;
	let bestRank = -1;
	const rankOf = { insufficient: 0, sufficient_with_caveats: 1, sufficient: 2 } as const;

	for (let round = 0; round < maxRounds; round += 1) {
		const gapTerms = round === 0 ? undefined : requirements.filter((r) => evaluateCoverage([r], [...mergedItems.values()])[r.id] !== "sufficient").flatMap((r) => r.queryHints).slice(0, 6);
		const result = orchestrateFn(round, gapTerms, []);
		results.push(result);
		totalCandidates += result.candidates.length;
		totalTokensSpent += result.selection?.budget.used ?? 0;

		for (const entry of result.selection?.items ?? []) {
			if (!mergedItems.has(entry.item.itemId)) mergedItems.set(entry.item.itemId, entry);
		}
		const priorTexts = [...seenClaims.values()];
		const newTexts: string[] = [];
		for (const c of result.candidates) {
			if (seenClaims.has(c.claim.claimId)) continue;
			seenClaims.set(c.claim.claimId, c.claim.text);
			newTexts.push(c.claim.text);
		}

		const suff = evaluateSufficiency(requirements, [...mergedItems.values()], result.conflicts);
		statuses.push(suff.overall_status);
		if (result.delivered && rankOf[suff.overall_status] >= bestRank) {
			bestRank = rankOf[suff.overall_status];
			bestIndex = results.length - 1;
		}

		const gain = round === 0 ? 1 : estimateInformationGain(newTexts.join("\n"), priorTexts);
		let shouldStop = true;
		let reason: RetrievalStopReason | undefined;
		if (result.outcome === "CLARIFICATION_REQUIRED") reason = "CLARIFICATION_REQUIRED";
		else if (result.outcome === "INSUFFICIENT_AUTHORIZATION") reason = "AUTHORIZATION_BLOCKED";
		else if (suff.overall_status === "sufficient") reason = "SUFFICIENT_EVIDENCE";
		else if (suff.overall_status === "sufficient_with_caveats") reason = "SUFFICIENT_WITH_CAVEATS";
		else if (result.gaps.some((g) => g.reason === "deadline")) reason = "DEADLINE_REACHED";
		else if (round > 0 && newTexts.length === 0) reason = "SOURCE_EXHAUSTED";
		else if (round > 0 && gain <= INFO_GAIN_FLOOR) reason = "NO_ADDITIONAL_INFORMATION_GAIN";
		else if (result.selection?.stats.stopReason === "budget") reason = "BUDGET_EXHAUSTED";
		else if (round + 1 < maxRounds) shouldStop = false;

		rounds.push({ round, candidatesEvaluated: result.candidates.length, newClaims: newTexts.length, infoGainScore: gain, stopCheck: { shouldStop, ...(reason === undefined ? {} : { reason }) } });
		if (shouldStop) break;
	}

	const finalResult = bestIndex >= 0 ? results[bestIndex] : results[results.length - 1];
	if (finalResult?.briefing == null) {
		const fallback = evaluateSufficiency(requirements, [], finalResult?.conflicts ?? null);
		return {
			finalBriefing: null as unknown as Briefing,
			sufficiency: { ...fallback, rounds_completed: rounds.length, total_tokens_spent: totalTokensSpent },
			rounds,
			totalCandidates,
		};
	}
	const deliveredSuff = evaluateSufficiency(requirements, finalResult.selection?.items ?? [], finalResult.conflicts);
	return {
		finalBriefing: finalResult.briefing,
		sufficiency: { ...deliveredSuff, rounds_completed: rounds.length, total_tokens_spent: totalTokensSpent },
		rounds,
		totalCandidates,
	};
}
