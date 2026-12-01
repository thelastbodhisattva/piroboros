// Single-engine linear-time thinking-step parser and semantic role classifier (MIT; see NOTICE).
import type { DerivedThinkingStep, ThinkingSemanticRole, ThinkingSourceBlock, ThinkingStepsMode } from "./types.ts";

const LIST_ITEM_RE = /^\s*(?:[-*+]\s+|\d+[.)]\s+|[a-z][.)]\s+)/i;
const HEADING_RE = /^\s{0,3}#{1,6}\s+/;
const LEADING_PHRASE_RE = /^(?:i\s+(?:need|should|want)\s+to|need\s+to|i(?:'m| am)\s+going\s+to|i(?:'ll| will)|let\s+me|let'?s|first,?\s+|next,?\s+|then,?\s+|now,?\s+|okay,?\s+)/i;
const STANDALONE_BOLD_RE = /^(\*\*|__)(.+?)\1$/;
const SEPARATOR_RE = /^[\s`~!@#$%^&*()_+=\-\[\]{}\|;:'",.<>/?·]+$/;
const NOISE_WORD_RE = /^(?:thinking|loading|working|running|processing|waiting|done|complete|completed|idle)(?:[ .…:-]+)?$/i;
const ARTIFACT_RE = /(?:\b[a-z0-9_-]+\.(?:ts|tsx|js|jsx|json|md|txt|yml|yaml|lock)\b|`[^`]+`|\b(?:npm|node|git|tsx|tsc)\b)/i;
const FAILURE_RE = /\b(failed|failure|error|errors|blocked|abort(?:ed)?|cannot|unable|did not complete|not completed|reverted|rollback|locked)\b/i;
const FAILURE_REF_RE = /\b(?:failure|failures|error|errors|issue|issues|problem|problems|warning|warnings)\s+(?:handling|rendering|renderer|case|cases|path|paths|state|states|logic|message|messages|copy|text|wording|semantics|classification|detection|cue|cues|recovery|fallback|branch|branches|surface|mode|modes|statement|matching|reproduction|steps?)\b/i;
const SUCCESS_RE = /\b(?:npm(?: run)? [a-z0-9:-]+|tests?|build|typecheck|lint|validation|suite|command)\s+(?:has\s+)?(?:passed|succeeded)\b|\b(?:passed|succeeded)\s+(?:after|once)\s+[^\n.]{0,80}\b(?:npm|test|build|typecheck|lint|validation|suite|command)\b/i;
const UNCERTAINTY_RE = /\b(?:whether|if|not sure|unsure|uncertain|unverified|not verified|haven'?t verified|maybe|might|may be|possibly|probably|seems|looks like|suspect|before I call this)\b/i;

const SUMMARY_MAX = 84;
const normalizeNewlines = (text: string): string => (text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text);
const collapseWs = (text: string): string => text.replace(/[ \t]+/g, " ").trim();
const stripMarker = (text: string): string => text.replace(HEADING_RE, "").replace(LIST_ITEM_RE, "").trim();

function stripEmphasis(text: string): string {
	if (!text.includes("*") && !text.includes("_")) return text;
	return text
		.replace(/(\*\*|__)(?=\S)([\s\S]{0,160}?\S)\1/g, "$2")
		.replace(/(^|[^\w/.-])\*(?=\S)([\s\S]{0,160}?\S)\*(?=[^\w/.-]|$)/g, "$1$2")
		.replace(/(^|[^\w/.-])_(?=\S)([\s\S]{0,160}?\S)_(?=[^\w/.-]|$)/g, "$1$2");
}

function isStandaloneHeadingLine(line: string): boolean {
	if (LIST_ITEM_RE.test(line)) return false;
	if (HEADING_RE.test(line)) return true;
	if (!STANDALONE_BOLD_RE.test(line)) return false;
	const stripped = stripEmphasis(stripMarker(line));
	return stripped.length > 0 && stripped.length <= 80 && !/[.!?]/.test(stripped);
}

export function splitThinkingIntoStepTexts(text: string): string[] {
	const normalized = normalizeNewlines(text).trim();
	if (!normalized) return [];
	const chunks = normalized.split(/\n{2,}/).map((c) => c.trim()).filter(Boolean);
	if (chunks.length === 0) return [];

	// Merge standalone headings into the following paragraph chunk.
	const merged: string[] = [];
	for (let i = 0; i < chunks.length; i += 1) {
		const c = chunks[i]!;
		const lines = c.split("\n").map((l) => l.trim()).filter(Boolean);
		if (lines.length === 1 && isStandaloneHeadingLine(lines[0]!) && i + 1 < chunks.length) {
			merged.push(`${c}\n\n${chunks[++i]!}`);
		} else {
			merged.push(c);
		}
	}

	const steps: string[] = [];
	for (const chunk of merged) {
		if (!chunk.includes("\n")) {
			steps.push(chunk);
			continue;
		}
		const lines = chunk.split("\n");
		let listCount = 0;
		for (const l of lines) if (LIST_ITEM_RE.test(l) && ++listCount >= 2) break;
		if (listCount < 2) {
			steps.push(chunk);
			continue;
		}
		let cur: string[] = [];
		for (const l of lines) {
			if (LIST_ITEM_RE.test(l) && cur.length > 0) {
				steps.push(cur.join("\n").trim());
				cur = [l];
			} else {
				cur.push(l);
			}
		}
		if (cur.length > 0) steps.push(cur.join("\n").trim());
	}
	return steps.filter(Boolean);
}

function summarizeStepText(text: string, fallback = "Reasoning step."): string {
	const lines = normalizeNewlines(text).split("\n").map((l) => collapseWs(stripEmphasis(stripMarker(l)))).filter((l) => l && !SEPARATOR_RE.test(l) && !NOISE_WORD_RE.test(l));
	if (lines.length === 0) return fallback;

	// Prefer line carrying explicit failure/success or file/command artifact; else clean first substantive line.
	const scored = lines.map((line, i) => ({
		line,
		score: (FAILURE_RE.test(line) && !FAILURE_REF_RE.test(line) ? 4 : 0) + (SUCCESS_RE.test(line) ? 3 : 0) + (ARTIFACT_RE.test(line) ? 2 : 0) + (i === 0 ? 1 : 0),
	}));
	scored.sort((a, b) => b.score - a.score);
	let chosen = scored[0]!.line;

	// Take first complete sentence if line has multiple sentences.
	const dotIdx = chosen.search(/[.!?](?:\s+|$)/);
	if (dotIdx > 12 && dotIdx <= SUMMARY_MAX) chosen = chosen.slice(0, dotIdx + 1);
	const stripped = chosen.replace(LEADING_PHRASE_RE, "").trim();
	if (stripped.length >= 12) chosen = stripped;
	chosen = chosen.charAt(0).toUpperCase() + chosen.slice(1);
	if (chosen.length > SUMMARY_MAX) {
		const cut = chosen.slice(0, SUMMARY_MAX - 1).replace(/\s+\S*$/u, "").trimEnd() || chosen.slice(0, SUMMARY_MAX - 1).trimEnd();
		chosen = `${cut.replace(/[.!?;:,]+$/g, "")}.`;
	} else if (!/[.!?…]$/.test(chosen)) {
		chosen = `${chosen.replace(/[.!?;:,]+$/g, "")}.`;
	}
	return chosen;
}

export function inferThinkingRole(text: string): ThinkingSemanticRole {
	const lower = normalizeNewlines(text).toLowerCase();
	const refOnly = FAILURE_REF_RE.test(lower) && !FAILURE_RE.test(lower.replace(FAILURE_REF_RE, ""));
	let best: ThinkingSemanticRole = "default";
	let bestScore = 0;
	const hit = (role: ThinkingSemanticRole, score: number) => {
		if (score > bestScore) { bestScore = score; best = role; }
	};
	hit("error", !refOnly && /\b(?:error|errors|fail|failed|failure|blocked|locked|cannot|unable|exception|bug|warning|debug|stack trace|traceback)\b/.test(lower) ? (/\bfix\b/.test(lower) ? 6 : 4) : 0);
	hit("compare", /\b(?:compare|comparison|versus|\bvs\b|trade-?off|alternative|option|weigh|choose between)\b/.test(lower) ? 4 : 0);
	hit("search", (/\b(?:search|grep|find|locate|lookup|browse|discover)\b/.test(lower) ? 3 : 0) + (/\b(?:list|describe)\b[^\n]{0,80}\btools?\b/.test(lower) ? 2 : 0));
	hit("inspect", /\b(?:inspect|examine|read|open|scan|review|trace|look at|understand|orient|connection)\b/.test(lower) ? 3 : 0);
	hit("plan", /\b(?:plan|planning|approach|strategy|outline|decide|figure out|map out|organize|break down)\b/.test(lower) ? 3 : 0);
	hit("write", (/\b(?:write|implement|patch|update|refactor|create|add|remove|rename|modify)\b/.test(lower) ? 3 : 0) + (/\bedit\b/.test(lower) ? 2 : 0));
	hit("verify", /\b(?:verify|verification|validate|validation|recheck|prove)\b/.test(lower) ? 4 : /\b(?:test|confirm)\b/.test(lower) ? 2 : /\b(?:check|ensure)\b/.test(lower) ? 1 : 0);
	return best;
}

export function iconForThinkingRole(role: ThinkingSemanticRole): string {
	switch (role) {
		case "inspect": return "◫";
		case "plan": return "◇";
		case "compare": return "↔";
		case "verify": return "✓";
		case "write": return "✎";
		case "search": return "⌕";
		case "error": return "!";
		default: return "·";
	}
}

const STEP_CACHE_CHARS = 512_000;
const stepCache = new Map<string, { summary: string; role: ThinkingSemanticRole; fail: boolean; ok: boolean; prio: number }>();
let stepCacheChars = 0;

function analyzeStep(stepText: string) {
	const hit = stepCache.get(stepText);
	if (hit !== undefined) {
		stepCache.delete(stepText);
		stepCache.set(stepText, hit);
		return hit;
	}
	const summary = summarizeStepText(stepText);
	const lower = stepText.toLowerCase();
	const fail = FAILURE_RE.test(lower) && !UNCERTAINTY_RE.test(lower) && !FAILURE_REF_RE.test(lower);
	const ok = !fail && SUCCESS_RE.test(lower) && !UNCERTAINTY_RE.test(lower);
	const prio = fail ? 4 : ok ? 3 : ARTIFACT_RE.test(stepText) ? 2 : 1;
	const entry = { summary, role: inferThinkingRole(`${summary}\n${stepText}`), fail, ok, prio };
	if (stepText.length <= STEP_CACHE_CHARS) {
		stepCache.set(stepText, entry);
		stepCacheChars += stepText.length;
		while (stepCacheChars > STEP_CACHE_CHARS) {
			const oldest = stepCache.keys().next().value as string;
			stepCache.delete(oldest);
			stepCacheChars -= oldest.length;
		}
	}
	return entry;
}

export function deriveThinkingSteps(blocks: ThinkingSourceBlock[]): DerivedThinkingStep[] {
	const steps: DerivedThinkingStep[] = [];
	blocks.forEach((block, blockIndex) => {
		if (block.redacted && !block.text.trim()) {
			const summary = "Reasoning is hidden by the provider.";
			steps.push({ id: `${block.contentIndex}-0`, contentIndex: block.contentIndex, blockIndex, stepIndex: 0, summary, body: summary, role: "default", icon: "·", baselineSummary: summary, challengerSummary: summary, summaryEvents: [], collapsedPriority: 0, hasExplicitFailure: false, hasExplicitSuccess: false });
			return;
		}
		splitThinkingIntoStepTexts(block.text).forEach((stepText, stepIndex) => {
			const info = analyzeStep(stepText);
			steps.push({
				id: `${block.contentIndex}-${stepIndex}`,
				contentIndex: block.contentIndex,
				blockIndex,
				stepIndex,
				summary: info.summary,
				body: stepText.trim(),
				role: info.role,
				icon: iconForThinkingRole(info.role),
				baselineSummary: info.summary,
				challengerSummary: info.summary,
				summaryEvents: [],
				collapsedPriority: info.prio,
				hasExplicitFailure: info.fail,
				hasExplicitSuccess: info.ok,
			});
		});
	});
	return steps;
}

export function parseThinkingMode(input: string): ThinkingStepsMode | undefined {
	const n = input.trim().toLowerCase();
	if (n === "collapsed" || n === "collapse" || n === "c") return "collapsed";
	if (n === "summary" || n === "summaries" || n === "s") return "summary";
	if (n === "expanded" || n === "expand" || n === "full" || n === "e") return "expanded";
	return undefined;
}
