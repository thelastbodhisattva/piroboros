import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, watch, type FSWatcher } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, createBrotliCompress, createGzip, createZstdCompress, gzip, constants as zlibConstants } from "node:zlib";
import { FileCredentialStore } from "./auth.ts";
import {
	CONCLAVE_MEMBERS,
	THINKING_LEVELS,
	ensureHome,
	homeOutsideProfileWarning,
	homePaths,
	recordUnrecorded,
	resolveHome,
	withDefaults,
} from "./config.ts";
import { loadDefinitions } from "./conclave/agents.ts";
import { PendingDoc, type TurnStatus } from "./chat/turn.ts";
import { ViewDoc } from "./chat/tree.ts";
import { VIEW_MAX, viewBanner } from "./chat/view.ts";
import { ctx, LiveDoc, recentEntries, ROOT, SessionFailed } from "./durable.ts";
import { acquireLock, LockBusyError } from "./lock.ts";
import { createAppModels, customProviders, hasAuth, modelChoices, providerChoices, resolveModel } from "./models.ts";
import { canonicalize } from "./paths.ts";
import { redactSensitive } from "./redact.ts";
import { openRuntime, type Runtime } from "./runtime.ts";
import { SetupCancelled, type SetupIO } from "./setup.ts";
import { scheduleUpdateCheck } from "./update.ts";
import {
	createSessionUsageTracker,
	createStatusBus,
	headerWords,
	lastResponseOf,
	linesOf,
	missingKeyCheck,
	runCommand,
	statusParts,
	unknownCommand,
	type Flow,
	type Line,
	type StatusInput,
} from "./tui/session-core.ts";
import { suggest, type LoginOption, type ModelOption } from "./tui/commands.ts";
import {
	deleteBackgroundImage,
	loadAppearance,
	normalizeAppearance,
	readBackgroundImage,
	resolveTuiWallpaper,
	saveAppearance,
	saveBackgroundImage,
	THEMES,
	type AppearanceConfig,
} from "./tui/appearance.ts";
import { renderMessageSegments } from "./tui/highlight.ts";
import { formatDuration, paneVisible, readPane, seatsOf, textOf, type PaneModel } from "./tui/pane-model.ts";
import { memoryText, webText, type PanelData } from "./tui/panel-model.ts";
import { createSetupDriver, visibleOptions } from "./tui/setup-driver.ts";
import { setActiveTuiWallpaper, THEME } from "./tui/theme.ts";
import { thinkingBlocksOf } from "./tui/thinking/state.ts";
import { thinkingLines } from "./tui/thinking/view.ts";
import { VERSION } from "./web.ts";
import {
	compressDynamic,
	computeSnapshotPatch,
	encodeCompactSegments,
	encodedEtag,
	etagMatches,
	indexSnapshot,
	LruCache,
	makeEtag,
	minifyWebHtml,
	negotiateEncoding,
	SegmentedLruCache,
	type CompactSegment,
	type ContentEncoding,
	type IndexedSnapshot,
	type PrecompressedAsset,
} from "./web-perf.ts";
import { BroadcastCoordinator } from "./state/broadcast.ts";
import { renderWebHtml } from "./web-ui.ts";
import { LayerError, SKIP_DIRS } from "./ws/layers.ts";

export const DEFAULT_HOST = "127.0.0.1";
const MIN_BROADCAST_INTERVAL_MS = 20;
const SUGGEST_DEFAULT_LIMIT = 20;
const SUGGEST_MAX_LIMIT = 50;
const MODEL_OPTIONS_TTL_MS = 30_000;
const DEFAULT_SSE_MAX_BUFFERED_BYTES = 1024 * 1024;
const DEFAULT_SSE_KEEPALIVE_MS = 15_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
let cachedHtmlAssetPromise: Promise<PrecompressedAsset> | undefined;

function getStaticHtmlAssetAsync(): Promise<PrecompressedAsset> {
	if (cachedHtmlAssetPromise === undefined) {
		cachedHtmlAssetPromise = (async (): Promise<PrecompressedAsset> => {
			const raw = Buffer.from(minifyWebHtml(renderWebHtml()), "utf8");
			const [br, gz] = await Promise.all([
				brotliCompressAsync(raw, {
					params: {
						[zlibConstants.BROTLI_PARAM_QUALITY]: 4,
						[zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
					},
				}),
				gzipAsync(raw, { level: 1 }),
			]);
			const asset: PrecompressedAsset = { raw, br, gzip: gz, etag: makeEtag(raw) };
			// Upgrade to max-ratio q=11 Brotli and level-9 Gzip asynchronously off the boot critical path.
			const timer = setTimeout(() => {
				void brotliCompressAsync(raw, {
					params: {
						[zlibConstants.BROTLI_PARAM_QUALITY]: 11,
						[zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
					},
				}).then((maxBr) => {
					if (maxBr.length < asset.br.length) asset.br = maxBr;
				}, () => {});
				void gzipAsync(raw, { level: 9 }).then((maxGz) => {
					if (maxGz.length < asset.gzip.length) asset.gzip = maxGz;
				}, () => {});
			}, 300);
			timer.unref();
			return asset;
		})();
	}
	return cachedHtmlAssetPromise;
}

export function isLoopbackHost(host: string): boolean {
	return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export interface WebBindOptions {
	host?: string;
	port?: number;
	allowRemote?: boolean;
	authToken?: string;
}

export interface WebBindConfig {
	host: string;
	port: number;
	allowRemote: boolean;
	remote: boolean;
	authToken?: string;
}

export function resolveWebBindConfig(options: WebBindOptions = {}, env: NodeJS.ProcessEnv = process.env): WebBindConfig {
	const host = (options.host ?? env.PIROBOROS_HOST ?? DEFAULT_HOST).trim() || DEFAULT_HOST;
	const rawPort = options.port ?? (env.PIROBOROS_PORT !== undefined && env.PIROBOROS_PORT !== "" ? Number(env.PIROBOROS_PORT) : 3000);
	const port = Number.isFinite(rawPort) && rawPort >= 0 ? Math.floor(rawPort) : 3000;
	const allowRemote = options.allowRemote ?? env.PIROBOROS_ALLOW_REMOTE === "1";
	const authTokenRaw = options.authToken ?? env.PIROBOROS_WEB_TOKEN;
	const authToken = authTokenRaw !== undefined && authTokenRaw.trim() !== "" ? authTokenRaw.trim() : undefined;
	if (authToken !== undefined && /[;\s\x00-\x1f\x7f]/u.test(authToken)) {
		throw new Error("Refusing authToken with whitespace, semicolon, or control characters");
	}
	const remote = !isLoopbackHost(host);
	if (remote) {
		if (!allowRemote) {
			throw new Error(`Refusing non-loopback web bind host "${host}" without allowRemote / PIROBOROS_ALLOW_REMOTE=1`);
		}
		if (authToken === undefined) {
			throw new Error(`Refusing non-loopback web bind host "${host}" without non-empty authToken / PIROBOROS_WEB_TOKEN`);
		}
	}
	return { host, port, allowRemote, remote, ...(authToken === undefined ? {} : { authToken }) };
}

function safeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	const ba = Buffer.from(a, "utf8");
	const bb = Buffer.from(b, "utf8");
	if (ba.length !== bb.length) return false;
	return timingSafeEqual(ba, bb);
}

function safeEqualFixed(candidate: string, expectedLen: number, expectedBuf: Buffer, scratch: Buffer): boolean {
	if (candidate.length !== expectedLen) return false;
	const written = scratch.write(candidate, 0, scratch.length, "utf8");
	if (written !== expectedBuf.length || Buffer.byteLength(candidate, "utf8") !== expectedBuf.length) return false;
	return timingSafeEqual(scratch, expectedBuf);
}

function parseHostHeader(raw: string | undefined): string | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (trimmed === "" || /[\s/@\\]/u.test(trimmed)) return undefined;
	if (trimmed.startsWith("[")) {
		const close = trimmed.indexOf("]");
		if (close < 0) return undefined;
		const host = trimmed.slice(0, close + 1).toLowerCase();
		const rest = trimmed.slice(close + 1);
		if (rest !== "" && !/^:\d+$/u.test(rest)) return undefined;
		return host;
	}
	const colon = trimmed.indexOf(":");
	if (colon < 0) return trimmed.toLowerCase();
	if (trimmed.indexOf(":", colon + 1) >= 0) return undefined;
	if (!/^\d+$/u.test(trimmed.slice(colon + 1))) return undefined;
	return trimmed.slice(0, colon).toLowerCase();
}

function isAllowedHost(rawHost: string | undefined, bindHostLower: string): boolean {
	const hostname = parseHostHeader(rawHost);
	if (hostname === undefined) return false;
	return isLoopbackHost(hostname) || hostname === bindHostLower;
}

const EMPTY_AUTH_COOKIES: Readonly<{ session?: string; csrf?: string }> = Object.freeze({});
const authCookieScratch: { session?: string; csrf?: string } = { session: undefined, csrf: undefined };

function readAuthCookies(raw: string | undefined): Readonly<{ session?: string; csrf?: string }> {
	if (typeof raw !== "string" || raw.length === 0) return EMPTY_AUTH_COOKIES;
	authCookieScratch.session = undefined;
	authCookieScratch.csrf = undefined;
	let start = 0;
	const len = raw.length;
	while (start < len) {
		while (start < len && raw.charCodeAt(start) === 0x20) start += 1;
		let end = raw.indexOf(";", start);
		if (end < 0) end = len;
		const eq = raw.indexOf("=", start);
		if (eq > start && eq < end) {
			let ke = eq;
			while (ke > start && raw.charCodeAt(ke - 1) === 0x20) ke -= 1;
			const klen = ke - start;
			if (klen === 17 && raw.slice(start, ke) === "piroboros_session") {
				let vs = eq + 1;
				let ve = end;
				while (vs < ve && raw.charCodeAt(vs) === 0x20) vs += 1;
				while (ve > vs && raw.charCodeAt(ve - 1) === 0x20) ve -= 1;
				authCookieScratch.session = raw.slice(vs, ve);
			} else if (klen === 14 && raw.slice(start, ke) === "piroboros_csrf") {
				let vs = eq + 1;
				let ve = end;
				while (vs < ve && raw.charCodeAt(vs) === 0x20) vs += 1;
				while (ve > vs && raw.charCodeAt(ve - 1) === 0x20) ve -= 1;
				authCookieScratch.csrf = raw.slice(vs, ve);
			}
		}
		start = end + 1;
	}
	return authCookieScratch;
}

function parseRequestTarget(raw: string | undefined): { pathname: string; search: string } {
	if (typeof raw !== "string" || raw.length === 0) return { pathname: "/", search: "" };
	if (raw.charCodeAt(0) === 47 /* / */ && !raw.includes("#")) {
		const q = raw.indexOf("?");
		const pathPart = q < 0 ? raw : raw.slice(0, q);
		if (!pathPart.includes("..") && !pathPart.includes("%") && !pathPart.includes("\\")) {
			return q < 0 ? { pathname: raw, search: "" } : { pathname: pathPart, search: raw.slice(q) };
		}
	}
	const u = new URL(raw, "http://127.0.0.1");
	return { pathname: u.pathname, search: u.search };
}

function readBearerToken(raw: string | undefined): string | undefined {
	if (typeof raw !== "string") return undefined;
	const m = /^Bearer\s+([^\s]+)\s*$/iu.exec(raw);
	return m?.[1];
}

function isSameOriginHeader(originHeader: string, hostHeader: string): boolean {
	try {
		const parsed = new URL(originHeader);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
		return parsed.host.toLowerCase() === hostHeader.trim().toLowerCase();
	} catch {
		return false;
	}
}

const clock = (ms: number): string => {
	const at = new Date(ms);
	return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
};

const MAX_SSE_CLIENTS = 32;
const BODY_TIMEOUT_MS = 15_000;
const HTML_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";
const JSON_CSP = "default-src 'none'; frame-ancestors 'none'";
const JSON_CT_RE = /^application\/json(?:\s*;|$)/iu;
const SAME_SITE_ALLOWED = new Set(["same-origin", "none"]);
const EMPTY_STRING_ARRAY: string[] = [];
const HTML_SECURITY_HEADERS: Record<string, string> = {
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
	"Content-Security-Policy": HTML_CSP,
};
const JSON_SECURITY_HEADERS: Record<string, string> = {
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Referrer-Policy": "no-referrer",
	"Content-Security-Policy": JSON_CSP,
};
const OK_JSON_BUF = Buffer.from('{"ok":true}', "utf8");
const OK_JSON_HEADERS: Record<string, string> = {
	"Content-Type": "application/json; charset=utf-8",
	"Content-Length": String(OK_JSON_BUF.length),
	"Cache-Control": "no-store",
	Vary: "Accept-Encoding",
	...JSON_SECURITY_HEADERS,
};

function sendOkJson(res: ServerResponse): void {
	res.writeHead(200, OK_JSON_HEADERS);
	res.end(OK_JSON_BUF);
}

function sendPlain(res: ServerResponse, status: number, body: string, cacheControl?: string): void {
	res.writeHead(status, {
		"Content-Type": "text/plain; charset=utf-8",
		...(cacheControl === undefined ? {} : { "Cache-Control": cacheControl }),
		...JSON_SECURITY_HEADERS,
	});
	res.end(body);
}

class HttpBodyError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

function securityHeaders(csp: string): Record<string, string> {
	if (csp === HTML_CSP) return HTML_SECURITY_HEADERS;
	if (csp === JSON_CSP) return JSON_SECURITY_HEADERS;
	return {
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options": "DENY",
		"Referrer-Policy": "no-referrer",
		"Content-Security-Policy": csp,
	};
}

function readBodyCb(req: IncomingMessage, maxBytes: number, onDone: (raw: string) => void, onErr: (err: Error) => void): void {
	let firstChunk: Buffer | undefined;
	let extraChunks: Buffer[] | undefined;
	let size = 0;
	let settled = false;
	const finishErr = (err: Error): void => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		onErr(err);
	};
	const timer = setTimeout(() => {
		req.pause();
		finishErr(new HttpBodyError(408, "request body timeout"));
	}, BODY_TIMEOUT_MS);
	if (typeof timer === "object" && "unref" in timer) timer.unref();
	const onData = (chunk: Buffer): void => {
		if (settled) return;
		size += chunk.length;
		if (size > maxBytes) {
			req.off("data", onData);
			req.pause();
			req.resume();
			finishErr(new HttpBodyError(413, "request body too large"));
			return;
		}
		if (firstChunk === undefined) {
			firstChunk = chunk;
		} else if (extraChunks === undefined) {
			extraChunks = [firstChunk, chunk];
		} else {
			extraChunks.push(chunk);
		}
	};
	req.on("data", onData);
	req.on("end", () => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		onDone(
			extraChunks !== undefined
				? Buffer.concat(extraChunks).toString("utf8")
				: firstChunk !== undefined
					? firstChunk.toString("utf8")
					: "",
		);
	});
	req.on("error", (err) => finishErr(err));
}

function readBody(req: IncomingMessage, maxBytes = 262_144): Promise<string> {
	return new Promise((resolve, reject) => readBodyCb(req, maxBytes, resolve, reject));
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage, maxBytes = 262_144): Promise<T> {
	const raw = await readBody(req, maxBytes);
	try {
		return JSON.parse(raw) as T;
	} catch {
		throw new HttpBodyError(400, "invalid JSON request body");
	}
}

function sendCompressedJson(
	req: IncomingMessage,
	res: ServerResponse,
	status: number,
	body: unknown,
	opts: { cacheControl?: string; etag?: boolean } = {},
): void {
	const raw = Buffer.from(JSON.stringify(body), "utf8");
	if (!opts.etag && raw.length < 180) {
		res.writeHead(status, {
			"Content-Type": "application/json; charset=utf-8",
			"Content-Length": String(raw.length),
			"Cache-Control": opts.cacheControl ?? "no-store",
			Vary: "Accept-Encoding",
			...JSON_SECURITY_HEADERS,
		});
		res.end(raw);
		return;
	}
	const preferred = negotiateEncoding(req.headers["accept-encoding"]);
	const ifNoneMatch = req.headers["if-none-match"];
	const baseEtag = opts.etag ? makeEtag(raw) : undefined;
	if (baseEtag !== undefined && ifNoneMatch !== undefined) {
		const predictedEnc: ContentEncoding = raw.length < 180 ? "identity" : preferred;
		const predictedTag = encodedEtag(baseEtag, predictedEnc);
		if (etagMatches(ifNoneMatch, predictedTag)) {
			res.writeHead(304, {
				ETag: predictedTag,
				"Cache-Control": opts.cacheControl ?? "no-cache",
				Vary: "Accept-Encoding",
				...JSON_SECURITY_HEADERS,
			});
			res.end();
			return;
		}
	}
	const { body: payload, encoding } = compressDynamic(raw, preferred);
	const etag = baseEtag === undefined ? undefined : encodedEtag(baseEtag, encoding);
	if (etag !== undefined && etagMatches(ifNoneMatch, etag)) {
		res.writeHead(304, {
			ETag: etag,
			"Cache-Control": opts.cacheControl ?? "no-cache",
			Vary: "Accept-Encoding",
			...JSON_SECURITY_HEADERS,
		});
		res.end();
		return;
	}
	const headers: Record<string, string> = {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": String(payload.length),
		"Cache-Control": opts.cacheControl ?? "no-store",
		Vary: "Accept-Encoding",
		...JSON_SECURITY_HEADERS,
	};
	if (encoding !== "identity") headers["Content-Encoding"] = encoding;
	if (etag !== undefined) headers.ETag = etag;
	res.writeHead(status, headers);
	res.end(payload);
}

interface IndexedHeaderEntry {
	epoch: string;
	tags: Partial<Record<ContentEncoding, string>>;
	hdrs304: Partial<Record<ContentEncoding, Record<string, string>>>;
}

function getIndexedTag(
	indexed: IndexedSnapshot,
	encoding: ContentEncoding,
	epoch: string,
	cache: WeakMap<IndexedSnapshot, IndexedHeaderEntry>,
): { tag: string; meta: IndexedHeaderEntry } {
	let meta = cache.get(indexed);
	if (meta === undefined || meta.epoch !== epoch) {
		meta = { epoch, tags: {}, hdrs304: {} };
		cache.set(indexed, meta);
	}
	let tag = meta.tags[encoding];
	if (tag === undefined) {
		tag = encodedEtag(indexed.etag, encoding);
		meta.tags[encoding] = tag;
	}
	return { tag, meta };
}

const ENC_FIELD_MAP = { zstd: "zstdBuf", br: "brBuf", gzip: "gzipBuf" } as const;

function write304(res: ServerResponse, etag: string, cacheControl: string, extra?: Record<string, string>): void {
	res.writeHead(304, { ETag: etag, "Cache-Control": cacheControl, Vary: "Accept-Encoding", ...extra, ...JSON_SECURITY_HEADERS });
	res.end();
}

function resolveEncoded(indexed: IndexedSnapshot, preferred: ContentEncoding): { payload: Buffer; encoding: ContentEncoding } {
	if (preferred !== "identity" && indexed.jsonBuf.length >= 180) {
		const field = ENC_FIELD_MAP[preferred];
		let buf = indexed[field];
		if (buf === undefined) {
			const res = compressDynamic(indexed.jsonBuf, preferred);
			buf = res.encoding === preferred ? res.body : indexed.jsonBuf;
			indexed[field] = buf;
		}
		if (buf !== indexed.jsonBuf) return { payload: buf, encoding: preferred };
	}
	return { payload: indexed.jsonBuf, encoding: "identity" };
}

function sendIndexedBuffer(
	req: IncomingMessage,
	res: ServerResponse,
	indexed: IndexedSnapshot,
	cacheControl: string,
	epoch: string,
	hdrCache?: WeakMap<IndexedSnapshot, IndexedHeaderEntry>,
): void {
	const preferred = negotiateEncoding(req.headers["accept-encoding"]);
	const ifNoneMatch = req.headers["if-none-match"];
	const useHdrCache = hdrCache !== undefined && cacheControl === "no-cache";
	const extra = { "X-Piroboros-Rev": String(indexed.rev), "X-Piroboros-Epoch": epoch };

	const replyCached304 = (enc: ContentEncoding, meta: IndexedHeaderEntry, tag: string): void => {
		let h304 = meta.hdrs304[enc];
		if (h304 === undefined) {
			h304 = { ETag: tag, "Cache-Control": cacheControl, ...extra, Vary: "Accept-Encoding", ...JSON_SECURITY_HEADERS };
			meta.hdrs304[enc] = h304;
		}
		res.writeHead(304, h304);
		res.end();
	};

	if (ifNoneMatch !== undefined) {
		const predictedEnc: ContentEncoding = indexed.jsonBuf.length < 180 ? "identity" : preferred;
		if (useHdrCache) {
			const { tag, meta } = getIndexedTag(indexed, predictedEnc, epoch, hdrCache);
			if (etagMatches(ifNoneMatch, tag)) { replyCached304(predictedEnc, meta, tag); return; }
		} else {
			const tag = encodedEtag(indexed.etag, predictedEnc);
			if (etagMatches(ifNoneMatch, tag)) { write304(res, tag, cacheControl, extra); return; }
		}
	}
	const { payload, encoding } = resolveEncoded(indexed, preferred);
	const repMeta = useHdrCache ? getIndexedTag(indexed, encoding, epoch, hdrCache) : undefined;
	const repEtag = repMeta !== undefined ? repMeta.tag : encodedEtag(indexed.etag, encoding);
	if (etagMatches(ifNoneMatch, repEtag)) {
		if (repMeta !== undefined) replyCached304(encoding, repMeta.meta, repEtag);
		else write304(res, repEtag, cacheControl, extra);
		return;
	}
	res.writeHead(200, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": String(payload.length),
		"Cache-Control": cacheControl,
		ETag: repEtag,
		...extra,
		Vary: "Accept-Encoding",
		...JSON_SECURITY_HEADERS,
		...(encoding !== "identity" ? { "Content-Encoding": encoding } : {}),
	});
	res.end(payload);
}

function makeEphemeralHome(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	try {
		chmodSync(dir, 0o700);
	} catch {
		// best-effort on Windows
	}
	return dir;
}

export function resolveServerHome(explicitHome?: string): { home: string; ephemeral: boolean } {
	if (explicitHome !== undefined) {
		ensureHome(explicitHome, process.env);
		return { home: explicitHome, ephemeral: false };
	}
	try {
		const home = resolveHome(process.env);
		ensureHome(home, process.env);
		return { home, ephemeral: false };
	} catch {
		const fallback = makeEphemeralHome("piroboros-home-");
		ensureHome(fallback, process.env);
		return { home: fallback, ephemeral: true };
	}
}

export interface WebServerOptions extends WebBindOptions {
	home?: string;
	cwd?: string;
	sseMaxBufferedBytes?: number;
	sseKeepaliveMs?: number;
	onBuildSnapshot?: (durableDirty: boolean) => void | Promise<void>;
	registerSignalHandlers?: boolean;
}

export interface WebServerInstance {
	server: Server;
	host: string;
	port: number;
	url: string;
	sessionToken: string;
	csrfToken: string;
	coordinator: BroadcastCoordinator<IndexedSnapshot, ServerResponse>;
	runFlow: Flow;
	close(): Promise<void>;
}

export async function startWeb(options: WebServerOptions = {}): Promise<WebServerInstance> {
	const serverCwd = options.cwd ?? process.cwd();
	const canonicalServerCwd = canonicalize(serverCwd);
	const bind = resolveWebBindConfig(options);
	const bindHostLower = bind.host.trim().toLowerCase();
	const allowedHosts = new Set<string>();
	const explicitAuthToken = bind.authToken;
	const requiresExplicitAuth = bind.remote || explicitAuthToken !== undefined;
	const sessionToken = randomBytes(32).toString("hex");
	const csrfToken = randomBytes(24).toString("hex");
	const sessionTokenBuf = Buffer.from(sessionToken, "utf8");
	const csrfTokenBuf = Buffer.from(csrfToken, "utf8");
	const explicitAuthTokenBuf = explicitAuthToken === undefined ? undefined : Buffer.from(explicitAuthToken, "utf8");
	const sessionScratch = Buffer.allocUnsafe(sessionTokenBuf.length);
	const csrfScratch = Buffer.allocUnsafe(csrfTokenBuf.length);
	const explicitAuthScratch = explicitAuthTokenBuf === undefined ? undefined : Buffer.allocUnsafe(explicitAuthTokenBuf.length);
	const indexedHdrCache = new WeakMap<IndexedSnapshot, IndexedHeaderEntry>();
	const bootEpoch = randomBytes(8).toString("hex");
	const sseMaxBufferedBytes = options.sseMaxBufferedBytes ?? DEFAULT_SSE_MAX_BUFFERED_BYTES;
	const sseKeepaliveMs = options.sseKeepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS;

	const initialHome = resolveServerHome(options.home);
	const paths = homePaths(initialHome.home);
	let lock: ReturnType<typeof acquireLock> | undefined;
	try {
		lock = acquireLock(paths.lock);
	} catch (error) {
		if (error instanceof LockBusyError) {
			console.warn(`piroboros web: ${error.message} — continuing with ephemeral home`);
		} else {
			throw error;
		}
	}
	const ephemeralHome = lock === undefined || initialHome.ephemeral;
	const activeHome = lock === undefined ? makeEphemeralHome("piroboros-web-") : initialHome.home;
	if (lock === undefined) {
		ensureHome(activeHome, process.env);
		lock = acquireLock(homePaths(activeHome).lock);
	}
	const activePaths = homePaths(activeHome);
	recordUnrecorded(activeHome);

	const banners: string[] = [];
	const warning = homeOutsideProfileWarning(activeHome);
	if (warning) banners.push(warning);

	const store = new FileCredentialStore(activePaths.auth, activePaths.authLock, (m) => {
		banners.push(m);
	});
	const models = createAppModels(store);
	const custom = customProviders(models, activeHome);
	const loaded = custom.reload();
	if (!loaded.ok) banners.push(`${loaded.error}\ncustom providers are not loaded; fix the file and use /reload`);
	else if (loaded.warnings) banners.push(...loaded.warnings);

	const bus = createStatusBus();
	const rt: Runtime = await openRuntime({
		home: activeHome,
		models,
		customProviders: custom,
		cwd: serverCwd,
		env: process.env,
		onStatus: (s) => bus.set(s),
		onRestore: (text) => bus.restore(text),
		onReport: (m) => bus.set({ kind: "error", message: m }),
	});

	const compactorState = rt.compactor.state();
	if (compactorState.label === "not configured") banners.push("compactor: not configured");
	else if (compactorState.label === "disabled") banners.push(`compactor disabled: ${compactorState.reason ?? "no reason recorded"}`);

	// Lazily load Conclave member descriptions on first snapshot instead of blocking startWeb().
	let defaultDescriptions: Record<string, string> | undefined;
	const getDefaultDescriptions = (): Record<string, string> => {
		if (defaultDescriptions === undefined) {
			const map: Record<string, string> = {};
			try {
				const defs = loadDefinitions();
				for (const [seat, def] of defs.agents.entries()) map[seat] = def.description;
			} catch {
				// ignore if agent definitions are unavailable
			}
			defaultDescriptions = map;
		}
		return defaultDescriptions;
	};

	const keyMissing = missingKeyCheck(rt.paths.auth);
	let restoredInputState: { seq: number; text: string } | undefined;
	let restoredInputSeq = 0;
	let appearance: AppearanceConfig = loadAppearance(activeHome);
	const syncTuiWallpaper = (): void => {
		if (process.stdout.isTTY && process.env.NODE_TEST_CONTEXT === undefined && process.env.PIROBOROS_TEST !== "1") {
			setActiveTuiWallpaper(resolveTuiWallpaper(activeHome, appearance));
		}
	};

	// Monotonic snapshot revision counter (owned by BroadcastCoordinator builds).
	let snapshotRev = 0;
	let historyLimit = 60;
	const MAX_WEB_HISTORY = 600;
	const loadDurableSlice = async () => {
		const [entries, liveDoc, pendingDoc, viewDoc, pane, compactorNote] = await Promise.all([
			recentEntries(rt.root, historyLimit),
			rt.harness.snapshot(LiveDoc, ROOT, ctx),
			rt.harness.snapshot(PendingDoc, ctx),
			rt.harness.snapshot(ViewDoc, ctx),
			readPane(rt).catch(() => undefined as PaneModel | undefined),
			rt.compactor.note().catch(() => undefined as string | undefined),
		]);
		return { entries, liveDoc, pendingDoc, viewDoc, pane, compactorNote };
	};
	let cachedDurable: Awaited<ReturnType<typeof loadDurableSlice>> | undefined;
	let cachedLinesSnapshot:
		| {
				entries: Awaited<ReturnType<typeof loadDurableSlice>>["entries"];
				pane: PaneModel | undefined;
				pendingDoc: Awaited<ReturnType<typeof loadDurableSlice>>["pendingDoc"];
				mode: ReturnType<Runtime["thinking"]["mode"]>;
				suppressed: boolean;
				lines: Array<{ key: string } & Record<string, unknown>>;
		  }
		| undefined;
	let cachedLastReplyMeta:
		| {
				entries: Awaited<ReturnType<typeof loadDurableSlice>>["entries"];
				lastReply: ReturnType<typeof lastResponseOf>;
				contextWindow: number | undefined;
				lastReplyObj: Record<string, unknown> | undefined;
		  }
		| undefined;
	const sessionUsageTracker = createSessionUsageTracker();
	let cachedSettingsForWeb: ReturnType<Runtime["settings"]> | undefined;
	let cachedWebCfg: ReturnType<typeof withDefaults>["web"] | undefined;
	let cachedSessionState:
		| {
				main: string | undefined;
				thinking: string;
				viewBytes: number;
				compactor: string;
				memoryText: string;
				webText: string;
				webKeyMissing: boolean;
				cmEnabled: boolean;
				cmCount: number;
				layerBrief: unknown;
				outcome: unknown;
				obj: Record<string, unknown>;
		  }
		| undefined;
	let cachedIdleDescriptions: Record<string, string> | undefined;
	let cachedIdleMembers: Array<{ name: string; state: string; meta?: string; description?: string }> | undefined;
	let cachedStatusPartsState:
		| {
				main: string | undefined;
				last: ReturnType<typeof lastResponseOf>;
				compactor: string;
				thinking: string;
				memory: ReturnType<Runtime["memoryStatus"]>;
				parts: string[];
		  }
		| undefined;
	let cachedLayerBrief: Awaited<ReturnType<Runtime["layers"]["brief"]>> | undefined;
	let layerBriefDirty = true;
	let layerBriefRefreshing = false;
	const scheduleLayerBriefRefresh = (): void => {
		if (!layerBriefDirty || layerBriefRefreshing || shuttingDown) return;
		layerBriefRefreshing = true;
		layerBriefDirty = false;
		void rt.layers.brief(canonicalServerCwd, { targetAlreadyCanonical: true }).then(
			(brief) => {
				layerBriefRefreshing = false;
				if (shuttingDown) return;
				const prev = cachedLayerBrief;
				cachedLayerBrief = brief;
				if (JSON.stringify(prev) !== JSON.stringify(brief)) coordinator.markDirty("meta", true);
			},
			() => {
				layerBriefRefreshing = false;
			},
		);
	};
	let cachedHeaderState: { running: boolean; status: TurnStatus; value: ReturnType<typeof headerWords> } | undefined;
	let cachedStandingState:
		| { growing: string | undefined; compactorNote: string | undefined; bannersLen: number; items: readonly string[] }
		| undefined;

	// Memoized compact segment cache (keyed by message text) — SLRU resists streaming partial-fence pollution.
	const compactSegCache = new SegmentedLruCache<string, CompactSegment[] | null>(256, {
		name: "web.compactSegCache",
		file: "src/web-server.ts",
	});
	const thinkingLinesCache = new SegmentedLruCache<string, string[]>(256, {
		name: "web.thinkingLinesCache",
		file: "src/web-server.ts",
	});

	// Cached background image buffer (avoid disk read on every GET /api/background)
	let bgCache: { ext: string; updatedAt: number; mime: string; bytes: Buffer; etag: string } | null = null;
	const invalidateBgCache = (): void => {
		bgCache = null;
	};

	// Cached model/login options, suggest & skills responses
	let suggestRev = 1;
	let cachedModels: { at: number; items: ModelOption[] } | undefined;
	let cachedLogins: { at: number; items: LoginOption[] } | undefined;
	interface CachedEncodedPayload {
		raw: Buffer;
		etag: string;
		br?: Buffer;
		zstd?: Buffer;
		gzip?: Buffer;
		tags?: Partial<Record<ContentEncoding, string>>;
		hdrs304?: Partial<Record<ContentEncoding, Record<string, string>>>;
	}
	const suggestCache = new LruCache<string, CachedEncodedPayload>(64, {
		name: "web.suggestCache",
		file: "src/web-server.ts",
	});
	const suggestSearchCache = new LruCache<string, CachedEncodedPayload>(64);
	let skillsCache: (CachedEncodedPayload & { rev: number }) | undefined;
	let lastLayersCache: { epoch: number; at: number; rawStr: string; entry: CachedEncodedPayload } | undefined;
	let layersWatchEpoch = 1;
	let watchActive = false;
	let watchInitialized = false;
	let layersWatcher: FSWatcher | undefined;
	const markLayersWatchDirty = (): void => {
		layersWatchEpoch += 1;
		layerBriefDirty = true;
	};
	const shouldIgnoreWatchEvent = (filename: string | Buffer | null | undefined): boolean => {
		if (typeof filename !== "string" || filename === "") return false;
		const parts = filename.split(/[\\/]/u);
		for (const part of parts) {
			if (part !== "" && SKIP_DIRS.has(part)) return true;
		}
		return false;
	};
	const ensureLayersWatcher = (): void => {
		if (watchInitialized || shuttingDown) return;
		watchInitialized = true;
		try {
			layersWatcher = watch(canonicalServerCwd, { recursive: true }, (_eventType, filename) => {
				if (shouldIgnoreWatchEvent(filename)) return;
				markLayersWatchDirty();
			});
			layersWatcher.on("error", () => {
				watchActive = false;
			});
			layersWatcher.unref();
			watchActive = true;
		} catch {
			watchActive = false;
		}
	};
	const invalidateSuggestCaches = (): void => {
		suggestRev += 1;
		cachedModels = undefined;
		cachedLogins = undefined;
		suggestCache.clear();
		suggestSearchCache.clear();
		skillsCache = undefined;
	};

	const sendCachedEncoded = (req: IncomingMessage, res: ServerResponse, entry: CachedEncodedPayload): void => {
		const preferred = negotiateEncoding(req.headers["accept-encoding"]);
		const ifNoneMatch = req.headers["if-none-match"];
		const getTag = (enc: ContentEncoding): string =>
			(entry.tags ??= {})[enc] ?? ((entry.tags!)[enc] = encodedEtag(entry.etag, enc));
		const try304 = (enc: ContentEncoding, repTag: string): boolean => {
			if (!etagMatches(ifNoneMatch, repTag)) return false;
			const hdrs = (entry.hdrs304 ??= {})[enc]
				?? ((entry.hdrs304!)[enc] = { ETag: repTag, "Cache-Control": "no-cache", Vary: "Accept-Encoding", ...JSON_SECURITY_HEADERS });
			res.writeHead(304, hdrs);
			res.end();
			return true;
		};
		if (ifNoneMatch !== undefined) {
			const predictedEnc: ContentEncoding = entry.raw.length < 180 ? "identity" : preferred;
			if (try304(predictedEnc, getTag(predictedEnc))) return;
		}
		let payload = entry.raw;
		let encoding: ContentEncoding = "identity";
		if (preferred !== "identity" && entry.raw.length >= 180) {
			let compressed = entry[preferred];
			if (compressed === undefined) {
				const r = compressDynamic(entry.raw, preferred);
				compressed = r.encoding === preferred ? r.body : entry.raw;
				entry[preferred] = compressed;
			}
			if (compressed !== entry.raw) {
				payload = compressed;
				encoding = preferred;
			}
		}
		const repEtag = getTag(encoding);
		if (try304(encoding, repEtag)) return;
		const headers: Record<string, string> = {
			"Content-Type": "application/json; charset=utf-8",
			"Content-Length": String(payload.length),
			"Cache-Control": "no-cache",
			ETag: repEtag,
			Vary: "Accept-Encoding",
			...JSON_SECURITY_HEADERS,
		};
		if (encoding !== "identity") headers["Content-Encoding"] = encoding;
		res.writeHead(200, headers);
		res.end(payload);
	};

	const modelOptions = (): ModelOption[] => {
		const now = Date.now();
		if (cachedModels !== undefined && now - cachedModels.at < MODEL_OPTIONS_TTL_MS) {
			return cachedModels.items;
		}
		const items = rt.models.getProviders().flatMap((provider) =>
			modelChoices(rt.models, provider.id, "main").map((choice) => ({
				ref: choice.ref,
				...(choice.check.ok ? {} : { disabled: choice.check.reason ?? "rejected" }),
			})),
		);
		cachedModels = { at: now, items };
		return items;
	};
	const loginOptions = (): LoginOption[] => {
		const now = Date.now();
		if (cachedLogins !== undefined && now - cachedLogins.at < MODEL_OPTIONS_TTL_MS) {
			return cachedLogins.items;
		}
		const items = providerChoices(rt.models).map((provider) => ({ id: provider.id, name: provider.name }));
		cachedLogins = { at: now, items };
		return items;
	};

	const notes: string[] = [];
	let notesSnapshot: readonly string[] = EMPTY_STRING_ARRAY;
	const addNote = (reply: string): void => {
		notes.push(reply);
		while (notes.length > 5) notes.shift();
		notesSnapshot = notes.length === 0 ? EMPTY_STRING_ARRAY : [...notes];
		coordinator.markDirty("meta", true);
	};

	let shuttingDown = false;

	// Mention ambient providers asynchronously if no main model is configured yet so cold boot is never delayed.
	if (rt.settings().main === undefined) {
		const providers = providerChoices(rt.models);
		void Promise.all(providers.map((p) => hasAuth(rt.models, p.id))).then((authFlags) => {
			if (shuttingDown) return;
			const readyProviders = providers.filter((_p, i) => authFlags[i]).map((p) => p.id);
			if (readyProviders.length > 0) {
				addNote(`Ambient credentials detected for: ${readyProviders.join(", ")}. Type /model to pick a main model.`);
			}
		}, () => {});
	}
	scheduleUpdateCheck(activeHome, (hint) => {
		if (!banners.includes(hint.summary)) {
			banners.push(hint.summary);
			coordinator.markDirty("meta", true);
		}
	});

	// Overlay flow driver (same SetupDriver used by src/tui/app.ts, without spawning a local browser).
	const flows = new Set<AbortController>();
	const driver = createSetupDriver(() => {}, () => {
		for (const c of flows) c.abort();
	});
	const flowIo: SetupIO = {
		...driver.io,
		notify: (kind, message) => driver.io.notify(kind, redactSensitive(message)),
	};
	const runFlow: Flow = async (flow) => {
		const controller = new AbortController();
		flows.add(controller);
		coordinator.markDirty("meta", true);
		try {
			return await flow(flowIo, controller.signal);
		} finally {
			flows.delete(controller);
			controller.abort();
			if (flows.size === 0) driver.reset();
			invalidateSuggestCaches();
			coordinator.markDirty("meta", true);
		}
	};
	const ask = (question: string): Promise<boolean> =>
		runFlow(async (io) => {
			const lines = question.split("\n");
			if (lines.length > 1) io.notify("info", lines.slice(0, -1).join("\n"));
			return io.confirm(lines[lines.length - 1]!, false);
		}).catch((error: unknown) => {
			if (error instanceof SetupCancelled) return false;
			throw error;
		});

	const failure = (error: unknown): void => {
		if (!(error instanceof SessionFailed)) addNote(error instanceof Error ? error.message : String(error));
	};

	function compactSegmentsOf(source: string): CompactSegment[] | undefined {
		if (source === "" || (!source.includes("```") && !source.includes("~~~"))) return undefined;
		const hit = compactSegCache.get(source);
		if (hit !== undefined) return hit ?? undefined;
		const raw = renderMessageSegments(source);
		const hasCode = raw.some((s) => s.kind === "code");
		if (!hasCode) {
			compactSegCache.set(source, null);
			return undefined;
		}
		const encoded = encodeCompactSegments(raw);
		compactSegCache.set(source, encoded);
		return encoded;
	}

	async function buildSnapshotRaw(durableDirty: boolean) {
		if (durableDirty || cachedDurable === undefined) {
			cachedDurable = await loadDurableSlice();
		}
		const { entries, liveDoc, pendingDoc, viewDoc, pane, compactorNote } = cachedDurable;

		const settings = rt.settings();
		const label = rt.compactor.state().label;
		const memoryStatus = rt.memoryStatus();
		const status: TurnStatus = bus.get();
		const running = liveDoc?.run !== undefined;
		const viewBytes = viewDoc?.bytes ?? 0;
		const growing = viewBanner(label, viewBytes);

		const mainModel = settings.main === undefined ? undefined : resolveModel(rt.models, settings.main);
		const thinkingLevel = settings.thinking ?? "medium";
		const suppressed = thinkingLevel === "off" || mainModel?.reasoning === false;
		const mode = rt.thinking.mode();
		let lastReply: ReturnType<typeof lastResponseOf>;
		let contextWindow: number | undefined;
		let lastReplyObj: Record<string, unknown> | undefined;
		if (cachedLastReplyMeta !== undefined && cachedLastReplyMeta.entries === entries) {
			lastReply = cachedLastReplyMeta.lastReply;
			contextWindow = cachedLastReplyMeta.contextWindow;
			lastReplyObj = cachedLastReplyMeta.lastReplyObj;
		} else {
			lastReply = lastResponseOf(entries);
			const sessionUsage = sessionUsageTracker.update(entries);
			contextWindow = lastReply === undefined ? undefined : resolveModel(rt.models, `${lastReply.provider}/${lastReply.model}`)?.contextWindow;
			lastReplyObj = lastReply === undefined
				? undefined
				: {
						...lastReply,
						...(contextWindow === undefined ? {} : { contextWindow }),
						...(sessionUsage === undefined ? {} : { session: sessionUsage }),
					};
			cachedLastReplyMeta = { entries, lastReply, contextWindow, lastReplyObj };
		}

		let serializedLines: Array<{ key: string } & Record<string, unknown>>;
		if (
			cachedLinesSnapshot !== undefined &&
			cachedLinesSnapshot.entries === entries &&
			cachedLinesSnapshot.pane === pane &&
			cachedLinesSnapshot.pendingDoc === pendingDoc &&
			cachedLinesSnapshot.mode === mode &&
			cachedLinesSnapshot.suppressed === suppressed
		) {
			serializedLines = cachedLinesSnapshot.lines;
		} else {
			const lines = linesOf(entries);
			const newestReport = new Map<string, number>();
			lines.forEach((line, i) => {
				if (line.role === "report") newestReport.set(line.member ?? "member", i);
			});
			const paneSeats = pane === undefined ? [] : seatsOf(pane.rows);
			const pendingItemsMeta = (pendingDoc?.items ?? []).map((item) => ({ source: item.source, member: item.member }));

			serializedLines = lines.map((line: Line, i: number) => {
				let badge: { state?: string; duration?: string } | undefined;
				if (line.role === "report" && newestReport.get(line.member ?? "member") === i) {
					const k = pane?.rows.findIndex((row) => row.name === line.member) ?? -1;
					const row = k < 0 ? undefined : pane!.rows[k];
					if (row?.end !== undefined) {
						const waiting = pendingItemsMeta.some((item) => item.source === "conclave" && item.member === line.member);
						const ended = paneSeats[k] === "vesperia" && (row.state === "done" || row.state === "partial" || row.state === "blocked" || row.state === "failed");
						badge = {
							...(ended ? { state: row.state } : {}),
							...(waiting || row.start === undefined ? {} : { duration: formatDuration(row.end - row.start) }),
						};
					}
				}

				let tLines: string[] = [];
				if (line.thinking !== undefined && !suppressed) {
					const tKey = `${line.key}\0${mode}\0${line.thinking.length}`;
					const cachedT = thinkingLinesCache.get(tKey);
					if (cachedT !== undefined) {
						tLines = cachedT;
					} else {
						tLines = thinkingLines(
							{ blocks: line.thinking, steps: rt.thinking.memo.steps(ROOT, line.key, line.thinking, false), streaming: false, mode, suppressed },
							120,
						).map((fl) => fl.text);
						thinkingLinesCache.set(tKey, tLines);
					}
				}

				const segmentSource = line.role === "assistant" ? (line.body ?? "") : (line.role === "user" || line.role === "report" ? line.text : "");
				const cs = compactSegmentsOf(segmentSource);

				// Strip unrendered raw `thinking` blocks and omit duplicated text/body when compact segments carry the content.
				const out: { key: string } & Record<string, unknown> = {
					key: line.key,
					role: line.role,
				};
				if (line.timestamp !== undefined) out.ts = line.timestamp;
				if (line.member !== undefined) out.member = line.member;
				if (line.failed !== undefined) out.failed = line.failed;
				if (line.bounded !== undefined) out.bounded = line.bounded;
				if (line.toolName !== undefined) out.toolName = line.toolName;
				if (line.detail !== undefined) out.detail = line.detail;
				if (line.calls !== undefined && line.calls.length > 0) out.calls = line.calls;
				if (badge !== undefined && (badge.state !== undefined || badge.duration !== undefined)) out.badge = badge;
				if (tLines.length > 0) out.tl = tLines;
				if (cs !== undefined) {
					out.cs = cs;
				} else if (line.role === "assistant") {
					if (line.body) out.body = line.body;
				} else {
					out.text = line.text;
				}
				return out;
			});
			cachedLinesSnapshot = { entries, pane, pendingDoc, mode, suppressed, lines: serializedLines };
		}
		const pendingItems = (pendingDoc?.items ?? []).map((item) => ({ text: item.text, source: item.source, member: item.member }));

		let liveView: { writing?: string; cs?: CompactSegment[]; tl?: string[] } | undefined;
		if (liveDoc?.generation !== undefined) {
			const rawWriting = textOf((liveDoc.generation.message as { content?: unknown } | undefined)?.content);
			const writing = rawWriting.replace(/\s+/gu, " ").trim();
			const cs = compactSegmentsOf(rawWriting);
			const blocks = thinkingBlocksOf(liveDoc.generation.message);
			const tLines = suppressed
				? []
				: thinkingLines({ blocks, steps: rt.thinking.memo.steps(ROOT, `live:${liveDoc.generation.attempt}`, blocks, true), streaming: true, mode, suppressed }, 120).map((fl) => fl.text);
			liveView = {
				...(cs !== undefined ? { cs } : writing !== "" ? { writing } : {}),
				...(tLines.length > 0 ? { tl: tLines } : {}),
			};
		}

		if (cachedSettingsForWeb !== settings || cachedWebCfg === undefined) {
			cachedSettingsForWeb = settings;
			cachedWebCfg = withDefaults(settings).web;
		}
		const web = cachedWebCfg;
		const webKeyMissing = web.provider !== undefined && keyMissing(web.provider);
		const visible = pane !== undefined && paneVisible(pane);
		const panelData: PanelData = {
			main: settings.main,
			thinking: thinkingLevel,
			viewBytes,
			compactor: label,
			memory: memoryStatus,
			web: { enabled: web.enabled, provider: web.provider, keyMissing: webKeyMissing },
			outcome: pane !== undefined && !visible ? pane.outcome : undefined,
		};

		const defaults = getDefaultDescriptions();
		const describe = pane?.descriptions === undefined ? defaults : { ...defaults, ...pane.descriptions };
		let members: Array<{ name: string; state: string; meta?: string; description?: string }>;
		if (!visible && cachedIdleMembers !== undefined && cachedIdleDescriptions === pane?.descriptions) {
			members = cachedIdleMembers;
		} else {
			const seats = visible ? seatsOf(pane!.rows) : [...CONCLAVE_MEMBERS];
			const memberRows = visible
				? pane!.rows
				: CONCLAVE_MEMBERS.map((seat) => ({ name: seat[0]!.toUpperCase() + seat.slice(1), state: "waiting" as const }));
			members = memberRows.map((row, k) => {
				const state = visible ? row.state : "idle";
				const isRunning = state === "running";
				const turn =
					isRunning && pane?.active?.name === row.name && pane.active.turns !== undefined && pane.active.maxTurns !== undefined
						? `turn ${Math.min(pane.active.turns + 1, pane.active.maxTurns)} of ${pane.active.maxTurns}`
						: undefined;
				const parts = [
					...(turn === undefined ? [] : [turn]),
					...(isRunning && "start" in row && row.start !== undefined ? [`since ${clock(row.start)}`] : []),
					...(!isRunning && "start" in row && "end" in row && row.start !== undefined && row.end !== undefined ? [formatDuration(row.end - row.start)] : []),
					...(visible && "detail" in row && row.detail !== undefined ? [row.detail] : []),
				];
				const meta = parts.join(" · ");
				const description = describe[seats[k] ?? ""] ?? "";
				return {
					name: row.name,
					state,
					...(meta ? { meta } : {}),
					...(description ? { description } : {}),
				};
			});
			if (!visible) {
				cachedIdleDescriptions = pane?.descriptions;
				cachedIdleMembers = members;
			}
		}

		const activity = (pane?.rows ?? [])
			.flatMap((row, k) => [
				...(row.start === undefined ? [] : [{ ms: row.start, end: false, k, row }]),
				...(row.end === undefined ? [] : [{ ms: row.end, end: true, k, row }]),
			])
			.sort((a, b) => b.ms - a.ms || (a.end === b.end ? a.k - b.k : a.end ? -1 : 1))
			.slice(0, 8)
			.map(({ ms, end, row }) => {
				const st = end ? row.state : "running";
				const detail = !end ? "started" : st === "done" ? row.verdict : row.detail ?? row.verdict;
				return { time: clock(ms), name: row.name, state: st, detail };
			});

		const paneThinkingLines =
			pane?.thinking === undefined || pane.active === undefined
				? []
				: thinkingLines(
						{
							blocks: pane.thinking.blocks,
							steps: rt.thinking.memo.steps(pane.active.conv, pane.thinking.id, pane.thinking.blocks, pane.thinking.live),
							streaming: pane.thinking.live,
							mode,
						},
						80,
						{ truncate: true, maxRows: 8 },
					).map((fl) => fl.text);

		let standing: readonly string[];
		if (
			cachedStandingState !== undefined &&
			cachedStandingState.growing === growing &&
			cachedStandingState.compactorNote === compactorNote &&
			cachedStandingState.bannersLen === banners.length
		) {
			standing = cachedStandingState.items;
		} else {
			standing =
				growing === undefined && compactorNote === undefined && banners.length === 0
					? EMPTY_STRING_ARRAY
					: [...(growing === undefined ? [] : [growing]), ...(compactorNote === undefined ? [] : [compactorNote]), ...banners];
			cachedStandingState = { growing, compactorNote, bannersLen: banners.length, items: standing };
		}
		let alerts: Array<{ text: string; color?: string }> | undefined;
		if (status.kind !== "idle") {
			alerts = [];
			if (status.kind === "login_required") alerts.push({ text: `login required for ${status.provider}: use /login`, color: THEME.error });
			else if (status.kind === "unconfigured") alerts.push({ text: "no main model is set: use /model or /login", color: THEME.error });
			else if (status.kind === "stopped" && !running) {
				alerts.push({ text: status.message, color: THEME.error });
				alerts.push({ text: "Send a new message to continue.", color: THEME.muted });
			} else if (status.kind === "compactor_degraded") alerts.push({ text: status.message, color: THEME.warn });
			else if (status.kind === "notice") alerts.push({ text: status.message, color: THEME.warn });
			else if (status.kind === "error") alerts.push({ text: `error: ${status.message}`, color: THEME.error });
		}

		const statusInput: StatusInput = {
			main: settings.main,
			last: lastReply,
			compactor: label,
			thinking: thinkingLevel,
			busy: running,
			memory: memoryStatus,
			...(status.kind === "turn_failed" ? { failed: status.message } : {}),
		};

		const runningRow = pane?.live === true ? pane.rows.find((row) => row.state === "running") : undefined;
		const liveLabel = running
			? "piroboros is working"
			: runningRow === undefined
				? "Waiting for the Conclave"
				: `Waiting for ${runningRow.name}${pane!.active?.turns === undefined || pane!.active.maxTurns === undefined ? "" : ` (turn ${Math.min(pane!.active.turns + 1, pane!.active.maxTurns)} of ${pane!.active.maxTurns})`}`;

		const dState = driver.state();
		const overlay = dState.request === undefined
			? (flows.size > 0 ? { log: dState.log, waiting: true as const } : undefined)
			: {
					log: dState.log,
					request:
						dState.request.kind === "choose"
							? { kind: "choose", reqId: dState.request.reqId, title: dState.request.title, options: visibleOptions(dState.request) }
							: dState.request.kind === "confirm"
								? { kind: "confirm", reqId: dState.request.reqId, message: dState.request.message, value: dState.request.value }
								: { kind: dState.request.kind, reqId: dState.request.reqId, message: dState.request.message, value: dState.request.kind === "secret" ? "" : dState.request.value, ...(dState.request.placeholder === undefined ? {} : { placeholder: dState.request.placeholder }) },
				};

		const restoredInput = restoredInputState;

		scheduleLayerBriefRefresh();
		const layerBrief = cachedLayerBrief;
		const cmSummary = rt.codemode.summary();
		const memTxt = memoryText(panelData.memory);
		const webTxt = webText(panelData.web);
		let sessionObj: Record<string, unknown>;
		if (
			cachedSessionState !== undefined &&
			cachedSessionState.main === panelData.main &&
			cachedSessionState.thinking === panelData.thinking &&
			cachedSessionState.viewBytes === panelData.viewBytes &&
			cachedSessionState.compactor === panelData.compactor &&
			cachedSessionState.memoryText === memTxt &&
			cachedSessionState.webText === webTxt &&
			cachedSessionState.webKeyMissing === webKeyMissing &&
			cachedSessionState.cmEnabled === cmSummary.enabled &&
			cachedSessionState.cmCount === cmSummary.toolCount &&
			Object.is(cachedSessionState.layerBrief, layerBrief) &&
			Object.is(cachedSessionState.outcome, panelData.outcome)
		) {
			sessionObj = cachedSessionState.obj;
		} else {
			sessionObj = {
				main: panelData.main,
				thinking: panelData.thinking,
				viewBytes: panelData.viewBytes,
				viewMax: VIEW_MAX,
				compactor: panelData.compactor,
				memoryText: memTxt,
				webText: webTxt,
				...(webKeyMissing ? { webKeyMissing } : {}),
				codemode: cmSummary,
				...(layerBrief === undefined ? {} : { layers: layerBrief }),
				...(panelData.outcome === undefined ? {} : { outcome: panelData.outcome }),
			};
			cachedSessionState = {
				main: panelData.main,
				thinking: panelData.thinking,
				viewBytes: panelData.viewBytes,
				compactor: panelData.compactor,
				memoryText: memTxt,
				webText: webTxt,
				webKeyMissing,
				cmEnabled: cmSummary.enabled,
				cmCount: cmSummary.toolCount,
				layerBrief,
				outcome: panelData.outcome,
				obj: sessionObj,
			};
		}

		let webStatusParts: string[];
		if (
			cachedStatusPartsState !== undefined &&
			cachedStatusPartsState.main === settings.main &&
			cachedStatusPartsState.last === lastReply &&
			cachedStatusPartsState.compactor === label &&
			cachedStatusPartsState.thinking === thinkingLevel &&
			cachedStatusPartsState.memory.memories === memoryStatus.memories &&
			cachedStatusPartsState.memory.vaultConfigured === memoryStatus.vaultConfigured &&
			cachedStatusPartsState.memory.pendingSync === memoryStatus.pendingSync &&
			cachedStatusPartsState.memory.quarantined === memoryStatus.quarantined &&
			cachedStatusPartsState.memory.proposed === memoryStatus.proposed
		) {
			webStatusParts = cachedStatusPartsState.parts;
		} else {
			webStatusParts = statusParts({ ...statusInput, busy: false, failed: undefined }, { cache: false });
			cachedStatusPartsState = {
				main: settings.main,
				last: lastReply,
				compactor: label,
				thinking: thinkingLevel,
				memory: memoryStatus,
				parts: webStatusParts,
			};
		}

		let headerObj: ReturnType<typeof headerWords>;
		if (cachedHeaderState !== undefined && cachedHeaderState.running === running && Object.is(cachedHeaderState.status, status)) {
			headerObj = cachedHeaderState.value;
		} else {
			headerObj = headerWords(running, status);
			cachedHeaderState = { running, status, value: headerObj };
		}

		return {
			version: VERSION,
			cwd: serverCwd,
			...(ephemeralHome ? { ephemeral: true } : {}),
			suggestRev,
			running,
			header: headerObj,
			membersCount: CONCLAVE_MEMBERS.length,
			...(pane?.live === true ? { conclaveCount: { done: pane.rows.filter((r) => r.state === "done").length, total: pane.rows.length } } : {}),
			settings,
			...(entries.length >= historyLimit && historyLimit < MAX_WEB_HISTORY ? { truncatedHistory: true, historyLimit } : {}),
			lines: serializedLines,
			...(liveView === undefined ? {} : { live: liveView }),
			...(running || pane?.live === true ? { liveLabel } : {}),
			...(pendingItems.length > 0 ? { pending: pendingItems } : {}),
			members,
			...(activity.length > 0 ? { activity } : {}),
			session: sessionObj,
			...(pane === undefined
				? {}
				: {
						pane: {
							live: pane.live,
							visible,
							mode: pane.mode,
							rows: pane.rows,
							active: pane.active,
							child: pane.child,
							...(paneThinkingLines.length > 0 ? { thinkingLines: paneThinkingLines } : {}),
							hint: pane.live
								? "/conclave cancel stops it"
								: pane.rows.some((r) => r.state === "awaiting approve")
									? "/conclave approve runs Vesperia"
									: pane.mode === "execute"
										? "/conclave approve runs Vesperia again"
										: "/conclave <task> starts a new review",
						},
					}),
			...(lastReplyObj === undefined ? {} : { lastReply: lastReplyObj }),
			...(standing.length > 0 ? { standing } : {}),
			...(notesSnapshot.length > 0 ? { notes: notesSnapshot } : {}),
			...(alerts !== undefined && alerts.length > 0 ? { alerts } : {}),
			statusParts: webStatusParts,
			...(overlay === undefined ? {} : { overlay }),
			appearance,
			...(restoredInput === undefined ? {} : { restoredInput: restoredInput.text, restoredInputSeq: restoredInput.seq }),
		};
	}

	type SseStreamClient = {
		cleanup: () => void;
		timer?: NodeJS.Timeout;
		encoding: ContentEncoding;
		writeFrame: (frame: string) => boolean;
	};
	const sseClients = new Map<ServerResponse, SseStreamClient>();
	let lastIndexed: IndexedSnapshot | undefined;
	const coordinator = new BroadcastCoordinator<IndexedSnapshot, ServerResponse>({
		minIntervalMs: MIN_BROADCAST_INTERVAL_MS,
		epoch: bootEpoch,
		onError: (err, consecutive, halted) => {
			if (halted) console.warn(`piroboros web broadcast halted after ${consecutive} errors: ${redactSensitive(err instanceof Error ? err.message : String(err))}`);
		},
		build: async (durableDirty) => {
			if (options.onBuildSnapshot) await options.onBuildSnapshot(durableDirty);
			const raw = await buildSnapshotRaw(durableDirty);
			const candidate = indexSnapshot(snapshotRev + 1, raw, lastIndexed);
			if (
				lastIndexed !== undefined &&
				((candidate.jsonBuf === lastIndexed.jsonBuf || (candidate.etag === lastIndexed.etag && candidate.jsonBuf.equals(lastIndexed.jsonBuf))) || computeSnapshotPatch(lastIndexed, candidate) === null)
			) {
				return lastIndexed;
			}
			snapshotRev = candidate.rev;
			lastIndexed = candidate;
			return candidate;
		},
		diff: (prev, next) => computeSnapshotPatch(prev, next),
		send: (res, frame) => {
			const entry = sseClients.get(res);
			if (entry !== undefined) {
				return entry.writeFrame(frame);
			}
			if (res.writableEnded || res.destroyed || res.writableLength > sseMaxBufferedBytes) {
				if (!res.destroyed) res.destroy();
				return false;
			}
			if (!res.headersSent) {
				res.writeHead(200, {
					"Content-Type": "text/event-stream; charset=utf-8",
					"Cache-Control": "no-cache, no-transform",
					Connection: "keep-alive",
					"X-Accel-Buffering": "no",
					...securityHeaders(JSON_CSP),
				});
			}
			res.write(frame);
			return true;
		},
	});

	const stopCommits = rt.harness.subscribeCommits(() => {
		coordinator.markDirty("durable", false);
	});
	const stopBus = bus.subscribe(() => {
		const restored = bus.takeRestore();
		if (restored !== undefined) {
			restoredInputSeq += 1;
			restoredInputState = { seq: restoredInputSeq, text: restored };
		}
		coordinator.markDirty("meta", true);
	});
	const stopThinking = rt.thinking.subscribe(() => coordinator.markDirty("meta", true));
	const stopDriver = driver.subscribe(() => coordinator.markDirty("meta", true));
	const stopLayers = rt.layers.subscribe(() => {
		markLayersWatchDirty();
		coordinator.markDirty("meta", true);
	});
	void rt.fatal.then(() => {
		for (const entry of [...sseClients.values()]) entry.cleanup();
		coordinator.close((res) => {
			if (!res.writableEnded && !res.destroyed) res.end();
		});
	});

	interface HtmlVariant {
		encoding: ContentEncoding;
		etag: string;
		hdrs304: Record<string, string>;
		getMeta: () => { body: Buffer; hdrs200: Record<string, string> };
	}
	interface HtmlVariants {
		br: HtmlVariant;
		gzip: HtmlVariant;
		zstd?: HtmlVariant;
		identity: HtmlVariant;
	}
	let htmlVariants: HtmlVariants | undefined;
	let htmlVariantsPromise: Promise<HtmlVariants> | undefined;
	const ensureHtmlVariants = (): Promise<HtmlVariants> => {
		if (htmlVariants !== undefined) return Promise.resolve(htmlVariants);
		if (htmlVariantsPromise === undefined) {
			htmlVariantsPromise = getStaticHtmlAssetAsync().then((htmlAsset) => {
				function makeHtmlVariant<K extends ContentEncoding>(getBody: () => Buffer, encoding: K): HtmlVariant {
					const etag = encodedEtag(htmlAsset.etag, encoding);
					const hdrs304: Record<string, string> = { ETag: etag, "Cache-Control": "no-cache", Vary: "Accept-Encoding", ...HTML_SECURITY_HEADERS };
					let cachedBody: Buffer | undefined;
					let cachedHdrs200: Record<string, string> | undefined;
					const getMeta = () => {
						const body = getBody();
						if (body !== cachedBody || cachedHdrs200 === undefined) {
							cachedBody = body;
							cachedHdrs200 = {
								"Content-Type": "text/html; charset=utf-8",
								"Content-Length": String(body.length),
								"Cache-Control": "no-cache",
								ETag: etag,
								Vary: "Accept-Encoding",
								...HTML_SECURITY_HEADERS,
								...(encoding !== "identity" ? { "Content-Encoding": encoding } : {}),
							};
						}
						return { body, hdrs200: cachedHdrs200 };
					};
					return { encoding, etag, hdrs304, getMeta };
				}
				const built: HtmlVariants = {
					br: makeHtmlVariant(() => htmlAsset.br, "br"),
					gzip: makeHtmlVariant(() => htmlAsset.gzip, "gzip"),
					zstd: htmlAsset.zstd !== undefined ? makeHtmlVariant(() => htmlAsset.zstd!, "zstd") : undefined,
					identity: makeHtmlVariant(() => htmlAsset.raw, "identity"),
				};
				htmlVariants = built;
				return built;
			});
		}
		return htmlVariantsPromise;
	};

	const sendHtmlResponse = (req: IncomingMessage, res: ServerResponse, variants: HtmlVariants, shouldMintCookies: boolean): void => {
		const negotiated = negotiateEncoding(req.headers["accept-encoding"]);
		const variant =
			negotiated === "br"
				? variants.br
				: negotiated === "gzip"
					? variants.gzip
					: negotiated === "zstd" && variants.zstd !== undefined
						? variants.zstd
						: variants.identity;
		if (!shouldMintCookies) {
			if (etagMatches(req.headers["if-none-match"], variant.etag)) {
				res.writeHead(304, variant.hdrs304);
				res.end();
				return;
			}
			const { body, hdrs200 } = variant.getMeta();
			res.writeHead(200, hdrs200);
			res.end(body);
			return;
		}
		const { body } = variant.getMeta();
		const secureAttr = bind.remote || req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
		const headers: Record<string, string | string[]> = {
			"Content-Type": "text/html; charset=utf-8",
			"Content-Length": String(body.length),
			"Cache-Control": "no-store",
			ETag: variant.etag,
			Vary: "Accept-Encoding",
			...HTML_SECURITY_HEADERS,
			"Set-Cookie": [
				`piroboros_session=${sessionToken}; HttpOnly; SameSite=Strict; Path=/${secureAttr}`,
				`piroboros_csrf=${csrfToken}; SameSite=Strict; Path=/${secureAttr}`,
			],
		};
		if (variant.encoding !== "identity") headers["Content-Encoding"] = variant.encoding;
		res.writeHead(200, headers);
		res.end(body);
	};

	const sendServerError = (req: IncomingMessage, res: ServerResponse, error: unknown): void => {
		if (!res.headersSent) {
			if (error instanceof HttpBodyError) {
				sendCompressedJson(req, res, error.status, { error: error.message });
			} else {
				sendCompressedJson(req, res, 500, { error: redactSensitive(error instanceof Error ? error.message : String(error)).slice(0, 240) });
			}
		} else if (!res.writableEnded && !res.destroyed) {
			res.end();
		}
	};

	const handlePostAction = (req: IncomingMessage, res: ServerResponse): void => {
		readBodyCb(
			req,
			262_144,
			(rawBody) => {
				try {
					let body: { action?: string };
					try {
						body = JSON.parse(rawBody) as { action?: string };
					} catch {
						throw new HttpBodyError(400, "invalid JSON request body");
					}
					if (body.action === "abort") {
						coordinator.markDirty("durable", true);
						rt.agentTree.abortInteractiveRoot("user aborted");
						void rt.root.abort(ctx).catch(failure);
						coordinator.markDirty("meta", true);
					} else if (body.action === "cycle-thinking-steps") {
						addNote(`thinking steps: ${rt.thinking.cycle()}`);
					} else if (body.action === "cycle-thinking-level") {
						const current = rt.settings().thinking ?? "medium";
						const idx = THINKING_LEVELS.indexOf(current as (typeof THINKING_LEVELS)[number]);
						const next = THINKING_LEVELS[(idx + 1) % THINKING_LEVELS.length]!;
						const result = rt.updateSettings({ set: { thinking: next } });
						addNote(result.ok ? `thinking: ${next}; it applies at the next turn` : `thinking not changed: ${result.error}`);
					} else if (body.action === "load-older-history") {
						historyLimit = Math.min(MAX_WEB_HISTORY, historyLimit + 60);
						coordinator.markDirty("durable", true);
					} else {
						coordinator.markDirty("meta", true);
					}
					sendOkJson(res);
				} catch (error) {
					sendServerError(req, res, error);
				}
			},
			(error) => sendServerError(req, res, error),
		);
	};

	const handlePostInput = (req: IncomingMessage, res: ServerResponse): void => {
		readBodyCb(
			req,
			262_144,
			(rawBody) => {
				try {
					let raw: { text?: unknown };
					try {
						raw = JSON.parse(rawBody) as { text?: unknown };
					} catch {
						throw new HttpBodyError(400, "invalid JSON request body");
					}
					const text = typeof raw.text === "string" ? raw.text.trim() : "";
					if (text === "") {
						sendOkJson(res);
						return;
					}
					const reply = runCommand(rt, text, ask, text === "/theme" ? undefined : runFlow);
					let restore: string | undefined;
					let openAppearance = false;
					if (reply === undefined) {
						notes.length = 0;
						notesSnapshot = EMPTY_STRING_ARRAY;
						coordinator.markDirty("durable", true);
						void rt.send(text).catch(failure);
					} else {
						const invalidatesCatalog =
							text === "/reload" ||
							text === "/setup" ||
							text.startsWith("/login") ||
							text.startsWith("/model") ||
							text.startsWith("/thinking") ||
							text.startsWith("/settings");
						if (invalidatesCatalog) {
							invalidateSuggestCaches();
							coordinator.markDirty("durable", true);
						}
						const updatesAppearance = text === "/bg" || text.startsWith("/theme ") || text.startsWith("/bg ");
						if (text === "/theme") {
							openAppearance = true;
						} else if (updatesAppearance) {
							appearance = loadAppearance(activeHome);
							coordinator.markDirty("meta", true);
						}
						if (typeof reply === "string") {
							addNote(reply);
							const skillsState = rt.skills.state();
							const declined = skillsState.declined.length === 0 ? EMPTY_STRING_ARRAY : skillsState.declined.map((s) => s.name);
							if (unknownCommand(text, skillsState.skills, declined) !== undefined) {
								restore = text;
							}
						} else if (invalidatesCatalog || updatesAppearance) {
							void reply.then(addNote, failure).finally(() => {
								if (invalidatesCatalog) {
									invalidateSuggestCaches();
									coordinator.markDirty("durable", true);
								} else if (updatesAppearance) {
									appearance = loadAppearance(activeHome);
									coordinator.markDirty("meta", true);
								}
							});
						} else {
							void reply.then(addNote, failure);
						}
					}
					if (restore === undefined && !openAppearance) {
						sendOkJson(res);
					} else {
						sendCompressedJson(req, res, 200, {
							ok: true,
							...(restore === undefined ? {} : { restore }),
							...(openAppearance ? { openAppearance: true } : {}),
						});
					}
				} catch (error) {
					sendServerError(req, res, error);
				}
			},
			(error) => sendServerError(req, res, error),
		);
	};

	const handleAsync = async (
		req: IncomingMessage,
		res: ServerResponse,
		pathname: string,
		getSearchParams: () => URLSearchParams,
	): Promise<void> => {
		try {
			if (req.method === "GET" && pathname === "/api/state") {
				const indexed = await coordinator.getSnapshot();
				sendIndexedBuffer(req, res, indexed, "no-cache", bootEpoch, indexedHdrCache);
				return;
			}
			if (req.method === "GET" && pathname === "/api/events") {
				if (sseClients.size >= MAX_SSE_CLIENTS) {
					sendCompressedJson(req, res, 503, { error: "Too many active SSE clients" });
					return;
				}
				res.socket?.setNoDelay(true);
				const searchParams = getSearchParams();
				const sinceParam = searchParams.get("since");
				const sinceEpoch = searchParams.get("epoch") ?? undefined;
				const sinceRev = sinceParam !== null ? Number(sinceParam) : -1;
				const sseEnc = negotiateEncoding(req.headers["accept-encoding"], "zstd");
				const comp =
					sseEnc === "zstd"
						? createZstdCompress({ params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 } })
						: sseEnc === "br"
							? createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4, [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT } })
							: sseEnc === "gzip"
								? createGzip({ level: 1 })
								: undefined;
				const flushMode =
					sseEnc === "zstd"
						? zlibConstants.ZSTD_e_flush
						: sseEnc === "br"
							? zlibConstants.BROTLI_OPERATION_FLUSH
							: zlibConstants.Z_SYNC_FLUSH;
				let piped = false;
				let disconnected = false;
				const entry: SseStreamClient = {
					encoding: sseEnc,
					cleanup: () => {
						if (disconnected) return;
						disconnected = true;
						if (entry.timer !== undefined) {
							clearInterval(entry.timer);
							entry.timer = undefined;
						}
						sseClients.delete(res);
						coordinator.disconnect(res);
						if (comp !== undefined && !comp.destroyed) comp.destroy();
					},
					writeFrame: (frame: string): boolean => {
						if (disconnected || res.writableEnded || res.destroyed || res.writableLength + (comp?.writableLength ?? 0) > sseMaxBufferedBytes) {
							entry.cleanup();
							if (!res.destroyed) res.destroy();
							return false;
						}
						if (!res.headersSent) {
							const hdrs: Record<string, string> = {
								"Content-Type": "text/event-stream; charset=utf-8",
								"Cache-Control": "no-cache, no-transform",
								Connection: "keep-alive",
								"X-Accel-Buffering": "no",
								Vary: "Accept-Encoding",
								...securityHeaders(JSON_CSP),
							};
							if (sseEnc !== "identity") hdrs["Content-Encoding"] = sseEnc;
							res.writeHead(200, hdrs);
						}
						if (comp !== undefined) {
							if (!piped) {
								piped = true;
								comp.pipe(res, { end: false });
							}
							comp.write(frame);
							comp.flush(flushMode);
						} else {
							res.write(frame);
						}
						return true;
					},
				};
				if (comp !== undefined) comp.on("error", entry.cleanup);
				sseClients.set(res, entry);
				req.on("close", entry.cleanup);
				res.on("close", entry.cleanup);
				res.on("error", entry.cleanup);
				try {
					await coordinator.connect(res, sinceRev, sinceEpoch, () => !disconnected && !res.writableEnded && !res.destroyed);
				} catch (err) {
					entry.cleanup();
					throw err;
				}
				if (disconnected || res.writableEnded || res.destroyed) {
					entry.cleanup();
					return;
				}
				const timer = setInterval(() => {
					entry.writeFrame(": keepalive\n\n");
				}, sseKeepaliveMs);
				timer.unref();
				entry.timer = timer;
				return;
			}
			if (req.method === "GET" && pathname === "/api/appearance") {
				sendCompressedJson(req, res, 200, { appearance, themes: THEMES }, { cacheControl: "no-cache", etag: true });
				return;
			}
			if (req.method === "POST" && pathname === "/api/appearance") {
				const raw = await readJsonBody<unknown>(req);
				appearance = saveAppearance(activeHome, normalizeAppearance(raw, appearance, { trustBackgroundMeta: false }));
				syncTuiWallpaper();
				coordinator.markDirty("meta", true);
				sendCompressedJson(req, res, 200, { ok: true, appearance });
				return;
			}
			if (req.method === "GET" && pathname === "/api/background") {
				const ext = appearance.background.ext;
				const updatedAt = appearance.background.updatedAt ?? 1;
				if (!ext) {
					sendPlain(res, 404, "No background configured", "no-store");
					return;
				}
				if (bgCache === null || bgCache.ext !== ext || bgCache.updatedAt !== updatedAt) {
					const img = readBackgroundImage(activeHome, ext);
					if (img === undefined) {
						sendPlain(res, 404, "No background configured", "no-store");
						return;
					}
					bgCache = { ext, updatedAt, mime: img.mime, bytes: img.bytes, etag: makeEtag(img.bytes) };
				}
				const cacheControl = getSearchParams().get("v") === String(updatedAt) ? "private, max-age=31536000, immutable" : "no-cache";
				if (etagMatches(req.headers["if-none-match"], bgCache.etag)) {
					res.writeHead(304, {
						ETag: bgCache.etag,
						"Cache-Control": cacheControl,
						...JSON_SECURITY_HEADERS,
					});
					res.end();
					return;
				}
				res.writeHead(200, {
					"Content-Type": bgCache.mime,
					"Content-Length": String(bgCache.bytes.length),
					"Cache-Control": cacheControl,
					ETag: bgCache.etag,
					"X-Frame-Options": "DENY",
					"Referrer-Policy": "no-referrer",
					"X-Content-Type-Options": "nosniff",
					"Content-Security-Policy": "default-src 'none'; sandbox",
				});
				res.end(bgCache.bytes);
				return;
			}
			if (req.method === "POST" && pathname === "/api/background") {
				const raw = await readJsonBody<{ filename?: unknown; dataBase64?: unknown }>(req, 12 * 1024 * 1024);
				if (typeof raw.filename !== "string" || typeof raw.dataBase64 !== "string") {
					sendCompressedJson(req, res, 400, { ok: false, error: "Expected filename and image data." });
					return;
				}
				const cleaned = raw.dataBase64.replace(/^data:[^;]+;base64,/iu, "").trim();
				const bytes = Buffer.from(cleaned, "base64");
				if (bytes.length > 8 * 1024 * 1024) {
					sendCompressedJson(req, res, 413, { ok: false, error: "Background image exceeds 8 MiB limit." });
					return;
				}
				const saved = saveBackgroundImage(activeHome, raw.filename, bytes, appearance);
				if (!saved.ok) {
					sendCompressedJson(req, res, 400, { ok: false, error: saved.error });
					return;
				}
				appearance = saved.appearance;
				syncTuiWallpaper();
				invalidateBgCache();
				coordinator.markDirty("meta", true);
				sendCompressedJson(req, res, 200, { ok: true, appearance });
				return;
			}
			if (req.method === "DELETE" && pathname === "/api/background") {
				appearance = deleteBackgroundImage(activeHome, appearance);
				syncTuiWallpaper();
				invalidateBgCache();
				coordinator.markDirty("meta", true);
				sendCompressedJson(req, res, 200, { ok: true, appearance });
				return;
			}
			if (req.method === "POST" && pathname === "/api/input") {
				handlePostInput(req, res);
				return;
			}
			if (req.method === "POST" && pathname === "/api/overlay") {
				const body = await readJsonBody<{ action?: string; id?: string; value?: unknown; reqId?: unknown }>(req);
				const reqState = driver.state().request;
				if (body.action === "cancel") {
					if (reqState !== undefined && body.reqId !== undefined && body.reqId !== reqState.reqId) {
						sendCompressedJson(req, res, 409, { error: "Stale or mismatched overlay request" });
						return;
					}
					driver.cancelAll();
				} else {
					if (reqState === undefined || typeof body.reqId !== "number" || body.reqId !== reqState.reqId) {
						sendCompressedJson(req, res, 409, { error: "Stale or mismatched overlay request" });
						return;
					}
					if (reqState.kind === "choose" && body.action === "choose" && typeof body.id === "string") {
						const opts = visibleOptions(reqState);
						const idx = opts.findIndex((o) => o.id === body.id && o.disabled === undefined);
						if (idx >= 0) {
							reqState.index = idx;
							driver.submit();
						}
					} else if (reqState.kind === "confirm" && body.action === "confirm") {
						reqState.value = Boolean(body.value);
						driver.submit();
					} else if ((reqState.kind === "text" || reqState.kind === "secret") && body.action === "text" && typeof body.value === "string") {
						reqState.value = body.value;
						driver.submit();
					}
				}
				coordinator.markDirty("meta", true);
				sendOkJson(res);
				return;
			}
			if (req.method === "POST" && pathname === "/api/action") {
				handlePostAction(req, res);
				return;
			}
			if (pathname.startsWith("/api/layers")) {
				const project = canonicalServerCwd;
				const badReq = (message: string): void => sendCompressedJson(req, res, 400, { error: message });
				const requireStr = (val: unknown, message: string): string | undefined => {
					if (typeof val === "string" && val.trim() !== "") return val;
					badReq(message);
					return undefined;
				};
				const sendLayerResult = async (result?: unknown): Promise<void> => {
					ensureLayersWatcher();
					markLayersWatchDirty();
					const epochBefore = layersWatchEpoch;
					const status = await rt.layers.status(project, 25, { targetAlreadyCanonical: true });
					const rawStr = JSON.stringify(status);
					const cacheEpoch = watchActive && layersWatchEpoch === epochBefore ? epochBefore : -1;
					const raw = Buffer.from(rawStr, "utf8");
					lastLayersCache = { epoch: cacheEpoch, at: Date.now(), rawStr, entry: { raw, etag: makeEtag(raw) } };
					sendCompressedJson(req, res, 200, result === undefined ? { ok: true, status } : { ok: true, result, status });
				};
				try {
					if (req.method === "GET" && pathname === "/api/layers") {
						ensureLayersWatcher();
						const epochBefore = layersWatchEpoch;
						const st = await rt.layers.status(project, 25, { targetAlreadyCanonical: true });
						const rawStr = JSON.stringify(st);
						const cacheEpoch = watchActive && layersWatchEpoch === epochBefore ? epochBefore : -1;
						if (lastLayersCache === undefined || lastLayersCache.rawStr !== rawStr) {
							const raw = Buffer.from(rawStr, "utf8");
							lastLayersCache = { epoch: cacheEpoch, at: Date.now(), rawStr, entry: { raw, etag: makeEtag(raw) } };
						} else {
							lastLayersCache = { ...lastLayersCache, epoch: cacheEpoch, at: Date.now() };
						}
						sendCachedEncoded(req, res, lastLayersCache.entry);
						return;
					}
					if (req.method === "GET" && pathname === "/api/layers/diff") {
						const ref = getSearchParams().get("ref") ?? "HEAD";
						if (ref.length > 128) badReq("Layer ref exceeds maximum length.");
						else sendCompressedJson(req, res, 200, await rt.layers.diff(project, ref));
						return;
					}
					if (req.method === "POST") {
						const route = pathname.slice("/api/layers/".length);
						if (route === "checkpoint") {
							const body = await readJsonBody<{ note?: unknown; force?: unknown }>(req);
							const note = typeof body.note === "string" ? body.note : "";
							if (note.length > 1_000) { badReq("Checkpoint note exceeds 1,000 characters."); return; }
							await sendLayerResult(await rt.layers.checkpoint(project, note, { force: body.force === true }));
							return;
						}
						if (route === "branch" || route === "switch" || route === "delete-branch") {
							const body = await readJsonBody<{ name?: unknown; switch?: unknown }>(req);
							const name = requireStr(body.name, "Branch name is required.");
							if (name === undefined) return;
							const result = route === "branch"
								? await rt.layers.createBranch(project, name, { switchTo: body.switch !== false })
								: route === "switch"
									? await rt.layers.switchBranch(project, name)
									: await rt.layers.deleteBranch(project, name);
							await sendLayerResult(route === "delete-branch" ? undefined : result);
							return;
						}
						if (route === "rewind") {
							const body = await readJsonBody<{ ref?: unknown }>(req);
							if (typeof body.ref !== "string" && typeof body.ref !== "number") { badReq("Checkpoint ref is required."); return; }
							await sendLayerResult(await rt.layers.rewind(project, String(body.ref)));
							return;
						}
						if (route === "merge") {
							const body = await readJsonBody<{ branch?: unknown }>(req);
							const branch = requireStr(body.branch, "Source branch name is required.");
							if (branch !== undefined) await sendLayerResult(await rt.layers.merge(project, branch));
							return;
						}
					}
				} catch (error) {
					if (error instanceof HttpBodyError) {
						sendCompressedJson(req, res, error.status, { error: error.message });
						return;
					}
					const msg = redactSensitive(error instanceof Error ? error.message : String(error)).slice(0, 240);
					sendCompressedJson(req, res, error instanceof LayerError ? 400 : 500, { error: msg });
					return;
				}
			}
			sendPlain(res, 404, "Not found");
		} catch (error) {
			sendServerError(req, res, error);
		}
	};

	const server = createServer((req, res) => {
		try {
			const hostHeader = req.headers.host;
			if (typeof hostHeader !== "string" || (!allowedHosts.has(hostHeader) && !isAllowedHost(hostHeader, bindHostLower))) {
				sendCompressedJson(req, res, 403, { error: "Forbidden host" });
				return;
			}
			if (!allowedHosts.has(hostHeader) && allowedHosts.size < 8) {
				allowedHosts.add(hostHeader);
			}
			const rawUrl = req.url;
			let pathname: string;
			let search: string;
			if (
				rawUrl === "/" ||
				rawUrl === "/index.html" ||
				rawUrl === "/api/state" ||
				rawUrl === "/api/input" ||
				rawUrl === "/api/layers" ||
				rawUrl === "/health"
			) {
				pathname = rawUrl;
				search = "";
			} else {
				const target = parseRequestTarget(rawUrl);
				pathname = target.pathname;
				search = target.search;
			}
			const method = req.method ?? "GET";
			if (method === "GET" && pathname === "/health") {
				sendCompressedJson(req, res, 200, { ok: true, version: VERSION });
				return;
			}

			const { session: sessionCookie, csrf: csrfCookie } = readAuthCookies(req.headers.cookie);
			const hasValidSessionCookie =
				sessionCookie !== undefined && safeEqualFixed(sessionCookie, sessionToken.length, sessionTokenBuf, sessionScratch);
			const bearer = readBearerToken(req.headers.authorization);
			const hasValidBearer =
				bearer !== undefined &&
				(safeEqualFixed(bearer, sessionToken.length, sessionTokenBuf, sessionScratch) ||
					(explicitAuthToken !== undefined &&
						safeEqualFixed(bearer, explicitAuthToken.length, explicitAuthTokenBuf!, explicitAuthScratch!)));
			const isAuthed = hasValidSessionCookie || hasValidBearer;

			if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
				const hasValidCsrfCookie =
					csrfCookie !== undefined && safeEqualFixed(csrfCookie, csrfToken.length, csrfTokenBuf, csrfScratch);
				const shouldMintCookies = !requiresExplicitAuth
					? !hasValidSessionCookie || !hasValidCsrfCookie
					: hasValidBearer && (!hasValidSessionCookie || !hasValidCsrfCookie);
				if (htmlVariants !== undefined) {
					sendHtmlResponse(req, res, htmlVariants, shouldMintCookies);
					return;
				}
				void ensureHtmlVariants().then(
					(variants) => {
						if (!res.writableEnded && !res.destroyed) sendHtmlResponse(req, res, variants, shouldMintCookies);
					},
					(error) => sendServerError(req, res, error),
				);
				return;
			}

			if (pathname.startsWith("/api/")) {
				if (!isAuthed) {
					sendCompressedJson(req, res, 401, { error: "Unauthorized" });
					return;
				}
				if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") {
					const sfs = req.headers["sec-fetch-site"];
					if (typeof sfs === "string" && !SAME_SITE_ALLOWED.has(sfs.trim().toLowerCase())) {
						sendCompressedJson(req, res, 403, { error: "Cross-site request refused" });
						return;
					}
					const origin = req.headers.origin;
					if (typeof origin === "string" && !isSameOriginHeader(origin, hostHeader)) {
						sendCompressedJson(req, res, 403, { error: "Cross-origin request refused" });
						return;
					}
					if (method !== "DELETE") {
						const ct = req.headers["content-type"];
						if (typeof ct !== "string" || (ct !== "application/json" && !JSON_CT_RE.test(ct.trim()))) {
							sendCompressedJson(req, res, 415, { error: "Unsupported Media Type: expected application/json" });
							return;
						}
					}
					if (!hasValidBearer) {
						const rawCsrf = req.headers["x-piroboros-token"];
						const csrfHeader = typeof rawCsrf === "string" ? rawCsrf : undefined;
						if (csrfHeader === undefined || !safeEqualFixed(csrfHeader, csrfToken.length, csrfTokenBuf, csrfScratch)) {
							sendCompressedJson(req, res, 403, { error: "Missing or invalid CSRF token" });
							return;
						}
					}
					if (method === "POST") {
						if (pathname === "/api/input") {
							handlePostInput(req, res);
							return;
						}
						if (pathname === "/api/action") {
							handlePostAction(req, res);
							return;
						}
					}
				}
				if (method === "GET") {
					if (pathname === "/api/state") {
						const clean = coordinator.peekSnapshot();
						if (clean !== undefined) {
							sendIndexedBuffer(req, res, clean, "no-cache", bootEpoch, indexedHdrCache);
							return;
						}
					} else if (pathname === "/api/skills") {
						if (skillsCache === undefined || skillsCache.rev !== suggestRev) {
							const list = rt.skills.state().skills.map((s) => ({ name: s.name, description: s.description }));
							const raw = Buffer.from(JSON.stringify({ suggestRev, skills: list }), "utf8");
							skillsCache = { rev: suggestRev, raw, etag: makeEtag(raw) };
						}
						sendCachedEncoded(req, res, skillsCache);
						return;
					} else if (pathname === "/api/suggest") {
						let entry = suggestSearchCache.get(search);
						if (entry === undefined) {
							const searchParams = new URLSearchParams(search);
							const q = searchParams.get("q") ?? "";
							const rawLimit = Number(searchParams.get("limit"));
							const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(SUGGEST_MAX_LIMIT, Math.floor(rawLimit)) : SUGGEST_DEFAULT_LIMIT;
							const cacheKey = `${limit}\0${q}`;
							entry = suggestCache.get(cacheKey);
							if (entry === undefined) {
								const all = suggest(
									q,
									q.startsWith("/model ") ? modelOptions() : [],
									q.startsWith("/login ") ? loginOptions() : [],
									rt.skills.state().skills,
								);
								const items = all.length > limit ? all.slice(0, limit) : all;
								const raw = Buffer.from(JSON.stringify({ items, ...(all.length > items.length ? { total: all.length } : {}) }), "utf8");
								entry = { raw, etag: makeEtag(raw) };
								suggestCache.set(cacheKey, entry);
							}
							suggestSearchCache.set(search, entry);
						}
						sendCachedEncoded(req, res, entry);
						return;
					} else if (
						pathname === "/api/layers" &&
						watchActive &&
						lastLayersCache !== undefined &&
						lastLayersCache.epoch === layersWatchEpoch &&
						Date.now() - lastLayersCache.at <= 5_000
					) {
						sendCachedEncoded(req, res, lastLayersCache.entry);
						return;
					}
				}
			}

			void handleAsync(req, res, pathname, () => new URLSearchParams(search));
		} catch (error) {
			sendServerError(req, res, error);
		}
	});

	server.on("connection", (socket) => {
		socket.setNoDelay(true);
	});
	server.keepAliveTimeout = 65_000;
	server.headersTimeout = 66_000;

	let warmupTimer: ReturnType<typeof setTimeout> | undefined;
	const close = async (): Promise<void> => {
		if (shuttingDown) return;
		shuttingDown = true;
		if (warmupTimer !== undefined) {
			clearTimeout(warmupTimer);
			warmupTimer = undefined;
		}
		for (const controller of flows) controller.abort();
		driver.cancelAll();
		stopCommits();
		stopBus();
		stopThinking();
		stopDriver();
		stopLayers();
		if (layersWatcher !== undefined) {
			try { layersWatcher.close(); } catch { /* ignore */ }
			layersWatcher = undefined;
		}
		for (const entry of [...sseClients.values()]) {
			entry.cleanup();
		}
		coordinator.close((res) => {
			if (!res.writableEnded && !res.destroyed) res.end();
		});
		await new Promise<void>((resolveClose) => {
			server.close(() => resolveClose());
			server.closeIdleConnections?.();
			server.closeAllConnections?.();
		});
		await rt.close().catch(() => {});
		lock?.release();
		if (ephemeralHome) {
			try { rmSync(activeHome, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
		}
	};
	if (options.registerSignalHandlers) {
		const onSignal = (): void => {
			void close().finally(() => process.exit(0));
		};
		process.once("SIGINT", onSignal);
		process.once("SIGTERM", onSignal);
	}

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(bind.port, bind.host, () => {
			server.off("error", rejectListen);
			resolveListen();
		});
	});
	warmupTimer = setTimeout(() => {
		if (shuttingDown) return;
		ensureLayersWatcher();
		void ensureHtmlVariants().catch(() => {});
		void coordinator.getSnapshot().catch(() => {});
	}, 0);
	warmupTimer.unref();
	const addr = server.address() as AddressInfo | null;
	const actualPort = addr?.port ?? bind.port;
	const displayHost = bind.host.includes(":") && !bind.host.startsWith("[") ? `[${bind.host}]` : bind.host;
	const url = `http://${displayHost}:${actualPort}`;
	console.log(`piroboros web server listening on ${url}`);
	return { server, host: bind.host, port: actualPort, url, sessionToken, csrfToken, coordinator, runFlow, close };
}

if (process.env.NODE_TEST_CONTEXT === undefined && process.env.PIROBOROS_WEB_NO_AUTOSTART !== "1") {
	void startWeb({ registerSignalHandlers: true }).catch((error) => {
		console.error("piroboros web server failed to start:", error);
		process.exit(1);
	});
}
