import { createHash } from "node:crypto";
import { brotliCompressSync, constants as zlibConstants, gzipSync, zstdCompressSync } from "node:zlib";
import { registerCache, type CacheMetricHandle } from "./cache-telemetry.ts";
import type { HighlightedSegment } from "./tui/highlight.ts";
import type { Span } from "./tui/viewport.ts";

export type ContentEncoding = "zstd" | "br" | "gzip" | "identity";

export interface CacheTelemetryOptions {
	name: string;
	file: string;
}

/** O(1) bounded LRU cache backed by Map insertion order. */
export class LruCache<K, V> {
	readonly #map = new Map<K, V>();
	readonly #max: number;
	readonly #metrics?: CacheMetricHandle;

	constructor(maxEntries = 256, telemetry?: CacheTelemetryOptions) {
		this.#max = Math.max(1, maxEntries);
		if (telemetry !== undefined) {
			this.#metrics = registerCache({
				name: telemetry.name,
				file: telemetry.file,
				policy: "LRU",
				maxCap: this.#max,
				size: () => this.#map.size,
			});
		}
	}

	get size(): number {
		return this.#map.size;
	}

	get capacity(): number {
		return this.#max;
	}

	get(key: K): V | undefined {
		const value = this.#map.get(key);
		if (value === undefined) {
			this.#metrics?.miss();
			return undefined;
		}
		this.#metrics?.hit();
		this.#map.delete(key);
		this.#map.set(key, value);
		return value;
	}

	set(key: K, value: V): void {
		if (this.#map.has(key)) {
			this.#map.delete(key);
		} else if (this.#map.size >= this.#max) {
			const oldest = this.#map.keys().next().value;
			if (oldest !== undefined) {
				this.#map.delete(oldest);
				this.#metrics?.evict();
			}
		}
		this.#map.set(key, value);
	}

	delete(key: K): boolean {
		return this.#map.delete(key);
	}

	clear(): void {
		this.#map.clear();
	}
}

/**
 * O(1) scan-resistant Segmented LRU (SLRU) cache with a probationary tier (25%)
 * and a protected tier (75%).
 *
 * First-time insertions land in the probationary segment; a second lookup promotes
 * the entry to the protected segment. One-shot streaming partial strings or scrollback
 * scans churn only inside the probationary segment and cannot evict frequently reused
 * working-set entries from the protected segment.
 */
export class SegmentedLruCache<K, V> {
	readonly #probationary = new Map<K, V>();
	readonly #protected = new Map<K, V>();
	readonly #max: number;
	readonly #protectedMax: number;
	readonly #probationaryMax: number;
	readonly #metrics?: CacheMetricHandle;

	constructor(maxEntries = 256, telemetry?: CacheTelemetryOptions) {
		this.#max = Math.max(2, maxEntries);
		this.#protectedMax = Math.max(1, Math.floor(this.#max * 0.75));
		this.#probationaryMax = Math.max(1, this.#max - this.#protectedMax);
		if (telemetry !== undefined) {
			this.#metrics = registerCache({
				name: telemetry.name,
				file: telemetry.file,
				policy: "SLRU (25/75)",
				maxCap: this.#max,
				size: () => this.#probationary.size + this.#protected.size,
			});
		}
	}

	get size(): number {
		return this.#probationary.size + this.#protected.size;
	}

	get capacity(): number {
		return this.#max;
	}

	get(key: K): V | undefined {
		const hot = this.#protected.get(key);
		if (hot !== undefined) {
			this.#metrics?.hit();
			this.#protected.delete(key);
			this.#protected.set(key, hot);
			return hot;
		}
		const warm = this.#probationary.get(key);
		if (warm !== undefined) {
			this.#metrics?.hit();
			this.#probationary.delete(key);
			this.#promoteProtected(key, warm);
			return warm;
		}
		this.#metrics?.miss();
		return undefined;
	}

	set(key: K, value: V): void {
		if (this.#protected.has(key)) {
			this.#protected.delete(key);
			this.#protected.set(key, value);
			return;
		}
		if (this.#probationary.has(key)) {
			this.#probationary.delete(key);
			this.#probationary.set(key, value);
			return;
		}
		// While total occupancy is below max, probationary may temporarily borrow unused capacity
		// so cold fills never prematurely evict entries before the total cap is reached.
		if (this.size >= this.#max) {
			if (this.#probationary.size > 0) {
				const oldest = this.#probationary.keys().next().value;
				if (oldest !== undefined) {
					this.#probationary.delete(oldest);
					this.#metrics?.evict();
				}
			} else if (this.#protected.size > 0) {
				const oldest = this.#protected.keys().next().value;
				if (oldest !== undefined) {
					this.#protected.delete(oldest);
					this.#metrics?.evict();
				}
			}
		}
		this.#probationary.set(key, value);
		this.#enforceBounds();
	}

	delete(key: K): boolean {
		return this.#protected.delete(key) || this.#probationary.delete(key);
	}

	clear(): void {
		this.#probationary.clear();
		this.#protected.clear();
	}

	#promoteProtected(key: K, value: V): void {
		if (this.#protected.size >= this.#protectedMax) {
			const demotedKey = this.#protected.keys().next().value;
			if (demotedKey !== undefined) {
				const demotedVal = this.#protected.get(demotedKey)!;
				this.#protected.delete(demotedKey);
				this.#probationary.set(demotedKey, demotedVal);
			}
		}
		this.#protected.set(key, value);
		this.#enforceBounds();
	}

	#enforceBounds(): void {
		while (this.size > this.#max) {
			if (this.#probationary.size > 0) {
				const oldest = this.#probationary.keys().next().value;
				if (oldest !== undefined) {
					this.#probationary.delete(oldest);
					this.#metrics?.evict();
				}
			} else {
				const oldest = this.#protected.keys().next().value;
				if (oldest !== undefined) {
					this.#protected.delete(oldest);
					this.#metrics?.evict();
				}
			}
		}
		while (this.#probationary.size > this.#probationaryMax && this.size > this.#max) {
			const oldest = this.#probationary.keys().next().value;
			if (oldest === undefined) break;
			this.#probationary.delete(oldest);
			this.#metrics?.evict();
		}
	}
}

export function makeEtag(buf: Buffer): string {
	return `"${createHash("sha1").update(buf).digest("base64url").slice(0, 16)}"`;
}

const ENCODING_CACHE_MAX = 64;
const encodingMemoBr = new Map<string, ContentEncoding>();
const encodingMemoZstd = new Map<string, ContentEncoding>();

/** Derive an encoding-specific strong ETag (RFC 9110 §8.8.3.3) so compressed vs identity variants never share a strong validator. */
export function encodedEtag(baseEtag: string, encoding: ContentEncoding): string {
	const suffix = encoding === "br" ? "-br" : encoding === "zstd" ? "-zstd" : encoding === "gzip" ? "-gzip" : "-id";
	let clean = baseEtag;
	if (clean.charCodeAt(0) === 87 /* W */ && clean.charCodeAt(1) === 47 /* / */) {
		clean = clean.slice(2);
	}
	clean = clean.trim();
	if (clean.length >= 2 && clean.charCodeAt(0) === 34 /* " */ && clean.charCodeAt(clean.length - 1) === 34) {
		return `${clean.slice(0, -1)}${suffix}"`;
	}
	return `"${clean}${suffix}"`;
}

export function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
	if (ifNoneMatch === undefined || ifNoneMatch === "") return false;
	if (ifNoneMatch === etag || ifNoneMatch === "*") return true;
	const cleanTarget = etag.startsWith("W/") ? etag.slice(2).trim() : etag.trim();
	if (!ifNoneMatch.includes(",")) {
		let token = ifNoneMatch.trim();
		if (token === "*") return true;
		if (token.startsWith("W/")) token = token.slice(2).trim();
		return token === cleanTarget;
	}
	for (const part of ifNoneMatch.split(",")) {
		let token = part.trim();
		if (token === "*") return true;
		if (token.startsWith("W/")) token = token.slice(2).trim();
		if (token === cleanTarget) return true;
	}
	return false;
}

export function negotiateEncoding(acceptEncoding: string | undefined, prefer: "br" | "zstd" = "br"): ContentEncoding {
	if (!acceptEncoding) return "identity";
	const memo = prefer === "zstd" ? encodingMemoZstd : encodingMemoBr;
	const cached = memo.get(acceptEncoding);
	if (cached !== undefined) return cached;
	let br = 0;
	let zstd = 0;
	let gzip = 0;
	for (const part of acceptEncoding.toLowerCase().split(",")) {
		const semi = part.indexOf(";");
		const name = (semi < 0 ? part : part.slice(0, semi)).trim();
		if (!name) continue;
		let q = 1;
		if (semi >= 0) {
			const params = part.slice(semi + 1).split(";");
			for (let i = 0; i < params.length; i++) {
				const p = params[i]!.trim();
				if (p.startsWith("q=")) {
					const parsed = Number(p.slice(2));
					if (Number.isFinite(parsed) && p.length > 2) q = parsed;
				}
			}
		}
		if (Number.isNaN(q) || q <= 0) continue;
		if (name === "br") br = Math.max(br, q);
		else if (name === "zstd") zstd = Math.max(zstd, q);
		else if (name === "gzip") gzip = Math.max(gzip, q);
	}
	let chosen: ContentEncoding;
	if (prefer === "zstd") {
		if (zstd > 0 && zstd >= br && zstd >= gzip) chosen = "zstd";
		else if (br > 0 && br >= gzip) chosen = "br";
		else if (gzip > 0) chosen = "gzip";
		else chosen = "identity";
	} else {
		if (br > 0 && br >= zstd && br >= gzip) chosen = "br";
		else if (zstd > 0 && zstd >= gzip) chosen = "zstd";
		else if (gzip > 0) chosen = "gzip";
		else chosen = "identity";
	}
	if (acceptEncoding.length <= 256) {
		if (memo.size >= ENCODING_CACHE_MAX) memo.clear();
		memo.set(acceptEncoding, chosen);
	}
	return chosen;
}

export interface PrecompressedAsset {
	raw: Buffer;
	br: Buffer;
	gzip: Buffer;
	zstd?: Buffer;
	etag: string;
}

/** Pre-compress a static text asset once at startup with maximum compression ratio. */
export function compressStatic(raw: Buffer): PrecompressedAsset {
	const br = brotliCompressSync(raw, {
		params: {
			[zlibConstants.BROTLI_PARAM_QUALITY]: 11,
			[zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
		},
	});
	const gzip = gzipSync(raw, { level: 9 });
	return { raw, br, gzip, etag: makeEtag(raw) };
}

/** Fast on-the-fly compression tuned for low-latency dynamic JSON payloads. */
export function compressDynamic(raw: Buffer, preferred: ContentEncoding): { body: Buffer; encoding: ContentEncoding } {
	if (preferred === "identity" || raw.length < 180) {
		return { body: raw, encoding: "identity" };
	}
	const compressed =
		preferred === "zstd"
			? zstdCompressSync(raw, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } })
			: preferred === "br"
				? brotliCompressSync(raw, {
						params: {
							[zlibConstants.BROTLI_PARAM_QUALITY]: 4,
							[zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
						},
					})
				: gzipSync(raw, { level: 1 });
	if (compressed.length >= raw.length) {
		return { body: raw, encoding: "identity" };
	}
	return { body: compressed, encoding: preferred };
}

const CONTAINER_AT_RULES = new Set([
	"media",
	"supports",
	"container",
	"layer",
	"scope",
	"document",
	"starting-style",
	"keyframes",
	"-webkit-keyframes",
	"-moz-keyframes",
]);

function isWsCode(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
}

function isCssIdentCode(c: number): boolean {
	return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 45;
}

/** State-machine CSS minifier preserving strings, url() payloads, calc(), and selector spaces before : / ::. */
export function minifyCss(css: string): string {
	const parts: string[] = [];
	let outLen = 0;
	let lastOut = "";
	let i = 0;
	const n = css.length;
	const blockStack: Array<"rules" | "decls"> = [];
	let pendingSpace = false;
	let inAtRule = false;
	let atRuleName = "";
	let mathDepth = 0;

	const push = (s: string): void => {
		if (s.length === 0) return;
		parts.push(s);
		outLen += s.length;
		lastOut = s[s.length - 1]!;
	};

	const popSemi = (): void => {
		while (parts.length > 0) {
			const tail = parts[parts.length - 1]!;
			if (tail === " " || tail === ";") {
				parts.pop();
				outLen -= 1;
				continue;
			}
			let trimmedEnd = tail.length;
			while (trimmedEnd > 0 && (tail.charCodeAt(trimmedEnd - 1) === 32 || tail.charCodeAt(trimmedEnd - 1) === 59)) {
				trimmedEnd -= 1;
			}
			if (trimmedEnd === 0) {
				parts.pop();
				outLen -= tail.length;
				continue;
			}
			if (trimmedEnd !== tail.length) {
				outLen -= tail.length - trimmedEnd;
				parts[parts.length - 1] = tail.slice(0, trimmedEnd);
			}
			break;
		}
		lastOut = parts.length > 0 ? parts[parts.length - 1]!.slice(-1) : "";
	};

	const trimTrailingSpace = (): void => {
		pendingSpace = false;
		while (parts.length > 0) {
			const tail = parts[parts.length - 1]!;
			if (tail === " ") {
				parts.pop();
				outLen -= 1;
				continue;
			}
			if (tail.endsWith(" ")) {
				let end = tail.length - 1;
				while (end > 0 && tail.charCodeAt(end - 1) === 32) end -= 1;
				outLen -= tail.length - end;
				if (end === 0) {
					parts.pop();
					continue;
				}
				parts[parts.length - 1] = tail.slice(0, end);
			}
			break;
		}
		lastOut = parts.length > 0 ? parts[parts.length - 1]!.slice(-1) : "";
	};

	const inDecls = (): boolean => blockStack[blockStack.length - 1] === "decls";

	const emitSpaceIfNeeded = (nextChar: string): void => {
		if (!pendingSpace) return;
		pendingSpace = false;
		if (outLen === 0) return;
		if (lastOut === "{" || lastOut === "}" || lastOut === ";" || lastOut === "," || lastOut === "(") return;
		if (nextChar === "{" || nextChar === "}" || nextChar === ";" || nextChar === "," || nextChar === ")") return;
		if (mathDepth === 0 && (lastOut === ">" || lastOut === "~" || nextChar === ">" || nextChar === "~")) return;
		if (mathDepth === 0 && !inDecls() && (lastOut === "+" || nextChar === "+")) return;
		if ((nextChar === ":" || lastOut === ":") && (inDecls() || inAtRule)) return;
		push(" ");
	};

	while (i < n) {
		const code = css.charCodeAt(i);
		const ch = css[i]!;
		if (code === 47 && css.charCodeAt(i + 1) === 42) {
			const end = css.indexOf("*/", i + 2);
			i = end < 0 ? n : end + 2;
			pendingSpace = true;
			continue;
		}
		if (code === 34 || code === 39) {
			let j = i + 1;
			while (j < n) {
				const c = css.charCodeAt(j);
				if (c === 92 && j + 1 < n) { j += 2; continue; }
				if (c === code) { j += 1; break; }
				j += 1;
			}
			emitSpaceIfNeeded(ch);
			push(css.slice(i, j));
			i = j;
			continue;
		}
		if ((code === 117 || code === 85) && /^url\s*\(/iu.test(css.slice(i, i + 8))) {
			if (outLen === 0 || pendingSpace || /[\s:,({;]/u.test(lastOut)) {
				const openIdx = css.indexOf("(", i);
				let j = openIdx + 1;
				let quote = 0;
				while (j < n) {
					const c = css.charCodeAt(j);
					if (quote !== 0) {
						if (c === 92 && j + 1 < n) { j += 2; continue; }
						if (c === quote) quote = 0;
					} else if (c === 34 || c === 39) {
						quote = c;
					} else if (c === 41) {
						j += 1;
						break;
					}
					j += 1;
				}
				emitSpaceIfNeeded("u");
				push("url(");
				push(css.slice(openIdx + 1, j));
				i = j;
				continue;
			}
		}
		if (isWsCode(code)) {
			pendingSpace = true;
			i += 1;
			continue;
		}
		if (code === 64) {
			emitSpaceIfNeeded("@");
			inAtRule = true;
			let j = i + 1;
			while (j < n && isCssIdentCode(css.charCodeAt(j))) j += 1;
			atRuleName = css.slice(i + 1, j).toLowerCase();
			push(css.slice(i, j));
			i = j;
			continue;
		}
		if (code === 123) {
			trimTrailingSpace();
			push("{");
			if (inAtRule) {
				blockStack.push(CONTAINER_AT_RULES.has(atRuleName) ? "rules" : "decls");
				inAtRule = false;
				atRuleName = "";
			} else {
				blockStack.push("decls");
			}
			i += 1;
			continue;
		}
		if (code === 125) {
			trimTrailingSpace();
			popSemi();
			push("}");
			blockStack.pop();
			inAtRule = false;
			atRuleName = "";
			i += 1;
			continue;
		}
		if (code === 59 || code === 44) {
			trimTrailingSpace();
			push(ch);
			if (code === 59) {
				inAtRule = false;
				atRuleName = "";
			}
			i += 1;
			continue;
		}
		if (code === 58) {
			if (inDecls() || inAtRule) trimTrailingSpace();
			else emitSpaceIfNeeded(":");
			push(":");
			i += 1;
			continue;
		}
		if (code === 40) {
			emitSpaceIfNeeded("(");
			const prevSeg = parts[parts.length - 1] ?? "";
			if (mathDepth > 0 || /(?:calc|min|max|clamp)$/iu.test(prevSeg)) {
				mathDepth += 1;
			}
			push("(");
			i += 1;
			continue;
		}
		if (code === 41) {
			trimTrailingSpace();
			if (mathDepth > 0) mathDepth -= 1;
			push(")");
			i += 1;
			continue;
		}
		if ((code === 62 || code === 126) && mathDepth === 0) {
			trimTrailingSpace();
			push(ch);
			i += 1;
			continue;
		}
		emitSpaceIfNeeded(ch);
		// Consume a contiguous literal/ident run when not broken by special chars
		let j = i + 1;
		while (j < n) {
			const c = css.charCodeAt(j);
			if (
				isWsCode(c) || c === 47 || c === 34 || c === 39 || c === 64 || c === 123 || c === 125 ||
				c === 59 || c === 44 || c === 58 || c === 40 || c === 41 || c === 62 || c === 126 ||
				c === 117 || c === 85
			) {
				break;
			}
			j += 1;
		}
		push(css.slice(i, j));
		i = j;
	}
	return parts.join("").trim();
}

const REGEX_PREV_KEYWORDS = new Set([
	"return", "case", "throw", "in", "of", "typeof", "void", "delete", "else", "do", "yield", "await", "new",
]);

function canStartRegex(prevNonWs: string, prevWord: string): boolean {
	if (prevNonWs === "" || "([{:;,=!&|?~^+-*%<>".includes(prevNonWs)) return true;
	if (prevWord !== "" && REGEX_PREV_KEYWORDS.has(prevWord)) return true;
	return false;
}

const SAFE_TIGHT_PUNCT = "(){}[],;:?=&|!<>*%";
const NO_ASI_AFTER = ";{,([=?:&|!<>*%";

function isJsIdentStart(c: number): boolean {
	return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isJsIdentPart(c: number): boolean {
	return isJsIdentStart(c) || (c >= 48 && c <= 57);
}

/**
 * ASI-safe JavaScript minifier: strips comments, blank lines, indentation, and redundant spaces/safe newlines
 * while preserving strings, template literals (including nested ${...}), regex literals, and ASI semantics.
 */
export function minifyJs(js: string): string {
	const out: string[] = [];
	let i = 0;
	const n = js.length;
	let prevNonWs = "";
	let prevWord = "";
	let prevTwo = "";
	let atLineStart = true;
	let pendingSpace = false;

	const needsSpace = (nextChar: string): boolean => {
		if (!pendingSpace || atLineStart || nextChar === "\n") return false;
		if (SAFE_TIGHT_PUNCT.includes(prevNonWs) || SAFE_TIGHT_PUNCT.includes(nextChar)) return false;
		return true;
	};

	const emitPiece = (piece: string, firstChar: string, lastChar: string, word: string): void => {
		if (needsSpace(firstChar)) out.push(" ");
		pendingSpace = false;
		out.push(piece);
		atLineStart = false;
		prevTwo = prevNonWs + firstChar;
		prevNonWs = lastChar;
		prevWord = word;
	};

	while (i < n) {
		const code = js.charCodeAt(i);
		const nextCode = i + 1 < n ? js.charCodeAt(i + 1) : 0;

		// Single-line comment
		if (code === 47 && nextCode === 47) {
			i += 2;
			while (i < n && js.charCodeAt(i) !== 10) i += 1;
			continue;
		}

		// Block comment
		if (code === 47 && nextCode === 42) {
			const end = js.indexOf("*/", i + 2);
			i = end < 0 ? n : end + 2;
			if (!atLineStart) pendingSpace = true;
			continue;
		}

		// String literals
		if (code === 34 || code === 39) {
			let j = i + 1;
			while (j < n) {
				const c = js.charCodeAt(j);
				if (c === 92 && j + 1 < n) { j += 2; continue; }
				if (c === code) { j += 1; break; }
				j += 1;
			}
			const ch = js[i]!;
			emitPiece(js.slice(i, j), ch, ch, "");
			i = j;
			continue;
		}

		// Template literals (preserved verbatim including nested braces & quotes inside ${...})
		if (code === 96) {
			let j = i + 1;
			let depth = 0;
			while (j < n) {
				const tc = js.charCodeAt(j);
				if (tc === 92 && j + 1 < n) { j += 2; continue; }
				if (depth === 0 && tc === 96) { j += 1; break; }
				if (tc === 36 && js.charCodeAt(j + 1) === 123) { depth += 1; j += 2; continue; }
				if (depth > 0) {
					if (tc === 34 || tc === 39 || tc === 96) {
						let k = j + 1;
						while (k < n) {
							const kc = js.charCodeAt(k);
							if (kc === 92 && k + 1 < n) { k += 2; continue; }
							if (kc === tc) { k += 1; break; }
							k += 1;
						}
						j = k;
						continue;
					}
					if (tc === 123) { depth += 1; j += 1; continue; }
					if (tc === 125) { depth -= 1; j += 1; continue; }
				}
				j += 1;
			}
			emitPiece(js.slice(i, j), "`", "`", "");
			i = j;
			continue;
		}

		// Regex literals
		if (code === 47 && canStartRegex(prevNonWs, prevWord)) {
			let j = i + 1;
			let inClass = false;
			while (j < n && js.charCodeAt(j) !== 10) {
				const c = js.charCodeAt(j);
				if (c === 92 && j + 1 < n) { j += 2; continue; }
				if (c === 91) inClass = true;
				else if (c === 93) inClass = false;
				else if (c === 47 && !inClass) { j += 1; break; }
				j += 1;
			}
			while (j < n) {
				const c = js.charCodeAt(j);
				if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90)) j += 1;
				else break;
			}
			emitPiece(js.slice(i, j), "/", "/", "");
			i = j;
			continue;
		}

		if (code === 13) {
			i += 1;
			continue;
		}
		if (code === 10) {
			if (!atLineStart) {
				// Collapse newline safely when prevNonWs cannot trigger ASI
				if (prevNonWs !== "" && NO_ASI_AFTER.includes(prevNonWs) && prevTwo !== "++" && prevTwo !== "--") {
					pendingSpace = true;
				} else {
					pendingSpace = false;
					out.push("\n");
					atLineStart = true;
				}
			}
			i += 1;
			continue;
		}
		if (code === 32 || code === 9) {
			if (!atLineStart) pendingSpace = true;
			i += 1;
			continue;
		}

		// Identifiers
		if (isJsIdentStart(code)) {
			let j = i + 1;
			while (j < n && isJsIdentPart(js.charCodeAt(j))) j += 1;
			const word = js.slice(i, j);
			const first = word[0]!;
			const last = word[word.length - 1]!;
			if (needsSpace(first)) out.push(" ");
			pendingSpace = false;
			out.push(word);
			atLineStart = false;
			prevTwo = word.length >= 2 ? word.slice(-2) : prevNonWs + last;
			prevNonWs = last;
			prevWord = word;
			i = j;
			continue;
		}

		const ch = js[i]!;
		emitPiece(ch, ch, ch, "");
		i += 1;
	}

	return out.join("").trim();
}

/** Minify a self-contained HTML document (markup + inline <style> + inline <script>). */
export function minifyWebHtml(html: string): string {
	const blocks: string[] = [];
	const withPlaceholders = html
		.replace(/<style>([\s\S]*?)<\/style>/gu, (_m, body: string) => {
			const idx = blocks.length;
			blocks.push(`<style>${minifyCss(body)}</style>`);
			return `__MIN_BLK_${idx}__`;
		})
		.replace(/<script>([\s\S]*?)<\/script>/gu, (_m, body: string) => {
			const idx = blocks.length;
			blocks.push(`<script>${minifyJs(body)}</script>`);
			return `__MIN_BLK_${idx}__`;
		});

	const compactHtml = withPlaceholders
		.replace(/<!--[\s\S]*?-->/gu, "")
		.replace(/\r\n?/gu, "\n")
		.replace(/^\s+|\s+$/gmu, "")
		.replace(/\n+/gu, " ")
		.replace(/>\s+</gu, "><")
		.trim();

	return compactHtml.replace(/__MIN_BLK_(\d+)__/gu, (_m, idx: string) => blocks[Number(idx)]!);
}

/** Compact wire format for syntax-highlighted spans and segments. */
export type CompactSpan = string | [string, string] | [string, string, number];
export type CompactSpanLine = CompactSpan[];
export type CompactSegment = string | [string, CompactSpanLine[]] | [string, CompactSpanLine[], 0];

const TOKEN_TO_CODE: Record<string, string> = {
	keyword: "k",
	string: "s",
	number: "n",
	type: "t",
	function: "f",
	comment: "c",
	operator: "o",
	punctuation: "p",
	"diff-add": "a",
	"diff-del": "d",
	"diff-hunk": "h",
};

const DEFAULT_BOLD_CODES = new Set(["k", "h"]);
const DEFAULT_ITALIC_CODES = new Set(["c"]);

function encodeSpan(span: Span): CompactSpan {
	const code = span.token === undefined ? "" : (TOKEN_TO_CODE[span.token] ?? "");
	const bold = Boolean(span.bold);
	const italic = Boolean(span.italic);
	if (code === "" && !bold && !italic && !span.dim) {
		return span.text;
	}
	const effectiveCode = code || (span.dim ? "p" : "");
	const defaultBold = DEFAULT_BOLD_CODES.has(effectiveCode);
	const defaultItalic = DEFAULT_ITALIC_CODES.has(effectiveCode);
	let flags = 0;
	if (bold && !defaultBold) flags |= 1;
	if (italic && !defaultItalic) flags |= 2;
	if (flags !== 0) return [span.text, effectiveCode, flags];
	if (effectiveCode === "") return span.text;
	return [span.text, effectiveCode];
}

/** Encode HighlightedSegments into minimal JSON tuples (omits hex colors and duplicate raw code). */
export function encodeCompactSegments(segments: readonly HighlightedSegment[]): CompactSegment[] {
	return segments.map((seg): CompactSegment => {
		if (seg.kind === "text") return seg.text;
		const lines: CompactSpanLine[] = seg.lines.map((row) => row.map(encodeSpan));
		return seg.closed ? [seg.displayLang, lines] : [seg.displayLang, lines, 0];
	});
}

/** Reconstruct raw code text from compact span lines (used by tests & client Copy button). */
export function decodeCompactCode(lines: readonly CompactSpanLine[]): string {
	return lines
		.map((row) => row.map((sp) => (typeof sp === "string" ? sp : sp[0])).join(""))
		.join("\n");
}

export interface SnapshotStateRecord {
	lines?: Array<{ key: string } & Record<string, unknown>>;
	[key: string]: unknown;
}

export interface IndexedSnapshot<T extends SnapshotStateRecord = SnapshotStateRecord> {
	rev: number;
	snapshot: T;
	sectionJson: Record<string, string>;
	sectionKeys?: readonly string[];
	lineKeys: string[];
	lineJson: string[];
	jsonBuf: Buffer;
	etag: string;
	brBuf?: Buffer;
	zstdBuf?: Buffer;
	gzipBuf?: Buffer;
}

export const PATCH_DELETE_KEY = "$del";

export interface SnapshotPatch {
	t: "p";
	rev: number;
	p: Record<string, unknown>;
	m?: Record<string, Record<string, unknown>>;
	d?: string[];
	la?: unknown[];
}

const MAX_LINE_JSON_CACHE = 256;

interface CachedLineJson {
	snapshot: Record<string, unknown>;
	keys: string[];
	json: string;
}

const lineJsonCache = new Map<string, CachedLineJson>();
const lineJsonMetrics = registerCache({
	name: "web.lineJsonMemo",
	file: "src/web-perf.ts",
	policy: "LRU (full-field)",
	maxCap: MAX_LINE_JSON_CACHE,
	size: () => lineJsonCache.size,
});

function valuesEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!valuesEqual(a[i], b[i])) return false;
		}
		return true;
	}
	const ak = Object.keys(a as Record<string, unknown>);
	const bk = Object.keys(b as Record<string, unknown>);
	if (ak.length !== bk.length) return false;
	for (const k of ak) {
		if (!Object.hasOwn(b, k)) return false;
		if (!valuesEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
	}
	return true;
}

function shallowMatch(entry: CachedLineJson, line: Record<string, unknown>): boolean {
	let count = 0;
	for (const k in line) {
		if (!Object.hasOwn(line, k)) continue;
		count += 1;
		if (!Object.hasOwn(entry.snapshot, k)) return false;
		const av = entry.snapshot[k];
		const bv = line[k];
		if (av !== bv && !valuesEqual(av, bv)) return false;
	}
	return count === entry.keys.length;
}

function cloneLineForMemo(line: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...line };
	// Immutable `cs` (CompactSegment[]) is reused by reference; small mutable slices are shallow-copied.
	if (isPlainObject(line.badge)) out.badge = { ...line.badge };
	if (Array.isArray(line.tl)) out.tl = [...line.tl];
	if (Array.isArray(line.calls)) out.calls = line.calls.map((c) => (isPlainObject(c) ? { ...c } : c));
	return out;
}

function stringifySnapshotLine(line: { key: string } & Record<string, unknown>): string {
	const cached = lineJsonCache.get(line.key);
	if (cached !== undefined && shallowMatch(cached, line)) {
		lineJsonMetrics.hit();
		lineJsonCache.delete(line.key);
		lineJsonCache.set(line.key, cached);
		return cached.json;
	}
	lineJsonMetrics.miss();
	const json = JSON.stringify(line);
	if (lineJsonCache.has(line.key)) {
		lineJsonCache.delete(line.key);
	} else if (lineJsonCache.size >= MAX_LINE_JSON_CACHE) {
		const oldest = lineJsonCache.keys().next().value;
		if (oldest !== undefined) {
			lineJsonCache.delete(oldest);
			lineJsonMetrics.evict();
		}
	}
	lineJsonCache.set(line.key, {
		snapshot: cloneLineForMemo(line),
		keys: Object.keys(line),
		json,
	});
	return json;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

const DIFF_FALLBACK = Symbol("DIFF_FALLBACK");

/** Compute an unambiguous minimal merge-patch between two plain objects (null stays null; deletions use PATCH_DELETE_KEY). */
function diffPlainObject(
	prev: Record<string, unknown>,
	next: Record<string, unknown>,
): Record<string, unknown> | typeof DIFF_FALLBACK | undefined {
	if (Object.hasOwn(prev, PATCH_DELETE_KEY) || Object.hasOwn(next, PATCH_DELETE_KEY)) {
		return DIFF_FALLBACK;
	}
	let delta: Record<string, unknown> | undefined;

	for (const k in next) {
		if (!Object.hasOwn(next, k)) continue;
		const nv = next[k];
		if (nv === undefined) continue;
		const pv = prev[k];
		if (Object.is(pv, nv)) continue;
		if (isPlainObject(pv) && isPlainObject(nv)) {
			const nested = diffPlainObject(pv, nv);
			if (nested === DIFF_FALLBACK) return DIFF_FALLBACK;
			if (nested !== undefined) {
				if (delta === undefined) delta = {};
				delta[k] = nested;
			}
			continue;
		}
		if (pv !== undefined && valuesEqual(pv, nv)) continue;
		if (delta === undefined) delta = {};
		delta[k] = nv;
	}

	let deleted: string[] | undefined;
	for (const k in prev) {
		if (!Object.hasOwn(prev, k)) continue;
		if (prev[k] !== undefined && next[k] === undefined) {
			if (deleted === undefined) deleted = [];
			deleted.push(k);
		}
	}
	if (deleted !== undefined) {
		if (delta === undefined) delta = {};
		delta[PATCH_DELETE_KEY] = deleted;
	}

	return delta;
}

const UNSAFE_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Apply a SnapshotPatch onto a cloned/mutable target snapshot (preserving explicit null values; deleting d/$del keys safely). */
export function applySnapshotPatch<T extends SnapshotStateRecord>(base: T, patch: SnapshotPatch): T {
	const applyMerge = (target: Record<string, unknown>, delta: Record<string, unknown>): Record<string, unknown> => {
		const out: Record<string, unknown> = isPlainObject(target) ? { ...target } : {};
		const delList = delta[PATCH_DELETE_KEY];
		if (Array.isArray(delList)) {
			for (const dk of delList) {
				if (typeof dk === "string" && !UNSAFE_PATCH_KEYS.has(dk)) delete out[dk];
			}
		}
		for (const [k, v] of Object.entries(delta)) {
			if (k === PATCH_DELETE_KEY || UNSAFE_PATCH_KEYS.has(k)) continue;
			if (isPlainObject(v)) {
				const existing = Object.hasOwn(out, k) && isPlainObject(out[k]) ? (out[k] as Record<string, unknown>) : {};
				out[k] = applyMerge(existing, v);
			} else {
				out[k] = v;
			}
		}
		return out;
	};

	const next: Record<string, unknown> = { ...base };
	if (Array.isArray(patch.d)) {
		for (const k of patch.d) {
			if (typeof k === "string" && !UNSAFE_PATCH_KEYS.has(k)) delete next[k];
		}
	}
	for (const [k, v] of Object.entries(patch.p)) {
		if (!UNSAFE_PATCH_KEYS.has(k)) next[k] = v;
	}
	if (patch.m !== undefined) {
		for (const [k, delta] of Object.entries(patch.m)) {
			if (UNSAFE_PATCH_KEYS.has(k)) continue;
			const existing = Object.hasOwn(next, k) && isPlainObject(next[k]) ? (next[k] as Record<string, unknown>) : {};
			next[k] = applyMerge(existing, delta);
		}
	}
	if (Array.isArray(patch.la) && patch.la.length > 0) {
		const existing = Array.isArray(next.lines) ? next.lines : [];
		next.lines = [...existing, ...patch.la];
	}
	return next as T;
}

/**
 * Single-pass snapshot indexer: memoizes per-line JSON by immutable line identity and assembles
 * both `sectionJson["lines"]` and `jsonBuf` directly without triple JSON serialization.
 * When `prev` is provided, top-level unchanged sections (including memoized `lines`) are reused in O(1).
 */
const jsonKeyPrefixCache = new Map<string, string>();
const JSON_KEY_PREFIX_CACHE_MAX = 128;

function jsonKeyPrefix(key: string): string {
	let prefix = jsonKeyPrefixCache.get(key);
	if (prefix !== undefined) return prefix;
	prefix = `${JSON.stringify(key)}:`;
	if (jsonKeyPrefixCache.size >= JSON_KEY_PREFIX_CACHE_MAX) {
		const oldest = jsonKeyPrefixCache.keys().next().value;
		if (oldest !== undefined) jsonKeyPrefixCache.delete(oldest);
	}
	jsonKeyPrefixCache.set(key, prefix);
	return prefix;
}

export function indexSnapshot<T extends SnapshotStateRecord>(
	rev: number,
	snapshot: T,
	prev?: IndexedSnapshot<T>,
): IndexedSnapshot<T> {
	const sectionJson: Record<string, string> = {};
	const sectionKeys: string[] = [];
	let lineKeys: string[] = [];
	let lineJson: string[] = [];
	const prevKeys = prev?.sectionKeys;
	let sameAsPrev = prev !== undefined && prevKeys !== undefined;
	let body = "";

	const initBodyBeforeIdx = (count: number): void => {
		body = "{";
		for (let i = 0; i < count; i++) {
			const pk = sectionKeys[i]!;
			if (i > 0) body += ",";
			body += jsonKeyPrefix(pk) + sectionJson[pk]!;
		}
	};

	let idx = 0;
	for (const key in snapshot) {
		if (!Object.hasOwn(snapshot, key)) continue;
		const val = snapshot[key];
		if (val === undefined) continue;
		let serialized: string;
		if (prev !== undefined && Object.is(val, prev.snapshot[key]) && prev.sectionJson[key] !== undefined) {
			serialized = prev.sectionJson[key]!;
			if (key === "lines") {
				lineKeys = prev.lineKeys;
				lineJson = prev.lineJson;
			}
		} else if (key === "lines" && Array.isArray(val)) {
			const lines = val as Array<{ key: string } & Record<string, unknown>>;
			lineKeys = new Array<string>(lines.length);
			lineJson = new Array<string>(lines.length);
			for (let i = 0; i < lines.length; i++) {
				const line = lines[i]!;
				lineKeys[i] = line.key;
				lineJson[i] = stringifySnapshotLine(line);
			}
			serialized = `[${lineJson.join(",")}]`;
		} else {
			serialized = JSON.stringify(val);
		}
		sectionJson[key] = serialized;
		if (sameAsPrev && (prevKeys![idx] !== key || prev!.sectionJson[key] !== serialized)) {
			initBodyBeforeIdx(idx);
			sameAsPrev = false;
		}
		sectionKeys.push(key);
		if (!sameAsPrev) {
			if (idx === 0) body = "{";
			else body += ",";
			body += jsonKeyPrefix(key) + serialized;
		}
		idx += 1;
	}
	if (sameAsPrev && idx === prevKeys!.length) {
		return {
			rev,
			snapshot,
			sectionJson,
			sectionKeys,
			lineKeys,
			lineJson,
			jsonBuf: prev!.jsonBuf,
			etag: prev!.etag,
		};
	}
	if (sameAsPrev) {
		initBodyBeforeIdx(idx);
	} else if (body === "") {
		body = "{";
	}
	body += "}";

	const jsonBuf = Buffer.from(body, "utf8");
	return {
		rev,
		snapshot,
		sectionJson,
		sectionKeys,
		lineKeys,
		lineJson,
		jsonBuf,
		etag: makeEtag(jsonBuf),
	};
}

/**
 * Compute a minimal delta patch between two indexed snapshots.
 * Returns null if no fields changed; emits append-only `la` when chat lines only grew at the tail
 * and RFC 7396 merge-patch `m` for nested plain objects when strictly smaller on the wire.
 */
export function computeSnapshotPatch<T extends SnapshotStateRecord>(
	prev: IndexedSnapshot<T> | undefined,
	next: IndexedSnapshot<T>,
): SnapshotPatch | null {
	if (prev === undefined) {
		return { t: "p", rev: next.rev, p: { ...next.snapshot } };
	}

	const changed: Record<string, unknown> = {};
	let mergePatches: Record<string, Record<string, unknown>> | undefined;
	let deletedKeys: string[] | undefined;
	let linesAppend: unknown[] | undefined;
	let hasChange = false;

	const nextSections = next.sectionJson;
	const prevSections = prev.sectionJson;
	for (const key in nextSections) {
		if (!Object.hasOwn(nextSections, key)) continue;
		const prevStr = prevSections[key];
		const nextStr = nextSections[key]!;
		if (prevStr === nextStr) continue;

		hasChange = true;
		if (key === "lines" && prev.lineKeys.length > 0 && next.lineKeys.length > prev.lineKeys.length) {
			let isPureAppend = true;
			for (let i = 0; i < prev.lineKeys.length; i++) {
				if (prev.lineKeys[i] !== next.lineKeys[i] || prev.lineJson[i] !== next.lineJson[i]) {
					isPureAppend = false;
					break;
				}
			}
			if (isPureAppend) {
				linesAppend = (next.snapshot.lines ?? []).slice(prev.lineKeys.length);
				continue;
			}
		}

		// Use nested merge-patch for plain objects when strictly smaller on the wire.
		const prevVal = prev.snapshot[key];
		const nextVal = next.snapshot[key];
		if (isPlainObject(prevVal) && isPlainObject(nextVal)) {
			const delta = diffPlainObject(prevVal, nextVal);
			if (delta !== DIFF_FALLBACK && delta !== undefined && JSON.stringify(delta).length + 6 < nextStr.length) {
				if (mergePatches === undefined) mergePatches = {};
				mergePatches[key] = delta;
				continue;
			}
		}

		changed[key] = nextVal;
	}
	for (const key in prevSections) {
		if (!Object.hasOwn(prevSections, key)) continue;
		if (nextSections[key] === undefined) {
			hasChange = true;
			if (deletedKeys === undefined) deletedKeys = [];
			deletedKeys.push(key);
		}
	}

	if (!hasChange) return null;
	return {
		t: "p",
		rev: next.rev,
		p: changed,
		...(mergePatches === undefined ? {} : { m: mergePatches }),
		...(deletedKeys === undefined ? {} : { d: deletedKeys }),
		...(linesAppend === undefined ? {} : { la: linesAppend }),
	};
}
