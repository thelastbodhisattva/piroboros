import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { writeBytesAtomic, writeTextAtomic } from "../atomic-fs.ts";
import { readJsonFile, writeJsonFile } from "../config.ts";
import { applyTuiPalette, autoContrastFg, DEFAULT_SYNTAX, DEFAULT_THEME, type ActiveTuiWallpaper, type TuiSurface } from "./theme.ts";
import { decodeImageFile, type DecodedImage } from "./image-decode.ts";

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
	/** Native OSC 10/11 TUI background preset id or `#rrggbb` hex (`undefined` follows active theme). */
	tuiBg?: string;
}

export interface TuiBgPreset {
	id: string;
	name: string;
	description: string;
	hex?: string;
}

export const TUI_BG_PRESETS: readonly TuiBgPreset[] = [
	{ id: "theme", name: "Match active theme", description: "Follow the active theme preset background" },
	{ id: "terminal", name: "Native terminal", description: "Reset to your terminal's own background / transparency" },
	{ id: "obsidian", name: "Obsidian Black", description: "Deep low-glare studio black", hex: "#121214" },
	{ id: "midnight", name: "Midnight Navy", description: "Deep cobalt slate surface", hex: "#0B1220" },
	{ id: "forest", name: "Deep Forest", description: "Dark pine phosphor canvas", hex: "#0A1510" },
	{ id: "crimson", name: "Crimson Shadow", description: "Subtle oxblood charcoal", hex: "#170B0F" },
	{ id: "charcoal", name: "Warm Charcoal", description: "Soft espresso neutral", hex: "#1A1816" },
	{ id: "indigo", name: "Twilight Indigo", description: "Muted plum-indigo dark surface", hex: "#12101E" },
	{ id: "pitch", name: "True Pitch", description: "Pure OLED black (#000000)", hex: "#000000" },
	{ id: "paper", name: "Editorial Paper", description: "Warm high-contrast daylight canvas", hex: "#F6F5F1" },
];

export const TUI_BG_PRESET_IDS: readonly string[] = TUI_BG_PRESETS.map((p) => p.id);
export const HEX_COLOR_RE = /^#[0-9a-f]{6}$/iu;

export function isValidTuiBg(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const lower = value.trim().toLowerCase();
	return TUI_BG_PRESET_IDS.includes(lower) || HEX_COLOR_RE.test(lower);
}

/** Normalize a TUI background setting: `"theme"` and invalid inputs normalize to `undefined`. */
export function normalizeTuiBg(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const lower = value.trim().toLowerCase();
	if (lower === "" || lower === "theme") return undefined;
	if (TUI_BG_PRESET_IDS.includes(lower) || HEX_COLOR_RE.test(lower)) return lower;
	return undefined;
}

/** Resolve the exact native OSC surface colors for the given appearance config. */
export function resolveTuiSurface(appearance: Pick<AppearanceConfig, "theme" | "background">): TuiSurface {
	const spec = normalizeTuiBg(appearance.background.tuiBg);
	if (spec === "terminal") return { mode: "terminal" };
	if (spec === undefined) {
		const preset = getTheme(appearance.theme);
		return { mode: "color", bg: preset.colors.bg, fg: preset.colors.fg };
	}
	if (HEX_COLOR_RE.test(spec)) {
		const hex = spec.toUpperCase();
		return { mode: "color", bg: hex, fg: autoContrastFg(hex) };
	}
	const bgPreset = TUI_BG_PRESETS.find((p) => p.id === spec);
	if (bgPreset?.hex !== undefined) {
		return { mode: "color", bg: bgPreset.hex, fg: autoContrastFg(bgPreset.hex) };
	}
	const preset = getTheme(appearance.theme);
	return { mode: "color", bg: preset.colors.bg, fg: preset.colors.fg };
}

export interface AppearanceConfig {
	theme: ThemeId;
	background: BackgroundSettings;
}

export const MAX_BACKGROUND_BYTES = 8 * 1024 * 1024; // 8 MB
export const ALLOWED_BACKGROUND_EXTS = [".jpg", ".jpeg", ".png"] as const;
export const BACKGROUND_FITS: readonly BackgroundFit[] = ["cover", "contain", "center", "tile"];

type ThemeColorsTuple = readonly [
	string, string, string, string, string, string, string, string, string, string,
	string, string, string, string, string, string, string, string, string,
];
type ThemeSyntaxTuple = readonly [
	string, string, string, string, string, string, string, string, string, string, string, string,
];

function mkTheme(
	id: ThemeId,
	name: string,
	mode: ThemePreset["mode"],
	description: string,
	c: ThemeColorsTuple,
	s?: ThemeSyntaxTuple,
): ThemePreset {
	return {
		id,
		name,
		mode,
		description,
		colors: {
			bg: c[0], bgRgb: c[1], bgElev: c[2], bgHover: c[3], fg: c[4],
			accent: c[5], accentText: c[6], accentFg: c[7], muted: c[8], border: c[9],
			ok: c[10], warn: c[11], error: c[12], pillDarkFg: c[13],
			codeBg: c[14], codeHeader: c[15], codeLineno: c[16], inlineBg: c[17], inlineFg: c[18],
		},
		syntax: s === undefined
			? { ...DEFAULT_SYNTAX }
			: {
				keyword: s[0], string: s[1], number: s[2], type: s[3], function: s[4], comment: s[5],
				operator: s[6], punctuation: s[7], diffAdd: s[8], diffDel: s[9], diffHunk: s[10], plain: s[11],
			},
	};
}

export const THEMES: readonly ThemePreset[] = [
	mkTheme("crimson", "Crimson Obsidian", "dark", "Signature piroboros obsidian and crimson", [
		"#1A1A1A", "26, 26, 26", "#202020", "#282828", "#FFFFFF",
		DEFAULT_THEME.accent, DEFAULT_THEME.accentText, "#FFFFFF", DEFAULT_THEME.muted, DEFAULT_THEME.border,
		DEFAULT_THEME.ok, DEFAULT_THEME.warn, DEFAULT_THEME.error, "#1A1A1A",
		"#141414", "#1D1D1D", "#5C5C5C", "#252525", "#67D4F1",
	]),
	mkTheme("midnight", "Midnight Slate", "dark", "Cool cobalt accents on deep slate", [
		"#0F172A", "15, 23, 42", "#162033", "#1E293B", "#F1F5F9",
		"#2563EB", "#60A5FA", "#FFFFFF", "#94A3B8", "#334155",
		"#34D399", "#FBBF24", "#FB7185", "#0F172A",
		"#0B1120", "#131C30", "#64748B", "#1E293B", "#7DD3FC",
	], ["#C084FC", "#34D399", "#FBBF24", "#38BDF8", "#60A5FA", "#94A3B8", "#CBD5E1", "#94A3B8", "#34D399", "#FB7185", "#38BDF8", "#E2E8F0"]),
	mkTheme("emerald", "Phosphor Matrix", "dark", "Classic dark phosphor terminal palette", [
		"#0E1612", "14, 22, 18", "#14201A", "#1B2B23", "#ECFDF5",
		"#059669", "#34D399", "#FFFFFF", "#84A394", "#263D32",
		"#4ADE80", "#FACC15", "#FB7185", "#0E1612",
		"#09100D", "#111C16", "#547364", "#182921", "#6EE7B7",
	], ["#34D399", "#A3E635", "#FACC15", "#2DD4BF", "#67E8F9", "#7B9B8B", "#CBD5E1", "#84A394", "#4ADE80", "#FB7185", "#2DD4BF", "#E6F4ED"]),
	mkTheme("amber", "Amber CRT", "dark", "Warm charcoal with gilded amber glow", [
		"#171411", "23, 20, 17", "#201B16", "#2A231C", "#FAF5EE",
		"#B45309", "#F5B942", "#FFFFFF", "#A89B8C", "#3D342B",
		"#4ADE80", "#FBBF24", "#F87171", "#171411",
		"#110F0C", "#1C1813", "#6F6255", "#28211A", "#FCD34D",
	], ["#F5B942", "#86EFAC", "#FB923C", "#7DD3FC", "#FDE047", "#A89B8C", "#E7DFD5", "#A89B8C", "#4ADE80", "#F87171", "#7DD3FC", "#F5EFE6"]),
	mkTheme("violet", "Amethyst Dusk", "dark", "Deep twilight indigo with soft violet highlights", [
		"#14121D", "20, 18, 29", "#1B1827", "#242034", "#F5F3FF",
		"#7C3AED", "#C084FC", "#FFFFFF", "#9B93B2", "#332D47",
		"#34D399", "#FBBF24", "#FB7185", "#14121D",
		"#0F0D16", "#181523", "#6A6282", "#231F33", "#D8B4FE",
	], ["#C084FC", "#34D399", "#FBBF24", "#67E8F9", "#93C5FD", "#9B93B2", "#DDD6FE", "#9B93B2", "#34D399", "#FB7185", "#67E8F9", "#EDE9FE"]),
	mkTheme("paper", "Editorial Paper", "light", "High-contrast warm daylight canvas", [
		"#F6F5F1", "246, 245, 241", "#FFFFFF", "#EAE7DF", "#18181B",
		"#BE123C", "#9F1239", "#FFFFFF", "#52525B", "#D4D2CA",
		"#15803D", "#B45309", "#BE123C", "#FFFFFF",
		"#EEECE6", "#E4E1D8", "#71717A", "#E6E3DA", "#0369A1",
	], ["#BE123C", "#15803D", "#B45309", "#0369A1", "#1D4ED8", "#64748B", "#334155", "#52525B", "#15803D", "#BE123C", "#0369A1", "#18181B"]),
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
	const tuiBg = "tuiBg" in bgRaw ? normalizeTuiBg(bgRaw.tuiBg) : base.background.tuiBg;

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
			...(tuiBg === undefined ? {} : { tuiBg }),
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

function withoutBackgroundImage(cfg: AppearanceConfig): AppearanceConfig {
	const { ext: _e, filename: _f, updatedAt: _u, ...rest } = cfg.background;
	return { theme: cfg.theme, background: rest };
}

export function loadAppearance(home: string): AppearanceConfig {
	try {
		const raw = readJsonFile(appearancePath(home));
		const normalized = normalizeAppearance(raw);
		// Verify referenced background file still exists on disk.
		if (normalized.background.ext !== undefined && !existsSync(resolveConfinedBackgroundPath(home, normalized.background.ext))) {
			return withoutBackgroundImage(normalized);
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
	writeBytesAtomic(target, bytes, 0o600);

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

let decodedWallpaperCache: { cacheKey: string; image: DecodedImage } | undefined;

/** Resolve the stored background image on disk as a decoded TUI wallpaper descriptor, or `undefined` if absent/unreadable. */
export function resolveTuiWallpaper(
	home: string,
	appearance: Pick<AppearanceConfig, "theme" | "background">,
): ActiveTuiWallpaper | undefined {
	const ext = appearance.background.ext;
	if (ext === undefined) return undefined;
	let filePath: string;
	try {
		filePath = resolveConfinedBackgroundPath(home, ext);
	} catch {
		return undefined;
	}
	let st;
	try {
		st = statSync(filePath);
	} catch {
		return undefined;
	}
	if (!st.isFile() || st.size <= 0 || st.size > MAX_BACKGROUND_BYTES) return undefined;

	const stamp = appearance.background.updatedAt ?? st.mtimeMs;
	const fileCacheKey = `${filePath}|${st.mtimeMs}|${st.size}`;
	let image = decodedWallpaperCache?.cacheKey === fileCacheKey ? decodedWallpaperCache.image : undefined;
	if (image === undefined) {
		image = decodeImageFile(filePath, MAX_BACKGROUND_BYTES);
		if (image === undefined) return undefined;
		decodedWallpaperCache = { cacheKey: fileCacheKey, image };
	}

	const surface = resolveTuiSurface(appearance);
	const baseBg = surface.mode === "color" ? surface.bg : getTheme(appearance.theme).colors.bg;
	const key = `${filePath}|${stamp}|${st.size}|${appearance.background.opacity}|${appearance.background.fit}|${baseBg}`;
	return {
		path: filePath,
		key,
		image,
		opacity: appearance.background.opacity,
		fit: appearance.background.fit,
		baseBg,
	};
}

export function deleteBackgroundImage(home: string, current: AppearanceConfig): AppearanceConfig {
	for (const ext of [".jpg", ".png"] as const) {
		const target = resolveConfinedBackgroundPath(home, ext);
		if (existsSync(target)) rmSync(target, { force: true });
	}
	return saveAppearance(home, withoutBackgroundImage(current));
}

export interface ScannedImage {
	path: string;
	name: string;
	dirLabel: string;
	mtimeMs: number;
	size: number;
}

function unquoteAndExpandPath(rawPath: string, profile: string): string {
	let cleaned = rawPath.trim();
	if (
		cleaned.length >= 2 &&
		((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'")))
	) {
		cleaned = cleaned.slice(1, -1).trim();
	}
	if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
		return join(profile, cleaned.slice(2));
	}
	return cleaned;
}

/** Validate and copy a `.jpg`/`.jpeg`/`.png` wallpaper from disk into `<home>/backgrounds/`. */
export function loadBackgroundImageFromPath(
	home: string,
	rawPath: string,
	cwd: string,
	current: AppearanceConfig,
	profile: string = homedir(),
): { ok: true; appearance: AppearanceConfig; storedPath: string } | { ok: false; error: string } {
	const expanded = unquoteAndExpandPath(rawPath, profile);
	if (expanded === "") return { ok: false, error: "Image file path is required." };
	const target = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
	if (!existsSync(target)) return { ok: false, error: `File not found: ${target}` };
	let stat;
	try {
		stat = statSync(target);
	} catch (error) {
		return { ok: false, error: `Cannot inspect image file: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (!stat.isFile()) return { ok: false, error: `Not a regular file: ${target}` };
	if (stat.size === 0) return { ok: false, error: "Image file is empty." };
	if (stat.size > MAX_BACKGROUND_BYTES) {
		const mb = Math.round((MAX_BACKGROUND_BYTES / (1024 * 1024)) * 10) / 10;
		return { ok: false, error: `Image exceeds the ${mb} MB size limit.` };
	}
	const bytes = readFileSync(target);
	const saved = saveBackgroundImage(home, basename(target), bytes, current);
	if (!saved.ok) return saved;
	return {
		ok: true,
		appearance: saved.appearance,
		storedPath: resolveConfinedBackgroundPath(home, saved.appearance.background.ext!),
	};
}

/** Scan local folders (up to depth 2) for `.jpg`/`.jpeg`/`.png` wallpapers within the size limit. */
export function scanLocalBackgroundImages(
	dirs: readonly { dir: string; label: string }[],
	maxResults = 120,
): ScannedImage[] {
	const found: ScannedImage[] = [];
	const seen = new Set<string>();
	const normKey = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);

	const walk = (dir: string, label: string, depth: number): void => {
		if (found.length >= maxResults * 2 || depth > 2 || !existsSync(dir)) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const ent of entries) {
			if (ent.isSymbolicLink()) continue;
			if (ent.name.startsWith(".")) continue;
			const full = resolve(dir, ent.name);
			if (ent.isDirectory()) {
				if (ent.name !== "node_modules" && depth < 2) walk(full, label, depth + 1);
				continue;
			}
			if (!ent.isFile()) continue;
			const ext = extname(ent.name).toLowerCase();
			if (!(ALLOWED_BACKGROUND_EXTS as readonly string[]).includes(ext)) continue;
			const key = normKey(full);
			if (seen.has(key)) continue;
			seen.add(key);
			try {
				const st = statSync(full);
				if (st.isFile() && st.size > 0 && st.size <= MAX_BACKGROUND_BYTES) {
					found.push({ path: full, name: ent.name, dirLabel: label, mtimeMs: st.mtimeMs, size: st.size });
				}
			} catch {
				// Skip unreadable files.
			}
		}
	};

	for (const entry of dirs) walk(resolve(entry.dir), entry.label, 0);
	found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
	return found.slice(0, maxResults);
}

/** Open the OS native file picker filtered strictly to `.jpg`, `.jpeg`, and `.png` images. */
export function openNativeImagePicker(
	signal?: AbortSignal,
	platform: NodeJS.Platform = process.platform,
): Promise<{ ok: true; path: string | undefined } | { ok: false; reason: string }> {
	let bin: string;
	let args: string[];
	if (platform === "win32") {
		bin = "powershell.exe";
		const script = [
			"Add-Type -AssemblyName System.Windows.Forms",
			"$owner = New-Object System.Windows.Forms.Form",
			"$owner.TopMost = $true",
			"$dlg = New-Object System.Windows.Forms.OpenFileDialog",
			"$dlg.Title = 'Choose piroboros background wallpaper'",
			"$dlg.Filter = 'Image Files (*.jpg;*.jpeg;*.png)|*.jpg;*.jpeg;*.png'",
			"if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.FileName }",
			"$dlg.Dispose()",
			"$owner.Dispose()",
		].join("; ");
		args = ["-NoProfile", "-NonInteractive", "-STA", "-Command", script];
	} else if (platform === "darwin") {
		bin = "osascript";
		args = ["-e", 'POSIX path of (choose file with prompt "Choose piroboros background wallpaper" of type {"public.jpeg", "public.png"})'];
	} else {
		bin = "zenity";
		args = [
			"--file-selection",
			"--title=Choose piroboros background wallpaper",
			"--file-filter=Images (*.jpg *.jpeg *.png) | *.jpg *.jpeg *.png *.JPG *.JPEG *.PNG",
		];
	}

	return new Promise((resolvePromise) => {
		execFile(
			bin,
			args,
			{ encoding: "utf8", windowsHide: true, timeout: 120_000, ...(signal === undefined ? {} : { signal }) },
			(error, stdout, stderr) => {
				if (error === null) {
					const picked = stdout.trim();
					resolvePromise({ ok: true, path: picked === "" ? undefined : picked });
					return;
				}
				if (error.name === "AbortError") {
					resolvePromise({ ok: true, path: undefined });
					return;
				}
				const exitCode: unknown = (error as { code?: unknown }).code;
				// Zenity exit code 1 or AppleScript error -128 indicates user cancelled the dialog.
				if ((platform === "linux" && exitCode === 1 && stdout.trim() === "") || /User canceled/iu.test(stderr ?? error.message)) {
					resolvePromise({ ok: true, path: undefined });
					return;
				}
				resolvePromise({ ok: false, reason: error.message });
			},
		);
	});
}

const WT_FIT_TO_STRETCH: Record<BackgroundFit, string> = {
	cover: "uniformToFill",
	contain: "uniform",
	center: "none",
	tile: "fill",
};

/** Locate Windows Terminal `settings.json` only when running inside a live Windows Terminal session. */
export function findWindowsTerminalSettingsPath(
	env: NodeJS.ProcessEnv = process.env,
	exists: (path: string) => boolean = existsSync,
): string | undefined {
	if (!env.WT_SESSION || !env.LOCALAPPDATA) return undefined;
	const candidates = [
		join(env.LOCALAPPDATA, "Packages", "Microsoft.WindowsTerminal_8wekyb3d8bbwe", "LocalState", "settings.json"),
		join(env.LOCALAPPDATA, "Packages", "Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe", "LocalState", "settings.json"),
		join(env.LOCALAPPDATA, "Microsoft", "Windows Terminal", "settings.json"),
	];
	return candidates.find((p) => exists(p));
}

function parseStrictJsonObject(raw: string): Record<string, unknown> | undefined {
	try {
		const parsed = JSON.parse(raw.replace(/^\u{FEFF}/u, ""));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		return parsed as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

/** Update Windows Terminal `profiles.defaults.backgroundImage` cleanly with one-time backup (strict JSON only). */
export function applyWindowsTerminalBackground(
	settingsPath: string,
	imagePath: string,
	opacity: number,
	fit: BackgroundFit,
	backupPath?: string,
): { ok: true } | { ok: false; error: string } {
	let raw: string;
	try {
		raw = readFileSync(settingsPath, "utf8");
	} catch (error) {
		return { ok: false, error: `Could not read ${settingsPath}: ${error instanceof Error ? error.message : String(error)}` };
	}
	const parsed = parseStrictJsonObject(raw);
	if (parsed === undefined) {
		return { ok: false, error: "Windows Terminal settings.json contains comments or non-standard JSON; skipped automatic edit to keep your settings safe." };
	}
	if (backupPath !== undefined && !existsSync(backupPath)) {
		mkdirSync(dirname(backupPath), { recursive: true });
		writeTextAtomic(backupPath, raw, 0o600);
	}
	const profiles =
		typeof parsed.profiles === "object" && parsed.profiles !== null && !Array.isArray(parsed.profiles)
			? (parsed.profiles as Record<string, unknown>)
			: {};
	const defaults =
		typeof profiles.defaults === "object" && profiles.defaults !== null && !Array.isArray(profiles.defaults)
			? (profiles.defaults as Record<string, unknown>)
			: {};
	defaults.backgroundImage = resolve(imagePath);
	defaults.backgroundImageOpacity = Math.round(Math.min(1, Math.max(0.05, opacity)) * 100) / 100;
	defaults.backgroundImageStretchMode = WT_FIT_TO_STRETCH[fit];
	profiles.defaults = defaults;
	parsed.profiles = profiles;
	writeTextAtomic(settingsPath, `${JSON.stringify(parsed, null, 4)}\n`, 0o600);
	return { ok: true };
}

/** Clear Windows Terminal `profiles.defaults.backgroundImage` only if it points inside `homeBackgroundsDir`. */
export function clearWindowsTerminalBackground(
	settingsPath: string,
	homeBackgroundsDir: string,
): { ok: true; cleared: boolean } | { ok: false; error: string } {
	let raw: string;
	try {
		raw = readFileSync(settingsPath, "utf8");
	} catch (error) {
		return { ok: false, error: `Could not read ${settingsPath}: ${error instanceof Error ? error.message : String(error)}` };
	}
	const parsed = parseStrictJsonObject(raw);
	if (parsed === undefined) {
		return { ok: false, error: "Windows Terminal settings.json could not be parsed cleanly as JSON." };
	}
	const profiles =
		typeof parsed.profiles === "object" && parsed.profiles !== null && !Array.isArray(parsed.profiles)
			? (parsed.profiles as Record<string, unknown>)
			: undefined;
	const defaults =
		profiles !== undefined && typeof profiles.defaults === "object" && profiles.defaults !== null && !Array.isArray(profiles.defaults)
			? (profiles.defaults as Record<string, unknown>)
			: undefined;
	const currentImg = typeof defaults?.backgroundImage === "string" ? resolve(defaults.backgroundImage) : undefined;
	const baseDir = resolve(homeBackgroundsDir) + sep;
	const isOwned =
		currentImg !== undefined &&
		(process.platform === "win32"
			? currentImg.toLowerCase().startsWith(baseDir.toLowerCase())
			: currentImg.startsWith(baseDir));
	if (!isOwned || defaults === undefined) return { ok: true, cleared: false };
	delete defaults.backgroundImage;
	delete defaults.backgroundImageOpacity;
	delete defaults.backgroundImageStretchMode;
	writeTextAtomic(settingsPath, `${JSON.stringify(parsed, null, 4)}\n`, 0o600);
	return { ok: true, cleared: true };
}
