import pc from "picocolors";
import stringWidth from "string-width";
import { LruCache, SegmentedLruCache } from "../web-perf.ts";
import { sanitizeTerminal } from "./sanitize.ts";
import { onThemeChange, SYNTAX, THEME } from "./theme.ts";
import { clip, fastWidth, isAsciiPrintable, wrap, type FrameLine, type Span } from "./viewport.ts";

// Lightweight syntax highlighting for fenced code blocks in chat messages.
// Uses picocolors for terminal ANSI styling and maps the resulting SGR sequences
// to palette-matched spans for both the Ink TUI and the browser UI.

export type MessageBlock =
	| { kind: "text"; text: string }
	| { kind: "code"; lang: string; code: string; closed: boolean };

export type TokenKind =
	| "keyword"
	| "string"
	| "comment"
	| "number"
	| "type"
	| "function"
	| "operator"
	| "punctuation"
	| "diff-add"
	| "diff-del"
	| "diff-hunk"
	| "plain";

export interface CodeToken {
	kind: TokenKind;
	text: string;
}

export type HighlightedSegment =
	| { kind: "text"; text: string }
	| { kind: "code"; lang: string; displayLang: string; code: string; closed: boolean; lines: Span[][] };

type LangFamily = "js" | "python" | "shell" | "json" | "sql" | "markup" | "css" | "yaml" | "diff" | "clike" | "generic";

const LANG_DISPLAY: Record<string, string> = {
	ts: "typescript",
	tsx: "tsx",
	js: "javascript",
	jsx: "jsx",
	mjs: "javascript",
	cjs: "javascript",
	py: "python",
	sh: "bash",
	zsh: "zsh",
	shell: "shell",
	ps1: "powershell",
	rs: "rust",
	rb: "ruby",
	yml: "yaml",
	md: "markdown",
	cs: "csharp",
	cpp: "cpp",
	"c++": "cpp",
	cxx: "cpp",
	cc: "cpp",
	jsonc: "jsonc",
};

const LANG_FAMILY: Record<string, LangFamily> = {
	js: "js",
	jsx: "js",
	ts: "js",
	tsx: "js",
	mjs: "js",
	cjs: "js",
	javascript: "js",
	typescript: "js",
	py: "python",
	python: "python",
	sh: "shell",
	bash: "shell",
	zsh: "shell",
	shell: "shell",
	ps1: "shell",
	powershell: "shell",
	json: "json",
	jsonc: "json",
	sql: "sql",
	postgres: "sql",
	postgresql: "sql",
	sqlite: "sql",
	mysql: "sql",
	html: "markup",
	htm: "markup",
	xml: "markup",
	svg: "markup",
	css: "css",
	scss: "css",
	less: "css",
	yaml: "yaml",
	yml: "yaml",
	toml: "yaml",
	ini: "yaml",
	diff: "diff",
	patch: "diff",
	c: "clike",
	h: "clike",
	cpp: "clike",
	"c++": "clike",
	cxx: "clike",
	cc: "clike",
	hpp: "clike",
	java: "clike",
	cs: "clike",
	csharp: "clike",
	go: "clike",
	golang: "clike",
	rs: "clike",
	rust: "clike",
	swift: "clike",
	kt: "clike",
	kotlin: "clike",
};

const JS_KEYWORDS = new Set([
	"as", "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
	"declare", "default", "delete", "do", "else", "enum", "export", "extends", "finally", "for",
	"from", "function", "get", "if", "implements", "import", "in", "infer", "instanceof", "interface",
	"is", "keyof", "let", "module", "namespace", "new", "of", "override", "package", "private",
	"protected", "public", "readonly", "return", "satisfies", "set", "static", "super", "switch",
	"this", "throw", "try", "type", "typeof", "var", "void", "while", "with", "yield",
]);

const PYTHON_KEYWORDS = new Set([
	"and", "as", "assert", "async", "await", "break", "case", "class", "continue", "def", "del",
	"elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is",
	"lambda", "match", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);

const SHELL_KEYWORDS = new Set([
	"case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if", "in",
	"local", "readonly", "return", "select", "set", "shift", "source", "then", "unset", "until", "while",
]);

const CLIKE_KEYWORDS = new Set([
	"abstract", "as", "async", "auto", "await", "break", "case", "catch", "chan", "class", "const",
	"continue", "crate", "default", "defer", "do", "dyn", "else", "enum", "extern", "fallthrough",
	"final", "finally", "fn", "for", "func", "go", "goto", "if", "impl", "import", "in", "inline",
	"interface", "let", "loop", "map", "match", "mod", "move", "mut", "namespace", "new", "override",
	"package", "private", "protected", "pub", "public", "range", "ref", "return", "select", "self",
	"Self", "sizeof", "static", "struct", "super", "switch", "template", "this", "throw", "trait",
	"try", "type", "typedef", "typename", "union", "unsafe", "use", "using", "val", "var", "virtual",
	"volatile", "where", "while", "yield",
]);

const SQL_KEYWORDS = new Set([
	"ADD", "ALL", "ALTER", "AND", "AS", "ASC", "BEGIN", "BETWEEN", "BY", "CASE", "CHECK", "COLUMN",
	"COMMIT", "CONSTRAINT", "CREATE", "CROSS", "DEFAULT", "DELETE", "DESC", "DISTINCT", "DROP",
	"ELSE", "END", "EXISTS", "FOREIGN", "FROM", "FULL", "GROUP", "HAVING", "IF", "IN", "INDEX",
	"INNER", "INSERT", "INTO", "IS", "JOIN", "KEY", "LEFT", "LIKE", "LIMIT", "NOT", "NULL", "OFFSET",
	"ON", "OR", "ORDER", "OUTER", "PRIMARY", "REFERENCES", "RETURNING", "RIGHT", "ROLLBACK", "SELECT",
	"SET", "TABLE", "THEN", "TRANSACTION", "UNION", "UNIQUE", "UPDATE", "USING", "VALUES", "VIEW",
	"WHEN", "WHERE", "WITH",
]);

const GENERIC_KEYWORDS = new Set([
	...JS_KEYWORDS,
	...PYTHON_KEYWORDS,
	...SHELL_KEYWORDS,
	...CLIKE_KEYWORDS,
]);

const PRIMITIVE_TYPES = new Set([
	"any", "bigint", "bool", "boolean", "byte", "char", "double", "f32", "f64", "float", "i8", "i16",
	"i32", "i64", "i128", "int", "int32", "int64", "isize", "never", "number", "object", "rune",
	"short", "str", "string", "symbol", "u8", "u16", "u32", "u64", "u128", "uint", "unknown", "usize", "void",
]);

const CONSTANTS = new Set([
	"true", "false", "null", "undefined", "NaN", "Infinity", "True", "False", "None", "nil",
]);

const segmenter = new Intl.Segmenter();

/** Normalize a fence language tag to a readable display label. */
export function normalizeLang(raw: string): string {
	if (raw === "") return "";
	let fast = true;
	for (let i = 0; i < raw.length; i += 1) {
		const c = raw.charCodeAt(i);
		if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 43 || c === 45 || c === 46)) {
			fast = false;
			break;
		}
	}
	if (fast) return LANG_DISPLAY[raw] ?? raw;
	const cleaned = raw.trim().split(/\s+/u)[0]?.toLowerCase() ?? "";
	if (cleaned === "") return "";
	return LANG_DISPLAY[cleaned] ?? cleaned;
}

function parseFenceLang(normalized: string, from: number, to: number): string {
	let k = from;
	while (k < to) {
		const c = normalized.charCodeAt(k);
		if (c === 0x20 || c === 0x09) k += 1;
		else if (c < 0x20 || c >= 0x7f) return normalized.slice(from, to).trim().split(/\s+/u)[0] ?? "";
		else break;
	}
	if (k >= to) return "";
	const langStart = k;
	while (k < to) {
		const c = normalized.charCodeAt(k);
		if (c < 0x20 || c >= 0x7f) return normalized.slice(from, to).trim().split(/\s+/u)[0] ?? "";
		if (c === 0x20 || c === 0x09) break;
		k += 1;
	}
	return normalized.slice(langStart, k);
}

function familyOf(lang: string): LangFamily {
	const key = lang.trim().split(/\s+/u)[0]?.toLowerCase() ?? "";
	return LANG_FAMILY[key] ?? "generic";
}

const messageBlocksCache = new LruCache<string, MessageBlock[]>(128);

/**
 * Split a chat message into alternating plain-text and fenced code blocks.
 * Supports 3+ backtick or tilde fences, CRLF endings, and unclosed fences while streaming.
 */
export function parseMessageBlocks(text: string): MessageBlock[] {
	const normalized = text.includes("\r") ? text.replace(/\r\n?/gu, "\n") : text;
	if (!normalized.includes("```") && !normalized.includes("~~~")) {
		return [{ kind: "text", text: normalized }];
	}
	const blocks: MessageBlock[] = [];
	let textStart = -1;
	let textEnd = 0;

	const len = normalized.length;
	let lineStart = 0;
	let done = false;
	while (!done) {
		const nl = normalized.indexOf("\n", lineStart);
		const lineEnd = nl < 0 ? len : nl;

		let p = lineStart;
		let lead = 0;
		while (p < lineEnd && lead < 3 && normalized.charCodeAt(p) === 0x20) {
			p += 1;
			lead += 1;
		}
		const fc = p + 2 < lineEnd ? normalized.charCodeAt(p) : -1;
		let q = p;
		if (fc === 96 || fc === 126) {
			q = p + 1;
			while (q < lineEnd && normalized.charCodeAt(q) === fc) q += 1;
		}
		const fenceLen = q - p;
		if (fenceLen < 3) {
			if (textStart < 0) textStart = lineStart;
			textEnd = lineEnd;
			if (nl < 0) done = true;
			else lineStart = nl + 1;
			continue;
		}
		// A backtick fence info string cannot contain backticks (CommonMark rule for inline code).
		if (fc === 96) {
			const bt = normalized.indexOf("`", q);
			if (bt >= 0 && bt < lineEnd) {
				if (textStart < 0) textStart = lineStart;
				textEnd = lineEnd;
				if (nl < 0) done = true;
				else lineStart = nl + 1;
				continue;
			}
		}

		if (textStart >= 0) {
			blocks.push({ kind: "text", text: normalized.slice(textStart, textEnd) });
			textStart = -1;
		}
		const lang = parseFenceLang(normalized, q, lineEnd);
		if (nl < 0) {
			blocks.push({ kind: "code", lang, code: "", closed: false });
			done = true;
			break;
		}
		lineStart = nl + 1;

		let codeStart = -1;
		let codeEnd = 0;
		let closed = false;
		while (!done) {
			const cNl = normalized.indexOf("\n", lineStart);
			const cEnd = cNl < 0 ? len : cNl;

			let cp = lineStart;
			let cLead = 0;
			while (cp < cEnd && cLead < 3 && normalized.charCodeAt(cp) === 0x20) {
				cp += 1;
				cLead += 1;
			}
			let cq = cp;
			if (cp + fenceLen <= cEnd && normalized.charCodeAt(cp) === fc) {
				cq = cp + 1;
				while (cq < cEnd && normalized.charCodeAt(cq) === fc) cq += 1;
			}
			let isClose = cq - cp >= fenceLen;
			if (isClose) {
				for (let k = cq; k < cEnd; k += 1) {
					const tc = normalized.charCodeAt(k);
					if (tc !== 0x20 && tc !== 0x09) {
						isClose = false;
						break;
					}
				}
			}
			if (isClose) {
				closed = true;
				if (cNl < 0) done = true;
				else lineStart = cNl + 1;
				break;
			}
			if (codeStart < 0) codeStart = lineStart;
			codeEnd = cEnd;
			if (cNl < 0) done = true;
			else lineStart = cNl + 1;
		}
		blocks.push({ kind: "code", lang, code: codeStart < 0 ? "" : normalized.slice(codeStart, codeEnd), closed });
	}

	if (textStart >= 0) {
		blocks.push({ kind: "text", text: normalized.slice(textStart, textEnd) });
	}
	return blocks.length === 0 ? [{ kind: "text", text: normalized }] : blocks;
}

interface ScanState {
	blockComment?: "slash" | "html";
	multiString?: string; // ` or """ or '''
}

function pushToken(tokens: CodeToken[], kind: TokenKind, text: string): void {
	if (text === "") return;
	const prev = tokens.at(-1);
	if (prev !== undefined && prev.kind === kind) prev.text += text;
	else tokens.push({ kind, text });
}

function tokenizeDiffLine(line: string): CodeToken[] {
	if (line.startsWith("@@")) return [{ kind: "diff-hunk", text: line }];
	if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) {
		return [{ kind: "comment", text: line }];
	}
	if (line.startsWith("+")) return [{ kind: "diff-add", text: line }];
	if (line.startsWith("-")) return [{ kind: "diff-del", text: line }];
	return [{ kind: "plain", text: line }];
}

function tokenizeYamlLine(line: string): CodeToken[] {
	const tokens: CodeToken[] = [];
	const commentIdx = line.search(/(?:^|\s)#/u);
	const body = commentIdx >= 0 ? line.slice(0, commentIdx === 0 ? 0 : commentIdx + 1) : line;
	const comment = commentIdx >= 0 ? line.slice(commentIdx === 0 ? 0 : commentIdx + 1) : "";

	const kv = /^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*:\s*)(.*)$/u.exec(body);
	if (kv !== null) {
		pushToken(tokens, "plain", kv[1]!);
		pushToken(tokens, "type", kv[2]!);
		pushToken(tokens, "punctuation", kv[3]!);
		const val = kv[4]!;
		if (val !== "") {
			if (/^["'].*["']$/u.test(val.trim())) pushToken(tokens, "string", val);
			else if (/^-?(?:0x[\da-fA-F]+|\d+(?:\.\d+)?)$/u.test(val.trim()) || CONSTANTS.has(val.trim())) pushToken(tokens, "number", val);
			else pushToken(tokens, "string", val);
		}
	} else {
		const section = /^(\s*\[)([^\]]+)(\]\s*)$/u.exec(body);
		if (section !== null) {
			pushToken(tokens, "punctuation", section[1]!);
			pushToken(tokens, "keyword", section[2]!);
			pushToken(tokens, "punctuation", section[3]!);
		} else {
			pushToken(tokens, "plain", body);
		}
	}
	if (comment !== "") pushToken(tokens, "comment", comment);
	return tokens;
}

function keywordsFor(family: LangFamily): Set<string> | undefined {
	switch (family) {
		case "js": return JS_KEYWORDS;
		case "python": return PYTHON_KEYWORDS;
		case "shell": return SHELL_KEYWORDS;
		case "clike": return CLIKE_KEYWORDS;
		case "sql": return SQL_KEYWORDS;
		case "generic": return GENERIC_KEYWORDS;
		default: return undefined;
	}
}

const VAR_RE = /\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9?*@#$-])/uy;
const FLAG_RE = /--?[A-Za-z0-9][A-Za-z0-9_-]*/uy;
const HEX_COLOR_RE = /#[0-9a-fA-F]{3,8}\b/uy;
const AT_RULE_RE = /@[A-Za-z-]+/uy;
const DECORATOR_RE = /@[A-Za-z_][A-Za-z0-9_.]*/uy;
const TAG_RE = /<\/?([A-Za-z][A-Za-z0-9:_-]*)/uy;
const NUM_RE = /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)(?:n|px|em|rem|vh|vw|%|ms|s)?/uy;
const CSS_ID_RE = /[A-Za-z_-][A-Za-z0-9_-]*/uy;
const STD_ID_RE = /[A-Za-z_$][A-Za-z0-9_$]*/uy;
const OP_RE = /(?:===|!==|>>>|<<=|>>=|=>|->|::|\.\.\.|&&|\|\||\?\?|==|!=|<=|>=|\+=|-=|\*=|\/=|%=|\*\*|[+\-*/%=<>!&|^~?])/uy;
const TYPE_PASCAL_RE = /^[A-Z][A-Za-z0-9_]*$/u;
const HAS_LOWER_RE = /[a-z]/u;

function nextNonWsCharCode(s: string, start: number): number {
	for (let k = start; k < s.length; k++) {
		const c = s.charCodeAt(k);
		if (c !== 32 && c !== 9 && c !== 13 && c !== 10 && c !== 12) return c;
	}
	return -1;
}

function isDigitCode(c: number): boolean {
	return c >= 48 && c <= 57;
}

function isIdentStartCode(c: number): boolean {
	return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isWsCharCode(c: number): boolean {
	return c === 32 || c === 9 || c === 13 || c === 10 || c === 12;
}

function tokenizeCodeLine(line: string, family: LangFamily, state: ScanState): CodeToken[] {
	if (family === "diff") return tokenizeDiffLine(line);
	if (family === "yaml") return tokenizeYamlLine(line);

	const tokens: CodeToken[] = [];
	const keywords = keywordsFor(family);
	const supportsSlashComment = family === "js" || family === "clike" || family === "css" || family === "json" || family === "generic";
	const supportsHashComment = family === "python" || family === "shell" || family === "generic";
	const supportsDashComment = family === "sql";
	const supportsBlockComment = family === "js" || family === "clike" || family === "css" || family === "sql" || family === "generic";
	const supportsHtmlComment = family === "markup";

	let i = 0;
	const n = line.length;
	let shellBraceMissingFrom = -1;

	while (i < n) {
		// Continue an open multi-line block comment.
		if (state.blockComment !== undefined) {
			const endMarker = state.blockComment === "html" ? "-->" : "*/";
			const end = line.indexOf(endMarker, i);
			if (end < 0) {
				pushToken(tokens, "comment", line.slice(i));
				return tokens;
			}
			pushToken(tokens, "comment", line.slice(i, end + endMarker.length));
			i = end + endMarker.length;
			state.blockComment = undefined;
			continue;
		}

		// Continue an open multi-line string (template literal or Python triple-quote).
		if (state.multiString !== undefined) {
			const delim = state.multiString;
			let j = i;
			while (j < n) {
				if (line[j] === "\\" && j + 1 < n) { j += 2; continue; }
				if (line.startsWith(delim, j)) {
					pushToken(tokens, "string", line.slice(i, j + delim.length));
					i = j + delim.length;
					state.multiString = undefined;
					j = -1;
					break;
				}
				j += 1;
			}
			if (j !== -1) {
				pushToken(tokens, "string", line.slice(i));
				return tokens;
			}
			continue;
		}

		const ch = line[i]!;

		// Whitespace
		if (ch === " " || ch === "\t") {
			let j = i + 1;
			while (j < n && (line[j] === " " || line[j] === "\t")) j += 1;
			pushToken(tokens, "plain", line.slice(i, j));
			i = j;
			continue;
		}

		// Comments
		if (supportsHtmlComment && line.startsWith("<!--", i)) {
			const end = line.indexOf("-->", i + 4);
			if (end < 0) {
				state.blockComment = "html";
				pushToken(tokens, "comment", line.slice(i));
				return tokens;
			}
			pushToken(tokens, "comment", line.slice(i, end + 3));
			i = end + 3;
			continue;
		}
		if (supportsBlockComment && line.startsWith("/*", i)) {
			const end = line.indexOf("*/", i + 2);
			if (end < 0) {
				state.blockComment = "slash";
				pushToken(tokens, "comment", line.slice(i));
				return tokens;
			}
			pushToken(tokens, "comment", line.slice(i, end + 2));
			i = end + 2;
			continue;
		}
		if (supportsSlashComment && line.startsWith("//", i)) {
			pushToken(tokens, "comment", line.slice(i));
			return tokens;
		}
		if (supportsDashComment && line.startsWith("--", i)) {
			pushToken(tokens, "comment", line.slice(i));
			return tokens;
		}
		if (supportsHashComment && ch === "#" && (family !== "generic" || i === 0 || isWsCharCode(line.charCodeAt(i - 1)))) {
			pushToken(tokens, "comment", line.slice(i));
			return tokens;
		}

		// Python triple-quoted strings
		if (family === "python" && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
			const delim = line.slice(i, i + 3);
			let j = i + 3;
			while (j < n) {
				if (line[j] === "\\" && j + 1 < n) { j += 2; continue; }
				if (line.startsWith(delim, j)) {
					pushToken(tokens, "string", line.slice(i, j + 3));
					i = j + 3;
					j = -1;
					break;
				}
				j += 1;
			}
			if (j !== -1) {
				state.multiString = delim;
				pushToken(tokens, "string", line.slice(i));
				return tokens;
			}
			continue;
		}

		// Template literals (JS/TS)
		if ((family === "js" || family === "generic") && ch === "`") {
			let j = i + 1;
			while (j < n) {
				if (line[j] === "\\" && j + 1 < n) { j += 2; continue; }
				if (line[j] === "`") {
					pushToken(tokens, "string", line.slice(i, j + 1));
					i = j + 1;
					j = -1;
					break;
				}
				j += 1;
			}
			if (j !== -1) {
				state.multiString = "`";
				pushToken(tokens, "string", line.slice(i));
				return tokens;
			}
			continue;
		}

		// Single or double quoted strings
		if (ch === '"' || ch === "'") {
			let j = i + 1;
			while (j < n) {
				if (line[j] === "\\" && j + 1 < n) { j += 2; continue; }
				if (line[j] === ch) { j += 1; break; }
				j += 1;
			}
			const str = line.slice(i, j);
			// Distinguish JSON property keys (`"key":`) from string values.
			const isJsonKey = family === "json" && nextNonWsCharCode(line, j) === 58; // ':'
			pushToken(tokens, isJsonKey ? "type" : "string", str);
			i = j;
			continue;
		}

		// HTML/XML tags
		if (family === "markup" && ch === "<") {
			TAG_RE.lastIndex = i;
			const tagMatch = TAG_RE.exec(line);
			if (tagMatch !== null) {
				const prefixLen = line.charCodeAt(i + 1) === 47 ? 2 : 1; // '/'
				pushToken(tokens, "punctuation", line.slice(i, i + prefixLen));
				pushToken(tokens, "keyword", tagMatch[1]!);
				i += tagMatch[0].length;
				continue;
			}
		}

		// Shell variables ($VAR, ${VAR}, $1) and CLI flags (--foo, -x)
		if (family === "shell") {
			if (ch === "$") {
				if (line.charCodeAt(i + 1) === 123) { // '{'
					if (shellBraceMissingFrom < 0 || i < shellBraceMissingFrom) {
						const closeIdx = line.indexOf("}", i + 2);
						if (closeIdx > i + 2) {
							pushToken(tokens, "type", line.slice(i, closeIdx + 1));
							i = closeIdx + 1;
							continue;
						}
						if (closeIdx < 0) shellBraceMissingFrom = i;
					}
				} else {
					VAR_RE.lastIndex = i;
					const varMatch = VAR_RE.exec(line);
					if (varMatch !== null) {
						pushToken(tokens, "type", varMatch[0]);
						i += varMatch[0].length;
						continue;
					}
				}
			}
			if (ch === "-" && (i === 0 || isWsCharCode(line.charCodeAt(i - 1)))) {
				FLAG_RE.lastIndex = i;
				const flagMatch = FLAG_RE.exec(line);
				if (flagMatch !== null) {
					pushToken(tokens, "type", flagMatch[0]);
					i += flagMatch[0].length;
					continue;
				}
			}
		}

		// CSS hex colors and selectors/properties
		if (family === "css") {
			if (ch === "#") {
				HEX_COLOR_RE.lastIndex = i;
				const hexMatch = HEX_COLOR_RE.exec(line);
				if (hexMatch !== null) {
					pushToken(tokens, "number", hexMatch[0]);
					i += hexMatch[0].length;
					continue;
				}
			}
			if (ch === "@") {
				AT_RULE_RE.lastIndex = i;
				const atMatch = AT_RULE_RE.exec(line);
				if (atMatch !== null) {
					pushToken(tokens, "keyword", atMatch[0]);
					i += atMatch[0].length;
					continue;
				}
			}
		}

		// Numbers (hex, binary, octal, floats, exponents, numeric separators)
		const code0 = ch.charCodeAt(0);
		if (isDigitCode(code0) || (code0 === 46 && i + 1 < n && isDigitCode(line.charCodeAt(i + 1)))) {
			NUM_RE.lastIndex = i;
			const numMatch = NUM_RE.exec(line);
			if (numMatch !== null) {
				pushToken(tokens, "number", numMatch[0]);
				i += numMatch[0].length;
				continue;
			}
		}

		// Decorators / annotations (@Component, @dataclass)
		if ((family === "js" || family === "python" || family === "clike") && ch === "@") {
			DECORATOR_RE.lastIndex = i;
			const decMatch = DECORATOR_RE.exec(line);
			if (decMatch !== null) {
				pushToken(tokens, "type", decMatch[0]);
				i += decMatch[0].length;
				continue;
			}
		}

		// Identifiers, keywords, constants, types, and function calls
		if (isIdentStartCode(code0)) {
			const idRe = family === "css" ? CSS_ID_RE : STD_ID_RE;
			idRe.lastIndex = i;
			const idMatch = idRe.exec(line);
			if (idMatch !== null) {
				const word = idMatch[0];
				const nextCode = nextNonWsCharCode(line, i + word.length);
				let kind: TokenKind = "plain";
				if (family === "sql" && SQL_KEYWORDS.has(word.toUpperCase())) kind = "keyword";
				else if (keywords !== undefined && keywords.has(word)) kind = "keyword";
				else if (CONSTANTS.has(word)) kind = "number";
				else if (family === "css" && nextCode === 58) kind = "type"; // ':'
				else if (family === "markup" && nextCode === 61) kind = "type"; // '='
				else if (nextCode === 40) kind = "function"; // '('
				else if (PRIMITIVE_TYPES.has(word) || (TYPE_PASCAL_RE.test(word) && HAS_LOWER_RE.test(word))) kind = "type";
				pushToken(tokens, kind, word);
				i += word.length;
				continue;
			}
		}

		// Multi-character operators
		OP_RE.lastIndex = i;
		const opMatch = OP_RE.exec(line);
		if (opMatch !== null) {
			pushToken(tokens, "operator", opMatch[0]);
			i += opMatch[0].length;
			continue;
		}

		// Punctuation
		if (code0 === 123 || code0 === 125 || code0 === 40 || code0 === 41 || code0 === 91 || code0 === 93 || code0 === 44 || code0 === 59 || code0 === 58 || code0 === 46) {
			pushToken(tokens, "punctuation", ch);
			i += 1;
			continue;
		}

		pushToken(tokens, "plain", ch);
		i += 1;
	}

	return tokens;
}

/** Tokenize a code snippet into per-line syntax tokens. */
export function tokenizeCode(code: string, lang = ""): CodeToken[][] {
	const family = familyOf(lang);
	const state: ScanState = {};
	const lines = code.replace(/\r\n?/gu, "\n").split("\n");
	return lines.map((line) => tokenizeCodeLine(line, family, state));
}

function colorizeToken(token: CodeToken, c: ReturnType<typeof pc.createColors>): string {
	switch (token.kind) {
		case "keyword": return c.bold(c.magenta(token.text));
		case "string": return c.green(token.text);
		case "number": return c.yellow(token.text);
		case "type": return c.cyan(token.text);
		case "function": return c.blue(token.text);
		case "comment": return c.italic(c.gray(token.text));
		case "operator": return c.white(token.text);
		case "punctuation": return c.dim(token.text);
		case "diff-add": return c.green(token.text);
		case "diff-del": return c.red(token.text);
		case "diff-hunk": return c.bold(c.cyan(token.text));
		default: return token.text;
	}
}

/**
 * Format a code snippet with lightweight terminal ANSI colors via picocolors.
 * Untrusted control characters are sanitized before trusted ANSI color codes are applied.
 */
export function formatCodeAnsi(code: string, lang = "", opts: { color?: boolean } = {}): string {
	const safeCode = sanitizeTerminal(code);
	const c = pc.createColors(opts.color ?? pc.isColorSupported);
	return tokenizeCode(safeCode, lang)
		.map((lineTokens) => lineTokens.map((tok) => colorizeToken(tok, c)).join(""))
		.join("\n");
}

/** Format an entire chat message with picocolors-highlighted fenced code blocks for terminal output. */
export function formatMessageAnsi(text: string, opts: { color?: boolean } = {}): string {
	const c = pc.createColors(opts.color ?? pc.isColorSupported);
	const blocks = parseMessageBlocks(text);
	const parts: string[] = [];
	for (const block of blocks) {
		if (block.kind === "text") {
			parts.push(sanitizeTerminal(block.text));
		} else {
			const label = sanitizeTerminal(normalizeLang(block.lang) || "code").replace(/\n/gu, " ");
			const header = c.dim(`┌─ ${label}`);
			const highlighted = formatCodeAnsi(block.code, block.lang, opts)
				.split("\n")
				.map((line) => `${c.dim("│")} ${line}`)
				.join("\n");
			const footer = c.dim(block.closed ? "└─" : "⋮");
			parts.push(`${header}\n${highlighted}\n${footer}`);
		}
	}
	return parts.join("\n");
}

function ansiFgToken(code: number): { color: string; token: string } | undefined {
	switch (code) {
		case 31: return { color: SYNTAX.diffDel, token: "diff-del" };
		case 32: return { color: SYNTAX.string, token: "string" };
		case 33: return { color: SYNTAX.number, token: "number" };
		case 34: return { color: SYNTAX.function, token: "function" };
		case 35: return { color: SYNTAX.keyword, token: "keyword" };
		case 36: return { color: SYNTAX.type, token: "type" };
		case 37: return { color: SYNTAX.operator, token: "operator" };
		case 90: return { color: SYNTAX.comment, token: "comment" };
		default: return undefined;
	}
}

/**
 * Parse a single ANSI-styled line emitted by picocolors into structured Spans
 * with curated dark-theme hex colors, semantic token roles, and zero raw ESC bytes.
 */
export function ansiLineToSpans(ansiLine: string): Span[] {
	const spans: Span[] = [];
	const sgr = /\u001B\[([0-9;]*)m/gu;
	let color: string | undefined;
	let token: string | undefined;
	let bold = false;
	let italic = false;
	let dim = false;
	let lastIndex = 0;

	const emit = (chunk: string): void => {
		if (chunk === "") return;
		const effectiveColor = color ?? (dim ? SYNTAX.punctuation : undefined);
		const effectiveToken = token ?? (dim ? "punctuation" : undefined);
		const prev = spans.at(-1);
		if (
			prev !== undefined &&
			prev.color === effectiveColor &&
			prev.token === effectiveToken &&
			Boolean(prev.bold) === bold &&
			Boolean(prev.italic) === italic &&
			Boolean(prev.dim) === dim
		) {
			prev.text += chunk;
			return;
		}
		spans.push({
			text: chunk,
			...(effectiveColor === undefined ? {} : { color: effectiveColor }),
			...(effectiveToken === undefined ? {} : { token: effectiveToken }),
			...(bold ? { bold: true } : {}),
			...(italic ? { italic: true } : {}),
			...(dim ? { dim: true } : {}),
		});
	};

	let match: RegExpExecArray | null;
	while ((match = sgr.exec(ansiLine)) !== null) {
		if (match.index > lastIndex) emit(ansiLine.slice(lastIndex, match.index));
		const codes = match[1] === "" ? [0] : match[1]!.split(";").map((s) => Number(s));
		for (const code of codes) {
			if (code === 0) {
				color = undefined;
				token = undefined;
				bold = false;
				italic = false;
				dim = false;
			} else if (code === 1) {
				bold = true;
			} else if (code === 2) {
				dim = true;
			} else if (code === 3) {
				italic = true;
			} else if (code === 22) {
				bold = false;
				dim = false;
			} else if (code === 23) {
				italic = false;
			} else if (code === 39) {
				color = undefined;
				token = undefined;
			} else {
				const mapped = ansiFgToken(code);
				if (mapped !== undefined) {
					color = mapped.color;
					token = mapped.token;
				}
			}
		}
		lastIndex = sgr.lastIndex;
	}
	if (lastIndex < ansiLine.length) emit(ansiLine.slice(lastIndex));
	return spans;
}

/** Wrap a row of colored spans to `width` columns while preserving token colors across line breaks. */
export function wrapSpans(spans: readonly Span[], width: number): Span[][] {
	const w = Math.max(1, width);
	if (spans.length === 0) return [[]];

	// Fast path: if every span is printable ASCII (no tabs/combining/wide glyphs) and the whole line fits <= w,
	// emit a single row with merged adjacent styles without slicing or wrapping loops.
	let totalLen = 0;
	let allAsciiFit = true;
	for (let k = 0; k < spans.length; k++) {
		const s = spans[k]!;
		if (!isAsciiPrintable(s.text)) {
			allAsciiFit = false;
			break;
		}
		totalLen += s.text.length;
		if (totalLen > w) {
			allAsciiFit = false;
			break;
		}
	}
	if (allAsciiFit) {
		let needsRebuild = false;
		let prev: Span | undefined;
		for (let k = 0; k < spans.length; k++) {
			const span = spans[k]!;
			if (span.text === "") {
				needsRebuild = true;
				break;
			}
			if (
				prev !== undefined &&
				prev.color === span.color &&
				prev.bg === span.bg &&
				prev.bold === span.bold &&
				prev.italic === span.italic &&
				prev.dim === span.dim
			) {
				needsRebuild = true;
				break;
			}
			prev = span;
		}
		if (!needsRebuild) {
			return [spans.slice()];
		}
		const singleRow: Span[] = [];
		for (let k = 0; k < spans.length; k++) {
			const span = spans[k]!;
			if (span.text === "") continue;
			const last = singleRow.at(-1);
			if (
				last !== undefined &&
				last.color === span.color &&
				last.bg === span.bg &&
				last.bold === span.bold &&
				last.italic === span.italic &&
				last.dim === span.dim
			) {
				last.text += span.text;
			} else {
				singleRow.push({ ...span });
			}
		}
		return [singleRow];
	}

	const rows: Span[][] = [];
	let current: Span[] = [];
	let used = 0;

	const pushPiece = (span: Span, piece: string): void => {
		if (piece === "") return;
		const prev = current.at(-1);
		if (
			prev !== undefined &&
			prev.color === span.color &&
			prev.bg === span.bg &&
			prev.bold === span.bold &&
			prev.italic === span.italic &&
			prev.dim === span.dim
		) {
			prev.text += piece;
		} else {
			current.push({ ...span, text: piece });
		}
	};

	for (const span of spans) {
		const expanded = span.text.includes("\t") ? span.text.replace(/\t/gu, "    ") : span.text;
		if (isAsciiPrintable(expanded)) {
			let offset = 0;
			const len = expanded.length;
			while (offset < len) {
				const avail = w - used;
				if (avail <= 0) {
					rows.push(current);
					current = [];
					used = 0;
					continue;
				}
				const take = Math.min(avail, len - offset);
				pushPiece(span, offset === 0 && take === len ? expanded : expanded.slice(offset, offset + take));
				used += take;
				offset += take;
				if (offset < len) {
					rows.push(current);
					current = [];
					used = 0;
				}
			}
			continue;
		}
		for (const { segment } of segmenter.segment(expanded)) {
			const gw = stringWidth(segment);
			if (used > 0 && used + gw > w) {
				rows.push(current);
				current = [];
				used = 0;
			}
			pushPiece(span, segment);
			used += gw;
		}
	}
	rows.push(current);
	return rows;
}

const MAX_HIGHLIGHT_CACHE = 256;
const MAX_FRAME_ROWS_CACHE = 512;
const spanLinesCache = new SegmentedLruCache<string, Span[][]>(MAX_HIGHLIGHT_CACHE, {
	name: "tui.spanLinesCache",
	file: "src/tui/highlight.ts",
});
const segmentsCache = new SegmentedLruCache<string, HighlightedSegment[]>(MAX_HIGHLIGHT_CACHE, {
	name: "tui.segmentsCache",
	file: "src/tui/highlight.ts",
});
const messageRowsCache = new SegmentedLruCache<string, FrameLine[]>(MAX_FRAME_ROWS_CACHE, {
	name: "tui.messageRowsCache",
	file: "src/tui/highlight.ts",
});

/** Clear all syntax-highlight and formatted-row caches (invoked automatically on theme switch). */
export function clearHighlightCaches(): void {
	spanLinesCache.clear();
	segmentsCache.clear();
	messageRowsCache.clear();
	messageBlocksCache.clear();
}

/** Expose current cache sizes for bounded-memory and theme-invalidation tests. */
export function highlightCacheSizes(): { spanLines: number; segments: number; messageRows: number } {
	return {
		spanLines: spanLinesCache.size,
		segments: segmentsCache.size,
		messageRows: messageRowsCache.size,
	};
}

onThemeChange(clearHighlightCaches);

function tokensToSpans(tokens: readonly CodeToken[]): Span[] {
	const spans: Span[] = [];
	for (let k = 0; k < tokens.length; k++) {
		const tok = tokens[k]!;
		if (tok.text === "") continue;
		let color: string | undefined;
		let token: string | undefined;
		let bold = false;
		let italic = false;
		let dim = false;
		switch (tok.kind) {
			case "keyword": color = SYNTAX.keyword; token = "keyword"; bold = true; break;
			case "string": color = SYNTAX.string; token = "string"; break;
			case "number": color = SYNTAX.number; token = "number"; break;
			case "type": color = SYNTAX.type; token = "type"; break;
			case "function": color = SYNTAX.function; token = "function"; break;
			case "comment": color = SYNTAX.comment; token = "comment"; italic = true; break;
			case "operator": color = SYNTAX.operator; token = "operator"; break;
			case "punctuation": color = SYNTAX.punctuation; token = "punctuation"; dim = true; break;
			case "diff-add": color = SYNTAX.diffAdd; token = "diff-add"; break;
			case "diff-del": color = SYNTAX.diffDel; token = "diff-del"; break;
			case "diff-hunk": color = SYNTAX.diffHunk; token = "diff-hunk"; bold = true; break;
			default: break;
		}
		const prev = spans.at(-1);
		if (
			prev !== undefined &&
			prev.color === color &&
			prev.token === token &&
			Boolean(prev.bold) === bold &&
			Boolean(prev.italic) === italic &&
			Boolean(prev.dim) === dim
		) {
			prev.text += tok.text;
		} else {
			spans.push({
				text: tok.text,
				...(color === undefined ? {} : { color }),
				...(token === undefined ? {} : { token }),
				...(bold ? { bold: true } : {}),
				...(italic ? { italic: true } : {}),
				...(dim ? { dim: true } : {}),
			});
		}
	}
	return spans;
}

function highlightedSpanLines(code: string, lang: string): Span[][] {
	const cacheable = code.length <= 32_768;
	const cacheKey = cacheable ? `${lang}\0${code}` : "";
	if (cacheable) {
		const hit = spanLinesCache.get(cacheKey);
		if (hit !== undefined) return hit;
	}
	const safeCode = sanitizeTerminal(code);
	const lines = tokenizeCode(safeCode, lang).map(tokensToSpans);
	if (cacheable) spanLinesCache.set(cacheKey, lines);
	return lines;
}

const TWO_SPACE_SPAN: Span = { text: "  " };

/** Build framed, syntax-highlighted FrameLines for one fenced code block in the Ink TUI. */
export function highlightCodeFrameLines(code: string, lang: string, width: number, closed = true, indent = ""): FrameLine[] {
	const w = Math.max(4, width);
	const rawLang = sanitizeTerminal(normalizeLang(lang) || "code").replace(/\n/gu, " ");
	const displayLang = clip(rawLang, Math.max(1, w - 3));
	const headerFill = Math.max(0, w - (3 + fastWidth(displayLang)));
	const borderColor = THEME.border;
	const borderSpan: Span = { text: "│ ", color: borderColor };
	const hasIndent = indent !== "";
	const indentSpan = !hasIndent ? undefined : indent === "  " ? TWO_SPACE_SPAN : { text: indent };
	const headerSpans: Span[] =
		indentSpan === undefined
			? [
					{ text: "┌─ ", color: borderColor },
					{ text: displayLang, color: THEME.accentText, bold: true },
					...(headerFill > 1 ? [{ text: ` ${"─".repeat(headerFill - 1)}`, color: borderColor }] : []),
				]
			: [
					indentSpan,
					{ text: "┌─ ", color: borderColor },
					{ text: displayLang, color: THEME.accentText, bold: true },
					...(headerFill > 1 ? [{ text: ` ${"─".repeat(headerFill - 1)}`, color: borderColor }] : []),
				];
	let headerText = "";
	for (let i = 0; i < headerSpans.length; i++) headerText += headerSpans[i]!.text;
	const out: FrameLine[] = [{ text: headerText, spans: headerSpans }];

	const innerWidth = Math.max(1, w - 2);
	const rawLines = highlightedSpanLines(code, lang);
	for (let i = 0; i < rawLines.length; i++) {
		const lineSpans = rawLines[i]!;
		let lineLen = 0;
		let fitsAscii = lineSpans.length > 0;
		if (fitsAscii) {
			for (let s = 0; s < lineSpans.length; s++) {
				const st = lineSpans[s]!.text;
				if (!isAsciiPrintable(st)) {
					fitsAscii = false;
					break;
				}
				lineLen += st.length;
				if (lineLen > innerWidth) {
					fitsAscii = false;
					break;
				}
			}
		}
		if (fitsAscii) {
			const baseCount = indentSpan !== undefined ? 2 : 1;
			const spans = new Array<Span>(baseCount + lineSpans.length);
			let rowText = hasIndent ? `${indent}│ ` : "│ ";
			if (indentSpan !== undefined) {
				spans[0] = indentSpan;
				spans[1] = borderSpan;
			} else {
				spans[0] = borderSpan;
			}
			for (let s = 0; s < lineSpans.length; s++) {
				const sp = lineSpans[s]!;
				spans[baseCount + s] = sp;
				rowText += sp.text;
			}
			out.push({ text: rowText, spans });
			continue;
		}
		const wrapped = wrapSpans(lineSpans, innerWidth);
		for (let j = 0; j < wrapped.length; j++) {
			const rowSpans = wrapped[j]!;
			const spans: Span[] = indentSpan !== undefined ? [indentSpan, borderSpan, ...rowSpans] : [borderSpan, ...rowSpans];
			let rowText = hasIndent ? `${indent}│ ` : "│ ";
			for (let s = 0; s < rowSpans.length; s++) rowText += rowSpans[s]!.text;
			out.push({ text: rowText, spans });
		}
	}

	const footerInner = closed ? `└${"─".repeat(Math.max(1, w - 1))}` : `⋮${"·".repeat(Math.max(1, w - 1))}`;
	out.push(
		indentSpan === undefined
			? { text: footerInner, spans: [{ text: footerInner, color: borderColor }] }
			: { text: indent + footerInner, spans: [indentSpan, { text: footerInner, color: borderColor }] },
	);
	return out;
}

/**
 * Convert a chat message (text + optional fenced code blocks) into FrameLines for the Ink TUI.
 * Falls back cleanly to standard wrap() when no code fences are present.
 */
export function messageFrameRows(
	text: string,
	width: number,
	opts: { indent?: string; defaultColor?: string } = {},
): FrameLine[] {
	const indent = opts.indent ?? "";
	const bodyWidth = Math.max(1, width);
	const cacheable = text.length <= 16_384;
	const cacheKey = cacheable ? `${bodyWidth}\0${indent}\0${opts.defaultColor ?? ""}\0${text}` : "";
	if (cacheable) {
		const hit = messageRowsCache.get(cacheKey);
		if (hit !== undefined) return hit;
	}
	let out: FrameLine[];
	let blocks: MessageBlock[] | undefined;
	if (text.includes("```") || text.includes("~~~")) {
		blocks = cacheable ? messageBlocksCache.get(text) : undefined;
		if (blocks === undefined) {
			blocks = parseMessageBlocks(text);
			if (cacheable) messageBlocksCache.set(text, blocks);
		}
	}
	const hasCode = blocks !== undefined && blocks.some((b) => b.kind === "code");
	if (!hasCode) {
		const wrapped = wrap(text, bodyWidth);
		out = new Array<FrameLine>(wrapped.length);
		if (opts.defaultColor === undefined) {
			for (let i = 0; i < wrapped.length; i++) {
				const row = wrapped[i]!;
				out[i] = { text: indent === "" ? row : indent + row };
			}
		} else {
			for (let i = 0; i < wrapped.length; i++) {
				const row = wrapped[i]!;
				out[i] = { text: indent === "" ? row : indent + row, color: opts.defaultColor };
			}
		}
	} else {
		out = [];
		for (const block of blocks!) {
			if (block.kind === "text") {
				const wrapped = wrap(block.text, bodyWidth);
				for (let i = 0; i < wrapped.length; i++) {
					const row = wrapped[i]!;
					out.push(
						opts.defaultColor === undefined
							? { text: indent === "" ? row : indent + row }
							: { text: indent === "" ? row : indent + row, color: opts.defaultColor },
					);
				}
			} else {
				const frameLines = highlightCodeFrameLines(block.code, block.lang, bodyWidth, block.closed, indent);
				for (let i = 0; i < frameLines.length; i++) out.push(frameLines[i]!);
			}
		}
	}
	if (cacheable) {
		messageRowsCache.set(cacheKey, out);
	}
	return out;
}

/**
 * Parse and highlight a chat message into serializable segments for the Web UI,
 * powered by the exact same picocolors tokenization pipeline as the terminal renderer.
 */
export function renderMessageSegments(text: string): HighlightedSegment[] {
	const cacheable = text.length <= 65_536;
	if (cacheable) {
		const hit = segmentsCache.get(text);
		if (hit !== undefined) return hit;
	}
	const blocks = parseMessageBlocks(text);
	const result = new Array<HighlightedSegment>(blocks.length);
	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i]!;
		if (block.kind === "text") {
			result[i] = { kind: "text", text: block.text };
		} else {
			result[i] = {
				kind: "code",
				lang: block.lang,
				displayLang: normalizeLang(block.lang) || "code",
				code: block.code,
				closed: block.closed,
				lines: highlightedSpanLines(block.code, block.lang),
			};
		}
	}
	if (cacheable) segmentsCache.set(text, result);
	return result;
}
