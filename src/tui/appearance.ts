import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { readJsonFile, writeJsonFile } from "../config.ts";
import { applyTuiPalette, DEFAULT_SYNTAX, DEFAULT_THEME } from "./theme.ts";

// Theme presets, appearance persistence, and secure .jpg/.jpeg/.png background storage.
// Everything pure (validation, normalization, theme lookup) is separated from filesystem helpers.

export type ThemeId = "crimson" | "midnight" | "emerald" | "amber" | "violet" | "paper";
export type BackgroundFit = "cover" | "contain" | "center" | "tile";

export interface SyntaxPalette {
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

export interface ThemePreset {
	id: ThemeId;
	name: string;
	mode: "dark" | "light";
	description: string;
	colors: {
		bg: string;
		bgRgb: string;
		bgElev: string;
		bgHover: string;
		fg: string;
		accent: string;
		accentText: string;
		accentFg: string;
		muted: string;
		border: string;
		ok: string;
		warn: string;
		error: string;
		pillDarkFg: string;
		codeBg: string;
		codeHeader: string;
		codeLineno: string;
		inlineBg: string;
		inlineFg: string;
	};
	syntax: SyntaxPalette;
}

export interface BackgroundSettings {
	filename?: string;
	ext?: ".jpg" | ".png";
	updatedAt?: number;
	opacity: number;
	blur: number;
	paneOpacity: number;
	fit: BackgroundFit;
}

export interface AppearanceConfig {
	theme: ThemeId;
	background: BackgroundSettings;
}

export const MAX_BACKGROUND_BYTES = 8 * 1024 * 1024; // 8 MB
export const ALLOWED_BACKGROUND_EXTS = [".jpg", ".jpeg", ".png"] as const;
export const BACKGROUND_FITS: readonly BackgroundFit[] = ["cover", "contain", "center", "tile"];

export const THEMES: readonly ThemePreset[] = [
	{
		id: "crimson",
		name: "Crimson Obsidian",
		mode: "dark",
		description: "Signature piroboros obsidian and crimson",
		colors: {
			bg: "#1A1A1A",
			bgRgb: "26, 26, 26",
			bgElev: "#202020",
			bgHover: "#282828",
			fg: "#FFFFFF",
			accent: DEFAULT_THEME.accent,
			accentText: DEFAULT_THEME.accentText,
			accentFg: "#FFFFFF",
			muted: DEFAULT_THEME.muted,
			border: DEFAULT_THEME.border,
			ok: DEFAULT_THEME.ok,
			warn: DEFAULT_THEME.warn,
			error: DEFAULT_THEME.error,
			pillDarkFg: "#1A1A1A",
			codeBg: "#141414",
			codeHeader: "#1D1D1D",
			codeLineno: "#5C5C5C",
			inlineBg: "#252525",
			inlineFg: "#67D4F1",
		},
		syntax: { ...DEFAULT_SYNTAX },
	},
	{
		id: "midnight",
		name: "Midnight Slate",
		mode: "dark",
		description: "Cool cobalt accents on deep slate",
		colors: {
			bg: "#0F172A",
			bgRgb: "15, 23, 42",
			bgElev: "#162033",
			bgHover: "#1E293B",
			fg: "#F1F5F9",
			accent: "#2563EB",
			accentText: "#60A5FA",
			accentFg: "#FFFFFF",
			muted: "#94A3B8",
			border: "#334155",
			ok: "#34D399",
			warn: "#FBBF24",
			error: "#FB7185",
			pillDarkFg: "#0F172A",
			codeBg: "#0B1120",
			codeHeader: "#131C30",
			codeLineno: "#64748B",
			inlineBg: "#1E293B",
			inlineFg: "#7DD3FC",
		},
		syntax: {
			keyword: "#C084FC",
			string: "#34D399",
			number: "#FBBF24",
			type: "#38BDF8",
			function: "#60A5FA",
			comment: "#94A3B8",
			operator: "#CBD5E1",
			punctuation: "#94A3B8",
			diffAdd: "#34D399",
			diffDel: "#FB7185",
			diffHunk: "#38BDF8",
			plain: "#E2E8F0",
		},
	},
	{
		id: "emerald",
		name: "Phosphor Matrix",
		mode: "dark",
		description: "Classic dark phosphor terminal palette",
		colors: {
			bg: "#0E1612",
			bgRgb: "14, 22, 18",
			bgElev: "#14201A",
			bgHover: "#1B2B23",
			fg: "#ECFDF5",
			accent: "#059669",
			accentText: "#34D399",
			accentFg: "#FFFFFF",
			muted: "#84A394",
			border: "#263D32",
			ok: "#4ADE80",
			warn: "#FACC15",
			error: "#FB7185",
			pillDarkFg: "#0E1612",
			codeBg: "#09100D",
			codeHeader: "#111C16",
			codeLineno: "#547364",
			inlineBg: "#182921",
			inlineFg: "#6EE7B7",
		},
		syntax: {
			keyword: "#34D399",
			string: "#A3E635",
			number: "#FACC15",
			type: "#2DD4BF",
			function: "#67E8F9",
			comment: "#7B9B8B",
			operator: "#CBD5E1",
			punctuation: "#84A394",
			diffAdd: "#4ADE80",
			diffDel: "#FB7185",
			diffHunk: "#2DD4BF",
			plain: "#E6F4ED",
		},
	},
	{
		id: "amber",
		name: "Amber CRT",
		mode: "dark",
		description: "Warm charcoal with gilded amber glow",
		colors: {
			bg: "#171411",
			bgRgb: "23, 20, 17",
			bgElev: "#201B16",
			bgHover: "#2A231C",
			fg: "#FAF5EE",
			accent: "#B45309",
			accentText: "#F5B942",
			accentFg: "#FFFFFF",
			muted: "#A89B8C",
			border: "#3D342B",
			ok: "#4ADE80",
			warn: "#FBBF24",
			error: "#F87171",
			pillDarkFg: "#171411",
			codeBg: "#110F0C",
			codeHeader: "#1C1813",
			codeLineno: "#6F6255",
			inlineBg: "#28211A",
			inlineFg: "#FCD34D",
		},
		syntax: {
			keyword: "#F5B942",
			string: "#86EFAC",
			number: "#FB923C",
			type: "#7DD3FC",
			function: "#FDE047",
			comment: "#A89B8C",
			operator: "#E7DFD5",
			punctuation: "#A89B8C",
			diffAdd: "#4ADE80",
			diffDel: "#F87171",
			diffHunk: "#7DD3FC",
			plain: "#F5EFE6",
		},
	},
	{
		id: "violet",
		name: "Amethyst Dusk",
		mode: "dark",
		description: "Deep twilight indigo with soft violet highlights",
		colors: {
			bg: "#14121D",
			bgRgb: "20, 18, 29",
			bgElev: "#1B1827",
			bgHover: "#242034",
			fg: "#F5F3FF",
			accent: "#7C3AED",
			accentText: "#C084FC",
			accentFg: "#FFFFFF",
			muted: "#9B93B2",
			border: "#332D47",
			ok: "#34D399",
			warn: "#FBBF24",
			error: "#FB7185",
			pillDarkFg: "#14121D",
			codeBg: "#0F0D16",
			codeHeader: "#181523",
			codeLineno: "#6A6282",
			inlineBg: "#231F33",
			inlineFg: "#D8B4FE",
		},
		syntax: {
			keyword: "#C084FC",
			string: "#34D399",
			number: "#FBBF24",
			type: "#67E8F9",
			function: "#93C5FD",
			comment: "#9B93B2",
			operator: "#DDD6FE",
			punctuation: "#9B93B2",
			diffAdd: "#34D399",
			diffDel: "#FB7185",
			diffHunk: "#67E8F9",
			plain: "#EDE9FE",
		},
	},
	{
		id: "paper",
		name: "Editorial Paper",
		mode: "light",
		description: "High-contrast warm daylight canvas",
		colors: {
			bg: "#F6F5F1",
			bgRgb: "246, 245, 241",
			bgElev: "#FFFFFF",
			bgHover: "#EAE7DF",
			fg: "#18181B",
			accent: "#BE123C",
			accentText: "#9F1239",
			accentFg: "#FFFFFF",
			muted: "#52525B",
			border: "#D4D2CA",
			ok: "#15803D",
			warn: "#B45309",
			error: "#BE123C",
			pillDarkFg: "#FFFFFF",
			codeBg: "#EEECE6",
			codeHeader: "#E4E1D8",
			codeLineno: "#71717A",
			inlineBg: "#E6E3DA",
			inlineFg: "#0369A1",
		},
		syntax: {
			keyword: "#BE123C",
			string: "#15803D",
			number: "#B45309",
			type: "#0369A1",
			function: "#1D4ED8",
			comment: "#64748B",
			operator: "#334155",
			punctuation: "#52525B",
			diffAdd: "#15803D",
			diffDel: "#BE123C",
			diffHunk: "#0369A1",
			plain: "#18181B",
		},
	},
];

export const THEME_IDS: readonly ThemeId[] = THEMES.map((t) => t.id);

export const DEFAULT_APPEARANCE: AppearanceConfig = {
	theme: "crimson",
	background: {
		opacity: 0.42,
		blur: 0,
		paneOpacity: 0.88,
		fit: "cover",
	},
};

export function isValidThemeId(value: unknown): value is ThemeId {
	return typeof value === "string" && THEMES.some((t) => t.id === value);
}

export function getTheme(id: unknown): ThemePreset {
	return THEMES.find((t) => t.id === id) ?? THEMES[0]!;
}

/** Apply a theme preset to the active TUI palette and invalidate TUI render/highlight caches. */
export function activateTuiTheme(id: unknown): ThemePreset {
	const preset = getTheme(id);
	applyTuiPalette(preset.id, preset.colors, preset.syntax);
	return preset;
}

function clamp(n: unknown, min: number, max: number, fallback: number): number {
	if (typeof n !== "number" || !Number.isFinite(n)) return fallback;
	return Math.round(Math.min(max, Math.max(min, n)) * 100) / 100;
}

function sanitizeDisplayFilename(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const base = basename(raw.replace(/\\/gu, "/")).replace(/[^\w.\- ()]/gu, "").trim();
	if (base === "" || base.startsWith(".")) return undefined;
	return base.slice(0, 80);
}

/** Normalize untrusted JSON into a safe, bounded AppearanceConfig. */
export function normalizeAppearance(
	raw: unknown,
	base: AppearanceConfig = DEFAULT_APPEARANCE,
	opts: { trustBackgroundMeta?: boolean } = {},
): AppearanceConfig {
	const trustMeta = opts.trustBackgroundMeta !== false;
	const obj = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const theme: ThemeId = isValidThemeId(obj.theme) ? obj.theme : base.theme;
	const bgRaw = obj.background !== null && typeof obj.background === "object" ? (obj.background as Record<string, unknown>) : {};
	const fit: BackgroundFit =
		typeof bgRaw.fit === "string" && (BACKGROUND_FITS as readonly string[]).includes(bgRaw.fit)
			? (bgRaw.fit as BackgroundFit)
			: base.background.fit;
	const ext = trustMeta && (bgRaw.ext === ".jpg" || bgRaw.ext === ".png") ? bgRaw.ext : base.background.ext;
	const filename = trustMeta ? (sanitizeDisplayFilename(bgRaw.filename) ?? base.background.filename) : base.background.filename;
	const updatedAt = trustMeta && typeof bgRaw.updatedAt === "number" && Number.isFinite(bgRaw.updatedAt) ? Math.floor(bgRaw.updatedAt) : base.background.updatedAt;

	return {
		theme,
		background: {
			...(ext === undefined ? {} : { ext }),
			...(ext !== undefined && filename !== undefined ? { filename } : {}),
			...(ext !== undefined && updatedAt !== undefined ? { updatedAt } : {}),
			opacity: clamp(bgRaw.opacity, 0.05, 1, base.background.opacity),
			blur: clamp(bgRaw.blur, 0, 24, base.background.blur),
			paneOpacity: clamp(bgRaw.paneOpacity, 0.55, 1, base.background.paneOpacity),
			fit,
		},
	};
}

export type ImageValidationResult =
	| { ok: true; ext: ".jpg" | ".png"; mime: "image/jpeg" | "image/png"; safeLabel: string }
	| { ok: false; error: string };

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function isPngBytes(bytes: Uint8Array): boolean {
	if (bytes.length < PNG_MAGIC.length) return false;
	for (let i = 0; i < PNG_MAGIC.length; i += 1) {
		if (bytes[i] !== PNG_MAGIC[i]) return false;
	}
	return true;
}

function isJpegBytes(bytes: Uint8Array): boolean {
	return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/**
 * Strictly validate an uploaded background image by extension (.jpg, .jpeg, .png),
 * byte size limit, and binary file signature (magic bytes).
 */
export function validateImageUpload(
	filename: string,
	bytes: Uint8Array,
	maxBytes: number = MAX_BACKGROUND_BYTES,
): ImageValidationResult {
	if (bytes.length === 0) return { ok: false, error: "Image file is empty." };
	if (bytes.length > maxBytes) {
		const mb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
		return { ok: false, error: `Image exceeds the ${mb} MB size limit.` };
	}
	const ext = extname(filename).toLowerCase();
	if (ext !== ".jpg" && ext !== ".jpeg" && ext !== ".png") {
		return { ok: false, error: "Only .jpg, .jpeg, and .png images are supported." };
	}
	const actualPng = isPngBytes(bytes);
	const actualJpeg = isJpegBytes(bytes);
	if (ext === ".png") {
		if (!actualPng) return { ok: false, error: "File does not appear to be a valid PNG image." };
		return { ok: true, ext: ".png", mime: "image/png", safeLabel: sanitizeDisplayFilename(filename) ?? "background.png" };
	}
	if (!actualJpeg) return { ok: false, error: "File does not appear to be a valid JPEG image." };
	return { ok: true, ext: ".jpg", mime: "image/jpeg", safeLabel: sanitizeDisplayFilename(filename) ?? "background.jpg" };
}

/* --- home persistence & confined file storage ----------------------------------------------------------- */

const APPEARANCE_FILE = "appearance.json";
const BACKGROUNDS_DIR = "backgrounds";

export function appearancePath(home: string): string {
	return join(resolve(home), APPEARANCE_FILE);
}

/** Resolve the stored background path strictly inside `<home>/backgrounds/`. */
export function resolveConfinedBackgroundPath(home: string, ext: ".jpg" | ".png"): string {
	const bgDir = resolve(home, BACKGROUNDS_DIR);
	const target = resolve(bgDir, `custom${ext}`);
	if (!target.startsWith(bgDir + sep)) {
		throw new Error("Resolved background path escaped base directory");
	}
	return target;
}

export function loadAppearance(home: string): AppearanceConfig {
	try {
		const raw = readJsonFile(appearancePath(home));
		const normalized = normalizeAppearance(raw);
		// Verify referenced background file still exists on disk.
		if (normalized.background.ext !== undefined) {
			const file = resolveConfinedBackgroundPath(home, normalized.background.ext);
			if (!existsSync(file)) {
				return {
					theme: normalized.theme,
					background: {
						opacity: normalized.background.opacity,
						blur: normalized.background.blur,
						paneOpacity: normalized.background.paneOpacity,
						fit: normalized.background.fit,
					},
				};
			}
		}
		return normalized;
	} catch {
		return { ...DEFAULT_APPEARANCE, background: { ...DEFAULT_APPEARANCE.background } };
	}
}

export function saveAppearance(home: string, config: AppearanceConfig): AppearanceConfig {
	const clean = normalizeAppearance(config);
	mkdirSync(resolve(home), { recursive: true });
	writeJsonFile(appearancePath(home), clean);
	return clean;
}

export function saveBackgroundImage(
	home: string,
	filename: string,
	bytes: Uint8Array,
	current: AppearanceConfig,
): { ok: true; appearance: AppearanceConfig } | { ok: false; error: string } {
	const checked = validateImageUpload(filename, bytes);
	if (!checked.ok) return checked;

	const bgDir = resolve(home, BACKGROUNDS_DIR);
	mkdirSync(bgDir, { recursive: true });

	const target = resolveConfinedBackgroundPath(home, checked.ext);
	const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	try {
		writeFileSync(tmp, bytes, { mode: 0o600 });
		renameSync(tmp, target);
	} catch (err) {
		try { rmSync(tmp, { force: true }); } catch { /* ignore cleanup errors */ }
		throw err;
	}

	// Only after the new file is atomically in place, remove any previous background with the opposite extension.
	const otherExt: ".jpg" | ".png" = checked.ext === ".png" ? ".jpg" : ".png";
	const otherPath = resolveConfinedBackgroundPath(home, otherExt);
	if (existsSync(otherPath)) rmSync(otherPath, { force: true });

	const next: AppearanceConfig = {
		theme: current.theme,
		background: {
			...current.background,
			ext: checked.ext,
			filename: checked.safeLabel,
			updatedAt: Date.now(),
		},
	};
	return { ok: true, appearance: saveAppearance(home, next) };
}

export function readBackgroundImage(
	home: string,
	ext: ".jpg" | ".png" | undefined,
): { bytes: Buffer; mime: "image/jpeg" | "image/png" } | undefined {
	if (ext === undefined) return undefined;
	const target = resolveConfinedBackgroundPath(home, ext);
	if (!existsSync(target)) return undefined;
	const bytes = readFileSync(target);
	const mime = ext === ".png" ? "image/png" : "image/jpeg";
	return { bytes, mime };
}

export function deleteBackgroundImage(home: string, current: AppearanceConfig): AppearanceConfig {
	for (const ext of [".jpg", ".png"] as const) {
		const target = resolveConfinedBackgroundPath(home, ext);
		if (existsSync(target)) rmSync(target, { force: true });
	}
	const next: AppearanceConfig = {
		theme: current.theme,
		background: {
			opacity: current.background.opacity,
			blur: current.background.blur,
			paneOpacity: current.background.paneOpacity,
			fit: current.background.fit,
		},
	};
	return saveAppearance(home, next);
}
