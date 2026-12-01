// Ported from akashic-forge/store.ts @ f0a8ad4 (MIT; see NOTICE)
// Pure credential scrub (no imports, no I/O). Re-exported by src/memory/akashic/store.ts.

export const REDACTION_MARKER = "[REDACTED]";

const PEM_END_SUFFIX = /PRIVATE KEY-----/iu;

function redactPemBlocks(value: string): string {
	const upper = value.toUpperCase();
	const BEGIN_PREFIX = "-----BEGIN ";
	const END_PREFIX = "-----END ";
	const BLOCK_SUFFIXES = ["PRIVATE KEY-----", "PGP PRIVATE KEY BLOCK-----"];
	let cursor = 0;
	let out = "";
	while (cursor < value.length) {
		const begin = upper.indexOf(BEGIN_PREFIX, cursor);
		if (begin < 0) {
			out += value.slice(cursor);
			break;
		}
		const lineEnd = value.indexOf("\n", begin);
		const searchLimit = lineEnd < 0 ? value.length : lineEnd;
		let keyMarker = -1;
		let matchedSuffix = "";
		for (const suffix of BLOCK_SUFFIXES) {
			const idx = upper.indexOf(suffix, begin + BEGIN_PREFIX.length);
			if (idx >= 0 && idx < searchLimit && (keyMarker < 0 || idx < keyMarker)) {
				keyMarker = idx;
				matchedSuffix = suffix;
			}
		}
		if (keyMarker < 0 || value.slice(begin + BEGIN_PREFIX.length, keyMarker).includes("-")) {
			out += value.slice(cursor, begin + BEGIN_PREFIX.length);
			cursor = begin + BEGIN_PREFIX.length;
			continue;
		}
		const afterHeader = keyMarker + matchedSuffix.length;
		const endStart = upper.indexOf(END_PREFIX, afterHeader);
		if (endStart >= 0) {
			const endLineEnd = value.indexOf("\n", endStart);
			const endLimit = endLineEnd < 0 ? value.length : endLineEnd;
			const endKey = upper.indexOf(matchedSuffix, endStart + END_PREFIX.length);
			if (endKey >= 0 && endKey < endLimit && !value.slice(endStart + END_PREFIX.length, endKey).includes("-")) {
				out += value.slice(cursor, begin) + REDACTION_MARKER;
				cursor = endKey + matchedSuffix.length;
				continue;
			}
		}
		// Truncated / unclosed PEM block: advance linearly through contiguous PEM body characters until blank line or delimiter.
		let end = afterHeader;
		while (end < value.length) {
			const ch = value[end]!;
			if (ch === '"' || ch === "'") break;
			if (ch === "\n") {
				const next = value[end + 1];
				if (next === "\n" || next === "\r") {
					end += 1;
					break;
				}
			}
			end += 1;
		}
		out += value.slice(cursor, begin) + REDACTION_MARKER;
		cursor = end;
	}
	return out;
}

const FAST_TOKEN_RE = /(?:bearer\b|authorization\b|\b(?:sk|rk)[-_]|\b(?:glpat|xai)-|\b(?:AKIA|ASIA)[0-9A-Z]|\b(?:github_pat_|gh[pousr]_)|\beyJ)/iu;

/** Remove common credentials before anything is persisted or injected. */
export function redactSensitive(value: string): string {
	const hadMarker = value.includes(REDACTION_MARKER);
	const markerToken = "__AKASHIC_FORGE_REDACTED__";
	let result = hadMarker ? value.replaceAll(REDACTION_MARKER, markerToken) : value;
	if (result.includes("-----")) result = redactPemBlocks(result);
	const hasColonOrEq = result.includes(":") || result.includes("=");
	if (FAST_TOKEN_RE.test(result)) {
		result = result.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTION_MARKER}`);
		if (hasColonOrEq) {
			result = result.replace(
				/(\b(?:Proxy-)?Authorization\b["']?\s*[:=]\s*["']?(?:Bearer|Basic|Token|Api[-_]?Key)\s+)([^\s"',;}\]\n\r]{4,})/gi,
				`$1${REDACTION_MARKER}`,
			);
			result = result.replace(
				/(\b(?:Proxy-)?Authorization\b["']?\s*[:=]\s*["']?(?:Digest|AWS4-HMAC-SHA256)\s+)([^\n\r"';}]+)/gi,
				`$1${REDACTION_MARKER}`,
			);
		}
		result = result.replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{12,}\b/g, REDACTION_MARKER);
		result = result.replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/g, REDACTION_MARKER);
		result = result.replace(/\b(?:glpat|xai)-[A-Za-z0-9_-]{16,}\b/g, REDACTION_MARKER);
		result = result.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTION_MARKER);
		result = result.replace(/\b(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]{20,}/g, REDACTION_MARKER);
		result = result.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, REDACTION_MARKER);
	}
	if (result.includes("=")) {
		result = result.replace(/([?&](?:api[_-]?key|api[_-]?token|access[_-]?token|password|secret|token)=)[^&#\s]+/gi, `$1${REDACTION_MARKER}`);
	}
	if (result.includes("://")) {
		result = result.replace(/(:\/\/)[^\s\/@:]+:[^\s\/@]+@/g, `$1${REDACTION_MARKER}@`);
	}
	if (hasColonOrEq) {
		result = result.replace(
			/(\b(?:api[-_ ]?key|api[-_ ]?token|access[-_ ]?token|refresh[-_ ]?token|client[-_ ]?secret|authorization|password|passwd|secret|token|private[-_ ]?key)\b["']?\s*[:=]\s*)(["']?)([^\s"',;}\]\[]{4,})/gi,
			`$1$2${REDACTION_MARKER}`,
		);
		result = result.replace(
			/\b([A-Za-z][A-Za-z0-9_]{1,64})(["']?\s*[:=]\s*["']?)([^\s"',;}\]\[]{8,})/g,
			(match: string, name: string, sep: string, val: string) => {
				if (
					/(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|ACCOUNT_?KEY|PRIVATE_?KEY)/.test(name) ||
					name === "AccountKey" ||
					name === "SharedAccessKey"
				) {
					return `${name}${sep}${REDACTION_MARKER}`;
				}
				void val;
				return match;
			},
		);
	}
	if (result.length >= 16 && /\bpass(?:word|phrase|wd)\b/iu.test(result)) {
		result = result.replace(
			/(\b(?:password|passphrase|passwd)\b[^\n.]{0,40}?\b(?:is|was|are)\s+)(["']?)(?=[^\s"',;]*[^A-Za-z\s"',;])([^\s"',;]{6,})/gi,
			`$1$2${REDACTION_MARKER}`,
		);
	}
	if (result.length >= 32) {
		result = result.replace(/\b[A-Za-z0-9_-]{32,64}\b/g, (token: string, offset: number, full: string) => {
			if (/^[0-9a-f]+$/i.test(token)) return token;
			if (!/[a-z]/.test(token) || !/[A-Z]/.test(token) || !/[0-9]/.test(token)) return token;
			if (/^={1,2}/.test(full.slice(offset + token.length, offset + token.length + 2))) return token;
			return REDACTION_MARKER;
		});
	}
	return hadMarker ? result.replaceAll(markerToken, REDACTION_MARKER) : result;
}

/** Replace every occurrence of each literal value. Longest first, so a value that contains another is removed whole. */
export function redactLiterals(value: string, literals: readonly string[]): string {
	let result = value;
	for (const literal of [...new Set(literals)].filter((item) => item.length >= 8).sort((a, b) => b.length - a.length)) result = result.replaceAll(literal, REDACTION_MARKER);
	return result;
}

export interface OutboundScrub {
	/** Credential values that must never leave: auth.json values and the values of *_API_KEY, *_TOKEN, *_SECRET variables. */
	literals: readonly string[];
	/** For a third-party recipient: hex runs of 32 or more characters (digests, hashes, session ids) go too. */
	strict?: boolean;
}

/** The scrub for text that leaves the machine (F9): literal values first, then the patterns, then strict hex runs. */
export function redactOutbound(value: string, options: OutboundScrub): string {
	let result = redactSensitive(redactLiterals(value, options.literals));
	if (options.strict === true) result = result.replace(/\b[0-9a-fA-F]{32,}\b/g, REDACTION_MARKER);
	return result;
}

const SENSITIVE_JSON_KEY_RE = /(?:^|[_-])(?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|authorization|credential|cookie)(?:$|[_-])/iu;

/** Redact string leaves and sensitive-keyed fields before serializing, guarding circular references. */
export function redactJsonValue(value: unknown, seen = new WeakSet<object>()): unknown {
	if (typeof value === "string") return redactSensitive(value);
	if (!value || typeof value !== "object") return value;
	if (seen.has(value)) return "[Circular]";
	seen.add(value);
	try {
		if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, seen));
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>).map(([key, item]) => {
				if (SENSITIVE_JSON_KEY_RE.test(key) && typeof item === "string" && item.length > 0) {
					return [key, REDACTION_MARKER];
				}
				return [key, redactJsonValue(item, seen)];
			}),
		);
	} finally {
		seen.delete(value);
	}
}
