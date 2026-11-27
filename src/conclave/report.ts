// How a member's final text becomes the item posted to the root (D16, Elaria M6). A report up to `max` code points is
// posted whole; a longer one keeps its first 60% and its last 35% of `max` (2,400 and 1,400 at the default 4,000) with
// one marker between them. When the first Verdict line of the full text lies in the omitted part (it starts before the kept tail and does not end inside the kept head), one line `Verdict: <value as written> (from the omitted part)` follows the marker, so verdictOf still finds it; that line does not count against `max`. A Verdict line that straddles the head cut is dropped from the head whole and restated the same way. The marker spells out "code points omitted" and has no ellipsis glyphs, which differs on purpose from PLAN.md D16. Every item carries exactly one pointer to the member's whole chat. Cuts are made on code
// points, so a character outside the basic plane is never split into lone surrogates.

export const REPORT_MAX = 4_000;
/** The final-plan seat is the executor's only brief, so it may exceed a reviewer's cap. */
export const FINAL_PLAN_MAX = 12_000;
export const pointer = (name: string): string => `full: zoom("${name}")`;

export const cutSizes = (max: number): { head: number; tail: number } => ({ head: Math.floor(max * 0.6), tail: Math.floor(max * 0.35) });

const VERDICT_LINE = /^[ \t*_-]{0,16}verdict[ \t*_]{0,16}:[ \t*_]{0,16}([^\n]+)$/iu;
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/u;

interface VerdictMatch {
	value: string;
	lineStart: number;
	lineEnd: number;
}

/**
 * Linear O(N) scan for the first standalone `Verdict:` line outside fenced code blocks and blockquotes.
 * Prevents code-fence / blockquote spoofing and O(N^2) regex backtracking.
 */
function findFirstVerdict(text: string): VerdictMatch | undefined {
	let fenceChar = "";
	let fenceLen = 0;
	let pos = 0;
	while (pos <= text.length) {
		const nl = text.indexOf("\n", pos);
		const lineEnd = nl === -1 ? text.length : nl;
		const rawLine = text.slice(pos, lineEnd);
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		const trimmedStart = line.trimStart();
		const fm = FENCE_OPEN.exec(trimmedStart);
		if (fenceChar !== "") {
			if (fm !== null && fm[1]![0] === fenceChar && fm[1]!.length >= fenceLen && trimmedStart.slice(fm[1]!.length).trim() === "") {
				fenceChar = "";
				fenceLen = 0;
			}
		} else if (fm !== null) {
			fenceChar = fm[1]![0]!;
			fenceLen = fm[1]!.length;
		} else if (!trimmedStart.startsWith(">")) {
			const m = VERDICT_LINE.exec(line);
			if (m !== null) {
				return { value: m[1]!.trim(), lineStart: pos, lineEnd };
			}
		}
		if (nl === -1) break;
		pos = nl + 1;
	}
	return undefined;
}

export function formatReport(name: string, text: string, max = REPORT_MAX): string {
	const points = Array.from(text);
	if (points.length <= max) return `${text}\n${pointer(name)}`;
	const { head, tail } = cutSizes(max);
	let kept = points.slice(0, head).join("");
	const m = findFirstVerdict(text);
	// A first Verdict line that starts in the head but ends after it is cut off at its line start, so no cut copy of it stays.
	if (m !== undefined && m.lineStart < kept.length && m.lineEnd > kept.length) kept = text.slice(0, m.lineStart);
	const tailText = points.slice(points.length - tail).join("");
	const omitted = points.length - Array.from(kept).length - tail;
	const cappedVerdict = m === undefined ? "" : m.value.slice(0, 200);
	// By position: a first Verdict line that does not end inside the kept head and starts before the tail gets restated after the marker, before the tail.
	const verdict = m !== undefined && m.lineEnd > kept.length && m.lineStart < text.length - tailText.length ? `\nVerdict: ${cappedVerdict} (from the omitted part)` : "";
	return `${kept}\n[${omitted} code points omitted; ${pointer(name)}]${verdict}\n${tailText}`;
}

/** The first Verdict line of a report, outside code fences and blockquotes, lower case; undefined when there is none. */
export function verdictOf(text: string): string | undefined {
	return findFirstVerdict(text)?.value.toLowerCase();
}

/** True unless EVERY report gives an explicit exact `proceed` verdict (fail closed on missing, ambiguous, or modified verdicts). */
export function needsConsolidation(texts: readonly string[]): boolean {
	return texts.some((text) => {
		const verdict = verdictOf(text);
		if (verdict === undefined) return true;
		const clean = verdict.replace(/[*_`~]+/gu, "").trim();
		return clean !== "proceed" && clean !== "proceed.";
	});
}

/** A report that says the member did not finish. `reason` is one of: no report, turn limit, idle, stuck, cancelled, error. */
export function failedReport(name: string, reason: string, detail?: string): string {
	const extra = detail === undefined || detail.trim() === "" ? "" : `: ${detail.trim().replace(/\s+/gu, " ").slice(0, 300)}`;
	const head = reason === "no report" ? "FAILED: no report produced" : `FAILED (${reason})`;
	return `${head}${extra}\n${pointer(name)}`;
}
