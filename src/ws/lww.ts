// The .lww rule file: gitignore-style rules that name the paths where the side modified later wins a merge.
// Ported from the LayerFS decision model (model.js lwwRules and lwwMatch, MIT; see NOTICE and merge.ts).

export const INCLUDE_MAX = 16;

export interface LwwRule {
	pattern: string;
	neg: boolean;
	re: RegExp;
}

type GlobToken = { kind: "**" } | { kind: "*" } | { kind: "?" } | { kind: "ch"; ch: string };
type CompiledLww = { anchored: boolean; tokens: GlobToken[] };
const compiledRules = new WeakMap<LwwRule, CompiledLww>();

function compileGlob(pat: string): GlobToken[] {
	const tokens: GlobToken[] = [];
	const parts = pat.split("**");
	for (let p = 0; p < parts.length; p += 1) {
		if (p > 0 && tokens.at(-1)?.kind !== "**") tokens.push({ kind: "**" });
		const seg = parts[p]!;
		for (let i = 0; i < seg.length; i += 1) {
			const c = seg[i]!;
			if (c === "*") {
				if (tokens.at(-1)?.kind !== "*" && tokens.at(-1)?.kind !== "**") tokens.push({ kind: "*" });
			} else if (c === "?") {
				tokens.push({ kind: "?" });
			} else {
				tokens.push({ kind: "ch", ch: c });
			}
		}
	}
	return tokens;
}

function matchGlob(tokens: readonly GlobToken[], anchored: boolean, path: string): boolean {
	const m = tokens.length;
	const n = path.length;
	let cur = new Uint8Array(m + 1);
	const closeEpsilon = (arr: Uint8Array): void => {
		for (let k = 0; k < m; k += 1) {
			if (arr[k] && (tokens[k]!.kind === "**" || tokens[k]!.kind === "*")) arr[k + 1] = 1;
		}
	};
	for (let j = 0; j <= n; j += 1) {
		if (j === 0 || (!anchored && path[j - 1] === "/")) cur[0] = 1;
		closeEpsilon(cur);
		if (cur[m] && (j === n || path[j] === "/")) return true;
		if (j === n) break;
		const c = path[j]!;
		const next = new Uint8Array(m + 1);
		for (let k = 0; k < m; k += 1) {
			if (!cur[k]) continue;
			const tok = tokens[k]!;
			if (tok.kind === "**") next[k] = 1;
			else if (tok.kind === "*") { if (c !== "/") next[k] = 1; }
			else if (tok.kind === "?") { if (c !== "/") next[k + 1] = 1; }
			else if (c === tok.ch) next[k + 1] = 1;
		}
		cur = next;
	}
	return false;
}

/**
 * Rules from the text of a .lww file, in order. `# comment` and blank lines are skipped; `!` negates; a `/` inside a
 * pattern anchors it to the root; `*` and `?` stay inside one name, `**` crosses folders. `%include <file>` splices the
 * rules of another file, read through `readInclude` (undefined when absent); a file already read is skipped, and at
 * most INCLUDE_MAX files are included, the rest ignored. A path nothing matches stays a conflict, so a dropped include is safe.
 */
export function lwwRules(text: string, readInclude: (file: string) => string | undefined): LwwRule[] {
	const seen = new Set<string>();
	const parse = (body: string): LwwRule[] => {
		const rules: LwwRule[] = [];
		for (let line of body.split("\n")) {
			line = line.trim();
			if (!line || line.startsWith("#")) continue;
			const inc = /^%include\s+(\S+)$/u.exec(line);
			if (inc) {
				const file = inc[1]!.replace(/^\/+/u, "");
				if (seen.has(file) || seen.size >= INCLUDE_MAX) continue;
				seen.add(file);
				const included = readInclude(file);
				if (included !== undefined) rules.push(...parse(included));
				continue;
			}
			const neg = line.startsWith("!");
			let pat = (neg ? line.slice(1) : line).replace(/\/$/u, "");
			const anchored = pat.includes("/");
			pat = pat.replace(/^\//u, "");
			const collapsed = pat.replace(/\*\*+/gu, "**").replace(/([^*]|^)\*{2,}(?!\*)/gu, "$1*");
			const rx = collapsed.split("**").map((s) => s.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*+/gu, "[^/]*").replace(/\?/gu, "[^/]")).join(".*");
			const rule: LwwRule = { pattern: line, neg, re: new RegExp(`${anchored ? "^" : "(^|/)"}${rx}($|/)`) };
			compiledRules.set(rule, { anchored, tokens: compileGlob(pat) });
			rules.push(rule);
		}
		return rules;
	};
	return parse(text);
}

/** The rule that decides `path`: the last matching rule, or null when it is a `!` rule or none matches. */
export function lwwMatch(rules: LwwRule[], path: string): LwwRule | null {
	let hit: LwwRule | null = null;
	const p = path.replace(/^\//u, "");
	for (const r of rules) {
		const compiled = compiledRules.get(r);
		const matched = compiled !== undefined ? matchGlob(compiled.tokens, compiled.anchored, p) : r.re.test(p);
		if (matched) hit = r.neg ? null : r;
	}
	return hit;
}
