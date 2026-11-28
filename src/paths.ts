import { lstatSync, readlinkSync, realpathSync, type Stats } from "node:fs";
import fsp from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";

// Path helpers shared by the home validator (config.ts) and the guard. No pi imports.

const WINDOWS = process.platform === "win32";
const CASE_INSENSITIVE = WINDOWS || process.platform === "darwin";
const MAX_SYMLINK_HOPS = 40;
export const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;
export const TRAILING_DOTS_OR_SPACES = /[. \u00A0\u2000-\u200A\u202F\u205F\u3000]+$/u;

/** Strip trailing dots, ASCII spaces, and Unicode whitespace from a path segment for cross-platform safety checks. */
export function stripTrailingDotsAndSpaces(component: string): string {
	if (component === "." || component === ".." || component === "") return component;
	const stripped = component.replace(TRAILING_DOTS_OR_SPACES, "");
	return stripped.length === 0 ? component : stripped;
}

/** Names that make a path unsafe to evaluate. Returned instead of throwing so callers can fail closed. */
export class PathRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PathRefused";
	}
}

function realNative(path: string): string {
	return realpathSync.native(path);
}

function lstatSyncSafe(path: string): Stats | undefined {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
}

function normalizeWindowsPrefix(raw: string): string {
	let value = raw;
	if (/^[\\/]{2}[?.][\\/]UNC[\\/]/iu.test(value)) value = `\\\\${value.slice(8)}`;
	else if (/^[\\/]{2}[?.][\\/][a-z]:(?:[\\/]|$)/iu.test(value)) value = value.slice(4);
	else if (/^[\\/]{2}[?.][\\/]/u.test(value)) throw new PathRefused("device path refused");
	const unc = /^[\\/]{2}([^\\/]+)[\\/]+([a-z])\$(?:[\\/]|$)/iu.exec(value);
	if (/^[\\/]{2}[^\\/]/u.test(value)) {
		if (unc === null || !isLocalHost(unc[1]!)) throw new PathRefused("UNC path refused");
		value = `${unc[2]!.toUpperCase()}:\\${value.slice(unc[0].length)}`;
	}
	// An alternate data stream (`file:stream`) or a colon anywhere but the drive letter.
	if (value.replace(/^[a-z]:/iu, "").includes(":")) throw new PathRefused("alternate data stream syntax refused");
	return value;
}

/**
 * Matches `@earendil-works/pi-durable`'s tool path preprocessing (`normalizeToolPath` + `env.absolutePath`) so policy
 * checks and actual file operations never diverge on Unicode whitespace, `@` prefix, `~`, or `file://` URLs.
 */
export function normalizeToolPathInput(raw: string): string {
	let normalized = raw.replace(UNICODE_SPACES, " ");
	if (normalized.startsWith("@")) normalized = normalized.slice(1);
	if (normalized === "~") return homedir();
	if (normalized.startsWith("~/") || (WINDOWS && normalized.startsWith("~\\"))) return join(homedir(), normalized.slice(2));
	if (normalized.startsWith("file://")) {
		try {
			normalized = fileURLToPath(normalized);
		} catch {
			throw new PathRefused("malformed file URL refused");
		}
	}
	return normalized;
}

function normalizeWindowsTarget(raw: string): string {
	let value = raw;
	if (/^\\\?\?\\UNC\\/iu.test(value)) value = `\\\\${value.slice(8)}`;
	else if (/^\\\?\?\\[a-z]:(?:[\\/]|$)/iu.test(value)) value = value.slice(4);
	else if (/^\\\?\?\\/u.test(value)) throw new PathRefused("device path refused");
	return normalizeWindowsPrefix(value);
}

function normalizeWinSegments(absolute: string): string {
	return WINDOWS ? win32.normalize(absolute).split(win32.sep).map(stripTrailing).join(win32.sep) : absolute;
}

function realCached(path: string, realMemo?: Map<string, string>): string {
	if (realMemo === undefined) return realNative(path);
	let resolved = realMemo.get(path);
	if (resolved === undefined) {
		resolved = realNative(path);
		realMemo.set(path, resolved);
	}
	return resolved;
}

function lstatCached(path: string, statMemo?: Map<string, Stats | null>): Stats | undefined {
	if (statMemo === undefined) return lstatSyncSafe(path);
	const cached = statMemo.get(path);
	if (cached !== undefined) return cached === null ? undefined : cached;
	const st = lstatSyncSafe(path);
	statMemo.set(path, st ?? null);
	return st;
}

function realCachedAsync(path: string, realMemo?: Map<string, Promise<string>>): Promise<string> {
	if (realMemo === undefined) return fsp.realpath(path);
	let resolved = realMemo.get(path);
	if (resolved === undefined) {
		resolved = fsp.realpath(path);
		realMemo.set(path, resolved);
	}
	return resolved;
}

function lstatCachedAsync(path: string, statMemo?: Map<string, Promise<Stats | null>>): Promise<Stats | null> {
	if (statMemo === undefined) return fsp.lstat(path).catch(() => null);
	let cached = statMemo.get(path);
	if (cached === undefined) {
		cached = fsp.lstat(path).catch(() => null);
		statMemo.set(path, cached);
	}
	return cached;
}

/**
 * Async equivalent of `canonicalize()` for non-blocking parallel path resolution across independent roots.
 * Enforces identical normalization, symlink hop limits, and `PathRefused` rejections.
 */
export function canonicalizeAsync(
	input: string,
	cwd: string = process.cwd(),
	realMemo?: Map<string, Promise<string>>,
	statMemo?: Map<string, Promise<Stats | null>>,
	canonMemo?: Map<string, Promise<string>>,
): Promise<string> {
	if (typeof input !== "string" || input.length === 0 || input.includes("\0")) {
		return Promise.reject(new PathRefused("empty or invalid path"));
	}
	const cacheKey = canonMemo === undefined ? undefined : `${cwd}\0${input}`;
	if (cacheKey !== undefined) {
		const hit = canonMemo!.get(cacheKey);
		if (hit !== undefined) return hit;
	}
	const run = (async (): Promise<string> => {
		const preprocessed = normalizeToolPathInput(input);
		if (preprocessed.length === 0 || preprocessed.includes("\0")) throw new PathRefused("empty or invalid path");
		const value = WINDOWS ? normalizeWindowsPrefix(preprocessed) : preprocessed;
		let current = normalizeWinSegments(isAbsolute(value) ? resolve(value) : resolve(cwd, value));

		for (let hops = 0; ; ) {
			let head = current;
			const tail: string[] = [];
			let st = await lstatCachedAsync(head, statMemo);
			while (st === null || !st.isSymbolicLink()) {
				if (st !== null) break;
				const parent = dirname(head);
				if (parent === head) break;
				tail.unshift(parse(head).base);
				head = parent;
				st = await lstatCachedAsync(head, statMemo);
			}
			if (st?.isSymbolicLink()) {
				hops += 1;
				if (hops > MAX_SYMLINK_HOPS) throw new PathRefused("too many symlink hops");
				let linkTarget: string;
				try {
					linkTarget = await fsp.readlink(head);
				} catch {
					throw new PathRefused("symlink target could not be read");
				}
				const cleanTarget = WINDOWS ? normalizeWindowsTarget(linkTarget) : linkTarget;
				let baseDir = dirname(head);
				if (!isAbsolute(cleanTarget)) {
					try {
						baseDir = await realCachedAsync(baseDir, realMemo);
					} catch {
						// Fallback to lexical parent only if fsp.realpath fails
					}
				}
				const resolvedLink = isAbsolute(cleanTarget) ? resolve(cleanTarget) : resolve(baseDir, cleanTarget);
				current = normalizeWinSegments(tail.length === 0 ? resolvedLink : join(resolvedLink, ...tail));
				continue;
			}
			let base = head;
			try {
				base = st !== null ? await realCachedAsync(head, realMemo) : head;
			} catch {
				throw new PathRefused("path could not be resolved");
			}
			return tail.length === 0 ? base : join(base, ...tail);
		}
	})();
	if (cacheKey !== undefined) canonMemo!.set(cacheKey, run);
	return run;
}

/**
 * Canonical form used for every containment test: absolute, with links and junctions resolved hop-by-hop
 * (even when dangling) and the remaining existing ancestor resolved via native realpath (8.3 names, case)
 * before re-joining any non-existent tail.
 *
 * Refused (PathRefused): alternate data stream syntax, UNC paths other than local admin shares,
 * device paths other than drive forms, and symlink/junction loops exceeding MAX_SYMLINK_HOPS.
 */
export function canonicalize(
	input: string,
	cwd: string = process.cwd(),
	realMemo?: Map<string, string>,
	statMemo?: Map<string, Stats | null>,
	canonMemo?: Map<string, string>,
): string {
	if (typeof input !== "string" || input.length === 0 || input.includes("\0")) throw new PathRefused("empty or invalid path");
	const cacheKey = canonMemo === undefined ? undefined : `${cwd}\0${input}`;
	if (cacheKey !== undefined) {
		const hit = canonMemo!.get(cacheKey);
		if (hit !== undefined) return hit;
	}
	const preprocessed = normalizeToolPathInput(input);
	if (preprocessed.length === 0 || preprocessed.includes("\0")) throw new PathRefused("empty or invalid path");
	const value = WINDOWS ? normalizeWindowsPrefix(preprocessed) : preprocessed;
	let current = normalizeWinSegments(isAbsolute(value) ? resolve(value) : resolve(cwd, value));

	for (let hops = 0; ; ) {
		let head = current;
		const tail: string[] = [];
		let st = lstatCached(head, statMemo);
		while (st === undefined || !st.isSymbolicLink()) {
			if (st !== undefined) break;
			const parent = dirname(head);
			if (parent === head) break;
			tail.unshift(parse(head).base);
			head = parent;
			st = lstatCached(head, statMemo);
		}
		if (st?.isSymbolicLink()) {
			hops += 1;
			if (hops > MAX_SYMLINK_HOPS) throw new PathRefused("too many symlink hops");
			let linkTarget: string;
			try {
				linkTarget = readlinkSync(head);
			} catch {
				throw new PathRefused("symlink target could not be read");
			}
			const cleanTarget = WINDOWS ? normalizeWindowsTarget(linkTarget) : linkTarget;
			let baseDir = dirname(head);
			if (!isAbsolute(cleanTarget)) {
				try {
					baseDir = realCached(baseDir, realMemo);
				} catch {
					// Fallback to lexical parent only if realNative fails
				}
			}
			const resolvedLink = isAbsolute(cleanTarget) ? resolve(cleanTarget) : resolve(baseDir, cleanTarget);
			current = normalizeWinSegments(tail.length === 0 ? resolvedLink : join(resolvedLink, ...tail));
			continue;
		}
		let base = head;
		try {
			base = st !== undefined ? realCached(head, realMemo) : head;
		} catch {
			throw new PathRefused("path could not be resolved");
		}
		const result = tail.length === 0 ? base : join(base, ...tail);
		if (cacheKey !== undefined) canonMemo!.set(cacheKey, result);
		return result;
	}
}

/** Windows ignores trailing dots and spaces on a path component. */
function stripTrailing(component: string): string {
	return stripTrailingDotsAndSpaces(component);
}

function isLocalHost(name: string): boolean {
	const n = name.toLowerCase();
	return n === "localhost" || n === "127.0.0.1" || n === "::1" || n === (process.env.COMPUTERNAME ?? "").toLowerCase();
}

const fold = (value: string): string => (CASE_INSENSITIVE ? value.toLowerCase() : value);

/** True when `candidate` is `root` or lies below it. Both must already be canonical. */
export function isInside(root: string, candidate: string): boolean {
	const rel = relative(fold(root), fold(candidate));
	if (rel === "") return true;
	if (isAbsolute(rel)) return false; // another drive
	return rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** Case-insensitive path equality on canonical paths. */
export function samePath(a: string, b: string): boolean {
	return fold(a) === fold(b);
}

/** Segments of a canonical path, folded for comparison. */
export function segments(path: string): string[] {
	return fold(path).split(/[\\/]+/u).filter((part) => part.length > 0);
}
