/**
 * Pure parser for Piroboros Codemode script sources and JS identifier mapping.
 *
 * Supports optional first-line `// @options: {"max_output_tokens": 2000, "timeout_ms": 30000}`
 * while preserving exact line numbers for stack traces.
 */

const RESERVED_WORDS = new Set([
	"await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
	"delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "function",
	"if", "import", "in", "instanceof", "let", "new", "null", "return", "static", "super",
	"switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
	"arguments", "eval", "prototype", "__proto__", "constructor",
]);

const OPTIONS_LINE_RE = /^\s*\/\/\s*@options\s*:(.*)$/u;
const KNOWN_OPTION_KEYS = new Set(["max_output_tokens", "timeout_ms"]);

export interface CodemodeScriptOptions {
	max_output_tokens?: number;
	timeout_ms?: number;
}

export interface ParsedCodemodeSource {
	/** Script body with any leading `// @options:` line blanked out to preserve line numbers. */
	code: string;
	options: CodemodeScriptOptions;
}

export class CodemodeSourceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CodemodeSourceError";
	}
}

/**
 * Convert an arbitrary tool name (e.g. `web-search`, `mcp.dev/read`) into a safe JS identifier.
 */
export function toCodemodeIdentifier(name: string): string {
	let id = name.replace(/[^A-Za-z0-9_$]+/gu, "_").replace(/^_+|_+$/gu, "");
	if (id === "") id = "tool";
	if (/^[0-9]/u.test(id)) id = `_${id}`;
	if (RESERVED_WORDS.has(id)) id = `${id}_`;
	return id;
}

/**
 * Assign collision-free JS identifiers to a list of tool names while preserving deterministic order.
 */
export function assignCodemodeIdentifiers<T extends { name: string }>(
	tools: readonly T[],
): Array<T & { jsName: string }> {
	const used = new Set<string>();
	return tools.map((tool) => {
		const base = toCodemodeIdentifier(tool.name);
		let candidate = base;
		let suffix = 2;
		while (used.has(candidate)) {
			candidate = `${base}_${suffix}`;
			suffix += 1;
		}
		used.add(candidate);
		return { ...tool, jsName: candidate };
	});
}

/**
 * Parse a codemode script string, validating any first-line `// @options:` header.
 * Throws `CodemodeSourceError` on empty input, malformed options, unknown keys, or misplaced headers.
 */
export function parseCodemodeSource(raw: string): ParsedCodemodeSource {
	if (typeof raw !== "string") {
		throw new CodemodeSourceError("codemode source must be a string");
	}
	const normalized = raw.replace(/\r\n?/gu, "\n");
	if (normalized.trim() === "") {
		throw new CodemodeSourceError("codemode source must not be empty");
	}

	const lines = normalized.split("\n");
	let options: CodemodeScriptOptions = {};

	const firstMatch = OPTIONS_LINE_RE.exec(lines[0] ?? "");
	if (firstMatch !== null) {
		const jsonPart = firstMatch[1]!.trim();
		if (jsonPart === "") {
			throw new CodemodeSourceError("line 1 @options directive must contain a JSON object");
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(jsonPart);
		} catch (error) {
			throw new CodemodeSourceError(
				`invalid JSON in @options directive: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new CodemodeSourceError("@options directive must be a JSON object");
		}
		const obj = parsed as Record<string, unknown>;
		for (const key of Object.keys(obj)) {
			if (!KNOWN_OPTION_KEYS.has(key)) {
				throw new CodemodeSourceError(
					`unknown @options field "${key}" (supported: max_output_tokens, timeout_ms)`,
				);
			}
		}
		const out: CodemodeScriptOptions = {};
		if (obj.max_output_tokens !== undefined) {
			if (
				typeof obj.max_output_tokens !== "number" ||
				!Number.isInteger(obj.max_output_tokens) ||
				obj.max_output_tokens < 1
			) {
				throw new CodemodeSourceError("@options.max_output_tokens must be a positive integer");
			}
			out.max_output_tokens = obj.max_output_tokens;
		}
		if (obj.timeout_ms !== undefined) {
			if (
				typeof obj.timeout_ms !== "number" ||
				!Number.isInteger(obj.timeout_ms) ||
				obj.timeout_ms < 1
			) {
				throw new CodemodeSourceError("@options.timeout_ms must be a positive integer");
			}
			out.timeout_ms = obj.timeout_ms;
		}
		options = out;
		// Replace line 1 with empty line so stack trace line numbers stay identical to original input.
		lines[0] = "";
	}

	// Reject misplaced @options directives on lines 2+.
	for (let i = 1; i < lines.length; i += 1) {
		if (OPTIONS_LINE_RE.test(lines[i]!)) {
			throw new CodemodeSourceError(`@options directive is only allowed on line 1 (found on line ${i + 1})`);
		}
	}

	const code = lines.join("\n");
	if (code.trim() === "") {
		throw new CodemodeSourceError("codemode source has @options but no executable code");
	}
	return { code, options };
}
