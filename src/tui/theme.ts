import { writeSync } from "node:fs";
import type { DecodedImage, WallpaperFit } from "./image-decode.ts";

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
let activeSurface: TuiSurface = { mode: "terminal" };
let activeWallpaper: ActiveTuiWallpaper | undefined;
let activeCursorRow: number | undefined;
const themeChangeListeners = new Set<() => void>();

export function getActiveTuiCursorRow(): number | undefined {
	return activeCursorRow;
}

export function setActiveTuiCursorRow(row: number | undefined): void {
	activeCursorRow = row;
}

export interface ActiveTuiWallpaper {
	path: string;
	key: string;
	image: DecodedImage;
	opacity: number;
	fit: WallpaperFit;
	baseBg: string;
}

export function getActiveThemeId(): string {
	return activeThemeId;
}

export function getActiveThemeVersion(): number {
	return activeThemeVersion;
}

export function getActiveTuiSurface(): TuiSurface {
	return activeSurface;
}

export function getActiveTuiWallpaper(): ActiveTuiWallpaper | undefined {
	return activeWallpaper;
}

/** Update Piroboros's own active TUI wallpaper without mutating the host terminal. */
export function setActiveTuiWallpaper(wallpaper: ActiveTuiWallpaper | undefined): boolean {
	if (activeWallpaper?.key === wallpaper?.key) return false;
	activeWallpaper = wallpaper;
	activeThemeVersion += 1;
	for (const listener of themeChangeListeners) listener();
	return true;
}

/** Update Piroboros's own rendered TUI surface (background & foreground) without mutating the host terminal. */
export function setActiveTuiSurface(surface: TuiSurface): boolean {
	if (
		activeSurface.mode === surface.mode &&
		(surface.mode === "terminal" ||
			(activeSurface.mode === "color" && activeSurface.bg === surface.bg && activeSurface.fg === surface.fg))
	) {
		return false;
	}
	activeSurface = surface.mode === "color" ? { mode: "color", bg: surface.bg, fg: surface.fg } : { mode: "terminal" };
	activeThemeVersion += 1;
	for (const listener of themeChangeListeners) listener();
	return true;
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

export type TuiSurface =
	| { mode: "color"; bg: string; fg: string }
	| { mode: "terminal" };

/** Relative WCAG luminance for an RGB triple `[0..255]` in `[0, 1]`. */
export function rgbLuminance(r: number, g: number, b: number): number {
	const rn = r / 255;
	const gn = g / 255;
	const bn = b / 255;
	const lin = (c: number): number => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
	return 0.2126 * lin(rn) + 0.7152 * lin(gn) + 0.0722 * lin(bn);
}

/** High-contrast RGB foreground (`#18181B` or `#F4F4F5`) for an arbitrary RGB background cell. */
export function autoContrastRgb(r: number, g: number, b: number): readonly [number, number, number] {
	return rgbLuminance(r, g, b) > 0.42 ? [24, 24, 27] : [244, 244, 245];
}

/** Relative WCAG luminance for `#rrggbb` in [0, 1]. */
function luminanceOf(hex: string): number {
	const r = Number.parseInt(hex.slice(1, 3), 16);
	const g = Number.parseInt(hex.slice(3, 5), 16);
	const b = Number.parseInt(hex.slice(5, 7), 16);
	return rgbLuminance(r, g, b);
}

/** High-contrast foreground (`#18181B` or `#F4F4F5`) for a `#rrggbb` TUI surface. */
export function autoContrastFg(hex: string): string {
	return luminanceOf(hex) > 0.42 ? "#18181B" : "#F4F4F5";
}

/** Format `#RRGGBB` as OSC 10/11 `rgb:rr/gg/bb`. */
export function hexToOscRgb(hex: string): string {
	const h = hex.replace(/^#/u, "").toLowerCase();
	return `rgb:${h.slice(0, 2)}/${h.slice(2, 4)}/${h.slice(4, 6)}`;
}

function wrapOsc(body: string, env: NodeJS.ProcessEnv): string {
	const raw = `\u{1B}]${body}\u{7}`;
	if (env.TMUX !== undefined && env.TMUX !== "") {
		return `\u{1B}Ptmux;\u{1B}${raw}\u{1B}\\`;
	}
	return raw;
}

function colorsAllowed(env: NodeJS.ProcessEnv, tty: boolean): boolean {
	if (!tty || env.FORCE_COLOR === "0" || env.FORCE_COLOR === "false") return false;
	if (env.NO_COLOR !== undefined && env.NO_COLOR !== "" && env.FORCE_COLOR === undefined) return false;
	return true;
}

/**
 * Build a single zero-overhead native OSC 10/11 sequence for `surface`, or `undefined` when colors are disabled.
 */
export function tuiSurfaceSequence(env: NodeJS.ProcessEnv, tty: boolean, surface: TuiSurface): string | undefined {
	if (!colorsAllowed(env, tty)) return undefined;
	if (surface.mode === "terminal") return `${wrapOsc("110", env)}${wrapOsc("111", env)}`;
	return `${wrapOsc(`10;${hexToOscRgb(surface.fg)}`, env)}${wrapOsc(`11;${hexToOscRgb(surface.bg)}`, env)}`;
}

/** Emit native OSC 10/11 TUI surface color (or terminal default reset) in a single atomic write. */
export function applyTuiSurface(
	env: NodeJS.ProcessEnv,
	tty: boolean,
	surface: TuiSurface,
	write: (text: string) => void = (text) => writeSync(1, text),
): boolean {
	const seq = tuiSurfaceSequence(env, tty, surface);
	if (seq === undefined) return false;
	try {
		write(seq);
		return true;
	} catch {
		return false;
	}
}

/**
 * Build an iTerm2 `OSC 1337;SetBackgroundImageFile` escape sequence (wrapped for tmux if active).
 * Only emitted when running inside iTerm2; terminals like Windows Terminal ignore this sequence.
 */
export function itermBackgroundImageSequence(imagePath: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (env.TERM_PROGRAM !== "iTerm.app") return undefined;
	const encoded = imagePath === undefined ? "" : Buffer.from(imagePath, "utf8").toString("base64");
	return wrapOsc(`1337;SetBackgroundImageFile=${encoded}`, env);
}

/** Emit a terminal background wallpaper update when running inside a supported terminal (iTerm2). */
export function applyTuiWallpaper(
	imagePath: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
	tty = Boolean(process.stdout.isTTY),
	write: (text: string) => void = (text) => writeSync(1, text),
): boolean {
	if (!tty) return false;
	const seq = itermBackgroundImageSequence(imagePath, env);
	if (seq === undefined) return false;
	try {
		write(seq);
		return true;
	} catch {
		return false;
	}
}

/**
 * The terminal default colors as OSC 10 (foreground) and OSC 11 (background), and the sequences that reset them.
 * Undefined when there is no terminal, or colors are off: the same rule as bin/piroboros.mjs (NO_COLOR with FORCE_COLOR unset,
 * or FORCE_COLOR 0 or false, which chalk reads as level 0).
 */
export function themeSequences(
	env: NodeJS.ProcessEnv,
	tty: boolean,
	surface: TuiSurface = { mode: "color", bg: "#1A1A1A", fg: "#FFFFFF" },
): { start: string; end: string } | undefined {
	if (!colorsAllowed(env, tty)) return undefined;
	const end = `${wrapOsc("110", env)}${wrapOsc("111", env)}`;
	const start = tuiSurfaceSequence(env, tty, surface)!;
	return { start, end };
}
