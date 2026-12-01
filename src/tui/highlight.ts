import pc from "picocolors";
import stringWidth from "string-width";
import { LruCache, SegmentedLruCache } from "../web-perf.ts";
import { sanitizeTerminal } from "./sanitize.ts";
import { onThemeChange, SYNTAX, THEME } from "./theme.ts";
import { clip, fastWidth, isAsciiPrintable, wrap, type FrameLine, type Span } from "./viewport.ts";

// Lightweight syntax highlighting for fenced code blocks in chat messages.

export type MessageBlock = { kind: "text"; text: string } | { kind: "code"; lang: string; code: string; closed: boolean };
export type TokenKind = "keyword" | "string" | "comment" | "number" | "type" | "function" | "operator" | "punctuation" | "diff-add" | "diff-del" | "diff-hunk" | "plain";
export interface CodeToken { kind: TokenKind; text: string }
export type HighlightedSegment = { kind: "text"; text: string } | { kind: "code"; lang: string; displayLang: string; code: string; closed: boolean; lines: Span[][] };

type LangFamily = "js" | "python" | "shell" | "json" | "sql" | "markup" | "css" | "yaml" | "diff" | "clike" | "generic";
const LANG_DISPLAY: Record<string, string> = { ts: "typescript", tsx: "tsx", js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript", py: "python", sh: "bash", zsh: "zsh", shell: "shell", ps1: "powershell", rs: "rust", rb: "ruby", yml: "yaml", md: "markdown", cs: "csharp", cpp: "cpp", "c++": "cpp", cxx: "cpp", cc: "cpp", jsonc: "jsonc" };
const LANG_FAMILY: Record<string, LangFamily> = {
	js: "js", jsx: "js", ts: "js", tsx: "js", mjs: "js", cjs: "js", javascript: "js", typescript: "js",
	py: "python", python: "python", sh: "shell", bash: "shell", zsh: "shell", shell: "shell", ps1: "shell", powershell: "shell",
	json: "json", jsonc: "json", sql: "sql", postgres: "sql", postgresql: "sql", sqlite: "sql", mysql: "sql",
	html: "markup", htm: "markup", xml: "markup", svg: "markup", css: "css", scss: "css", less: "css",
	yaml: "yaml", yml: "yaml", toml: "yaml", ini: "yaml", diff: "diff", patch: "diff",
	c: "clike", h: "clike", cpp: "clike", "c++": "clike", cxx: "clike", cc: "clike", hpp: "clike", java: "clike", cs: "clike", csharp: "clike", go: "clike", golang: "clike", rs: "clike", rust: "clike", swift: "clike", kt: "clike", kotlin: "clike",
};

const JS_KW = new Set(["as", "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "declare", "default", "delete", "do", "else", "enum", "export", "extends", "finally", "for", "from", "function", "get", "if", "implements", "import", "in", "infer", "instanceof", "interface", "is", "keyof", "let", "module", "namespace", "new", "of", "override", "package", "private", "protected", "public", "readonly", "return", "satisfies", "set", "static", "super", "switch", "this", "throw", "try", "type", "typeof", "var", "void", "while", "with", "yield"]);
const PY_KW = new Set(["and", "as", "assert", "async", "await", "break", "case", "class", "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "match", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield"]);
const SH_KW = new Set(["case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if", "in", "local", "readonly", "return", "select", "set", "shift", "source", "then", "unset", "until", "while"]);
const CL_KW = new Set(["abstract", "as", "async", "auto", "await", "break", "case", "catch", "chan", "class", "const", "continue", "crate", "default", "defer", "do", "dyn", "else", "enum", "extern", "fallthrough", "final", "finally", "fn", "for", "func", "go", "goto", "if", "impl", "import", "in", "inline", "interface", "let", "loop", "map", "match", "mod", "move", "mut", "namespace", "new", "override", "package", "private", "protected", "pub", "public", "range", "ref", "return", "select", "self", "Self", "sizeof", "static", "struct", "super", "switch", "template", "this", "throw", "trait", "try", "type", "typedef", "typename", "union", "unsafe", "use", "using", "val", "var", "virtual", "volatile", "where", "while", "yield"]);
const SQL_KW = new Set(["ADD", "ALL", "ALTER", "AND", "AS", "ASC", "BEGIN", "BETWEEN", "BY", "CASE", "CHECK", "COLUMN", "COMMIT", "CONSTRAINT", "CREATE", "CROSS", "DEFAULT", "DELETE", "DESC", "DISTINCT", "DROP", "ELSE", "END", "EXISTS", "FOREIGN", "FROM", "FULL", "GROUP", "HAVING", "IF", "IN", "INDEX", "INNER", "INSERT", "INTO", "IS", "JOIN", "KEY", "LEFT", "LIKE", "LIMIT", "NOT", "NULL", "OFFSET", "ON", "OR", "ORDER", "OUTER", "PRIMARY", "REFERENCES", "RETURNING", "RIGHT", "ROLLBACK", "SELECT", "SET", "TABLE", "THEN", "TRANSACTION", "UNION", "UNIQUE", "UPDATE", "USING", "VALUES", "VIEW", "WHEN", "WHERE", "WITH"]);
const GENERIC_KW = new Set([...JS_KW, ...PY_KW, ...SH_KW, ...CL_KW]);
const PRIMITIVE_TYPES = new Set(["any", "bigint", "bool", "boolean", "byte", "char", "double", "f32", "f64", "float", "i8", "i16", "i32", "i64", "i128", "int", "int32", "int64", "isize", "never", "number", "object", "rune", "short", "str", "string", "symbol", "u8", "u16", "u32", "u64", "u128", "uint", "unknown", "usize", "void"]);
const CONSTANTS = new Set(["true", "false", "null", "undefined", "NaN", "Infinity", "True", "False", "None", "nil"]);
const KEYWORDS_MAP: Partial<Record<LangFamily, Set<string>>> = { js: JS_KW, python: PY_KW, shell: SH_KW, clike: CL_KW, sql: SQL_KW, generic: GENERIC_KW };
const segmenter = new Intl.Segmenter();

export function normalizeLang(raw: string): string {
	const cleaned = raw.trim().split(/\s+/u)[0]?.toLowerCase() ?? "";
	return cleaned === "" ? "" : (LANG_DISPLAY[cleaned] ?? cleaned);
}

const familyOf = (lang: string): LangFamily => LANG_FAMILY[lang.trim().split(/\s+/u)[0]?.toLowerCase() ?? ""] ?? "generic";
const messageBlocksCache = new LruCache<string, MessageBlock[]>(128);

export function parseMessageBlocks(text: string): MessageBlock[] {
	const norm = text.includes("\r") ? text.replace(/\r\n?/gu, "\n") : text;
	if (!norm.includes("```") && !norm.includes("~~~")) return [{ kind: "text", text: norm }];
	const blocks: MessageBlock[] = [];
	const len = norm.length;
	let lineStart = 0;
	let textStart = -1;
	let textEnd = 0;
	const flushText = () => {
		if (textStart >= 0) {
			blocks.push({ kind: "text", text: norm.slice(textStart, textEnd) });
			textStart = -1;
		}
	};
	while (lineStart <= len) {
		const nl = norm.indexOf("\n", lineStart);
		const lineEnd = nl < 0 ? len : nl;
		let p = lineStart;
		while (p < lineEnd && p - lineStart < 3 && norm.charCodeAt(p) === 32) p += 1;
		const fc = p + 2 < lineEnd ? norm.charCodeAt(p) : -1;
		let q = p;
		if (fc === 96 || fc === 126) while (q < lineEnd && norm.charCodeAt(q) === fc) q += 1;
		const fenceLen = q - p;
		const badBt = fc === 96 && norm.slice(q, lineEnd).includes("`");
		if (fenceLen < 3 || badBt) {
			if (textStart < 0) textStart = lineStart;
			textEnd = lineEnd;
			if (nl < 0) break;
			lineStart = nl + 1;
			continue;
		}
		flushText();
		const lang = norm.slice(q, lineEnd).trim().split(/\s+/u)[0] ?? "";
		if (nl < 0) {
			blocks.push({ kind: "code", lang, code: "", closed: false });
			break;
		}
		lineStart = nl + 1;
		let codeStart = -1;
		let codeEnd = 0;
		let closed = false;
		let hitEnd = false;
		while (true) {
			const cNl = norm.indexOf("\n", lineStart);
			const cEnd = cNl < 0 ? len : cNl;
			let cp = lineStart;
			while (cp < cEnd && cp - lineStart < 3 && norm.charCodeAt(cp) === 32) cp += 1;
			let cq = cp;
			if (cp + fenceLen <= cEnd && norm.charCodeAt(cp) === fc) while (cq < cEnd && norm.charCodeAt(cq) === fc) cq += 1;
			const isClose = cq - cp >= fenceLen && /^[ \t]*$/u.test(norm.slice(cq, cEnd));
			if (isClose) {
				closed = true;
				if (cNl < 0) hitEnd = true;
				else lineStart = cNl + 1;
				break;
			}
			if (codeStart < 0) codeStart = lineStart;
			codeEnd = cEnd;
			if (cNl < 0) { hitEnd = true; break; }
			lineStart = cNl + 1;
		}
		blocks.push({ kind: "code", lang, code: codeStart < 0 ? "" : norm.slice(codeStart, codeEnd), closed });
		if (hitEnd) break;
	}
	flushText();
	return blocks.length === 0 ? [{ kind: "text", text: norm }] : blocks;
}

interface ScanState { blockComment?: "slash" | "html"; multiString?: string }
const pushTok = (tokens: CodeToken[], kind: TokenKind, text: string): void => {
	if (!text) return;
	const prev = tokens.at(-1);
	if (prev && prev.kind === kind) prev.text += text;
	else tokens.push({ kind, text });
};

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
const nextNonWs = (s: string, from: number): number => {
	for (let k = from; k < s.length; k += 1) {
		const c = s.charCodeAt(k);
		if (c !== 32 && c !== 9 && c !== 13 && c !== 10 && c !== 12) return c;
	}
	return -1;
};
const sticky = (re: RegExp, line: string, i: number) => { re.lastIndex = i; return re.exec(line); };

function scanEscapedUntil(line: string, from: number, endMarker: string): number {
	let j = from;
	while (j < line.length) {
		if (line[j] === "\\" && j + 1 < line.length) { j += 2; continue; }
		if (line.startsWith(endMarker, j)) return j;
		j += 1;
	}
	return -1;
}

function tokenizeCodeLine(line: string, family: LangFamily, state: ScanState): CodeToken[] {
	if (family === "diff") {
		if (line.startsWith("@@")) return [{ kind: "diff-hunk", text: line }];
		if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) return [{ kind: "comment", text: line }];
		if (line.startsWith("+")) return [{ kind: "diff-add", text: line }];
		if (line.startsWith("-")) return [{ kind: "diff-del", text: line }];
		return [{ kind: "plain", text: line }];
	}
	if (family === "yaml") {
		const tokens: CodeToken[] = [];
		const cIdx = line.search(/(?:^|\s)#/u);
		const body = cIdx >= 0 ? line.slice(0, cIdx === 0 ? 0 : cIdx + 1) : line;
		const kv = /^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*:\s*)(.*)$/u.exec(body);
		if (kv) {
			pushTok(tokens, "plain", kv[1]!);
			pushTok(tokens, "type", kv[2]!);
			pushTok(tokens, "punctuation", kv[3]!);
			const val = kv[4]!;
			if (val) pushTok(tokens, /^-?(?:0x[\da-fA-F]+|\d+(?:\.\d+)?)$/u.test(val.trim()) || CONSTANTS.has(val.trim()) ? "number" : "string", val);
		} else {
			const sec = /^(\s*\[)([^\]]+)(\]\s*)$/u.exec(body);
			if (sec) { pushTok(tokens, "punctuation", sec[1]!); pushTok(tokens, "keyword", sec[2]!); pushTok(tokens, "punctuation", sec[3]!); }
			else pushTok(tokens, "plain", body);
		}
		if (cIdx >= 0) pushTok(tokens, "comment", line.slice(cIdx === 0 ? 0 : cIdx + 1));
		return tokens;
	}

	const tokens: CodeToken[] = [];
	const keywords = KEYWORDS_MAP[family];
	let i = 0;
	const n = line.length;
	let shellBraceMissingFrom = -1;

	while (i < n) {
		if (state.blockComment !== undefined) {
			const endM = state.blockComment === "html" ? "-->" : "*/";
			const end = line.indexOf(endM, i);
			if (end < 0) { pushTok(tokens, "comment", line.slice(i)); return tokens; }
			pushTok(tokens, "comment", line.slice(i, end + endM.length));
			i = end + endM.length;
			state.blockComment = undefined;
			continue;
		}
		if (state.multiString !== undefined) {
			const end = scanEscapedUntil(line, i, state.multiString);
			if (end < 0) { pushTok(tokens, "string", line.slice(i)); return tokens; }
			pushTok(tokens, "string", line.slice(i, end + state.multiString.length));
			i = end + state.multiString.length;
			state.multiString = undefined;
			continue;
		}
		const ch = line[i]!;
		const c0 = ch.charCodeAt(0);
		if (ch === " " || ch === "\t") {
			let j = i + 1;
			while (j < n && (line[j] === " " || line[j] === "\t")) j += 1;
			pushTok(tokens, "plain", line.slice(i, j));
			i = j;
			continue;
		}
		if (family === "markup" && line.startsWith("<!--", i)) {
			const end = line.indexOf("-->", i + 4);
			if (end < 0) { state.blockComment = "html"; pushTok(tokens, "comment", line.slice(i)); return tokens; }
			pushTok(tokens, "comment", line.slice(i, end + 3)); i = end + 3; continue;
		}
		if ((family === "js" || family === "clike" || family === "css" || family === "sql" || family === "generic") && line.startsWith("/*", i)) {
			const end = line.indexOf("*/", i + 2);
			if (end < 0) { state.blockComment = "slash"; pushTok(tokens, "comment", line.slice(i)); return tokens; }
			pushTok(tokens, "comment", line.slice(i, end + 2)); i = end + 2; continue;
		}
		if (((family === "js" || family === "clike" || family === "css" || family === "json" || family === "generic") && line.startsWith("//", i))
			|| (family === "sql" && line.startsWith("--", i))
			|| ((family === "python" || family === "shell" || family === "generic") && ch === "#" && (family !== "generic" || i === 0 || /\s/.test(line[i - 1]!)))) {
			pushTok(tokens, "comment", line.slice(i));
			return tokens;
		}
		if (family === "python" && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
			const delim = line.slice(i, i + 3);
			const end = scanEscapedUntil(line, i + 3, delim);
			if (end < 0) { state.multiString = delim; pushTok(tokens, "string", line.slice(i)); return tokens; }
			pushTok(tokens, "string", line.slice(i, end + 3)); i = end + 3; continue;
		}
		if ((family === "js" || family === "generic") && ch === "`") {
			const end = scanEscapedUntil(line, i + 1, "`");
			if (end < 0) { state.multiString = "`"; pushTok(tokens, "string", line.slice(i)); return tokens; }
			pushTok(tokens, "string", line.slice(i, end + 1)); i = end + 1; continue;
		}
		if (ch === '"' || ch === "'") {
			const end = scanEscapedUntil(line, i + 1, ch);
			const to = end < 0 ? n : end + 1;
			pushTok(tokens, family === "json" && nextNonWs(line, to) === 58 ? "type" : "string", line.slice(i, to));
			i = to;
			continue;
		}
		if (family === "markup" && ch === "<") {
			const m = sticky(TAG_RE, line, i);
			if (m) {
				pushTok(tokens, "punctuation", line.slice(i, i + (line[i + 1] === "/" ? 2 : 1)));
				pushTok(tokens, "keyword", m[1]!);
				i += m[0].length;
				continue;
			}
		}
		if (family === "shell") {
			if (ch === "$") {
				if (line.charCodeAt(i + 1) === 123) {
					if (shellBraceMissingFrom < 0 || i < shellBraceMissingFrom) {
						const closeIdx = line.indexOf("}", i + 2);
						if (closeIdx > i + 2) { pushTok(tokens, "type", line.slice(i, closeIdx + 1)); i = closeIdx + 1; continue; }
						if (closeIdx < 0) shellBraceMissingFrom = i;
					}
				} else {
					const m = sticky(VAR_RE, line, i);
					if (m) { pushTok(tokens, "type", m[0]); i += m[0].length; continue; }
				}
			}
			if (ch === "-" && (i === 0 || /\s/.test(line[i - 1]!))) {
				const m = sticky(FLAG_RE, line, i);
				if (m) { pushTok(tokens, "type", m[0]); i += m[0].length; continue; }
			}
		}
		if (family === "css") {
			const m = ch === "#" ? sticky(HEX_COLOR_RE, line, i) : ch === "@" ? sticky(AT_RULE_RE, line, i) : null;
			if (m) { pushTok(tokens, ch === "#" ? "number" : "keyword", m[0]); i += m[0].length; continue; }
		}
		if ((c0 >= 48 && c0 <= 57) || (c0 === 46 && i + 1 < n && line.charCodeAt(i + 1) >= 48 && line.charCodeAt(i + 1) <= 57)) {
			const m = sticky(NUM_RE, line, i);
			if (m) { pushTok(tokens, "number", m[0]); i += m[0].length; continue; }
		}
		if ((family === "js" || family === "python" || family === "clike") && ch === "@") {
			const m = sticky(DECORATOR_RE, line, i);
			if (m) { pushTok(tokens, "type", m[0]); i += m[0].length; continue; }
		}
		if ((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || c0 === 95 || c0 === 36) {
			const m = sticky(family === "css" ? CSS_ID_RE : STD_ID_RE, line, i);
			if (m) {
				const word = m[0];
				const next = nextNonWs(line, i + word.length);
				let kind: TokenKind = "plain";
				if (family === "sql" && SQL_KW.has(word.toUpperCase())) kind = "keyword";
				else if (keywords?.has(word)) kind = "keyword";
				else if (CONSTANTS.has(word)) kind = "number";
				else if ((family === "css" && next === 58) || (family === "markup" && next === 61)) kind = "type";
				else if (next === 40) kind = "function";
				else if (PRIMITIVE_TYPES.has(word) || (/^[A-Z][A-Za-z0-9_]*$/.test(word) && /[a-z]/.test(word))) kind = "type";
				pushTok(tokens, kind, word);
				i += word.length;
				continue;
			}
		}
		const op = sticky(OP_RE, line, i);
		if (op) { pushTok(tokens, "operator", op[0]); i += op[0].length; continue; }
		pushTok(tokens, "{}()[],;:.".includes(ch) ? "punctuation" : "plain", ch);
		i += 1;
	}
	return tokens;
}

export function tokenizeCode(code: string, lang = ""): CodeToken[][] {
	const family = familyOf(lang);
	const state: ScanState = {};
	return code.replace(/\r\n?/gu, "\n").split("\n").map((line) => tokenizeCodeLine(line, family, state));
}

function spanStyleFor(kind: TokenKind): Omit<Span, "text"> {
	switch (kind) {
		case "keyword": return { color: SYNTAX.keyword, token: kind, bold: true };
		case "string": return { color: SYNTAX.string, token: kind };
		case "number": return { color: SYNTAX.number, token: kind };
		case "type": return { color: SYNTAX.type, token: kind };
		case "function": return { color: SYNTAX.function, token: kind };
		case "comment": return { color: SYNTAX.comment, token: kind, italic: true };
		case "operator": return { color: SYNTAX.operator, token: kind };
		case "punctuation": return { color: SYNTAX.punctuation, token: kind, dim: true };
		case "diff-add": return { color: SYNTAX.diffAdd, token: kind };
		case "diff-del": return { color: SYNTAX.diffDel, token: kind };
		case "diff-hunk": return { color: SYNTAX.diffHunk, token: kind, bold: true };
		default: return {};
	}
}

function appendSpan(target: Span[], next: Span): void {
	if (!next.text) return;
	const prev = target.at(-1);
	if (prev && prev.color === next.color && prev.bg === next.bg && prev.token === next.token && Boolean(prev.bold) === Boolean(next.bold) && Boolean(prev.italic) === Boolean(next.italic) && Boolean(prev.dim) === Boolean(next.dim)) {
		prev.text += next.text;
	} else {
		target.push(next);
	}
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

export function formatCodeAnsi(code: string, lang = "", opts: { color?: boolean } = {}): string {
	const c = pc.createColors(opts.color ?? pc.isColorSupported);
	return tokenizeCode(sanitizeTerminal(code), lang).map((line) => line.map((tok) => colorizeToken(tok, c)).join("")).join("\n");
}

export function formatMessageAnsi(text: string, opts: { color?: boolean } = {}): string {
	const c = pc.createColors(opts.color ?? pc.isColorSupported);
	return parseMessageBlocks(text).map((block) => {
		if (block.kind === "text") return sanitizeTerminal(block.text);
		const label = sanitizeTerminal(normalizeLang(block.lang) || "code").replace(/\n/gu, " ");
		const body = formatCodeAnsi(block.code, block.lang, opts).split("\n").map((l) => `${c.dim("│")} ${l}`).join("\n");
		return `${c.dim(`┌─ ${label}`)}\n${body}\n${c.dim(block.closed ? "└─" : "⋮")}`;
	}).join("\n");
}

const SGR_MAP: Record<number, { color: string; token: string }> = {
	31: { color: SYNTAX.diffDel, token: "diff-del" },
	32: { color: SYNTAX.string, token: "string" },
	33: { color: SYNTAX.number, token: "number" },
	34: { color: SYNTAX.function, token: "function" },
	35: { color: SYNTAX.keyword, token: "keyword" },
	36: { color: SYNTAX.type, token: "type" },
	37: { color: SYNTAX.operator, token: "operator" },
	90: { color: SYNTAX.comment, token: "comment" },
};

export function ansiLineToSpans(ansiLine: string): Span[] {
	const spans: Span[] = [];
	const sgr = /\u001B\[([0-9;]*)m/gu;
	let color: string | undefined;
	let token: string | undefined;
	let bold = false, italic = false, dim = false, lastIndex = 0;
	const emit = (chunk: string) => {
		if (!chunk) return;
		const effColor = color ?? (dim ? SYNTAX.punctuation : undefined);
		const effToken = token ?? (dim ? "punctuation" : undefined);
		appendSpan(spans, { text: chunk, ...(effColor ? { color: effColor } : {}), ...(effToken ? { token: effToken } : {}), ...(bold ? { bold: true } : {}), ...(italic ? { italic: true } : {}), ...(dim ? { dim: true } : {}) });
	};
	let match: RegExpExecArray | null;
	while ((match = sgr.exec(ansiLine)) !== null) {
		if (match.index > lastIndex) emit(ansiLine.slice(lastIndex, match.index));
		for (const code of (match[1] === "" ? [0] : match[1]!.split(";").map(Number))) {
			if (code === 0) { color = token = undefined; bold = italic = dim = false; }
			else if (code === 1) bold = true;
			else if (code === 2) dim = true;
			else if (code === 3) italic = true;
			else if (code === 22) { bold = false; dim = false; }
			else if (code === 23) italic = false;
			else if (code === 39) { color = token = undefined; }
			else if (SGR_MAP[code]) { color = SGR_MAP[code]!.color; token = SGR_MAP[code]!.token; }
		}
		lastIndex = sgr.lastIndex;
	}
	if (lastIndex < ansiLine.length) emit(ansiLine.slice(lastIndex));
	return spans;
}

export function wrapSpans(spans: readonly Span[], width: number): Span[][] {
	const w = Math.max(1, width);
	if (spans.length === 0) return [[]];
	const rows: Span[][] = [];
	let current: Span[] = [];
	let used = 0;
	for (const span of spans) {
		const expanded = span.text.includes("\t") ? span.text.replace(/\t/gu, "    ") : span.text;
		if (isAsciiPrintable(expanded)) {
			let offset = 0;
			while (offset < expanded.length) {
				if (used >= w) { rows.push(current); current = []; used = 0; }
				const take = Math.min(w - used, expanded.length - offset);
				appendSpan(current, { ...span, text: offset === 0 && take === expanded.length ? expanded : expanded.slice(offset, offset + take) });
				used += take;
				offset += take;
			}
			continue;
		}
		for (const { segment } of segmenter.segment(expanded)) {
			const gw = stringWidth(segment);
			if (used > 0 && used + gw > w) { rows.push(current); current = []; used = 0; }
			appendSpan(current, { ...span, text: segment });
			used += gw;
		}
	}
	rows.push(current);
	return rows;
}

const spanLinesCache = new SegmentedLruCache<string, Span[][]>(256, { name: "tui.spanLinesCache", file: "src/tui/highlight.ts" });
const segmentsCache = new SegmentedLruCache<string, HighlightedSegment[]>(256, { name: "tui.segmentsCache", file: "src/tui/highlight.ts" });
const messageRowsCache = new SegmentedLruCache<string, FrameLine[]>(512, { name: "tui.messageRowsCache", file: "src/tui/highlight.ts" });

export function clearHighlightCaches(): void {
	spanLinesCache.clear();
	segmentsCache.clear();
	messageRowsCache.clear();
	messageBlocksCache.clear();
}

export function highlightCacheSizes(): { spanLines: number; segments: number; messageRows: number } {
	return { spanLines: spanLinesCache.size, segments: segmentsCache.size, messageRows: messageRowsCache.size };
}
onThemeChange(clearHighlightCaches);

function tokensToSpans(tokens: readonly CodeToken[]): Span[] {
	const spans: Span[] = [];
	for (const tok of tokens) {
		if (!tok.text) continue;
		appendSpan(spans, { text: tok.text, ...spanStyleFor(tok.kind) });
	}
	return spans;
}

function highlightedSpanLines(code: string, lang: string): Span[][] {
	const cacheKey = code.length <= 32_768 ? `${lang}\0${code}` : "";
	if (cacheKey) { const hit = spanLinesCache.get(cacheKey); if (hit !== undefined) return hit; }
	const lines = tokenizeCode(sanitizeTerminal(code), lang).map(tokensToSpans);
	if (cacheKey) spanLinesCache.set(cacheKey, lines);
	return lines;
}

export function highlightCodeFrameLines(code: string, lang: string, width: number, closed = true, indent = ""): FrameLine[] {
	const w = Math.max(4, width);
	const displayLang = clip(sanitizeTerminal(normalizeLang(lang) || "code").replace(/\n/gu, " "), Math.max(1, w - 3));
	const headerFill = Math.max(0, w - (3 + fastWidth(displayLang)));
	const borderColor = THEME.border;
	const borderSpan: Span = { text: "│ ", color: borderColor };
	const indentSpan = indent ? { text: indent } : undefined;
	const headerSpans: Span[] = [
		...(indentSpan ? [indentSpan] : []),
		{ text: "┌─ ", color: borderColor },
		{ text: displayLang, color: THEME.accentText, bold: true },
		...(headerFill > 1 ? [{ text: ` ${"─".repeat(headerFill - 1)}`, color: borderColor }] : []),
	];
	const out: FrameLine[] = [{ text: headerSpans.map((s) => s.text).join(""), spans: headerSpans }];
	const innerW = Math.max(1, w - 2);
	for (const lineSpans of highlightedSpanLines(code, lang)) {
		const wrapped = lineSpans.length > 0 && lineSpans.every((s) => isAsciiPrintable(s.text)) && lineSpans.reduce((n, s) => n + s.text.length, 0) <= innerW
			? [lineSpans]
			: wrapSpans(lineSpans, innerW);
		for (const rowSpans of wrapped) {
			const spans = indentSpan ? [indentSpan, borderSpan, ...rowSpans] : [borderSpan, ...rowSpans];
			out.push({ text: `${indent}│ ${rowSpans.map((s) => s.text).join("")}`, spans });
		}
	}
	const footer = closed ? `└${"─".repeat(Math.max(1, w - 1))}` : `⋮${"·".repeat(Math.max(1, w - 1))}`;
	out.push({ text: indent + footer, spans: indentSpan ? [indentSpan, { text: footer, color: borderColor }] : [{ text: footer, color: borderColor }] });
	return out;
}

export function messageFrameRows(text: string, width: number, opts: { indent?: string; defaultColor?: string } = {}): FrameLine[] {
	const indent = opts.indent ?? "";
	const bodyW = Math.max(1, width);
	const key = text.length <= 16_384 ? `${bodyW}\0${indent}\0${opts.defaultColor ?? ""}\0${text}` : "";
	if (key) { const hit = messageRowsCache.get(key); if (hit !== undefined) return hit; }
	const pushText = (out: FrameLine[], s: string) => {
		for (const row of wrap(s, bodyW)) out.push(opts.defaultColor ? { text: indent + row, color: opts.defaultColor } : { text: indent + row });
	};
	const out: FrameLine[] = [];
	if (text.includes("```") || text.includes("~~~")) {
		const blocks = key ? (messageBlocksCache.get(text) ?? (() => { const b = parseMessageBlocks(text); messageBlocksCache.set(text, b); return b; })()) : parseMessageBlocks(text);
		for (const b of blocks) {
			if (b.kind === "text") pushText(out, b.text);
			else out.push(...highlightCodeFrameLines(b.code, b.lang, bodyW, b.closed, indent));
		}
	} else {
		pushText(out, text);
	}
	if (key) messageRowsCache.set(key, out);
	return out;
}

export function renderMessageSegments(text: string): HighlightedSegment[] {
	const cacheable = text.length <= 65_536;
	if (cacheable) { const hit = segmentsCache.get(text); if (hit !== undefined) return hit; }
	const result: HighlightedSegment[] = parseMessageBlocks(text).map((block) =>
		block.kind === "text"
			? { kind: "text", text: block.text }
			: { kind: "code", lang: block.lang, displayLang: normalizeLang(block.lang) || "code", code: block.code, closed: block.closed, lines: highlightedSpanLines(block.code, block.lang) },
	);
	if (cacheable) segmentsCache.set(text, result);
	return result;
}
