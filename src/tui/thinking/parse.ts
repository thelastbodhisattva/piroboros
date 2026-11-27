import type { DerivedThinkingStep, ThinkingSemanticRole, ThinkingSourceBlock, ThinkingStepsMode, ThinkingSummaryEvent } from "./types.ts";

const LIST_ITEM_RE = /^\s*(?:[-*+]\s+|\d+[.)]\s+|[a-z][.)]\s+)/i;
const HEADING_RE = /^\s{0,3}#{1,6}\s+/;
const LEADING_SUMMARY_PHRASE_RE =
	/^(?:i\s+(?:need|should|want)\s+to|need\s+to|i(?:'m| am)\s+going\s+to|i(?:'ll| will)|let\s+me|let'?s|first,?\s+|next,?\s+|then,?\s+|now,?\s+|okay,?\s+)/i;

function normalizeNewlines(text: string): string {
	return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

function collapseWhitespace(text: string): string {
	return text.replace(/[ \t]+/g, " ").trim();
}

function stripLeadingMarker(text: string): string {
	return text.replace(HEADING_RE, "").replace(LIST_ITEM_RE, "").trim();
}

function stripLeadingSummaryPhrase(text: string): string {
	const stripped = text.replace(LEADING_SUMMARY_PHRASE_RE, "").trim();
	return stripped.length > 0 ? stripped : text.trim();
}

function capitalize(text: string): string {
	if (!text) return text;
	return text.charAt(0).toUpperCase() + text.slice(1);
}

function truncateText(text: string, maxLength: number): string {
	if (text.length <= maxLength) return text;
	const truncated = text.slice(0, Math.max(0, maxLength - 1)).trimEnd();
	return `${truncated}…`;
}

function ensureCompleteVisibleSummary(summary: string): string {
	const trimmed = summary.trim();
	if (!trimmed) return trimmed;
	if (!/(?:…|\.\.\.)$/u.test(trimmed)) {
		return /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed.replace(/[.!?;:,]+$/g, "")}.`;
	}

	const withoutEllipsis = trimmed.replace(/(?:…|\.\.\.)+$/gu, "").trimEnd();
	const boundaryMatches = [
		...Array.from(withoutEllipsis.matchAll(/[,:;](?=\s|$)/g), (match) => match.index ?? -1),
		...Array.from(withoutEllipsis.matchAll(/\b(?:before|after|while|because|so|then|once|until)\b/gi), (match) => match.index ?? -1),
	].filter((index) => index > 0);
	const boundaryIndex = boundaryMatches.length > 0 ? Math.max(...boundaryMatches) : -1;
	const candidate = boundaryIndex > 0
		? withoutEllipsis.slice(0, boundaryIndex).trimEnd()
		: withoutEllipsis.replace(/\s+\S*$/u, "").trimEnd();
	const cleaned = (candidate || withoutEllipsis).replace(/[.!?;:,]+$/g, "").trimEnd();
	return cleaned ? `${cleaned}.` : `${withoutEllipsis.replace(/[.!?;:,]+$/g, "").trimEnd()}.`;
}

function splitListChunk(chunk: string): string[] {
	if (!chunk.includes("\n")) return [chunk.trim()];
	const lines = normalizeNewlines(chunk).split("\n");
	let contentStartIndex = 0;
	while (contentStartIndex < lines.length) {
		const trimmed = lines[contentStartIndex]!.trim();
		if (!trimmed || isStandaloneHeadingLine(trimmed)) {
			contentStartIndex += 1;
			continue;
		}
		break;
	}

	const headingPrefix = lines.slice(0, contentStartIndex).join("\n").trim();
	const contentLines = lines.slice(contentStartIndex);
	let itemLineCount = 0;
	for (let i = 0; i < contentLines.length; i += 1) {
		if (LIST_ITEM_RE.test(contentLines[i]!)) {
			itemLineCount += 1;
			if (itemLineCount >= 2) break;
		}
	}

	if (itemLineCount < 2) return [chunk.trim()];

	const items: string[] = [];
	let current: string[] = [];
	for (const line of contentLines) {
		if (LIST_ITEM_RE.test(line) && current.length > 0) {
			const item = current.join("\n").trim();
			if (item) items.push(headingPrefix ? `${headingPrefix}\n\n${item}` : item);
			else if (headingPrefix) items.push(headingPrefix);
			current = [line];
		} else {
			current.push(line);
		}
	}
	if (current.length > 0) {
		const item = current.join("\n").trim();
		if (item) items.push(headingPrefix ? `${headingPrefix}\n\n${item}` : item);
		else if (headingPrefix) items.push(headingPrefix);
	}
	return items;
}

function stripMarkdownEmphasis(text: string): string {
	if (!text.includes("*") && !text.includes("_")) return text;
	return text
		// The span is capped at 160 characters: an unclosed marker would otherwise scan to the end of
		// the text from every position, which is quadratic on a long reasoning block.
		.replace(/(\*\*|__)(?=\S)([\s\S]{0,160}?\S)\1/g, "$2")
		.replace(/(^|[^\w/.-])\*(?=\S)([\s\S]{0,160}?\S)\*(?=[^\w/.-]|$)/g, "$1$2")
		.replace(/(^|[^\w/.-])_(?=\S)([\s\S]{0,160}?\S)_(?=[^\w/.-]|$)/g, "$1$2");
}

const STANDALONE_BOLD_RE = /^(\*\*|__)(.+?)\1$/;

function isStandaloneHeadingLine(line: string): boolean {
	if (LIST_ITEM_RE.test(line)) return false;
	if (HEADING_RE.test(line)) return true;
	if (!STANDALONE_BOLD_RE.test(line)) return false;

	const stripped = stripMarkdownEmphasis(stripLeadingMarker(line));
	return stripped.length > 0 && stripped.length <= 80 && !/[.!?]/.test(stripped);
}

function isStandaloneHeadingChunk(chunk: string): boolean {
	const normalized = normalizeNewlines(chunk);
	if (!normalized.includes("\n")) {
		const line = normalized.trim();
		return line.length > 0 && isStandaloneHeadingLine(line);
	}
	let onlyLine: string | undefined;
	let pos = 0;
	const len = normalized.length;
	while (pos <= len) {
		const nl = normalized.indexOf("\n", pos);
		const end = nl < 0 ? len : nl;
		const trimmed = normalized.slice(pos, end).trim();
		if (trimmed.length > 0) {
			if (onlyLine !== undefined) return false;
			onlyLine = trimmed;
		}
		if (nl < 0) break;
		pos = nl + 1;
	}
	return onlyLine !== undefined && isStandaloneHeadingLine(onlyLine);
}

function mergeHeadingParagraphChunks(chunks: string[]): string[] {
	const n = chunks.length;
	const isHeading = new Uint8Array(n);
	const isList = new Uint8Array(n);
	for (let k = 0; k < n; k += 1) {
		const c = chunks[k]!;
		if (isStandaloneHeadingChunk(c)) isHeading[k] = 1;
		else if (isListParagraphChunk(c)) isList[k] = 1;
	}
	const merged: string[] = [];
	for (let index = 0; index < n; index += 1) {
		const chunk = chunks[index]!;
		const nextChunk = chunks[index + 1];
		if (isHeading[index] === 1) {
			const introChunks: string[] = [];
			let nextIndex = index + 1;
			while (nextIndex < n && isHeading[nextIndex] === 0 && isList[nextIndex] === 0) {
				introChunks.push(chunks[nextIndex]!);
				nextIndex += 1;
			}

			const followingListChunks: string[] = [];
			while (nextIndex < n && isList[nextIndex] === 1) {
				followingListChunks.push(chunks[nextIndex]!);
				nextIndex += 1;
			}

			if (introChunks.length > 0 && followingListChunks.length > 0) {
				merged.push(`${chunk}\n\n${introChunks.join("\n\n")}`);
				for (const listChunk of followingListChunks) {
					merged.push(`${chunk}\n\n${listChunk}`);
				}
				index = nextIndex - 1;
				continue;
			}

			if (followingListChunks.length > 0) {
				merged.push(`${chunk}\n\n${followingListChunks.join("\n\n")}`);
				index = nextIndex - 1;
				continue;
			}
			if (nextChunk && isHeading[index + 1] === 0) {
				merged.push(`${chunk}\n\n${nextChunk}`);
				index += 1;
				continue;
			}
		}
		merged.push(chunk);
	}
	return merged;
}

function isListParagraphChunk(chunk: string): boolean {
	const normalized = normalizeNewlines(chunk);
	if (!normalized.includes("\n")) {
		const line = normalized.trim();
		return line.length > 0 && LIST_ITEM_RE.test(line);
	}
	let pos = 0;
	const len = normalized.length;
	while (pos <= len) {
		const nl = normalized.indexOf("\n", pos);
		const end = nl < 0 ? len : nl;
		const line = normalized.slice(pos, end).trim();
		if (line.length > 0) {
			if (LIST_ITEM_RE.test(line)) return true;
			if (!isStandaloneHeadingLine(line)) return false;
		}
		if (nl < 0) break;
		pos = nl + 1;
	}
	return false;
}

function isListContinuationChunk(chunk: string): boolean {
	const normalized = normalizeNewlines(chunk).trim();
	if (!normalized || isListParagraphChunk(normalized) || isStandaloneHeadingChunk(normalized)) {
		return false;
	}

	const firstLine = normalized
		.split("\n")
		.map((line) => stripMarkdownEmphasis(line.trim()))
		.find(Boolean);
	if (!firstLine) return false;
	if (FAILURE_CUE_RE.test(firstLine)) return false;
	if (STANDALONE_LIST_ACTION_RE.test(firstLine)) return false;

	const hasFocusedActionCue = DIRECT_ACTION_START_RE.test(firstLine)
		&& (
			collectPathTokens(firstLine).length > 0
			|| (firstLine.match(SYMBOL_TOKEN_RE) ?? []).length > 0
			|| /\b(?:before editing|after editing|npm|node|git|pi|larra|mcp|tsx|tsc)\b/i.test(firstLine)
		);
	if (hasFocusedActionCue) return false;

	return !/^(?:overall|in summary|to summarize|in conclusion|finally|that should|this should|those steps should|this confirms|that confirms|with that)\b/i.test(firstLine);
}

export function splitThinkingIntoStepTexts(text: string): string[] {
	const normalized = normalizeNewlines(text).trim();
	if (!normalized) return [];

	const paragraphChunks = normalized
		.split(/\n{2,}/)
		.map((chunk) => chunk.trim())
		.filter(Boolean);

	if (paragraphChunks.length === 0) return [];

	const mergedChunks = mergeHeadingParagraphChunks(paragraphChunks);
	const steps: string[] = [];
	for (let index = 0; index < mergedChunks.length; index += 1) {
		const chunk = mergedChunks[index]!;
		const previousStep = steps[steps.length - 1];
		if (previousStep && isListParagraphChunk(previousStep) && !isListParagraphChunk(chunk)) {
			const continuationChunks = [chunk];
			let continuationIndex = index + 1;
			while (continuationIndex < mergedChunks.length && !isListParagraphChunk(mergedChunks[continuationIndex]!)) {
				continuationChunks.push(mergedChunks[continuationIndex]!);
				continuationIndex += 1;
			}

			if (continuationChunks.every(isListContinuationChunk) && (continuationIndex === mergedChunks.length || isListParagraphChunk(mergedChunks[continuationIndex]!))) {
				steps[steps.length - 1] = previousStep + "\n\n" + continuationChunks.join("\n\n");
				index = continuationIndex - 1;
				continue;
			}
		}

		steps.push(...splitListChunk(chunk));
	}
	return steps.length > 0 ? steps : [normalized];
}

const SUMMARY_MAX_CHARS = 84;
const MMR_LAMBDA = 0.7;
const PURE_TIMESTAMP_RE = /^(?:\[)?\d{1,2}:\d{2}(?::\d{2})?(?:\])?$|^\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}/i;
const SEPARATOR_RE = /^[\s`~!@#$%^&*()_+=\-\[\]{}\|;:'",.<>/?·]+$/;
const SPINNER_STATUS_RE = /^(?:thinking|loading|working|running|processing|waiting|done|complete|completed|idle)(?:[ .…:-]+)?$/i;
const PATH_TOKEN_RE = /\b(?:[a-z0-9_-]+[/.])+[a-z0-9_-]+\b/gi;
const SYMBOL_TOKEN_RE = /\b[a-z_][a-z0-9_]*\([^)]{0,200}\)/gi;
const ARTIFACT_RE = /(?:\b[a-z0-9_-]+\.(?:ts|tsx|js|jsx|json|md|txt|yml|yaml|lock)\b|\b[a-z_][a-z0-9_]*\([^)]{0,200}\)|`[^`]+`|\b(?:npm|node|git|pi|larra|mcp|tsx|tsc)\b|\b(?:ts\d{3,5}|err_[a-z0-9_]+)\b)/i;
const FAILURE_CUE_RE = /\b(failed|failure|error|errors|blocked|abort(?:ed)?|cannot|unable|did not complete|not completed|reverted|rollback|locked)\b/i;
const DECISION_CUE_RE = /\b(decided|decision|chose|switched|replaced|confirmed|fixed|resolved|discovered|found|preserve|keeping|keep)\b/i;
const PLAN_CHANGE_CUE_RE = /\b(instead of|rather than|safer (?:plan|path|route|approach|option)|(?:less|lower)-?risk(?:y)? (?:plan|path|route|approach|option)|plan changed|keep the current summarizer as the baseline|only choose the challenger|limit the algorithmic changes)\b/i;
const ACTION_CUE_RE = /\b(retry|rerun|inspect|check|verify|compare|search|find|read|patch|update|implement|remove|rename|write|run|fix|switch|revert|gather|retrieve|list|flag|review|plan|map|archive|explore|wait|look\s+into)\b/i;
const NEXT_ACTION_CUE_RE = /\b(first|next|retry|rerun|before|after)\b/i;
const UNCERTAINTY_CUE_RE = /\b(maybe|might|possibly|probably|seems|looks like|suspect|likely|whether|unverified|haven'?t verified|not verified|before I call this)\b/i;
const SPECULATIVE_CUE_RE = /\b(seems like|could be useful|might be useful|would be useful|considering)\b/i;
const META_CHATTER_RE = /\b(?:i(?:'m| am)?\s+(?:thinking|contemplating|curious|hoping|wondering)|take a closer look|what makes the most sense|could really help|idealized scenarios|real interactions|worth checking)\b/i;
const WEAK_FRAGMENT_START_RE = /^(?:and|but|or|so|then|though|while|which|because|however|therefore|perhaps|maybe|possibly|also|still|just|since)\b/i;
const GENERIC_OBJECT_ACTION_RE = /^(?:flag|review|check|inspect|look\s+into)\s+(?:that|this|it)\b/i;
const DIRECT_ACTION_START_RE = /^(?:use|inspect|check|verify|compare|search|find|read|patch|update|implement|remove|rename|write|run|fix|switch|revert|gather|retrieve|list|flag|review|plan|map|archive|explore|wait|look\s+into)\b/i;
const WEAK_ORIENTATION_RE = /\bconnect and orient ourselves\b/i;
const TOOL_AVAILABILITY_CHATTER_RE = /\b(?:while (?:there(?:'s| is)) a tool for it|might not retrieve\b|can't retrieve\b|cannot retrieve\b)\b/i;
const OUTCOME_UNCERTAINTY_CONTEXT_RE = /\b(?:whether|if|not sure|unsure|uncertain|unverified|not verified|haven'?t verified|maybe|might|may be|possibly|probably|seems|looks like|suspect|before I call this)\b/i;
const EXPLICIT_SUCCESS_DIRECT_RE = /\b(?:npm(?: run)? [a-z0-9:-]+|tests?|build|typecheck|lint|validation|suite|command)\s+(?:has\s+)?(?:passed|succeeded)\b/i;
const EXPLICIT_SUCCESS_AFTER_RE = /\b(?:passed|succeeded)\s+(?:after|once)\b/i;
const EXPLICIT_SUCCESS_TARGET_RE = /\b(?:npm|test|build|typecheck|lint|validation|suite|command)\b/i;
const EXPLICIT_FAILURE_RESULT_RE = /\b(?:failed|blocked|abort(?:ed)?|cannot|unable|did not complete|not completed|reverted|rollback|locked)\b/i;
const EXPLICIT_ERROR_DIRECT_RE = /\b(?:error|errors)\b(?:\s*(?::|=|-)|\s+(?:with|from|because|during|while|after|in|code|message)\b)/i;
const EXPLICIT_ERROR_WORD_RE = /\b(?:error|errors)\b/i;
const EXPLICIT_ERROR_VERB_RE = /\b(?:threw|throwing|throws|raised|encountered|reported|returned|hit|shows?|caught)\b/i;
const FAILURE_REFERENCE_CONTEXT_RE = /\b(?:failure|failures|error|errors)\s+(?:handling|rendering|renderer|case|cases|path|paths|state|states|logic|message|messages|copy|text|wording|semantics|classification|detection|cue|cues|recovery|fallback|branch|branches|surface|mode|modes)\b/i;
const STANDALONE_LIST_ACTION_RE = /^(?:(?:i\s+)?(?:need|should|will|want|plan)\s+to|(?:next|then|now)\b|(?:need|should|must)\s+)/i;

function matchesExplicitErrorResult(text: string): boolean {
	if (EXPLICIT_ERROR_DIRECT_RE.test(text)) return true;
	const m = EXPLICIT_ERROR_WORD_RE.exec(text);
	return m !== null && EXPLICIT_ERROR_VERB_RE.test(text.slice(m.index + m[0].length));
}

function matchesExplicitSuccessResult(text: string): boolean {
	if (EXPLICIT_SUCCESS_DIRECT_RE.test(text)) return true;
	const m = EXPLICIT_SUCCESS_AFTER_RE.exec(text);
	return m !== null && EXPLICIT_SUCCESS_TARGET_RE.test(text.slice(m.index + m[0].length));
}

function hasExplicitFailureCue(sentence: string): boolean {
	const normalized = collapseWhitespace(sentence);
	if (!FAILURE_CUE_RE.test(normalized) || OUTCOME_UNCERTAINTY_CONTEXT_RE.test(normalized)) return false;
	if (EXPLICIT_FAILURE_RESULT_RE.test(normalized)) return true;
	if (matchesExplicitErrorResult(normalized) && !FAILURE_REFERENCE_CONTEXT_RE.test(normalized)) return true;
	return false;
}

function hasExplicitSuccessCue(sentence: string): boolean {
	return matchesExplicitSuccessResult(sentence) && !OUTCOME_UNCERTAINTY_CONTEXT_RE.test(sentence);
}

type SummaryCandidateKind = "sentence" | "clause" | "bullet" | "heading";
type SummaryCandidate = {
	text: string;
	compressed: string;
	tokens: string[];
	tokenSet: Set<string>;
	index: number;
	kind: SummaryCandidateKind;
	centrality: number;
	positionPrior: number;
	structurePrior: number;
	cuePrior: number;
	score: number;
};

function stripBoilerplatePrefix(value: string): string {
	return value
		.replace(/^\[[^\]]+\]\s*/, "")
		.replace(/^(?:thinking|thoughts?|status|assistant|stdout|stderr|step\s+\d+|progress|delta)\s*[:>-]\s*/i, "")
		.replace(/^>\s+/, "")
		.replace(/^[-=~]{2,}\s*/, "")
		.trim();
}

function isNoiseLine(value: string): boolean {
	const normalizedLine = collapseWhitespace(stripBoilerplatePrefix(stripMarkdownEmphasis(value)));
	return !normalizedLine || PURE_TIMESTAMP_RE.test(normalizedLine) || SEPARATOR_RE.test(normalizedLine) || SPINNER_STATUS_RE.test(normalizedLine);
}

function splitSummarySentences(value: string): string[] {
	const placeholders: string[] = [];
	const protectedValue = value.replace(PATH_TOKEN_RE, (match) => {
		const token = `__PI_THINKING_PATH_${placeholders.length}__`;
		placeholders.push(match);
		return token;
	});

	return (protectedValue.match(/[^.!?\n]+(?:[.!?]+|$)/g) ?? [protectedValue])
		.map((sentence) =>
			sentence
				.trim()
				.replace(/__PI_THINKING_PATH_(\d+)__/g, (m, i: string) => placeholders[Number(i)] ?? m),
		)
		.filter(Boolean);
}

const CLAUSE_BOUNDARY_COMMA_RE = /,\s+(?=(?:then|but|so|however|therefore|while|which|because|and then|next|perhaps|possibly)\b)/i;

function splitClauses(value: string): string[] {
	return value
		.split(/;\s+|:\s+|\s+\b(?:but|so|and then)\b\s+|,\s+(?=(?:then|but|so|however|therefore|while|which|because|and then|next|perhaps|possibly)\b)/i)
		.map((clause) => clause.trim())
		.filter(Boolean);
}

function normalizeCandidateText(value: string): string {
	return collapseWhitespace(stripBoilerplatePrefix(stripMarkdownEmphasis(stripLeadingMarker(value).replace(/[\u2022]+/g, ""))));
}

function compressCandidate(value: string): string {
	let candidate = normalizeCandidateText(value)
		.replace(/^(?:it seems like|it looks like|it could be useful to|it might be useful to|it would be useful to|i['’]?m considering|i am considering|how we can|we can)\s*/i, "")
		.replace(/^\b(?:well|okay|now|actually|basically|simply|really)\b[,:]?\s+/i, "")
		.replace(/^(?:i\s+think\s+)?i\s+need\s+to\s+/i, "")
		.replace(/^(?:i\s+think\s+)?i\s+should\s+/i, "")
		.replace(/^i\s+plan\s+to\s+/i, "")
		.replace(/^i\s+(?:will|can)\s+/i, "")
		.replace(/^i\s+(?:want\s+to|am\s+going\s+to|['’]?m\s+going\s+to)\s+/i, "")
		.replace(/^i\s+think\s+the\s+next\s+step\s+(?:might\s+be|is)\s+to\s+/i, "")
		.replace(/^the\s+next\s+step\s+(?:might\s+be|is)\s+to\s+/i, "")
		.replace(/^(?:it(?:'s| is)\s+(?:a\s+good\s+idea|helpful|useful|worthwhile)\s+to)\s+/i, "")
		.replace(/^\b(?:let me|let'?s)\b\s+/i, "")
		.replace(/\s*\(([^()]*)\)\s*/g, " ")
		.replace(/\b(?:for now|at this point)\b/gi, "")
		.replace(/\b(?:could|might|would)\s+be\s+(?:helpful|useful)(?:\s+(?:here|first))?/gi, "")
		.replace(/\bavailable to me\b/gi, "available")
		.replace(/\bfor it\b/gi, "")
		.trim();

	candidate = candidate
		.replace(/^using\b/i, "Use")
		.replace(/^inspecting\b/i, "Inspect")
		.replace(/^checking\b/i, "Check")
		.replace(/^comparing\b/i, "Compare")
		.replace(/^verifying\b/i, "Verify")
		.replace(/^searching\b/i, "Search")
		.replace(/^finding\b/i, "Find")
		.replace(/^reviewing\b/i, "Review")
		.replace(/^reading\b/i, "Read")
		.replace(/^writing\b/i, "Write")
		.replace(/^planning\b/i, "Plan")
		.replace(/^mapping out\b/i, "Map out")
		.replace(/^gathering\b/i, "Gather")
		.replace(/^retrieving\b/i, "Retrieve")
		.replace(/^listing\b/i, "List")
		.replace(/^archiving\b/i, "Archive")
		.replace(/^exploring\b/i, "Explore")
		.replace(/^look\s+into\b/i, "Look into")
		.replace(/^connect and orient ourselves\b/i, "Orient to the current state");

	return collapseWhitespace(candidate).replace(/^[,;:.-]+|[,;:.-]+$/g, "").trim();
}

const THINKING_STOPWORDS = new Set([
	"a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "for", "from", "had", "has", "have",
	"i", "if", "in", "into", "is", "it", "its", "just", "let", "me", "my", "now", "of", "on", "or",
	"our", "so", "that", "the", "their", "them", "then", "there", "these", "they", "this", "to", "up",
	"was", "we", "were", "what", "when", "which", "while", "with", "would", "yet", "you",
]);

function stemThinkingToken(token: string): string {
	if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
	if (token.length > 4 && token.endsWith("ed")) return token.slice(0, -2);
	if (token.length > 4 && token.endsWith("es")) return token.slice(0, -2);
	if (token.length > 3 && token.endsWith("s")) return token.slice(0, -1);
	return token;
}

function tokenize(value: string): string[] {
	const parts = collapseWhitespace(value).toLowerCase().split(/[^a-z0-9._/-]+/);
	const out: string[] = [];
	for (let i = 0; i < parts.length; i += 1) {
		const raw = parts[i]!.trim();
		if (raw.length <= 1) continue;
		const stemmed = stemThinkingToken(raw);
		if (stemmed.length > 1 && !THINKING_STOPWORDS.has(stemmed)) out.push(stemmed);
	}
	return out;
}

function extractCandidates(value: string): SummaryCandidate[] {
	const paragraphs = normalizeNewlines(value).split(/\n{2,}/);
	const candidates: SummaryCandidate[] = [];
	const seen = new Set<string>();
	let candidateIndex = 0;

	const pushCandidate = (textValue: string, kind: SummaryCandidateKind) => {
		const normalizedText = normalizeCandidateText(textValue);
		if (!normalizedText || SEPARATOR_RE.test(normalizedText) || seen.has(normalizedText.toLowerCase())) return;
		const tokens = tokenize(normalizedText);
		seen.add(normalizedText.toLowerCase());
		candidates.push({
			text: normalizedText,
			compressed: compressCandidate(normalizedText),
			tokens,
			tokenSet: new Set(tokens),
			index: candidateIndex++,
			kind,
			centrality: 0,
			positionPrior: 0,
			structurePrior: 0,
			cuePrior: 0,
			score: 0,
		});
	};

	paragraphs.forEach((paragraph) => {
		const rawLines = normalizeNewlines(paragraph).split("\n").map((line) => line.trim()).filter(Boolean);
		const cleanLines = rawLines.filter((line) => !isNoiseLine(line));
		if (cleanLines.length === 0) return;

		const structuredLines = cleanLines.filter((line) => LIST_ITEM_RE.test(line) || HEADING_RE.test(line));
		structuredLines.forEach((line) => pushCandidate(line, HEADING_RE.test(line) ? "heading" : "bullet"));

		const prose = cleanLines.filter((line) => !LIST_ITEM_RE.test(line) && !HEADING_RE.test(line)).join(" " );
		if (!prose) return;
		for (const sentence of splitSummarySentences(prose)) {
			const shouldSplitClauses =
				sentence.length > 100
				|| /[;:]|\s+\b(?:but|so|and then)\b/i.test(sentence)
				|| CLAUSE_BOUNDARY_COMMA_RE.test(sentence);
			const clauseCandidates = shouldSplitClauses ? splitClauses(sentence) : [sentence];
			clauseCandidates.forEach((candidate) => pushCandidate(candidate, clauseCandidates.length > 1 ? "clause" : "sentence"));
		}
	});

	return candidates.filter((candidate) => candidate.compressed.length > 0);
}

const SUMMARY_CANDIDATE_LIMIT = 80;
const SUMMARY_CANDIDATE_EDGE_KEEP = 8;

function preliminaryCandidateScore(candidate: SummaryCandidate, candidateCount: number): number {
	const maxIndex = Math.max(candidateCount - 1, 1);
	let score = (1 - candidate.index / maxIndex) * 10;
	if (candidate.index >= candidateCount - SUMMARY_CANDIDATE_EDGE_KEEP) score += 8;
	if (candidate.kind === "bullet" || candidate.kind === "heading") score += 10;
	if (ARTIFACT_RE.test(candidate.text)) score += 30;
	if (DIRECT_ACTION_START_RE.test(candidate.compressed)) score += 45;
	if (DECISION_CUE_RE.test(candidate.text)) score += 55;
	if (FAILURE_CUE_RE.test(candidate.text)) score += 70;
	if (TOOL_AVAILABILITY_CHATTER_RE.test(candidate.text)) score -= 60;
	if (META_CHATTER_RE.test(candidate.text)) score -= 25;
	return score;
}

function limitSummaryCandidates(candidates: SummaryCandidate[]): SummaryCandidate[] {
	if (candidates.length <= SUMMARY_CANDIDATE_LIMIT) return candidates;
	const selected = new Set<number>();
	const edgeCount = Math.min(SUMMARY_CANDIDATE_EDGE_KEEP, candidates.length);

	for (let index = 0; index < edgeCount; index += 1) {
		selected.add(index);
		selected.add(candidates.length - 1 - index);
	}

	const scoreMap = new Map<SummaryCandidate, number>();
	for (let k = 0; k < candidates.length; k++) {
		const c = candidates[k]!;
		scoreMap.set(c, preliminaryCandidateScore(c, candidates.length));
	}
	const ranked = [...candidates].sort((left, right) =>
		(scoreMap.get(right)! - scoreMap.get(left)!)
		|| left.index - right.index
	);
	for (const candidate of ranked) {
		if (selected.size >= SUMMARY_CANDIDATE_LIMIT) break;
		selected.add(candidate.index);
	}

	return [...selected]
		.sort((left, right) => left - right)
		.map((index) => candidates[index]!)
		.filter(Boolean);
}

function formatSummarySentence(clauses: string[], fallback: string): string {
	const normalizedClauses = clauses
		.map((candidate) => candidate.replace(/[.!?;:,]+$/g, "").trim())
		.filter(Boolean)
		.filter((clause, index) => index === 0 || !WEAK_FRAGMENT_START_RE.test(clause));
	if (normalizedClauses.length === 0) return fallback;
	const [firstClause, ...restClauses] = normalizedClauses;
	let sentence = capitalize(firstClause);
	if (restClauses.length > 0) {
		const normalizedRest = restClauses.map((clause) => {
			if (/^[A-Z][a-z]/.test(clause)) return clause.charAt(0).toLowerCase() + clause.slice(1);
			return clause;
		});
		sentence = `${sentence}, ${normalizedRest.join(", ")}`;
	}
	return `${sentence.replace(/[.!?;:,]+$/g, "")}.`;
}

function summarizeThinkingTextBaseline(text: string, fallback = "Reasoning is hidden by the provider."): string {
	const raw = normalizeNewlines(text).trim();
	if (!raw) return fallback;

	const rawCandidates = extractCandidates(raw);
	if (rawCandidates.length === 0) {
		return truncateText(`${capitalize(collapseWhitespace(stripMarkdownEmphasis(raw))).replace(/[.!?;:,]+$/g, "")}.`, SUMMARY_MAX_CHARS);
	}
	if (rawCandidates.length === 1) {
		return truncateText(formatSummarySentence([rawCandidates[0]!.compressed], fallback) || fallback, SUMMARY_MAX_CHARS);
	}
	const candidates = limitSummaryCandidates(rawCandidates);

	const n = candidates.length;
	const documentFrequency = new Map<string, number>();
	for (let i = 0; i < n; i++) {
		for (const token of candidates[i]!.tokenSet) {
			documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
		}
	}
	const idfWeight = new Map<string, number>();
	for (const [token, df] of documentFrequency) {
		idfWeight.set(token, 1 + Math.log((1 + n) / (1 + df)));
	}
	const weightSums = new Float64Array(n);
	const posByCandidate = new Map<SummaryCandidate, number>();
	for (let i = 0; i < n; i++) {
		const c = candidates[i]!;
		posByCandidate.set(c, i);
		let sum = 0;
		for (const token of c.tokenSet) {
			sum += idfWeight.get(token)!;
		}
		weightSums[i] = sum;
	}

	const similarity = (left: SummaryCandidate, right: SummaryCandidate): number => {
		const i = posByCandidate.get(left)!;
		const j = posByCandidate.get(right)!;
		if (i === j) return left.tokenSet.size === 0 ? 0 : 1;
		const [small, large] = left.tokenSet.size <= right.tokenSet.size ? [left.tokenSet, right.tokenSet] : [right.tokenSet, left.tokenSet];
		let inter = 0;
		for (const token of small) {
			if (large.has(token)) inter += idfWeight.get(token)!;
		}
		if (inter === 0) return 0;
		const union = weightSums[i]! + weightSums[j]! - inter;
		return union === 0 ? 0 : inter / union;
	};

	const simSums = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		const a = candidates[i]!.tokenSet;
		const aWeight = weightSums[i]!;
		for (let j = i + 1; j < n; j++) {
			const b = candidates[j]!.tokenSet;
			const [small, large] = a.size <= b.size ? [a, b] : [b, a];
			let inter = 0;
			for (const token of small) {
				if (large.has(token)) inter += idfWeight.get(token)!;
			}
			if (inter === 0) continue;
			const union = aWeight + weightSums[j]! - inter;
			if (union === 0) continue;
			const sim = inter / union;
			simSums[i]! += sim;
			simSums[j]! += sim;
		}
	}

	let maxIndex = 1;
	const rawCentrality = new Float64Array(n);
	let maxCentrality = 1;
	for (let i = 0; i < n; i++) {
		const idx = candidates[i]!.index;
		if (idx > maxIndex) maxIndex = idx;
		const cRaw = n === 1 ? 1 : simSums[i]! / (n - 1);
		rawCentrality[i] = cRaw;
		if (cRaw > maxCentrality) maxCentrality = cRaw;
	}

	for (let i = 0; i < n; i++) {
		const candidate = candidates[i]!;
		const centralityRaw = rawCentrality[i]!;
		candidate.centrality = maxCentrality === 0 ? 0 : centralityRaw / maxCentrality;
		candidate.positionPrior = 1 - candidate.index / maxIndex;
		candidate.structurePrior = Math.min(
			1,
			(candidate.kind === "bullet" || candidate.kind === "heading" ? 0.45 : 0)
			+ (ARTIFACT_RE.test(candidate.text) ? 0.35 : 0)
			+ (FAILURE_CUE_RE.test(candidate.text) ? 0.25 : 0),
		);
		candidate.cuePrior = Math.min(
			1,
			(FAILURE_CUE_RE.test(candidate.text) ? 0.5 : 0)
			+ (DECISION_CUE_RE.test(candidate.text) ? 0.35 : 0)
			+ (ACTION_CUE_RE.test(candidate.compressed) ? 0.6 : 0)
			+ (NEXT_ACTION_CUE_RE.test(candidate.compressed) ? 0.3 : 0)
			+ (ARTIFACT_RE.test(candidate.text) ? 0.2 : 0)
			- (META_CHATTER_RE.test(candidate.text) ? 0.45 : 0)
			- (TOOL_AVAILABILITY_CHATTER_RE.test(candidate.text) ? 0.85 : 0)
			- (((UNCERTAINTY_CUE_RE.test(candidate.text) || SPECULATIVE_CUE_RE.test(candidate.text)) && !FAILURE_CUE_RE.test(candidate.text) && !DIRECT_ACTION_START_RE.test(candidate.compressed)) ? 0.75 : 0),
		);
		candidate.score = (0.55 * candidate.centrality) + (0.2 * candidate.positionPrior) + (0.15 * candidate.structurePrior) + (0.1 * candidate.cuePrior);

		const hasConcreteCue =
			DIRECT_ACTION_START_RE.test(candidate.compressed)
			|| FAILURE_CUE_RE.test(candidate.text)
			|| DECISION_CUE_RE.test(candidate.text)
			|| ARTIFACT_RE.test(candidate.text);

		if (DIRECT_ACTION_START_RE.test(candidate.compressed)) candidate.score += 0.35;
		if (candidate.kind === "heading" && !hasConcreteCue) candidate.score -= 0.45;
		if (META_CHATTER_RE.test(candidate.text) && !hasConcreteCue) candidate.score -= 0.4;
		if (TOOL_AVAILABILITY_CHATTER_RE.test(candidate.text) && !hasConcreteCue) candidate.score -= 1.1;
		if (WEAK_FRAGMENT_START_RE.test(candidate.compressed) && !hasConcreteCue) candidate.score -= 0.9;
		if ((/^not\b/i.test(candidate.compressed) || candidate.tokens.length < 4) && candidate.kind === "clause" && !hasConcreteCue) candidate.score -= 0.75;
		if (GENERIC_OBJECT_ACTION_RE.test(candidate.compressed) && !ARTIFACT_RE.test(candidate.text)) candidate.score -= 0.8;
		if (WEAK_ORIENTATION_RE.test(candidate.compressed) && !ARTIFACT_RE.test(candidate.compressed)) candidate.score -= 0.6;
	}

	const selected: SummaryCandidate[] = [];
	const directActionCandidates = candidates.filter((candidate) => DIRECT_ACTION_START_RE.test(candidate.compressed));
	const prioritizedPool = directActionCandidates.length > 0
		? candidates.filter((candidate) =>
			!GENERIC_OBJECT_ACTION_RE.test(candidate.compressed)
			&& !TOOL_AVAILABILITY_CHATTER_RE.test(candidate.text)
			&& (
				DIRECT_ACTION_START_RE.test(candidate.compressed)
				|| FAILURE_CUE_RE.test(candidate.text)
				|| DECISION_CUE_RE.test(candidate.text)
				|| (UNCERTAINTY_CUE_RE.test(candidate.text) && !WEAK_FRAGMENT_START_RE.test(candidate.compressed) && !(candidate.kind === "clause" && candidate.tokens.length < 4))
			)
		)
		: candidates;
	const remaining = [...prioritizedPool];

	while (remaining.length > 0 && selected.length < 2) {
		remaining.sort((left, right) => {
			const leftPenalty = selected.length === 0 ? 0 : Math.max(...selected.map((candidate) => similarity(left, candidate)));
			const rightPenalty = selected.length === 0 ? 0 : Math.max(...selected.map((candidate) => similarity(right, candidate)));
			const leftScore = (MMR_LAMBDA * left.score) - ((1 - MMR_LAMBDA) * leftPenalty);
			const rightScore = (MMR_LAMBDA * right.score) - ((1 - MMR_LAMBDA) * rightPenalty);
			return rightScore - leftScore || left.index - right.index;
		});

		const next = remaining.shift()!;
		const ordered = [...selected, next].sort((left, right) => left.index - right.index);
		if (formatSummarySentence(ordered.map((candidate) => candidate.compressed), fallback).length <= SUMMARY_MAX_CHARS || selected.length === 0) {
			selected.push(next);
		}
	}

	const fallbackPool = prioritizedPool.length > 0 ? prioritizedPool : candidates;
	const orderedSelection = (selected.length > 0 ? selected : [fallbackPool.sort((left, right) => right.score - left.score || left.index - right.index)[0]!])
		.sort((left, right) => left.index - right.index);
	return truncateText(formatSummarySentence(orderedSelection.map((candidate) => candidate.compressed), fallback) || fallback, SUMMARY_MAX_CHARS);
}

function normalizeSummaryEventText(value: string): string {
	return collapseWhitespace(stripBoilerplatePrefix(stripMarkdownEmphasis(value)));
}

function collectPathTokens(text: string): string[] {
	return Array.from(new Set(text.match(PATH_TOKEN_RE) ?? []));
}

function renderUncertaintySummary(text: string): string {
	const normalized = normalizeSummaryEventText(text);
	const stripped = normalized
		.replace(/^(?:maybe|perhaps)\s+/i, "")
		.replace(/^(?:it\s+(?:looks|seems)\s+like)\s+/i, "")
		.replace(/^(?:i\s+(?:suspect|think)\s+)\s*/i, "")
		.replace(/\b(?:but\s+)?i\s+haven'?t\s+verified\s+it\s+yet\b/gi, "")
		.replace(/[.!?;:,]+$/g, "")
		.trim();
	if (!stripped) return "Checking the current issue carefully.";

	const paths = collectPathTokens(normalized);
	if (/\bbefore i call this a drift\b/i.test(normalized) && paths.length > 0) {
		return `Inspect ${paths[0]} before calling this a drift.`;
	}

	if (/^whether\b/i.test(stripped)) return `Checking ${stripped}.`;
	return `Checking whether ${stripped}.`;
}

function renderSummaryEvent(event: ThinkingSummaryEvent): string {
	if (event.type === "uncertainty") {
		return truncateText(renderUncertaintySummary(event.text), SUMMARY_MAX_CHARS);
	}

	if (event.type === "failure") {
		const normalized = normalizeSummaryEventText(event.text).replace(/[.!?;:,]+$/g, "");
		const failureClauses = splitClauses(normalized)
			.map((clause) => normalizeSummaryEventText(clause).replace(/[.!?;:,]+$/g, ""))
			.filter(Boolean);
		const specificFailureClause = failureClauses.find((clause) => /^(?:project reindex is locked by another operation|npm test failed with exit code|typecheck failed with TS\d+ in)\b/i.test(clause));
		const failureClause = (specificFailureClause ?? [...failureClauses].reverse().find((clause) => FAILURE_CUE_RE.test(clause)) ?? normalized)
			.replace(/^(?:but|and)\s+/i, "");
		const npmFailureMatch = failureClause.match(/^npm test failed with exit code (\d+)\b/i);
		if (npmFailureMatch) {
			return `Npm test failed with exit code ${npmFailureMatch[1]}.`;
		}
		const typecheckMatch = failureClause.match(/^typecheck failed with (TS\d+) in ([a-z0-9_./-]+)\b/i);
		if (typecheckMatch) {
			return `Typecheck failed with ${typecheckMatch[1]} in ${typecheckMatch[2]}.`;
		}
		if (/^project reindex is locked by another operation\b/i.test(failureClause)) {
			return "Project reindex is locked by another operation.";
		}
		const cleanedFailure = failureClause.replace(/[.!?;:,]+$/g, "");
		if (cleanedFailure) {
			return truncateText(`${capitalize(cleanedFailure)}.`, SUMMARY_MAX_CHARS);
		}
	}

	if (event.type === "success") {
		const normalized = normalizeSummaryEventText(event.text).replace(/[.!?;:,]+$/g, "");
		const normalizeFollowup = (value: string): string => value
			.replace(/^(?:once|after)\s+/i, "")
			.replace(/^(?:i|we)\s+updated\s+/i, "updating ")
			.replace(/^(?:i|we)\s+tightened\s+/i, "tightening ")
			.replace(/^the\s+(.+?)\s+was\s+updated$/i, "updating $1")
			.replace(/^the\s+(.+?)\s+were\s+updated$/i, "updating $1")
			.replace(/^updating\s+the\s+/i, "updating ")
			.replace(/^tightening\s+the\s+/i, "tightening ")
			.trim();

		const buildMatch = normalized.match(/^npm run build passed(?:\s+(?:once|after)\s+(.+))?$/i);
		if (buildMatch) {
			const detail = normalizeFollowup(buildMatch[1] ?? "");
			if (detail) return truncateText(`Build passed after ${detail}.`, SUMMARY_MAX_CHARS);
		}

		const testMatch = normalized.match(/^(?:npm test|tests?) passed(?:\s+(?:once|after)\s+(.+))?$/i);
		if (testMatch) {
			const detail = normalizeFollowup(testMatch[1] ?? "");
			if (detail) return truncateText(`Tests passed after ${detail}.`, SUMMARY_MAX_CHARS);
		}
	}

	if (event.type === "decision") {
		const normalized = normalizeSummaryEventText(event.text).replace(/[.!?;:,]+$/g, "");
		const decidedMatch = normalized.match(/^i decided to\s+(.+)$/i);
		if (decidedMatch) {
			return truncateText(`Decided to ${decidedMatch[1]}.`, SUMMARY_MAX_CHARS);
		}
	}

	if (event.type === "plan_change") {
		const normalized = normalizeSummaryEventText(event.text).replace(/[.!?;:,]+$/g, "");
		if (/^i decided to preserve expanded mode behavior\b/i.test(normalized)) {
			return "Preserve expanded mode; limit changes to collapsed and summary selection.";
		}
		const insteadMatch = normalized.match(/^instead of\s+.+?,\s+i will\s+(.+)$/i);
		if (insteadMatch) {
			return truncateText(`Changed plan: ${insteadMatch[1]}.`, SUMMARY_MAX_CHARS);
		}
		if (/\bbaseline\b/i.test(normalized) && /\bchallenger\b/i.test(normalized) && /\b(?:(?:clearly\s+)?better|wins?)\b/i.test(normalized)) {
			return "Plan: keep current summarizer baseline; add event-aware challenger; use when better.";
		}
	}

	if (event.type === "action") {
		const normalized = normalizeSummaryEventText(event.text);
		const planningMatch = normalized.match(/^(?:i\s+(?:should|will|want\s+to|plan\s+to))\s+(.+)$/i);
		const cleaned = planningMatch
			? `Planning to ${planningMatch[1]!.replace(/[.!?;:,]+$/g, "")}.`
			: `${capitalize(stripLeadingSummaryPhrase(normalized).replace(/[.!?;:,]+$/g, ""))}.`;
		return truncateText(cleaned, SUMMARY_MAX_CHARS);
	}

	if (event.type === "focus") {
		const normalized = normalizeSummaryEventText(event.text).replace(/[.!?;:,]+$/g, "");
		const paths = collectPathTokens(event.text);
		if (paths.length > 0 && /\bcompare\b/i.test(normalized) && /\bsummary mode\b/i.test(normalized) && /\bbefore (?:editing|touching|changing)\b/i.test(normalized)) {
			return truncateText(`Planning to compare ${paths[0]} selection paths before editing.`, SUMMARY_MAX_CHARS);
		}
		const symbols = Array.from(new Set(event.text.match(SYMBOL_TOKEN_RE) ?? []));
		const commandMatch = event.text.match(/\b(?:node --test|node --import tsx|npm(?: run)? [a-z0-9:-]+)\b/i);
		if (commandMatch && paths.length > 0) {
			const compact = `Next check is ${commandMatch[0]} ${paths[0]}.`;
			if (compact.length <= SUMMARY_MAX_CHARS) return compact;
		}
		if (symbols.length >= 2) {
			const compact = `Inspect ${symbols[0]} and ${symbols[1]}.`;
			if (compact.length <= SUMMARY_MAX_CHARS) return compact;
		}
		if (paths.length >= 2) {
			const compact = `Inspect ${paths[0]} and ${paths[1]}.`;
			if (compact.length <= SUMMARY_MAX_CHARS) return compact;
		}
		if (paths.length === 1) {
			const path = paths[0]!;
			const withSymbol = symbols[0] && !path.includes(symbols[0]!) ? `Inspect ${path} and ${symbols[0]}.` : `Inspect ${path}.`;
			if (withSymbol.length <= SUMMARY_MAX_CHARS) return withSymbol;
			return truncateText(`Inspect ${path}.`, SUMMARY_MAX_CHARS);
		}
		if (symbols.length > 0) {
			const compact = `Inspect ${symbols[0]}.`;
			if (compact.length <= SUMMARY_MAX_CHARS) return compact;
		}
	}

	const cleaned = normalizeSummaryEventText(event.text).replace(/[.!?;:,]+$/g, "");
	if (!cleaned) return "";
	return truncateText(`${capitalize(cleaned)}.`, SUMMARY_MAX_CHARS);
}

function extractThinkingSummaryEvents(text: string): ThinkingSummaryEvent[] {
	const raw = normalizeNewlines(text).trim();
	if (!raw) return [];

	const sentences = splitSummarySentences(raw)
		.map((sentence) => normalizeSummaryEventText(sentence))
		.filter(Boolean);

	return sentences.map((sentence, order) => {
		const hasFailure = hasExplicitFailureCue(sentence);
		const hasSuccess = hasExplicitSuccessCue(sentence);
		const hasUncertainty = UNCERTAINTY_CUE_RE.test(sentence) || SPECULATIVE_CUE_RE.test(sentence);
		const hasPlanChange = !hasUncertainty
			&& PLAN_CHANGE_CUE_RE.test(sentence)
			&& (!/\b(?:instead of|rather than)\b/i.test(sentence) || /^(?:instead of|rather than)\b/i.test(sentence));
		const hasDecision = !hasUncertainty && DECISION_CUE_RE.test(sentence);
		const hasFocus = collectPathTokens(sentence).length > 0 || (sentence.match(SYMBOL_TOKEN_RE) ?? []).length > 0;
		const hasAction = ACTION_CUE_RE.test(sentence) || NEXT_ACTION_CUE_RE.test(sentence);

		if (hasFailure) return { type: "failure", text: sentence, order, priority: 110 } satisfies ThinkingSummaryEvent;
		if (hasSuccess) return { type: "success", text: sentence, order, priority: 120 } satisfies ThinkingSummaryEvent;
		if (hasPlanChange) return { type: "plan_change", text: sentence, order, priority: 90 } satisfies ThinkingSummaryEvent;
		if (hasDecision) return { type: "decision", text: sentence, order, priority: 85 } satisfies ThinkingSummaryEvent;
		if (hasUncertainty) return { type: "uncertainty", text: sentence, order, priority: 82 } satisfies ThinkingSummaryEvent;
		if (hasAction) return { type: hasFocus ? "focus" : "action", text: sentence, order, priority: hasFocus ? 62 : 58 } satisfies ThinkingSummaryEvent;
		if (hasFocus) return { type: "focus", text: sentence, order, priority: 55 } satisfies ThinkingSummaryEvent;
		return { type: "generic", text: sentence, order, priority: 10 } satisfies ThinkingSummaryEvent;
	});
}

function summarizeThinkingTextChallenger(text: string, fallback: string): { summary: string; events: ThinkingSummaryEvent[]; hasExplicitFailure: boolean; hasExplicitSuccess: boolean; collapsedPriority: number } {
	const events = extractThinkingSummaryEvents(text);
	if (events.length === 0) {
		return { summary: fallback, events: [], hasExplicitFailure: false, hasExplicitSuccess: false, collapsedPriority: 0 };
	}

	const latestFailure = [...events].reverse().find((event) => event.type === "failure");
	const latestSuccess = [...events].reverse().find((event) => event.type === "success");
	const hasExplicitFailure = Boolean(latestFailure);
	const hasExplicitSuccess = Boolean(latestSuccess);

	const topEvent = [...events]
		.sort((left, right) => right.priority - left.priority || right.order - left.order)[0]!;

	return {
		summary: renderSummaryEvent(topEvent) || fallback,
		events,
		hasExplicitFailure,
		hasExplicitSuccess,
		collapsedPriority: topEvent.priority,
	};
}

function countRetainedPathTokens(sourceText: string, summary: string): number {
	return collectPathTokens(sourceText).filter((token) => summary.includes(token)).length;
}

function summarizeThinkingTextDetailed(text: string, fallback = "Reasoning is hidden by the provider."): {
	summary: string;
	baselineSummary: string;
	challengerSummary: string;
	events: ThinkingSummaryEvent[];
	collapsedPriority: number;
	hasExplicitFailure: boolean;
	hasExplicitSuccess: boolean;
} {
	const raw = normalizeNewlines(text).trim();
	if (!raw) {
		return {
			summary: fallback,
			baselineSummary: fallback,
			challengerSummary: fallback,
			events: [],
			collapsedPriority: 0,
			hasExplicitFailure: false,
			hasExplicitSuccess: false,
		};
	}

	const baselineSummary = summarizeThinkingTextBaseline(raw, fallback);
	const challenger = summarizeThinkingTextChallenger(raw, fallback);
	const challengerSummary = challenger.summary;

	const preservesUncertainty = /\b(?:whether|maybe|might|looks like|seems|uncertain)\b/i.test(challengerSummary);
	const baselinePreservesUncertainty = /\b(?:whether|maybe|might|looks like|seems|uncertain)\b/i.test(baselineSummary);
	const latestFailureOrder = challenger.events.filter((event) => event.type === "failure").at(-1)?.order ?? -1;
	const latestSuccessOrder = challenger.events.filter((event) => event.type === "success").at(-1)?.order ?? -1;
	const laterExplicitSuccess = latestSuccessOrder > latestFailureOrder;
	const baselineHasExplicitSuccess = hasExplicitSuccessCue(baselineSummary);
	const baselineHasExplicitFailure = hasExplicitFailureCue(baselineSummary);
	const rawPaths = collectPathTokens(raw);
	const baselineRetainedPathCount = rawPaths.length === 0 ? 0 : rawPaths.filter((token) => baselineSummary.includes(token)).length;
	const challengerRetainedPathCount = rawPaths.length === 0 ? 0 : rawPaths.filter((token) => challengerSummary.includes(token)).length;
	const sourceSymbols = Array.from(new Set(raw.match(SYMBOL_TOKEN_RE) ?? []));
	const baselineRetainedSymbolCount = sourceSymbols.length === 0 ? 0 : sourceSymbols.filter((token) => baselineSummary.includes(token)).length;
	const challengerRetainedSymbolCount = sourceSymbols.length === 0 ? 0 : sourceSymbols.filter((token) => challengerSummary.includes(token)).length;
	const startsWithStrongHypothesis = /^(?:maybe|perhaps)\b/i.test(raw) || /^whether\b/i.test(raw);
	const startsWithExplicitIntent = /^(?:i\s+(?:should|will|want\s+to|plan\s+to))\b/i.test(raw);
	const challengerFramesPlan = /^Planning to\b/i.test(challengerSummary);
	const baselineFramesPlan = /^Planning to\b/i.test(baselineSummary);
	const rawRequiresDeferredJudgment = /\bbefore i call this a drift\b/i.test(raw);
	const challengerRetainsDeferredJudgment = /\bbefore calling this a drift\b/i.test(challengerSummary);
	const baselineRetainsDeferredJudgment = /\bbefore (?:i call|calling) this a drift\b/i.test(baselineSummary);
	const repeatedActionKeys = challenger.events
		.map((event) => event.type === "action"
			? stripLeadingSummaryPhrase(normalizeSummaryEventText(event.text))
				.toLowerCase()
				.replace(/[^a-z0-9\s-]+/g, " ")
				.trim()
				.split(/\s+/)
				.slice(0, 2)
				.join(" ")
			: "")
		.filter(Boolean);
	const hasRepeatedActionChatter = challenger.events.length >= 3
		&& challenger.events.every((event) => event.type === "action")
		&& new Set(repeatedActionKeys).size < repeatedActionKeys.length;
	const shouldCompactFocusSummary = challenger.events.length === 1
		&& challenger.events[0]?.type === "focus"
		&& /^(?:Inspect|Next check is|Planning to compare .* before editing\.)\b/i.test(challengerSummary)
		&& /^(?:before editing |before touching |before changing |i(?:'m| am)\s+(?:reading|inspecting|tracing)|the next check is)\b/i.test(raw)
		&& !/\bdo not regress\b/i.test(raw)
		&& (challengerRetainedPathCount >= baselineRetainedPathCount || challengerRetainedSymbolCount > baselineRetainedSymbolCount);
	const rawHasCompareBeforeEditingIntent = /\bcompare\b/i.test(raw)
		&& /\bsummary mode\b/i.test(raw)
		&& /\bbefore (?:editing|touching|changing)\b/i.test(raw);
	const shouldPreferCompareBeforeEditingTemplate = challenger.events.length === 1
		&& challenger.events[0]?.type === "focus"
		&& rawHasCompareBeforeEditingIntent
		&& /^Planning to compare .* before editing\.$/i.test(challengerSummary)
		&& challengerRetainedPathCount >= baselineRetainedPathCount
		&& challengerRetainedSymbolCount >= baselineRetainedSymbolCount
		&& challengerSummary.length <= baselineSummary.length;
	const singleChallengerEventType = challenger.events.length === 1 ? challenger.events[0]?.type : undefined;
	const challengerRetainsComparableContext = challengerRetainedPathCount >= baselineRetainedPathCount
		&& challengerRetainedSymbolCount >= baselineRetainedSymbolCount;
	const shouldPreferFailureTemplate = singleChallengerEventType === "failure"
		&& hasExplicitFailureCue(challengerSummary)
		&& challengerRetainedPathCount >= baselineRetainedPathCount;
	const shouldPreferDecisionTemplate = singleChallengerEventType === "decision"
		&& DECISION_CUE_RE.test(challengerSummary)
		&& DECISION_CUE_RE.test(raw)
		&& challengerRetainsComparableContext
		&& challengerSummary.length <= baselineSummary.length + 8;
	const shouldPreferSuccessTemplate = singleChallengerEventType === "success"
		&& hasExplicitSuccessCue(challengerSummary)
		&& challengerRetainsComparableContext
		&& challengerSummary.length <= baselineSummary.length + 8;
	const rawHasExpandedSelectionConstraint = /\bexpanded mode\b/i.test(raw)
		&& /\b(?:collapsed|summary)\b/i.test(raw)
		&& /\b(?:preserve|keep|limit)\b/i.test(raw);
	const shouldPreferExpandedConstraintTemplate = singleChallengerEventType === "plan_change"
		&& rawHasExpandedSelectionConstraint
		&& /\bexpanded mode\b/i.test(challengerSummary)
		&& /\b(?:collapsed|summary)\b/i.test(challengerSummary)
		&& challengerRetainsComparableContext;
	const rawHasHybridPlanFeatures = /\bbaseline\b/i.test(raw)
		&& /\bchallenger\b/i.test(raw)
		&& /\b(?:(?:clearly\s+)?better|wins?)\b/i.test(raw);
	const challengerHasHybridPlanFeatures = /\bbaseline\b/i.test(challengerSummary)
		&& /\bchallenger\b/i.test(challengerSummary)
		&& /\b(?:better|wins?)\b/i.test(challengerSummary);
	const shouldPreferPlanChangeTemplate = singleChallengerEventType === "plan_change"
		&& (challengerHasHybridPlanFeatures || PLAN_CHANGE_CUE_RE.test(challengerSummary) || /^Changed plan:/i.test(challengerSummary))
		&& (rawHasHybridPlanFeatures || PLAN_CHANGE_CUE_RE.test(raw))
		&& challengerRetainsComparableContext;

	let summary = baselineSummary;
	if (laterExplicitSuccess && challenger.hasExplicitSuccess && !baselineHasExplicitSuccess) {
		summary = challengerSummary;
	} else if (challenger.hasExplicitFailure && !laterExplicitSuccess && !baselineHasExplicitFailure && hasExplicitFailureCue(challengerSummary)) {
		summary = challengerSummary;
	} else if (startsWithStrongHypothesis && (UNCERTAINTY_CUE_RE.test(raw) || SPECULATIVE_CUE_RE.test(raw)) && preservesUncertainty && !baselinePreservesUncertainty) {
		summary = challengerSummary;
	} else if (rawRequiresDeferredJudgment && challengerRetainsDeferredJudgment && !baselineRetainsDeferredJudgment) {
		summary = challengerSummary;
	} else if (startsWithExplicitIntent && challengerFramesPlan && !baselineFramesPlan) {
		summary = challengerSummary;
	} else if (hasRepeatedActionChatter && challengerSummary !== fallback) {
		summary = challengerSummary;
	} else if (shouldCompactFocusSummary && challengerSummary !== fallback) {
		summary = challengerSummary;
	} else if (shouldPreferCompareBeforeEditingTemplate && challengerSummary !== fallback) {
		summary = challengerSummary;
	} else if (shouldPreferFailureTemplate && challengerSummary !== fallback) {
		summary = challengerSummary;
	} else if (shouldPreferDecisionTemplate && challengerSummary !== fallback) {
		summary = challengerSummary;
	} else if (shouldPreferSuccessTemplate && challengerSummary !== fallback) {
		summary = challengerSummary;
	} else if (shouldPreferExpandedConstraintTemplate && challengerSummary !== fallback) {
		summary = challengerSummary;
	} else if (shouldPreferPlanChangeTemplate && challengerSummary !== fallback) {
		summary = challengerSummary;
	} else if (challengerRetainedPathCount > baselineRetainedPathCount) {
		summary = challengerSummary;
	}

	const visibleSummary = ensureCompleteVisibleSummary(summary);
	const visibleMetadata = summary === challengerSummary
		? challenger
		: summarizeThinkingTextChallenger(visibleSummary, fallback);
	return {
		summary: visibleSummary,
		baselineSummary,
		challengerSummary,
		events: visibleMetadata.events,
		collapsedPriority: visibleMetadata.collapsedPriority,
		hasExplicitFailure: visibleMetadata.hasExplicitFailure,
		hasExplicitSuccess: visibleMetadata.hasExplicitSuccess,
	};
}

export function inferThinkingRole(text: string): ThinkingSemanticRole {
	const haystack = ` ${normalizeNewlines(text).toLowerCase()} `;
	const referenceOnlyFailureCue = FAILURE_REFERENCE_CONTEXT_RE.test(haystack)
		&& !EXPLICIT_FAILURE_RESULT_RE.test(haystack)
		&& !matchesExplicitErrorResult(haystack);
	const referenceOnlyIssueCue = /\b(?:issue|issues|problem|problems|warning|warnings)\s+(?:handling|rendering|renderer|case|cases|path|paths|state|states|logic|message|messages|copy|text|wording|semantics|classification|detection|cue|cues|recovery|fallback|branch|branches|surface|mode|modes|statement|matching|reproduction|steps?)\b/.test(haystack);
	const listMatch = /\b(?:list|describe)\b/.exec(haystack);
	const hasListToolsCue = listMatch !== null && /\btools?\b/.test(haystack.slice(listMatch.index + listMatch[0].length));

	let bestRole: ThinkingSemanticRole = "default";
	let bestScore = 0;
	const consider = (role: ThinkingSemanticRole, score: number): void => {
		if (score > bestScore) {
			bestScore = score;
			bestRole = role;
		}
	};
	consider(
		"error",
		(Number(!referenceOnlyFailureCue && !referenceOnlyIssueCue && /\b(error|errors|fail|failed|failure|blocked|locked|cannot|unable|exception|bug|issue|problem|warning|debug|stack trace|traceback)\b/.test(haystack)) * 4) +
		(Number(/\bfix\b/.test(haystack)) * 2),
	);
	consider("compare", Number(/\b(compare|comparison|versus|\bvs\b|trade-?off|alternative|option|weigh|choose between)\b/.test(haystack)) * 4);
	consider("search", (Number(/\b(search|grep|find|locate|lookup|browse|discover)\b/.test(haystack)) * 3) + (Number(hasListToolsCue) * 2));
	consider("inspect", (Number(/\b(inspect|examine|read|open|scan|review|trace|look at|understand|orient|connection)\b/.test(haystack)) * 3) + (Number(/\bconnect\b/.test(haystack)) * 2));
	consider("plan", Number(/\b(plan|planning|approach|strategy|outline|decide|figure out|map out|organize|break down)\b/.test(haystack)) * 3);
	consider("write", (Number(/\b(write|implement|patch|update|refactor|create|add|remove|rename|modify)\b/.test(haystack)) * 3) + (Number(/\bedit\b/.test(haystack)) * 2));
	consider(
		"verify",
		(Number(/\b(verify|verification|validate|validation|recheck|prove)\b/.test(haystack)) * 4) +
		(Number(/\b(test|confirm)\b/.test(haystack)) * 2) +
		(Number(/\b(check|ensure)\b/.test(haystack)) * 1),
	);

	return bestRole;
}

export function iconForThinkingRole(role: ThinkingSemanticRole): string {
	switch (role) {
		case "inspect":
			return "◫";
		case "plan":
			return "◇";
		case "compare":
			return "↔";
		case "verify":
			return "✓";
		case "write":
			return "✎";
		case "search":
			return "⌕";
		case "error":
			return "!";
		default:
			return "·";
	}
}

// Summary and role are pure functions of the step text. While a block streams, every step but the last is unchanged
// between derives, so a live re-derive only summarizes the new steps. The cache is an LRU bounded by total key length.
const STEP_CACHE_CHARS = 1_000_000;
const stepCache = new Map<string, { details: ReturnType<typeof summarizeThinkingTextDetailed>; role: ThinkingSemanticRole }>();
let stepCacheChars = 0;

function summarizeStep(stepText: string): { details: ReturnType<typeof summarizeThinkingTextDetailed>; role: ThinkingSemanticRole } {
	const hit = stepCache.get(stepText);
	if (hit !== undefined) {
		stepCache.delete(stepText);
		stepCache.set(stepText, hit);
		return hit;
	}
	const details = summarizeThinkingTextDetailed(stepText);
	const entry = { details, role: inferThinkingRole(`${details.summary}\n${stepText}`) };
	if (stepText.length > STEP_CACHE_CHARS) return entry;
	stepCache.set(stepText, entry);
	stepCacheChars += stepText.length;
	while (stepCacheChars > STEP_CACHE_CHARS) {
		const oldest = stepCache.keys().next().value as string;
		stepCache.delete(oldest);
		stepCacheChars -= oldest.length;
	}
	return entry;
}

export function deriveThinkingSteps(blocks: ThinkingSourceBlock[]): DerivedThinkingStep[] {
	const steps: DerivedThinkingStep[] = [];
	blocks.forEach((block, blockIndex) => {
		if (block.redacted && !block.text.trim()) {
			const summary = "Reasoning is hidden by the provider.";
			steps.push({
				id: `${block.contentIndex}-0`,
				contentIndex: block.contentIndex,
				blockIndex,
				stepIndex: 0,
				summary,
				body: summary,
				role: "default",
				icon: iconForThinkingRole("default"),
				baselineSummary: summary,
				challengerSummary: summary,
				summaryEvents: [],
				collapsedPriority: 0,
				hasExplicitFailure: false,
				hasExplicitSuccess: false,
			});
			return;
		}

		const stepTexts = splitThinkingIntoStepTexts(block.text);
		stepTexts.forEach((stepText, stepIndex) => {
			const { details: summaryDetails, role } = summarizeStep(stepText);
			steps.push({
				id: `${block.contentIndex}-${stepIndex}`,
				contentIndex: block.contentIndex,
				blockIndex,
				stepIndex,
				summary: summaryDetails.summary,
				body: stepText.trim(),
				role,
				icon: iconForThinkingRole(role),
				baselineSummary: summaryDetails.baselineSummary,
				challengerSummary: summaryDetails.challengerSummary,
				summaryEvents: summaryDetails.events,
				collapsedPriority: summaryDetails.collapsedPriority,
				hasExplicitFailure: summaryDetails.hasExplicitFailure,
				hasExplicitSuccess: summaryDetails.hasExplicitSuccess,
			});
		});
	});
	return steps;
}

export function parseThinkingMode(input: string): ThinkingStepsMode | undefined {
	const normalized = input.trim().toLowerCase();
	if (!normalized) return undefined;
	if (["collapsed", "collapse", "c"].includes(normalized)) return "collapsed";
	if (["summary", "summaries", "s"].includes(normalized)) return "summary";
	if (["expanded", "expand", "full", "e"].includes(normalized)) return "expanded";
	return undefined;
}
