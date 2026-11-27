import test from "node:test";
import assert from "node:assert/strict";
import stringWidth from "string-width";
import {
	ansiLineToSpans,
	formatCodeAnsi,
	formatMessageAnsi,
	highlightCodeFrameLines,
	messageFrameRows,
	normalizeLang,
	parseMessageBlocks,
	renderMessageSegments,
	tokenizeCode,
	wrapSpans,
} from "./highlight.ts";
import { sanitizeTerminal } from "./sanitize.ts";
import { SYNTAX } from "./theme.ts";
import { clip } from "./viewport.ts";

test("parseMessageBlocks handles plain text, multiple fenced blocks, longer fences, and unclosed fences", () => {
	assert.deepEqual(parseMessageBlocks("just plain text"), [{ kind: "text", text: "just plain text" }]);

	const multi = [
		"Before snippet:",
		"```ts",
		"const x: number = 42;",
		"```",
		"Between snippets",
		"```python",
		"def greet(name):",
		"    return f'hi {name}'",
		"```",
	].join("\r\n");
	const parsed = parseMessageBlocks(multi);
	assert.equal(parsed.length, 4);
	assert.deepEqual(parsed[0], { kind: "text", text: "Before snippet:" });
	assert.deepEqual(parsed[1], { kind: "code", lang: "ts", code: "const x: number = 42;", closed: true });
	assert.deepEqual(parsed[2], { kind: "text", text: "Between snippets" });
	assert.deepEqual(parsed[3], { kind: "code", lang: "python", code: "def greet(name):\n    return f'hi {name}'", closed: true });

	// 4-backtick outer fence containing triple backticks
	const nested = "````md\n```js\nconst a = 1;\n```\n````";
	const nestedBlocks = parseMessageBlocks(nested);
	assert.equal(nestedBlocks.length, 1);
	assert.deepEqual(nestedBlocks[0], { kind: "code", lang: "md", code: "```js\nconst a = 1;\n```", closed: true });

	// Unclosed streaming fence
	const streaming = "Working:\n```bash\necho hello";
	const streamBlocks = parseMessageBlocks(streaming);
	assert.equal(streamBlocks.length, 2);
	assert.deepEqual(streamBlocks[1], { kind: "code", lang: "bash", code: "echo hello", closed: false });
});

test("tokenizeCode recognizes language-specific tokens across JS/TS, Python, JSON, SQL, Bash, and Diff", () => {
	const tsLines = tokenizeCode("/* multi\nline */ const count: number = add(1, 'ok'); // end", "ts");
	assert.equal(tsLines.length, 2);
	assert.deepEqual(tsLines[0], [{ kind: "comment", text: "/* multi" }]);
	const line1 = tsLines[1]!;
	assert.ok(line1.some((t) => t.kind === "comment" && t.text === "line */"));
	assert.ok(line1.some((t) => t.kind === "keyword" && t.text === "const"));
	assert.ok(line1.some((t) => t.kind === "type" && t.text === "number"));
	assert.ok(line1.some((t) => t.kind === "function" && t.text === "add"));
	assert.ok(line1.some((t) => t.kind === "number" && t.text === "1"));
	assert.ok(line1.some((t) => t.kind === "string" && t.text === "'ok'"));
	assert.ok(line1.some((t) => t.kind === "comment" && t.text === "// end"));

	const jsonLines = tokenizeCode('{"enabled": true, "name": "piroboros", "port": 3000}', "json");
	const jToks = jsonLines[0]!;
	assert.ok(jToks.some((t) => t.kind === "type" && t.text === '"enabled"'));
	assert.ok(jToks.some((t) => t.kind === "number" && t.text === "true"));
	assert.ok(jToks.some((t) => t.kind === "string" && t.text === '"piroboros"'));
	assert.ok(jToks.some((t) => t.kind === "number" && t.text === "3000"));

	const sqlLines = tokenizeCode("select id from users where active = true -- filter", "sql");
	assert.ok(sqlLines[0]!.some((t) => t.kind === "keyword" && t.text === "select"));
	assert.ok(sqlLines[0]!.some((t) => t.kind === "keyword" && t.text === "from"));
	assert.ok(sqlLines[0]!.some((t) => t.kind === "comment" && t.text === "-- filter"));

	const diffLines = tokenizeCode("@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;", "diff");
	assert.equal(diffLines[0]![0]!.kind, "diff-hunk");
	assert.equal(diffLines[1]![0]!.kind, "diff-del");
	assert.equal(diffLines[2]![0]!.kind, "diff-add");

	const shLines = tokenizeCode('export PORT=3000 # server\ncurl --silent "$URL"', "bash");
	assert.ok(shLines[0]!.some((t) => t.kind === "keyword" && t.text === "export"));
	assert.ok(shLines[0]!.some((t) => t.kind === "comment" && t.text === "# server"));
	assert.ok(shLines[1]!.some((t) => t.kind === "type" && t.text === "--silent"));
});

test("formatCodeAnsi emits picocolors ANSI sequences safely and sanitizes untrusted ESC input", () => {
	const colored = formatCodeAnsi("const msg = 'hi';", "ts", { color: true });
	assert.ok(colored.includes("\u001B["), "expected picocolors ANSI escape sequences");

	const plain = formatCodeAnsi("const msg = 'hi';", "ts", { color: false });
	assert.equal(plain, "const msg = 'hi';");
	assert.ok(!plain.includes("\u001B["), "expected no ANSI codes when color is disabled");

	// Raw terminal escape inside model output must be neutralized before picocolors wraps tokens
	const hostile = formatCodeAnsi("const s = '\u001B[31mboom';", "ts", { color: true });
	const spans = ansiLineToSpans(hostile);
	const joined = spans.map((s) => s.text).join("");
	assert.ok(joined.includes("␛[31mboom"), "untrusted ESC should be converted to visible placeholder");
	assert.ok(!joined.includes("\u001B"), "parsed spans must contain zero raw ESC bytes");

	const formattedMsg = formatMessageAnsi("Try this:\n```py\nprint(1)\n```", { color: true });
	assert.ok(formattedMsg.includes("python"));
	assert.ok(formattedMsg.includes("\u001B["));
});

test("ansiLineToSpans maps picocolors SGR codes to curated dark-theme hex colors", () => {
	const ansi = formatCodeAnsi("const x = 'ok'; // note", "ts", { color: true });
	const spans = ansiLineToSpans(ansi);
	const kw = spans.find((s) => s.text === "const");
	const str = spans.find((s) => s.text === "'ok'");
	const comment = spans.find((s) => s.text === "// note");

	assert.equal(kw?.color, SYNTAX.keyword);
	assert.equal(kw?.bold, true);
	assert.equal(str?.color, SYNTAX.string);
	assert.equal(comment?.color, SYNTAX.comment);
	assert.equal(comment?.italic, true);
});

test("wrapSpans and messageFrameRows respect terminal width and preserve colors on wrapped code", () => {
	const msg = "Summary:\n```ts\nconst veryLongVariableName = 'a very long string literal that must wrap cleanly';\n```\nDone.";
	const rows = messageFrameRows(msg, 36, { indent: "  " });
	assert.ok(rows.length >= 6);
	// Every row should fit within 2 (indent) + 36 (body width) columns
	for (const row of rows) {
		assert.ok(stringWidth(row.text) <= 38, `row exceeded width: "${row.text}" (${stringWidth(row.text)})`);
	}
	// Header should show normalized language name
	assert.ok(rows.some((r) => r.text.includes("typescript")));
	// String color should be preserved on wrapped code lines
	const greenSpans = rows.flatMap((r) => r.spans ?? []).filter((s) => s.color === SYNTAX.string);
	assert.ok(greenSpans.length >= 2, "expected wrapped string across multiple rows to retain string color");

	// wrapSpans handles tabs and narrow widths cleanly
	const wrapped = wrapSpans([{ text: "\tabcdef", color: SYNTAX.keyword }], 5);
	assert.equal(wrapped.length, 2);
	assert.equal(wrapped[0]![0]!.text, "    a");
	assert.equal(wrapped[1]![0]!.text, "bcdef");
	assert.equal(wrapped[1]![0]!.color, SYNTAX.keyword);
});

test("renderMessageSegments produces web-ready segments with normalized language and colored lines", () => {
	assert.equal(normalizeLang("ts"), "typescript");
	assert.equal(normalizeLang("py"), "python");
	assert.equal(normalizeLang(""), "");

	const segs = renderMessageSegments("Check `foo()`:\n```ts\nreturn 123;\n```");
	assert.equal(segs.length, 2);
	assert.deepEqual(segs[0], { kind: "text", text: "Check `foo()`:" });
	const codeSeg = segs[1]!;
	assert.equal(codeSeg.kind, "code");
	if (codeSeg.kind === "code") {
		assert.equal(codeSeg.displayLang, "typescript");
		assert.equal(codeSeg.lines.length, 1);
		assert.ok(codeSeg.lines[0]!.some((s) => s.text === "return" && s.color === SYNTAX.keyword));
		assert.ok(codeSeg.lines[0]!.some((s) => s.text === "123" && s.color === SYNTAX.number));
	}
});

test("F-24: sanitizeTerminal expands tabs and highlight sanitizes and clips block.lang headers", () => {
	const tabClean = sanitizeTerminal("a\tb");
	assert.equal(tabClean.includes("\t"), false, "sanitizeTerminal must expand raw tab bytes");
	assert.equal(tabClean, "a    b");
	const clippedTab = clip("a\tb\tc", 6);
	assert.equal(clippedTab.includes("\t"), false);
	assert.ok(stringWidth(clippedTab) <= 6, `clipped tab width exceeded 6: ${stringWidth(clippedTab)}`);

	const ansiMsg = formatMessageAnsi("```\u001b[31mEVIL\nx = 1\n```", { color: false });
	assert.equal(ansiMsg.includes("\u001b"), false, "formatMessageAnsi must sanitize ESC bytes in block.lang");
	assert.ok(ansiMsg.includes("␛"), "ESC byte in block.lang should be rendered fail-visible as ␛");

	const codeFrame = highlightCodeFrameLines("x = 1", "\u001b[31m" + "a".repeat(80), 24);
	assert.equal(codeFrame[0]!.text.includes("\u001b"), false, "highlightCodeFrameLines must sanitize block.lang");
	assert.ok(stringWidth(sanitizeTerminal(codeFrame[0]!.text)) <= 24, `code frame header exceeded width 24: ${stringWidth(codeFrame[0]!.text)}`);
});
