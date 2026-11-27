// The palette. Body text sets no color and uses the terminal default (white, set with OSC 10 in main.ts).
// Labels, state words and the picker selection use accentText; borders, bars and the prompt use accent.
// Contrast on #1A1A1A: accent 2.27 (decoration only), accentText 4.87, muted 5.18, ok 9.85, warn 9.36, error 5.85.

export const ACCENT_TEXT = "#EC4D73";

export interface TuiThemeColors {
	accent: string;
	accentText: string;
	muted: string;
	border: string;
	ok: string;
	warn: string;
	error: string;
}

export interface TuiSyntaxColors {
	keyword: string;
	string: string;
	number: string;
	type: string;
	function: string;
	comment: string;
	operator: string;
	punctuation: string;
	diffAdd: string;
	diffDel: string;
	diffHunk: string;
	plain: string;
}

export const DEFAULT_THEME: Readonly<TuiThemeColors> = Object.freeze({
	accent: "#A4133C",
	accentText: ACCENT_TEXT,
	muted: "#8C8C8C",
	border: "#3A3A3A",
	ok: "#3DDC97",
	warn: "#E5B84B",
	error: "#FF5C7A",
});

/** Live TUI palette — updated in place by applyTuiPalette() when the active theme changes. */
export const THEME: TuiThemeColors = { ...DEFAULT_THEME };

/** Immutable default syntax highlighting palette calibrated for #1A1A1A / #141414 dark surfaces. */
export const DEFAULT_SYNTAX: Readonly<TuiSyntaxColors> = Object.freeze({
	keyword: "#EC4D73",
	string: "#3DDC97",
	number: "#E5B84B",
	type: "#67D4F1",
	function: "#8AB4F8",
	comment: "#8C8C8C",
	operator: "#D4D4D4",
	punctuation: "#A6A6A6",
	diffAdd: "#3DDC97",
	diffDel: "#FF5C7A",
	diffHunk: "#67D4F1",
	plain: "#F0F0F0",
});

/** Live syntax highlighting palette — updated in place by applyTuiPalette() when the active theme changes. */
export const SYNTAX: TuiSyntaxColors = { ...DEFAULT_SYNTAX };

let activeThemeId = "crimson";
let activeThemeVersion = 1;
const themeChangeListeners = new Set<() => void>();

export function getActiveThemeId(): string {
	return activeThemeId;
}

export function getActiveThemeVersion(): number {
	return activeThemeVersion;
}

/** Register a callback invoked synchronously whenever the active TUI theme changes (used to clear render/highlight caches). */
export function onThemeChange(listener: () => void): () => void {
	themeChangeListeners.add(listener);
	return () => {
		themeChangeListeners.delete(listener);
	};
}

/**
 * Update the active TUI palette and syntax colors, bump the monotonic theme version,
 * and notify registered cache-invalidation listeners. Returns true when a change occurred.
 */
export function applyTuiPalette(id: string, colors: TuiThemeColors, syntax: TuiSyntaxColors): boolean {
	if (
		id === activeThemeId &&
		THEME.accent === colors.accent &&
		THEME.accentText === colors.accentText &&
		THEME.muted === colors.muted &&
		THEME.border === colors.border &&
		THEME.ok === colors.ok &&
		THEME.warn === colors.warn &&
		THEME.error === colors.error &&
		SYNTAX.keyword === syntax.keyword &&
		SYNTAX.string === syntax.string &&
		SYNTAX.number === syntax.number &&
		SYNTAX.type === syntax.type &&
		SYNTAX.function === syntax.function &&
		SYNTAX.comment === syntax.comment &&
		SYNTAX.operator === syntax.operator &&
		SYNTAX.punctuation === syntax.punctuation &&
		SYNTAX.diffAdd === syntax.diffAdd &&
		SYNTAX.diffDel === syntax.diffDel &&
		SYNTAX.diffHunk === syntax.diffHunk &&
		SYNTAX.plain === syntax.plain
	) {
		return false;
	}
	activeThemeId = id;
	THEME.accent = colors.accent;
	THEME.accentText = colors.accentText;
	THEME.muted = colors.muted;
	THEME.border = colors.border;
	THEME.ok = colors.ok;
	THEME.warn = colors.warn;
	THEME.error = colors.error;
	SYNTAX.keyword = syntax.keyword;
	SYNTAX.string = syntax.string;
	SYNTAX.number = syntax.number;
	SYNTAX.type = syntax.type;
	SYNTAX.function = syntax.function;
	SYNTAX.comment = syntax.comment;
	SYNTAX.operator = syntax.operator;
	SYNTAX.punctuation = syntax.punctuation;
	SYNTAX.diffAdd = syntax.diffAdd;
	SYNTAX.diffDel = syntax.diffDel;
	SYNTAX.diffHunk = syntax.diffHunk;
	SYNTAX.plain = syntax.plain;
	activeThemeVersion += 1;
	for (const listener of themeChangeListeners) listener();
	return true;
}

/**
 * The terminal default colors as OSC 10 (foreground) and OSC 11 (background), and the sequences that reset them.
 * Undefined when there is no terminal, or colors are off: the same rule as bin/piroboros.mjs (NO_COLOR with FORCE_COLOR unset,
 * or FORCE_COLOR 0 or false, which chalk reads as level 0).
 */
export function themeSequences(env: NodeJS.ProcessEnv, tty: boolean): { start: string; end: string } | undefined {
	if (!tty || env.FORCE_COLOR === "0" || env.FORCE_COLOR === "false") return undefined;
	if (env.NO_COLOR !== undefined && env.NO_COLOR !== "" && env.FORCE_COLOR === undefined) return undefined;
	const osc = (body: string): string => `\u{1B}]${body}\u{7}`;
	return { start: `${osc("10;rgb:ff/ff/ff")}${osc("11;rgb:1a/1a/1a")}`, end: `${osc("110")}${osc("111")}` };
}
