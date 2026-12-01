import { createHash } from "node:crypto";
import { lstat, lstatSync, readdir, readdirSync, readFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { registerCache, type CacheMetricHandle } from "../cache-telemetry.ts";
import { lineDiff } from "../diff.ts";
import { checkPath, checkRead, checkReadWithInnerDenyRootsAsync, matchesSecretName, WIDE_SECRET, type GuardConfig } from "../guard.ts";
import { canonicalize, canonicalizeAsync, isInside, stripTrailingDotsAndSpaces, TRAILING_DOTS_OR_SPACES } from "../paths.ts";
import { LAYER_DEFAULT_BRANCH, transitionLayerModel, type LayerModelState } from "../state/layer-fsm.ts";
import { BATCH_BYTES, Cas, OPEN_BATCH, pack, type Packed } from "./cas.ts";
import { lwwMatch, lwwRules, type LwwRule } from "./lww.ts";
import { decide, isText, TEXT_MAX, type ConflictKind, type Side } from "./merge.ts";
import type { Workspaces, WsState } from "./workspace.ts";

/**
 * Lightweight LayerFS-inspired snapshot, branching, diff, rewind, and 3-way merge layer.
 *
 * Built directly on Piroboros's shared SQLite CAS (`objects` table with SHA-256 + zstd deduplication),
 * `src/ws/merge.ts` (3-way line merge), `src/ws/lww.ts`, and `src/guard.ts` — zero FUSE mounts,
 * zero external daemons, zero duplicate file trees on disk.
 */

export const DEFAULT_BRANCH = LAYER_DEFAULT_BRANCH;
export const LAYER_FILE_CAP = 10_000;
const BRANCH_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,47}$/u;
export const SKIP_DIRS = new Set([
	".git",
	".aws",
	".ssh",
	".gnupg",
	"node_modules",
	"dist",
	"build",
	".next",
	".nuxt",
	".turbo",
	".cache",
	".playwright-cli",
	".aistudio",
	"coverage",
	"__pycache__",
	".venv",
	"venv",
	"target",
]);
const WIDE_SECRET_RE = new RegExp(WIDE_SECRET.map((rx) => `(?:${rx.source})`).join("|"), "iu");

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const errCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;
const CASELESS_FS = process.platform === "win32" || process.platform === "darwin";
const foldRel = (rel: string): string => (CASELESS_FS ? rel.toLowerCase() : rel);
const RACY_WINDOW_NS = 25_000_000n;

export class LayerError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LayerError";
	}
}

export type LayerCommitKind = "checkpoint" | "safety" | "rewind" | "merge";

export interface LayerBranchInfo {
	name: string;
	head: number | null;
	created: number;
	active: boolean;
}

export interface LayerCommitInfo {
	id: number;
	branch: string;
	parent: number | null;
	mergeParent: number | null;
	kind: LayerCommitKind;
	note: string;
	changed: number;
	at: number;
	isHead: boolean;
}

export interface LayerDirtyChange {
	path: string;
	kind: "added" | "modified" | "deleted";
}

export interface LayerDiffFile {
	path: string;
	kind: "added" | "modified" | "deleted";
	binary: boolean;
	additions: number;
	deletions: number;
	patch: string;
}

export interface LayerWorkspaceSummary {
	id: number;
	state: WsState;
	hold: string | null;
	holdLabel: string | null;
	changedCount: number;
	checkpoints: number;
}

export interface LayerStatus {
	project: string;
	branch: string;
	headId: number | null;
	branches: LayerBranchInfo[];
	commits: LayerCommitInfo[];
	totalCommits: number;
	dirty: LayerDirtyChange[];
	dirtyCount: number;
	trackedFiles: number;
	casObjects: number;
	workspace?: LayerWorkspaceSummary;
}

export interface LayerBrief {
	branch: string;
	branchesCount: number;
	commitsCount: number;
	dirtyCount: number;
	headId: number | null;
	workspace?: LayerWorkspaceSummary;
}

export interface LayerCheckpointResult {
	created: boolean;
	commit?: LayerCommitInfo;
	changed: number;
	branch: string;
}

export interface LayerSwitchResult {
	branch: string;
	previousBranch: string;
	safetyCommitId?: number;
	written: number;
	deleted: number;
}

export interface LayerRewindResult {
	targetId: number;
	commit: LayerCommitInfo;
	safetyCommitId?: number;
	written: number;
	deleted: number;
}

export interface LayerMergeConflict {
	path: string;
	kind: ConflictKind;
	hunks?: number;
}

export interface LayerMergeResult {
	merged: boolean;
	fastForward: boolean;
	sourceBranch: string;
	targetBranch: string;
	commit?: LayerCommitInfo;
	safetyCommitId?: number;
	applied: number;
	lww: Array<{ path: string; rule: string; kept: "ours" | "theirs" }>;
	conflicts: LayerMergeConflict[];
	message: string;
}

export interface LayerStoreOptions {
	cas: Cas;
	guard(): GuardConfig;
	workspaces?: { summary(project: string, alreadyCanonical?: boolean): LayerWorkspaceSummary | undefined };
	now?: () => number;
	fileCap?: number;
	hooks?: {
		beforeWrite?: (rel: string) => void | Promise<void>;
		afterPackRead?: () => void | Promise<void>;
	};
}

interface TreeEntry {
	path: string;
	object: string;
	hash: string;
	size: number;
	mode: number;
}

interface ScannedFile {
	path: string;
	size: number;
	mtime: number;
	mode: number;
	hash: string;
	bytes?: Buffer;
}

interface StatEntry {
	size: number;
	mtime: number;
	mtimeNs: bigint;
	ino: bigint;
	hash: string;
}

function parseBigIntStat(raw: string | null): bigint {
	if (raw === null || raw === "") return -1n;
	try {
		return BigInt(raw);
	} catch {
		return -1n;
	}
}

interface CommitRow {
	id: number;
	project: string;
	branch: string;
	parent: number | null;
	merge_parent: number | null;
	kind: string;
	note: string | null;
	changed: number;
	at: number;
}

interface EntryRow {
	path: string;
	object: string | null;
	hash: string | null;
	size: number;
	mode: number;
}

/** Validate a branch name strictly (no traversal, whitespace, or control chars). */
export function validateBranchName(raw: string): string {
	const name = raw.trim();
	if (!BRANCH_NAME_RE.test(name) || name.includes("..") || name.includes("//") || name.endsWith("/") || name.endsWith(".")) {
		throw new LayerError(`Invalid branch name "${raw}". Use 1–48 letters, numbers, ".", "_", "-", or "/".`);
	}
	return name;
}

const LAYER_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(?:\s*(?:\..*)?)?$/iu;

/** Reject unsafe relative paths before touching disk. */
function assertSafeRelPath(rel: string): void {
	if (rel === "" || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0") || rel.includes(":")) {
		throw new LayerError(`Unsafe relative path: "${rel}"`);
	}
	const parts = rel.split("/");
	if (parts.some((p) => {
		const stripped = stripTrailingDotsAndSpaces(p).toLowerCase();
		return (
			p === "" ||
			p === "." ||
			p === ".." ||
			stripped === ".git" ||
			stripped === "node_modules" ||
			stripped === ".aws" ||
			stripped === ".ssh" ||
			stripped === ".gnupg" ||
			/[\\:*?"<>|\uF000-\uF0FF]/u.test(p) ||
			TRAILING_DOTS_OR_SPACES.test(p) ||
			LAYER_RESERVED.test(stripped)
		);
	})) {
		throw new LayerError(`Unsafe relative path segment: "${rel}"`);
	}
	if (matchesSecretName(WIDE_SECRET, basename(rel))) {
		throw new LayerError(`Refusing to touch secret filename: "${rel}"`);
	}
}

let tmpSeq = 0;

/**
 * Per-project LayerStore backed by Piroboros's shared SQLite `Cas`.
 */
export class LayerStore {
	private readonly cas: Cas;
	private readonly guard: () => GuardConfig;
	private readonly workspaces?: Pick<Workspaces, "summary">;
	private readonly now: () => number;
	private readonly fileCap: number;
	private readonly hooks?: LayerStoreOptions["hooks"];
	private readonly chains = new Map<string, Promise<unknown>>();
	private readonly mutationEpoch = new Map<string, number>();
	private readonly briefCache = new Map<string, { at: number; value: LayerBrief }>();
	private readonly briefKeyAlias = new Map<string, { at: number; canonical: string }>();
	private readonly statMemo = new Map<string, Map<string, StatEntry>>();
	private readonly treeMemo = new Map<number, Map<string, TreeEntry>>();
	private readonly inFlightStatus = new Map<string, Promise<LayerStatus>>();
	private readonly listeners = new Set<() => void>();
	private readonly stmtCache = new Map<string, ReturnType<Cas["stmt"]>>();
	private static readonly MAX_STAT_MEMO_PROJECTS = 16;
	private static readonly MAX_BRIEF_CACHE_PROJECTS = 32;
	private static readonly MAX_TREE_MEMO_COMMITS = 64;
	private readonly statMetrics: CacheMetricHandle;
	private readonly treeMetrics: CacheMetricHandle;
	private readonly briefMetrics: CacheMetricHandle;

	constructor(options: LayerStoreOptions) {
		this.cas = options.cas;
		this.guard = options.guard;
		this.workspaces = options.workspaces;
		this.now = options.now ?? Date.now;
		this.fileCap = options.fileCap ?? LAYER_FILE_CAP;
		this.hooks = options.hooks;
		this.statMetrics = registerCache({
			name: "layers.statMemo",
			file: "src/ws/layers.ts",
			policy: "Project LRU(16) x FileCap(10k)",
			maxCap: LayerStore.MAX_STAT_MEMO_PROJECTS,
			size: () => this.statMemo.size,
		});
		this.treeMetrics = registerCache({
			name: "layers.treeMemo",
			file: "src/ws/layers.ts",
			policy: "LRU",
			maxCap: LayerStore.MAX_TREE_MEMO_COMMITS,
			size: () => this.treeMemo.size,
		});
		this.briefMetrics = registerCache({
			name: "layers.briefCache",
			file: "src/ws/layers.ts",
			policy: "LRU + 3s TTL",
			maxCap: LayerStore.MAX_BRIEF_CACHE_PROJECTS,
			size: () => this.briefCache.size,
		});
	}

	/** Subscribe to layer state mutations (checkpoint, branch, switch, rewind, merge). */
	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private epochOf(project: string): number {
		return this.mutationEpoch.get(project) ?? 0;
	}

	private clearProjectInFlight(project: string): void {
		const prefix = `${project}\0`;
		for (const key of this.inFlightStatus.keys()) {
			if (key.startsWith(prefix)) this.inFlightStatus.delete(key);
		}
	}

	private clearBriefAlias(project: string): void {
		for (const [key, alias] of this.briefKeyAlias) {
			if (alias.canonical === project) this.briefKeyAlias.delete(key);
		}
	}

	private beginMutation(project: string): void {
		this.mutationEpoch.set(project, this.epochOf(project) + 1);
		this.briefCache.delete(project);
		this.clearBriefAlias(project);
		this.clearProjectInFlight(project);
	}

	private notify(project: string): void {
		this.mutationEpoch.set(project, this.epochOf(project) + 1);
		this.briefCache.delete(project);
		this.clearBriefAlias(project);
		this.clearProjectInFlight(project);
		for (const listener of this.listeners) {
			try {
				listener();
			} catch {
				// Ignore listener errors.
			}
		}
	}

	private chained<T>(project: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.chains.get(project) ?? Promise.resolve();
		const next = prev.then(fn);
		const tail = next.catch(() => undefined).finally(() => {
			if (this.chains.get(project) === tail) {
				this.chains.delete(project);
			}
		});
		this.chains.set(project, tail);
		return next;
	}

	private stmt(sql: string): ReturnType<Cas["stmt"]> {
		let cached = this.stmtCache.get(sql);
		if (cached === undefined) {
			cached = this.cas.db.prepare(sql);
			this.stmtCache.set(sql, cached);
		}
		return cached;
	}

	private ensureProject(project: string): string {
		const row = this.stmt("SELECT active_branch FROM layer_projects WHERE project = ?").get(project) as
			| { active_branch: string }
			| undefined;
		if (row !== undefined) return row.active_branch;
		const ts = this.now();
		this.cas.tx(() => {
			this.stmt("INSERT OR IGNORE INTO layer_projects(project, active_branch, updated) VALUES (?, ?, ?)").run(
				project,
				DEFAULT_BRANCH,
				ts,
			);
			this.stmt("INSERT OR IGNORE INTO layer_branches(project, name, head, created) VALUES (?, ?, NULL, ?)").run(
				project,
				DEFAULT_BRANCH,
				ts,
			);
		});
		return DEFAULT_BRANCH;
	}

	private modelStateFor(project: string, active: string, assumeDirty = false): LayerModelState {
		const rows = this.stmt("SELECT name, head FROM layer_branches WHERE project = ?").all(project) as Array<{
			name: string;
			head: number | null;
		}>;
		const branches: Record<string, number | null> = Object.fromEntries(rows.map((r) => [r.name, r.head]));
		const maxRow = this.stmt("SELECT COALESCE(MAX(id), 0) AS maxId FROM layer_commits").get() as { maxId: number };
		const activeHead = branches[active] ?? null;
		return {
			branches,
			activeBranch: active,
			workingTree: activeHead === null ? "unborn" : assumeDirty ? "dirty" : "clean",
			nextCommitId: maxRow.maxId + 1,
			safetyCommits: 0,
		};
	}

	private loadStatCache(project: string): Map<string, StatEntry> {
		const existing = this.statMemo.get(project);
		if (existing !== undefined) {
			this.statMemo.delete(project);
			this.statMemo.set(project, existing);
			return existing;
		}
		const statRows = this.stmt("SELECT path, size, mtime, mtime_ns, ino, hash FROM layer_stat WHERE project = ?").all(
			project,
		) as unknown as Array<{ path: string; size: number; mtime: number; mtime_ns: string | null; ino: string | null; hash: string }>;
		const map = new Map(
			statRows.map((r) => [
				r.path,
				{ size: r.size, mtime: r.mtime, mtimeNs: parseBigIntStat(r.mtime_ns), ino: parseBigIntStat(r.ino), hash: r.hash },
			]),
		);
		if (this.statMemo.size >= LayerStore.MAX_STAT_MEMO_PROJECTS) {
			const oldest = this.statMemo.keys().next().value;
			if (oldest !== undefined) {
				this.statMemo.delete(oldest);
				this.statMetrics.evict();
			}
		}
		this.statMemo.set(project, map);
		return map;
	}

	private invalidateStatPath(project: string, rel: string): void {
		const cache = this.statMemo.get(project);
		if (cache !== undefined) {
			cache.delete(rel);
			if (CASELESS_FS) {
				const folded = rel.toLowerCase();
				for (const k of cache.keys()) {
					if (k.toLowerCase() === folded) cache.delete(k);
				}
			}
		}
		this.stmt("DELETE FROM layer_stat WHERE project = ? AND path = ?").run(project, rel);
		if (CASELESS_FS) {
			this.stmt("DELETE FROM layer_stat WHERE project = ? AND lower(path) = lower(?)").run(project, rel);
		}
	}

	/**
	 * Fast incremental live scan of tracked text/small files in `project` using in-memory + SQLite `layer_stat` cache.
	 * Always verifies live filesystem mtime/size (never serves stale disk state), yielding cooperatively on large trees.
	 * Skips secrets, symlinks, ignored build/dependency directories, guard-denied paths, and files > 1 MiB.
	 */
	private async scanProject(project: string): Promise<{ files: Map<string, ScannedFile>; oversized: Set<string>; truncated: boolean }> {
		const cfg = this.guard();
		const { verdict: rootRead, innerDenyRoots } = await checkReadWithInnerDenyRootsAsync(project, undefined, cfg, {
			targetAlreadyCanonical: true,
		});
		if (!rootRead.allowed) {
			throw new LayerError(`${project} is inside a protected location (${rootRead.reason}).`);
		}
		const hasInnerDeny = innerDenyRoots.length > 0;
		const dirAllowed = !hasInnerDeny ? () => true : (dir: string) => !innerDenyRoots.some((r) => isInside(r, dir));
		const fileDenied = !hasInnerDeny
			? () => false
			: (abs: string) => (innerDenyRoots.some((r) => isInside(r, abs)) ? !checkRead(abs, undefined, cfg).allowed : false);
		const statCache = this.loadStatCache(project);
		const scanStartNs = BigInt(Date.now()) * 1_000_000n;

		const out = new Map<string, ScannedFile>();
		const oversized = new Set<string>();
		const needsRead: Array<{ rel: string; abs: string; size: number; mtime: number; mtimeNs: bigint; ino: bigint; mode: number }> = [];
		let scanned = 0;
		let truncated = false;
		await new Promise<void>((resolveWalk) => {
			const MAX_STAT_CONCURRENCY = 64;
			const statQueue: Array<{ rel: string; abs: string }> = [];
			let qHead = 0;
			let pendingDirs = 1;
			let inFlightStats = 0;
			let resolved = false;

			const finishCheck = (): void => {
				if (!resolved && pendingDirs === 0 && inFlightStats === 0 && (truncated || qHead >= statQueue.length)) {
					resolved = true;
					resolveWalk();
				}
			};

			const pumpStats = (): void => {
				while (!truncated && inFlightStats < MAX_STAT_CONCURRENCY && qHead < statQueue.length) {
					const item = statQueue[qHead++]!;
					inFlightStats += 1;
					lstat(item.abs, { bigint: true }, (err, info) => {
						inFlightStats -= 1;
						if (!err && !truncated && info.isFile()) {
							const size = Number(info.size);
							if (size > TEXT_MAX) {
								oversized.add(item.rel);
							} else if (scanned >= this.fileCap) {
								truncated = true;
							} else {
								scanned += 1;
								const mtime = Number(info.mtimeMs);
								const mtimeNs = info.mtimeNs;
								const ino = info.ino;
								const mode = Number(info.mode) & 0o777;
								const cached = statCache.get(item.rel);
								const outsideRacyWindow = scanStartNs - mtimeNs > RACY_WINDOW_NS;
								if (
									cached !== undefined &&
									outsideRacyWindow &&
									cached.mtimeNs >= 0n &&
									cached.ino >= 0n &&
									cached.size === size &&
									cached.mtimeNs === mtimeNs &&
									cached.ino === ino
								) {
									this.statMetrics.hit();
									out.set(item.rel, { path: item.rel, size, mtime, mode, hash: cached.hash });
								} else {
									this.statMetrics.miss();
									needsRead.push({ rel: item.rel, abs: item.abs, size, mtime, mtimeNs, ino, mode });
								}
							}
						}
						pumpStats();
						finishCheck();
					});
				}
			};

			const scanDir = (dir: string, relPrefix: string): void => {
				if (truncated || !dirAllowed(dir)) {
					pendingDirs -= 1;
					finishCheck();
					return;
				}
				readdir(dir, { withFileTypes: true }, (err, entries) => {
					if (!err && !truncated && entries !== undefined) {
						const dirPrefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
						const relBase = relPrefix === "" ? "" : `${relPrefix}/`;
						for (let i = 0; i < entries.length; i++) {
							const entry = entries[i]!;
							if (entry.isSymbolicLink()) continue;
							const name = entry.name;
							if (entry.isDirectory()) {
								if (SKIP_DIRS.has(stripTrailingDotsAndSpaces(name).toLowerCase())) continue;
								pendingDirs += 1;
								scanDir(`${dirPrefix}${name}`, `${relBase}${name}`);
								continue;
							}
							if (!entry.isFile()) continue;
							const trimmedName = stripTrailingDotsAndSpaces(name);
							if (WIDE_SECRET_RE.test(name) || (trimmedName !== name && WIDE_SECRET_RE.test(trimmedName))) continue;
							if (
								name.includes(".piroboros-") &&
								(name.includes(".piroboros-tmp-") || name.includes(".piroboros-old-") || name.includes(".piroboros-layer-tmp-"))
							) {
								continue;
							}
							const abs = `${dirPrefix}${name}`;
							if (fileDenied(abs)) continue;
							statQueue.push({ rel: `${relBase}${name}`, abs });
						}
						pumpStats();
					}
					pendingDirs -= 1;
					finishCheck();
				});
			};

			scanDir(project, "");
		});

		const statUpdates: Array<{ path: string; size: number; mtime: number; mtimeNs: bigint; ino: bigint; hash: string }> = [];
		if (needsRead.length > 0) {
			if (needsRead.length <= 24) {
				for (const item of needsRead) {
					let bytes: Buffer;
					try {
						bytes = readFileSync(item.abs);
					} catch {
						continue;
					}
					if (bytes.length > TEXT_MAX) {
						oversized.add(item.rel);
						continue;
					}
					const hash = sha(bytes);
					out.set(item.rel, { path: item.rel, size: bytes.length, mtime: item.mtime, mode: item.mode, hash, bytes });
					const prevStat = statCache.get(item.rel);
					if (
						prevStat === undefined ||
						prevStat.size !== bytes.length ||
						prevStat.mtimeNs !== item.mtimeNs ||
						prevStat.ino !== item.ino ||
						prevStat.hash !== hash
					) {
						statUpdates.push({ path: item.rel, size: bytes.length, mtime: item.mtime, mtimeNs: item.mtimeNs, ino: item.ino, hash });
					}
				}
			} else {
				let idx = 0;
				const worker = async (): Promise<void> => {
					while (idx < needsRead.length) {
						const item = needsRead[idx++]!;
						let bytes: Buffer;
						try {
							bytes = await fsp.readFile(item.abs);
						} catch {
							continue;
						}
						if (bytes.length > TEXT_MAX) {
							oversized.add(item.rel);
							continue;
						}
						const hash = sha(bytes);
						out.set(item.rel, { path: item.rel, size: bytes.length, mtime: item.mtime, mode: item.mode, hash, bytes });
						const prevStat = statCache.get(item.rel);
						if (
							prevStat === undefined ||
							prevStat.size !== bytes.length ||
							prevStat.mtimeNs !== item.mtimeNs ||
							prevStat.ino !== item.ino ||
							prevStat.hash !== hash
						) {
							statUpdates.push({ path: item.rel, size: bytes.length, mtime: item.mtime, mtimeNs: item.mtimeNs, ino: item.ino, hash });
						}
					}
				};
				await Promise.all(Array.from({ length: Math.min(12, needsRead.length) }, () => worker()));
			}
		}

		// Refresh SQLite + in-memory stat cache; never drop unvisited entries if cap truncated the walk.
		const removedStats: string[] = [];
		if (!truncated) {
			for (const p of statCache.keys()) {
				if (!out.has(p)) removedStats.push(p);
			}
		}
		if (statUpdates.length > 0 || removedStats.length > 0) {
			this.cas.tx(() => {
				if (statUpdates.length > 0) {
					const up = this.stmt(
						"INSERT INTO layer_stat(project, path, size, mtime, hash, mtime_ns, ino) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project, path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime, hash = excluded.hash, mtime_ns = excluded.mtime_ns, ino = excluded.ino",
					);
					for (const s of statUpdates) {
						up.run(project, s.path, s.size, s.mtime, s.hash, s.mtimeNs.toString(), s.ino.toString());
						statCache.set(s.path, { size: s.size, mtime: s.mtime, mtimeNs: s.mtimeNs, ino: s.ino, hash: s.hash });
					}
				}
				if (removedStats.length > 0) {
					const del = this.stmt("DELETE FROM layer_stat WHERE project = ? AND path = ?");
					for (const p of removedStats) {
						del.run(project, p);
						statCache.delete(p);
					}
				}
			});
		}
		return { files: out, oversized, truncated };
	}

	/** Reconstruct the complete file tree at `commitId` by replaying parent deltas (commits are immutable, cached by commitId). */
	private treeAt(commitId: number | null): Map<string, TreeEntry> {
		if (commitId === null) return new Map<string, TreeEntry>();
		const cached = this.treeMemo.get(commitId);
		if (cached !== undefined) {
			this.treeMetrics.hit();
			this.treeMemo.delete(commitId);
			this.treeMemo.set(commitId, cached);
			return cached;
		}
		this.treeMetrics.miss();
		const tree = new Map<string, TreeEntry>();
		const chain: number[] = [];
		const seen = new Set<number>();
		let cur: number | null = commitId;
		const getParent = this.stmt("SELECT parent FROM layer_commits WHERE id = ?");
		while (cur !== null && !seen.has(cur)) {
			// Reuse an already-materialized ancestor tree if cached!
			const ancestor = this.treeMemo.get(cur);
			if (ancestor !== undefined) {
				this.treeMemo.delete(cur);
				this.treeMemo.set(cur, ancestor);
				for (const [k, v] of ancestor) tree.set(k, v);
				break;
			}
			seen.add(cur);
			chain.push(cur);
			const row = getParent.get(cur) as { parent: number | null } | undefined;
			cur = row?.parent ?? null;
		}
		chain.reverse();
		const getEntries = this.stmt('SELECT path, object, hash, size, mode FROM layer_entries WHERE "commit" = ?');
		for (const id of chain) {
			const rows = getEntries.all(id) as unknown as EntryRow[];
			for (const r of rows) {
				if (r.object === null || r.hash === null) {
					tree.delete(r.path);
				} else {
					tree.set(r.path, { path: r.path, object: r.object, hash: r.hash, size: r.size, mode: r.mode });
				}
			}
		}
		if (this.treeMemo.size >= LayerStore.MAX_TREE_MEMO_COMMITS) {
			const oldest = this.treeMemo.keys().next().value;
			if (oldest !== undefined) {
				this.treeMemo.delete(oldest);
				this.treeMetrics.evict();
			}
		}
		this.treeMemo.set(commitId, tree);
		return tree;
	}

	/** Find lowest common ancestor commit id between two commits in the project's DAG. */
	private findLca(a: number | null, b: number | null): number | null {
		if (a === null || b === null) return null;
		if (a === b) return a;
		const getParents = this.stmt("SELECT parent, merge_parent FROM layer_commits WHERE id = ?");
		const ancestorsA = new Set<number>();
		const queueA: number[] = [a];
		while (queueA.length > 0) {
			const id = queueA.shift()!;
			if (ancestorsA.has(id)) continue;
			ancestorsA.add(id);
			const row = getParents.get(id) as { parent: number | null; merge_parent: number | null } | undefined;
			if (row?.parent != null) queueA.push(row.parent);
			if (row?.merge_parent != null) queueA.push(row.merge_parent);
		}
		const seenB = new Set<number>();
		const queueB: number[] = [b];
		while (queueB.length > 0) {
			const id = queueB.shift()!;
			if (ancestorsA.has(id)) return id;
			if (seenB.has(id)) continue;
			seenB.add(id);
			const row = getParents.get(id) as { parent: number | null; merge_parent: number | null } | undefined;
			if (row?.parent != null) queueB.push(row.parent);
			if (row?.merge_parent != null) queueB.push(row.merge_parent);
		}
		return null;
	}

	private branchRow(project: string, name: string): { name: string; head: number | null; created: number } | undefined {
		return this.stmt("SELECT name, head, created FROM layer_branches WHERE project = ? AND name = ?").get(project, name) as
			| { name: string; head: number | null; created: number }
			| undefined;
	}

	private commitRow(project: string, id: number): CommitRow | undefined {
		return this.stmt(
			"SELECT id, project, branch, parent, merge_parent, kind, note, changed, at FROM layer_commits WHERE project = ? AND id = ?",
		).get(project, id) as CommitRow | undefined;
	}

	private formatCommit(row: CommitRow, headId: number | null): LayerCommitInfo {
		return {
			id: row.id,
			branch: row.branch,
			parent: row.parent,
			mergeParent: row.merge_parent,
			kind: (row.kind as LayerCommitKind) || "checkpoint",
			note: row.note ?? "",
			changed: row.changed,
			at: row.at,
			isHead: row.id === headId,
		};
	}

	/** Resolve a reference (`HEAD`, branch name, `#12`, or `12`) to a commit id. */
	private resolveRef(project: string, ref: string): number {
		const trimmed = ref.trim();
		const activeBranch = this.ensureProject(project);
		if (trimmed === "" || trimmed.toUpperCase() === "HEAD") {
			const head = this.branchRow(project, activeBranch)?.head ?? null;
			if (head === null) throw new LayerError(`Branch "${activeBranch}" has no checkpoints yet.`);
			return head;
		}
		const numMatch = /^#?(\d+)$/u.exec(trimmed);
		if (numMatch) {
			const id = Number(numMatch[1]);
			const row = this.commitRow(project, id);
			if (row === undefined) throw new LayerError(`Checkpoint #${id} not found.`);
			return row.id;
		}
		const br = this.branchRow(project, trimmed);
		if (br !== undefined) {
			if (br.head === null) throw new LayerError(`Branch "${trimmed}" has no checkpoints yet.`);
			return br.head;
		}
		throw new LayerError(`Unknown branch or checkpoint "${ref}".`);
	}

	private computeDirty(live: Map<string, ScannedFile>, headTree: Map<string, TreeEntry>): LayerDirtyChange[] {
		const changes: LayerDirtyChange[] = [];
		for (const [path, file] of live) {
			const prev = headTree.get(path);
			if (prev === undefined) changes.push({ path, kind: "added" });
			else if (prev.hash !== file.hash) changes.push({ path, kind: "modified" });
		}
		for (const path of headTree.keys()) {
			if (!live.has(path)) changes.push({ path, kind: "deleted" });
		}
		changes.sort((a, b) => a.path.localeCompare(b.path));
		return changes;
	}

	private async packAndRecordCommit(
		project: string,
		branch: string,
		parent: number | null,
		mergeParent: number | null,
		kind: LayerCommitKind,
		note: string,
		deltas: Array<{ path: string; file?: ScannedFile; bytes?: Buffer; mode?: number }>,
	): Promise<LayerCommitInfo> {
		const packed: Packed[] = [];
		const entryData: Array<{ path: string; object: string | null; hash: string | null; size: number; mode: number }> = [];
		const sourceByHash = new Map<string, { path: string; file?: ScannedFile; bytes?: Buffer }>();
		let held = 0;
		const flushObjects = (): void => {
			if (packed.length === 0) return;
			const batch = packed.splice(0);
			this.cas.tx(() => this.cas.insert(batch));
			held = 0;
		};

		// Check which hashes are already present in the shared CAS so we avoid re-reading/re-packing!
		const candidateHashes = deltas.flatMap((d) => (d.file ? [d.file.hash] : []));
		const missingSet = new Set(candidateHashes.length > 0 ? this.cas.missing(candidateHashes) : []);

		for (const delta of deltas) {
			if (delta.file === undefined && delta.bytes === undefined) {
				entryData.push({ path: delta.path, object: null, hash: null, size: 0, mode: 0 });
				continue;
			}
			if (delta.bytes !== undefined) {
				const p = pack(delta.bytes);
				sourceByHash.set(p.id, { path: delta.path, bytes: delta.bytes });
				if (held + delta.bytes.length > BATCH_BYTES) flushObjects();
				packed.push(p);
				held += delta.bytes.length;
				if (packed.length >= OPEN_BATCH) flushObjects();
				entryData.push({
					path: delta.path,
					object: p.id,
					hash: p.id,
					size: delta.bytes.length,
					mode: delta.mode ?? 0o644,
				});
				continue;
			}
			const file = delta.file!;
			sourceByHash.set(file.hash, { path: delta.path, file });
			if (!missingSet.has(file.hash)) {
				entryData.push({ path: delta.path, object: file.hash, hash: file.hash, size: file.size, mode: file.mode });
				continue;
			}
			let rawBytes = file.bytes;
			if (rawBytes === undefined) {
				const abs = join(project, ...file.path.split("/"));
				const lst = await fsp.lstat(abs);
				if (lst.isSymbolicLink() || !lst.isFile() || lst.size > TEXT_MAX) {
					throw new LayerError(`Unsafe or oversized file changed during commit: "${file.path}"`);
				}
				rawBytes = await fsp.readFile(abs);
				if (rawBytes.length > TEXT_MAX) {
					throw new LayerError(`File grew past 1 MiB during commit: "${file.path}"`);
				}
			}
			const p = pack(rawBytes);
			if (held + rawBytes.length > BATCH_BYTES) flushObjects();
			packed.push(p);
			held += rawBytes.length;
			if (packed.length >= OPEN_BATCH) flushObjects();
			entryData.push({ path: delta.path, object: p.id, hash: p.id, size: rawBytes.length, mode: file.mode });
		}
		flushObjects();
		if (this.hooks?.afterPackRead) await this.hooks.afterPackRead();

		const neededHashes = [...new Set(entryData.flatMap((e) => (e.object === null ? [] : [e.object])))];
		const ts = this.now();
		let commitId = 0;

		for (let attempt = 0; attempt < 3; attempt++) {
			const txRes = this.cas.tx((): { commitId: number } | { missing: string[] } => {
				if (neededHashes.length > 0) {
					const stillMissing = this.cas.missing(neededHashes);
					if (stillMissing.length > 0) {
						return { missing: stillMissing };
					}
					this.cas.touch(neededHashes);
				}
				const res = this.stmt(
					"INSERT INTO layer_commits(project, branch, parent, merge_parent, kind, note, changed, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				).run(project, branch, parent, mergeParent, kind, note, entryData.length, ts);
				const cid = Number(res.lastInsertRowid);
				const ins = this.stmt('INSERT INTO layer_entries("commit", path, object, hash, size, mode) VALUES (?, ?, ?, ?, ?, ?)');
				for (const e of entryData) ins.run(cid, e.path, e.object, e.hash, e.size, e.mode);
				this.stmt("UPDATE layer_branches SET head = ? WHERE project = ? AND name = ?").run(cid, project, branch);
				this.stmt("UPDATE layer_projects SET active_branch = ?, updated = ? WHERE project = ?").run(branch, ts, project);
				return { commitId: cid };
			});
			if ("commitId" in txRes) {
				commitId = txRes.commitId;
				break;
			}
			const repacked: Packed[] = [];
			for (const h of txRes.missing) {
				const src = sourceByHash.get(h);
				if (src === undefined) {
					throw new LayerError(`Missing CAS object ${h} while committing ${branch}.`);
				}
				const rawBytes =
					src.bytes ?? src.file?.bytes ?? (await fsp.readFile(join(project, ...src.path.split("/"))));
				repacked.push(pack(rawBytes));
			}
			if (repacked.length > 0) this.cas.tx(() => this.cas.insert(repacked));
		}
		if (commitId === 0) {
			throw new LayerError("Failed to commit layer entries due to concurrent CAS garbage collection.");
		}

		const row = this.commitRow(project, commitId)!;
		this.notify(project);
		return this.formatCommit(row, commitId);
	}

	private async canRemoveDirForWrite(dirAbs: string, relPrefix: string, deletingSet: ReadonlySet<string>): Promise<boolean> {
		let entries;
		try {
			entries = await fsp.readdir(dirAbs, { withFileTypes: true });
		} catch {
			return false;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink()) return false;
			const childRel = `${relPrefix}/${entry.name}`;
			const childAbs = join(dirAbs, entry.name);
			if (entry.isDirectory()) {
				if (!(await this.canRemoveDirForWrite(childAbs, childRel, deletingSet))) return false;
			} else if (entry.isFile()) {
				if (!deletingSet.has(foldRel(childRel))) return false;
				const st = await fsp.lstat(childAbs).catch(() => undefined);
				if (st === undefined || st.size > TEXT_MAX) return false;
			} else {
				return false;
			}
		}
		return true;
	}

	/** Verify parent path chain contains no symlinks and stays strictly within `project` + `Guard`. */
	private async assertWritableTarget(
		project: string,
		rel: string,
		makeParents: boolean,
		deletingSet?: ReadonlySet<string>,
	): Promise<string> {
		assertSafeRelPath(rel);
		const parts = rel.split("/");
		let cur = project;
		let relPrefix = "";
		for (const part of parts.slice(0, -1)) {
			cur = join(cur, part);
			relPrefix = relPrefix === "" ? part : `${relPrefix}/${part}`;
			let info;
			try {
				info = await fsp.lstat(cur);
			} catch (error) {
				if (makeParents && errCode(error) === "ENOENT") {
					await fsp.mkdir(cur);
					info = await fsp.lstat(cur);
				} else if (!makeParents && errCode(error) === "ENOENT") {
					break;
				} else {
					throw error;
				}
			}
			if (info.isSymbolicLink()) {
				throw new LayerError(`Refusing to write through non-directory or symlink parent: ${rel}`);
			}
			if (!info.isDirectory()) {
				if (!makeParents && info.isFile() && info.size <= TEXT_MAX && deletingSet?.has(foldRel(relPrefix))) {
					break;
				}
				throw new LayerError(`Refusing to write through non-directory or symlink parent: ${rel}`);
			}
		}
		const abs = join(project, ...parts);
		const canon = canonicalize(abs);
		if (!isInside(project, canon)) {
			throw new LayerError(`Path resolves outside project root: ${rel}`);
		}
		if (!checkPath(abs, project, this.guard(), true).allowed) {
			throw new LayerError(`Guard refused write to protected path: ${rel}`);
		}
		const leaf = await fsp.lstat(abs).catch(() => undefined);
		if (leaf !== undefined) {
			if (leaf.isSymbolicLink()) {
				throw new LayerError(`Refusing to overwrite symlink or directory: ${rel}`);
			}
			if (leaf.isFile() && leaf.size > TEXT_MAX) {
				throw new LayerError(`Refusing to overwrite or delete oversized (> 1 MiB) file: ${rel}`);
			}
			if (leaf.isDirectory()) {
				if (makeParents || deletingSet === undefined || !(await this.canRemoveDirForWrite(abs, rel, deletingSet))) {
					throw new LayerError(`Refusing to overwrite symlink or directory: ${rel}`);
				}
			}
		}
		return abs;
	}

	private async withRetryFs<T>(abs: string, fn: () => Promise<T>): Promise<T> {
		let lastErr: unknown;
		for (let attempt = 0; attempt < 6; attempt++) {
			try {
				return await fn();
			} catch (error) {
				lastErr = error;
				const c = errCode(error);
				if (c !== "EBUSY" && c !== "EPERM" && c !== "EACCES") throw error;
				const st = await fsp.lstat(abs).catch(() => undefined);
				if (st?.isFile()) await fsp.chmod(abs, 0o666).catch(() => undefined);
				await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
			}
		}
		throw lastErr;
	}

	private async safeWriteRaw(project: string, rel: string, abs: string, bytes: Buffer, mode: number): Promise<void> {
		const tmp = join(dirname(abs), `.${basename(abs)}.piroboros-layer-tmp-${process.pid}-${++tmpSeq}`);
		try {
			const fh = await fsp.open(tmp, "wx", 0o600);
			try {
				await fh.writeFile(bytes);
				await fh.datasync().catch(() => undefined);
			} finally {
				await fh.close();
			}
			await this.withRetryFs(abs, () => fsp.rename(tmp, abs));
			if (mode !== 0 && (mode & 0o777) !== 0o644) {
				await fsp.chmod(abs, mode & 0o777).catch(() => undefined);
			}
			this.invalidateStatPath(project, rel);
		} catch (error) {
			await fsp.unlink(tmp).catch(() => undefined);
			throw error;
		}
	}

	private async safeWriteAtomic(project: string, rel: string, bytes: Buffer, mode: number): Promise<void> {
		if (this.hooks?.beforeWrite) await this.hooks.beforeWrite(rel);
		const abs = await this.assertWritableTarget(project, rel, true);
		const existing = await fsp.lstat(abs).catch(() => undefined);
		if (existing !== undefined && existing.isDirectory()) {
			await this.withRetryFs(abs, () => fsp.rmdir(abs));
		}
		await this.safeWriteRaw(project, rel, abs, bytes, mode);
	}

	private async safeUnlinkRaw(project: string, rel: string, abs: string): Promise<boolean> {
		try {
			await this.withRetryFs(abs, () => fsp.unlink(abs));
		} catch (error) {
			if (errCode(error) === "ENOENT") return false;
			throw error;
		}
		this.invalidateStatPath(project, rel);
		// Prune empty parent directories strictly inside project.
		let dir = dirname(abs);
		while (dir !== project && isInside(project, dir)) {
			try {
				const items = await fsp.readdir(dir);
				if (items.length > 0) break;
				await fsp.rmdir(dir);
				dir = dirname(dir);
			} catch {
				break;
			}
		}
		return true;
	}

	private async safeUnlink(project: string, rel: string): Promise<boolean> {
		const abs = await this.assertWritableTarget(project, rel, false);
		return this.safeUnlinkRaw(project, rel, abs);
	}

	private async applyDiskChanges(
		project: string,
		toDelete: readonly string[],
		toWrite: ReadonlyArray<{ entry: TreeEntry; bytes: Buffer }>,
	): Promise<{ written: number; deleted: number }> {
		const deletingSet = new Set(toDelete.map(foldRel));
		for (const path of toDelete) {
			await this.assertWritableTarget(project, path, false, deletingSet);
		}
		for (const { entry } of toWrite) {
			await this.assertWritableTarget(project, entry.path, false, deletingSet);
		}

		// Capture pre-apply snapshots for atomic rollback if any mutation fails mid-way.
		const deleteSnapshots = new Map<string, { exists: true; bytes: Buffer; mode: number } | { exists: false }>();
		for (const rel of toDelete) {
			const abs = join(project, ...rel.split("/"));
			const st = await fsp.lstat(abs).catch(() => undefined);
			if (st !== undefined && st.isFile() && st.size <= TEXT_MAX) {
				deleteSnapshots.set(rel, { exists: true, bytes: await fsp.readFile(abs), mode: st.mode & 0o777 });
			} else {
				deleteSnapshots.set(rel, { exists: false });
			}
		}
		const writeSnapshots = new Map<string, { exists: true; bytes: Buffer; mode: number } | { exists: false }>();
		for (const { entry } of toWrite) {
			if (deletingSet.has(foldRel(entry.path))) {
				writeSnapshots.set(entry.path, { exists: false });
				continue;
			}
			const abs = join(project, ...entry.path.split("/"));
			const st = await fsp.lstat(abs).catch(() => undefined);
			if (st !== undefined && st.isFile() && st.size <= TEXT_MAX) {
				writeSnapshots.set(entry.path, { exists: true, bytes: await fsp.readFile(abs), mode: st.mode & 0o777 });
			} else {
				writeSnapshots.set(entry.path, { exists: false });
			}
		}

		type Applied =
			| { kind: "delete"; rel: string; prev: { exists: true; bytes: Buffer; mode: number } | { exists: false } }
			| { kind: "write"; rel: string; prev: { exists: true; bytes: Buffer; mode: number } | { exists: false } };
		const applied: Applied[] = [];
		let written = 0;
		let deleted = 0;

		try {
			// Deletes MUST run before writes (handles case-only renames & file <-> dir transitions safely).
			for (const rel of toDelete) {
				const prev = deleteSnapshots.get(rel) ?? { exists: false };
				if (await this.safeUnlink(project, rel)) {
					deleted += 1;
					applied.push({ kind: "delete", rel, prev });
				}
			}
			for (const { entry, bytes } of toWrite) {
				const prev = writeSnapshots.get(entry.path) ?? { exists: false };
				await this.safeWriteAtomic(project, entry.path, bytes, entry.mode);
				written += 1;
				applied.push({ kind: "write", rel: entry.path, prev });
			}
			return { written, deleted };
		} catch (error) {
			for (let i = applied.length - 1; i >= 0; i--) {
				const op = applied[i]!;
				try {
					const abs = join(project, ...op.rel.split("/"));
					if (op.kind === "write") {
						if (op.prev.exists) {
							const targetAbs = await this.assertWritableTarget(project, op.rel, true);
							await fsp.mkdir(dirname(targetAbs), { recursive: true });
							await this.safeWriteRaw(project, op.rel, targetAbs, op.prev.bytes, op.prev.mode);
						} else {
							const targetAbs = await this.assertWritableTarget(project, op.rel, false);
							await this.safeUnlinkRaw(project, op.rel, targetAbs);
						}
					} else if (op.prev.exists) {
						const targetAbs = await this.assertWritableTarget(project, op.rel, true);
						await fsp.mkdir(dirname(targetAbs), { recursive: true });
						await this.safeWriteRaw(project, op.rel, targetAbs, op.prev.bytes, op.prev.mode);
					}
				} catch {
					// Best-effort restore for remaining paths.
				}
			}
			throw error;
		}
	}

	/**
	 * Materialize `targetTree` onto `project`, touching only files that differ from `live`.
	 * Validates every target path and fetches every needed object from CAS BEFORE mutating disk.
	 */
	private async materialize(
		project: string,
		live: Map<string, ScannedFile>,
		targetTree: Map<string, TreeEntry>,
	): Promise<{ written: number; deleted: number }> {
		const toWrite: Array<{ entry: TreeEntry; bytes: Buffer }> = [];
		const toDelete: string[] = [];

		for (const [path, entry] of targetTree) {
			const cur = live.get(path);
			if (cur !== undefined && cur.hash === entry.hash) continue;
			assertSafeRelPath(path);
			const bytes = this.cas.get(entry.object);
			if (bytes === undefined) {
				throw new LayerError(`Missing content object for "${path}" in workspace CAS.`);
			}
			toWrite.push({ entry, bytes });
		}
		for (const path of live.keys()) {
			if (!targetTree.has(path)) {
				assertSafeRelPath(path);
				toDelete.push(path);
			}
		}

		return this.applyDiskChanges(project, toDelete, toWrite);
	}

	private lwwFor(project: string): LwwRule[] {
		const canonicalProject = canonicalize(project);
		const cfg = this.guard();
		const read = (file: string): string | undefined => {
			try {
				const p = resolve(project, file);
				if (!isInside(project, p)) return undefined;
				let cur = project;
				for (const part of relative(project, p).split(/[\\/]/u).filter(Boolean)) {
					cur = join(cur, part);
					if (lstatSync(cur).isSymbolicLink()) return undefined;
				}
				const c = canonicalize(p);
				if (!isInside(canonicalProject, c) || !checkRead(c, project, cfg).allowed || !lstatSync(p).isFile()) return undefined;
				const b = readFileSync(p);
				return b.length <= 65_536 ? b.toString("utf8") : undefined;
			} catch {
				return undefined;
			}
		};
		const text = read(".lww");
		return text === undefined ? [] : lwwRules(text, read);
	}

	/* --- public SDK operations ---------------------------------------------------------------------------------- */

	private putBriefCache(project: string, brief: LayerBrief, now: number): void {
		if (this.briefCache.has(project)) {
			this.briefCache.delete(project);
		} else if (this.briefCache.size >= LayerStore.MAX_BRIEF_CACHE_PROJECTS) {
			const oldest = this.briefCache.keys().next().value;
			if (oldest !== undefined) {
				this.briefCache.delete(oldest);
				this.briefMetrics.evict();
			}
		}
		this.briefCache.set(project, { at: now, value: brief });
	}

	/** Drop cached UI brief telemetry for one project (or all projects when omitted). */
	invalidateBrief(projectIn?: string): void {
		if (projectIn === undefined) {
			this.briefCache.clear();
			this.briefKeyAlias.clear();
		} else {
			const canon = canonicalize(projectIn);
			this.briefCache.delete(canon);
			this.briefKeyAlias.delete(projectIn);
			this.clearBriefAlias(canon);
		}
	}

	private putBriefAlias(projectIn: string, canonical: string, now: number): void {
		if (this.briefKeyAlias.has(projectIn)) {
			this.briefKeyAlias.delete(projectIn);
		} else if (this.briefKeyAlias.size >= LayerStore.MAX_BRIEF_CACHE_PROJECTS) {
			const oldest = this.briefKeyAlias.keys().next().value;
			if (oldest !== undefined) this.briefKeyAlias.delete(oldest);
		}
		this.briefKeyAlias.set(projectIn, { at: now, canonical });
	}

	/**
	 * **UI-ONLY PASSIVE TELEMETRY** (3s TTL, invalidated immediately on local LayerStore mutations and synced on `status()`).
	 *
	 * Architectural staleness boundary: external filesystem edits made outside `LayerStore` may lag up to 3s
	 * in `brief()`. Agent tools, prompt builders, and mutating paths MUST NEVER call `brief()` — call `status()`
	 * or `diff()` for live filesystem truth (or pass `{ fresh: true }`).
	 */
	async brief(projectIn: string, options: { fresh?: boolean; targetAlreadyCanonical?: boolean } = {}): Promise<LayerBrief> {
		const now = this.now();
		let project: string;
		if (options.targetAlreadyCanonical) {
			project = projectIn;
		} else if (options.fresh !== true) {
			const alias = this.briefKeyAlias.get(projectIn);
			project = alias !== undefined && now - alias.at < 3_000 ? alias.canonical : canonicalize(projectIn);
		} else {
			project = canonicalize(projectIn);
		}
		if (options.fresh !== true) {
			const cached = this.briefCache.get(project);
			if (cached !== undefined && now - cached.at < 3_000) {
				this.briefMetrics.hit();
				this.briefCache.delete(project);
				this.briefCache.set(project, cached);
				const ws = this.workspaces?.summary(project, true);
				if (ws === undefined && cached.value.workspace === undefined) {
					return cached.value;
				}
				const { workspace: _stale, ...base } = cached.value;
				return ws === undefined ? base : { ...base, workspace: ws };
			}
		}
		this.briefMetrics.miss();
		const startEpoch = this.epochOf(project);
		const st = await this.status(project, 1, { targetAlreadyCanonical: true });
		const brief: LayerBrief = {
			branch: st.branch,
			branchesCount: st.branches.length,
			commitsCount: st.totalCommits,
			dirtyCount: st.dirtyCount,
			headId: st.headId,
			...(st.workspace === undefined ? {} : { workspace: st.workspace }),
		};
		if (this.epochOf(project) === startEpoch) {
			const stampedAt = this.now();
			this.putBriefCache(project, brief, stampedAt);
			if (!options.targetAlreadyCanonical) {
				this.putBriefAlias(projectIn, project, stampedAt);
			}
		}
		return brief;
	}

	/** Full live status of the project's LayerFS branches, commits, live delta, and any active Conclave Workspace. */
	async status(projectIn: string, logLimit = 20, options: { targetAlreadyCanonical?: boolean } = {}): Promise<LayerStatus> {
		const project = options.targetAlreadyCanonical ? projectIn : await canonicalizeAsync(projectIn);
		const startEpoch = this.epochOf(project);
		const flightKey = `${project}\0${startEpoch}\0${logLimit}`;
		const activeFlight = this.inFlightStatus.get(flightKey);
		if (activeFlight !== undefined) return activeFlight;

		const run = this.chained(project, () => this.computeStatus(project, logLimit, this.epochOf(project))).finally(() => {
			if (this.inFlightStatus.get(flightKey) === run) {
				this.inFlightStatus.delete(flightKey);
			}
		});
		this.inFlightStatus.set(flightKey, run);
		return run;
	}

	private async computeStatus(project: string, logLimit: number, expectedEpoch: number): Promise<LayerStatus> {
		const activeBranch = this.ensureProject(project);
		const branchRows = this.stmt(
			"SELECT name, head, created FROM layer_branches WHERE project = ? ORDER BY CASE WHEN name = ? THEN 0 ELSE 1 END, name ASC",
		).all(project, DEFAULT_BRANCH) as unknown as Array<{ name: string; head: number | null; created: number }>;
		const activeRow = branchRows.find((b) => b.name === activeBranch) ?? branchRows[0];
		const headId = activeRow?.head ?? null;

		const headTree = this.treeAt(headId);
		const scan = await this.scanProject(project);
		const live = scan.files;
		const dirty = headId === null ? [] : this.computeDirty(live, headTree);
		const commits = this.logCanonical(project, activeBranch, activeBranch, logLimit, headId);
		const totalCommits = Number((this.stmt("SELECT COUNT(*) AS n FROM layer_commits WHERE project = ?").get(project) as { n: number }).n);
		const casObjects = Number((this.stmt("SELECT COUNT(*) AS n FROM objects").get() as { n: number }).n);
		const workspace = this.workspaces?.summary(project, true);
		const dirtyCount = headId === null ? live.size : dirty.length;

		const status: LayerStatus = {
			project,
			branch: activeBranch,
			headId,
			branches: branchRows.map((b) => ({
				name: b.name,
				head: b.head,
				created: b.created,
				active: b.name === activeBranch,
			})),
			commits,
			totalCommits,
			dirty,
			dirtyCount,
			trackedFiles: live.size,
			casObjects,
			...(workspace === undefined ? {} : { workspace }),
		};

		// Keep passive UI briefCache strictly no older than the latest live status() observation (if no mutation raced).
		if (this.briefCache.has(project) && this.epochOf(project) === expectedEpoch) {
			this.putBriefCache(
				project,
				{
					branch: status.branch,
					branchesCount: status.branches.length,
					commitsCount: status.totalCommits,
					dirtyCount: status.dirtyCount,
					headId: status.headId,
					...(status.workspace === undefined ? {} : { workspace: status.workspace }),
				},
				this.now(),
			);
		}
		return status;
	}

	private logCanonical(
		project: string,
		activeBranch: string,
		branch?: string,
		limit = 25,
		knownHeadId?: number | null,
	): LayerCommitInfo[] {
		const targetBranch = branch ?? activeBranch;
		const headId = knownHeadId !== undefined ? knownHeadId : (this.branchRow(project, targetBranch)?.head ?? null);
		if (headId === null) return [];

		const out: LayerCommitInfo[] = [];
		const seen = new Set<number>();
		let cur: number | null = headId;
		while (cur !== null && out.length < limit && !seen.has(cur)) {
			seen.add(cur);
			const row = this.commitRow(project, cur);
			if (row === undefined) break;
			out.push(this.formatCommit(row, headId));
			cur = row.parent;
		}
		return out;
	}

	/** Walk commit history for `branch` (or active branch), newest first. */
	log(projectIn: string, branch?: string, limit = 25): LayerCommitInfo[] {
		const project = canonicalize(projectIn);
		const activeBranch = this.ensureProject(project);
		return this.logCanonical(project, activeBranch, branch, limit);
	}

	/** Save a deduplicated incremental checkpoint on the active branch. */
	async checkpoint(
		projectIn: string,
		note = "",
		options: { kind?: LayerCommitKind; force?: boolean } = {},
	): Promise<LayerCheckpointResult> {
		const project = canonicalize(projectIn);
		this.beginMutation(project);
		return this.chained(project, () => this.checkpointUnlocked(project, note, options));
	}

	private async checkpointUnlocked(
		project: string,
		note: string,
		options: { kind?: LayerCommitKind; force?: boolean } = {},
	): Promise<LayerCheckpointResult> {
		const branch = this.ensureProject(project);
		const headId = this.branchRow(project, branch)?.head ?? null;
		const headTree = this.treeAt(headId);
		const scan = await this.scanProject(project);
		if (scan.truncated) {
			throw new LayerError(
				`Repository exceeds LayerStore file cap (${this.fileCap} files); refusing checkpoint to avoid phantom deletions.`,
			);
		}
		const live = scan.files;

		const deltas: Array<{ path: string; file?: ScannedFile }> = [];
		for (const [path, file] of live) {
			const prev = headTree.get(path);
			if (prev === undefined || prev.hash !== file.hash || prev.mode !== file.mode) {
				deltas.push({ path, file });
			}
		}
		for (const path of headTree.keys()) {
			if (!live.has(path) && !scan.oversized.has(path)) deltas.push({ path });
		}

		if (headId !== null && deltas.length === 0 && !options.force) {
			return { created: false, changed: 0, branch };
		}

		const cleanNote = note.trim() || (headId === null ? "initial checkpoint" : `checkpoint (${deltas.length} file${deltas.length === 1 ? "" : "s"})`);
		const commit = await this.packAndRecordCommit(
			project,
			branch,
			headId,
			null,
			options.kind ?? "checkpoint",
			cleanNote,
			deltas,
		);
		return { created: true, commit, changed: deltas.length, branch };
	}

	/** Compute file diffs between live working tree and `ref` (defaults to active branch HEAD). */
	async diff(projectIn: string, ref = "HEAD"): Promise<{ refLabel: string; commitId: number; files: LayerDiffFile[] }> {
		const project = canonicalize(projectIn);
		return this.chained(project, async () => {
			const commitId = this.resolveRef(project, ref);
			const targetTree = this.treeAt(commitId);
			const live = (await this.scanProject(project)).files;
			const dirty = this.computeDirty(live, targetTree);

			const files: LayerDiffFile[] = [];
			for (const change of dirty) {
				const beforeEntry = targetTree.get(change.path);
				const afterFile = live.get(change.path);
				const beforeBytes = beforeEntry ? this.cas.get(beforeEntry.object) : undefined;
				const afterBytes = afterFile
					? afterFile.bytes ?? (await fsp.readFile(join(project, ...change.path.split("/"))).catch(() => undefined))
					: undefined;

				const beforeIsText = beforeBytes === undefined || isText(beforeBytes);
				const afterIsText = afterBytes === undefined || isText(afterBytes);
				if (!beforeIsText || !afterIsText) {
					files.push({
						path: change.path,
						kind: change.kind,
						binary: true,
						additions: 0,
						deletions: 0,
						patch: "(binary file changed)",
					});
					continue;
				}
				const beforeText = beforeBytes ? beforeBytes.toString("utf8") : "";
				const afterText = afterBytes ? afterBytes.toString("utf8") : "";
				const patch = lineDiff(beforeText, afterText, 2);
				let additions = 0;
				let deletions = 0;
				for (const line of patch.split("\n")) {
					if (line.startsWith("+ ")) additions += 1;
					else if (line.startsWith("- ")) deletions += 1;
				}
				files.push({
					path: change.path,
					kind: change.kind,
					binary: false,
					additions,
					deletions,
					patch,
				});
			}

			return { refLabel: ref.trim() || "HEAD", commitId, files };
		});
	}

	private treeDiffDeltas(
		fromTree: ReadonlyMap<string, TreeEntry>,
		toTree: ReadonlyMap<string, TreeEntry>,
		context: string,
	): Array<{ path: string; bytes?: Buffer; mode?: number }> {
		const deltas: Array<{ path: string; bytes?: Buffer; mode?: number }> = [];
		for (const [path, entry] of toTree) {
			const prev = fromTree.get(path);
			if (prev === undefined || prev.hash !== entry.hash || prev.mode !== entry.mode) {
				const bytes = this.cas.get(entry.object);
				if (bytes === undefined) throw new LayerError(`Missing content object for "${path}" in workspace CAS during ${context}.`);
				deltas.push({ path, bytes, mode: entry.mode });
			}
		}
		for (const path of fromTree.keys()) {
			if (!toTree.has(path)) deltas.push({ path });
		}
		return deltas;
	}

	private async safetyCheckpointId(project: string, note: string): Promise<number | undefined> {
		const safety = await this.checkpointUnlocked(project, note, { kind: "safety" });
		return safety.created && safety.commit ? safety.commit.id : undefined;
	}

	/** Create an O(1) zero-copy branch pointing at current HEAD (auto-creates initial baseline or safety commit if needed). */
	async createBranch(
		projectIn: string,
		rawName: string,
		options: { switchTo?: boolean } = {},
	): Promise<{ branch: LayerBranchInfo; switched: boolean; baselineCommitId?: number; safetyCommitId?: number }> {
		const project = canonicalize(projectIn);
		const name = validateBranchName(rawName);
		this.beginMutation(project);
		return this.chained(project, async () => {
			const active = this.ensureProject(project);
			const switchTo = options.switchTo !== false;
			const fsm = transitionLayerModel(this.modelStateFor(project, active, true), { type: "create_branch", name, switchTo });
			if (!fsm.ok) throw new LayerError(`Branch "${name}" already exists.`);
			let headId = this.branchRow(project, active)?.head ?? null;
			let baselineCommitId: number | undefined;
			let safetyCommitId: number | undefined;
			if (headId === null) {
				const base = await this.checkpointUnlocked(project, "initial checkpoint", { force: true });
				headId = base.commit?.id ?? null;
				baselineCommitId = headId ?? undefined;
			} else if (fsm.safetySaved) {
				safetyCommitId = await this.safetyCheckpointId(project, `auto: before branch -> ${name}`);
				if (safetyCommitId !== undefined) headId = safetyCommitId;
			}
			const ts = this.now();
			this.cas.tx(() => {
				this.stmt("INSERT INTO layer_branches(project, name, head, created) VALUES (?, ?, ?, ?)").run(project, name, headId, ts);
				if (switchTo) this.stmt("UPDATE layer_projects SET active_branch = ?, updated = ? WHERE project = ?").run(name, ts, project);
			});
			this.notify(project);
			return {
				branch: { name, head: headId, created: ts, active: switchTo },
				switched: switchTo,
				...(baselineCommitId === undefined ? {} : { baselineCommitId }),
				...(safetyCommitId === undefined ? {} : { safetyCommitId }),
			};
		});
	}

	/** Switch active branch seamlessly; auto-saves a safety checkpoint if the working tree has unsaved edits. */
	async switchBranch(projectIn: string, rawName: string): Promise<LayerSwitchResult> {
		const project = canonicalize(projectIn);
		const name = validateBranchName(rawName);
		this.beginMutation(project);
		return this.chained(project, async () => {
			const previousBranch = this.ensureProject(project);
			const fsm = transitionLayerModel(this.modelStateFor(project, previousBranch, true), { type: "switch_branch", name });
			if (!fsm.ok) throw new LayerError(`Branch "${name}" does not exist.`);
			if (previousBranch === name) return { branch: name, previousBranch, written: 0, deleted: 0 };
			const targetRow = this.branchRow(project, name)!;
			const safetyCommitId = fsm.safetySaved ? await this.safetyCheckpointId(project, `auto: before switch -> ${name}`) : undefined;
			const scan = await this.scanProject(project);
			if (scan.truncated) throw new LayerError("Project exceeds scan limits; refusing branch switch to avoid deleting untracked files.");
			const { written, deleted } = await this.materialize(project, scan.files, this.treeAt(targetRow.head));
			const ts = this.now();
			this.cas.tx(() => {
				this.stmt("UPDATE layer_projects SET active_branch = ?, updated = ? WHERE project = ?").run(name, ts, project);
			});
			this.notify(project);
			return {
				branch: name,
				previousBranch,
				...(safetyCommitId === undefined ? {} : { safetyCommitId }),
				written,
				deleted,
			};
		});
	}

	/** Delete a non-active branch pointer and prune unreachable commits/entries cleanly. */
	async deleteBranch(projectIn: string, rawName: string): Promise<void> {
		const project = canonicalize(projectIn);
		const name = validateBranchName(rawName);
		this.beginMutation(project);
		return this.chained(project, async () => {
			const active = this.ensureProject(project);
			const fsm = transitionLayerModel(this.modelStateFor(project, active), { type: "delete_branch", name });
			if (!fsm.ok) {
				if (name === DEFAULT_BRANCH) throw new LayerError(`Cannot delete the default "${DEFAULT_BRANCH}" branch.`);
				if (name === active) throw new LayerError(`Cannot delete the active branch "${name}". Switch to another branch first.`);
				throw new LayerError(`Branch "${name}" does not exist.`);
			}
			this.cas.tx(() => {
				this.stmt("DELETE FROM layer_branches WHERE project = ? AND name = ?").run(project, name);
				const tips = this.stmt("SELECT head FROM layer_branches WHERE project = ? AND head IS NOT NULL").all(project) as Array<{ head: number }>;
				const reachable = new Set<number>();
				const queue = tips.map((t) => t.head);
				const getParents = this.stmt("SELECT parent, merge_parent FROM layer_commits WHERE id = ?");
				while (queue.length > 0) {
					const cid = queue.pop()!;
					if (reachable.has(cid)) continue;
					reachable.add(cid);
					const row = getParents.get(cid) as { parent: number | null; merge_parent: number | null } | undefined;
					if (row?.parent != null) queue.push(row.parent);
					if (row?.merge_parent != null) queue.push(row.merge_parent);
				}
				const allCommits = this.stmt("SELECT id FROM layer_commits WHERE project = ?").all(project) as Array<{ id: number }>;
				const delEntries = this.stmt('DELETE FROM layer_entries WHERE "commit" = ?');
				const delCommit = this.stmt("DELETE FROM layer_commits WHERE id = ?");
				for (const c of allCommits) {
					if (!reachable.has(c.id)) {
						delEntries.run(c.id);
						delCommit.run(c.id);
						this.treeMemo.delete(c.id);
					}
				}
			});
			this.cas.gc();
			try { this.cas.vacuum(64); } catch { /* ignore incremental vacuum errors */ }
			this.notify(project);
		});
	}

	/** Rewind the active branch to any checkpoint `#id` or branch tip with automatic safety checkpoint. */
	async rewind(projectIn: string, ref: string): Promise<LayerRewindResult> {
		const project = canonicalize(projectIn);
		this.beginMutation(project);
		return this.chained(project, async () => {
			const branch = this.ensureProject(project);
			const targetId = this.resolveRef(project, ref);
			const fsm = transitionLayerModel(this.modelStateFor(project, branch, true), { type: "rewind", targetCommitId: targetId });
			if (!fsm.ok) throw new LayerError(fsm.reason ?? `Target commit #${targetId} does not exist.`);
			const safetyCommitId = fsm.safetySaved ? await this.safetyCheckpointId(project, `auto: before rewind -> #${targetId}`) : undefined;
			const currentHead = this.branchRow(project, branch)?.head ?? null;
			const currentTree = this.treeAt(currentHead);
			const targetTree = this.treeAt(targetId);
			const live = (await this.scanProject(project)).files;
			const { written, deleted } = await this.materialize(project, live, targetTree);
			const deltas = this.treeDiffDeltas(currentTree, targetTree, "rewind");
			const commit = await this.packAndRecordCommit(project, branch, currentHead, null, "rewind", `rewind to #${targetId}`, deltas);
			return { targetId, commit, ...(safetyCommitId === undefined ? {} : { safetyCommitId }), written, deleted };
		});
	}

	/**
	 * Three-way merge `sourceBranch` into the active branch using Piroboros's LayerFS merge model (`decide()` + `.lww`).
	 * Non-destructive: if any path conflicts, nothing is written to disk and all conflicts are returned clearly.
	 */
	async merge(projectIn: string, rawSourceBranch: string): Promise<LayerMergeResult> {
		const project = canonicalize(projectIn);
		const sourceBranch = validateBranchName(rawSourceBranch);
		this.beginMutation(project);
		return this.chained(project, async () => {
			const targetBranch = this.ensureProject(project);
			const fsm = transitionLayerModel(this.modelStateFor(project, targetBranch, true), {
				type: "merge",
				sourceBranch,
				hasConflict: false,
			});
			if (!fsm.ok) {
				if (sourceBranch === targetBranch) throw new LayerError(`Already on branch "${targetBranch}".`);
				throw new LayerError(`Branch "${sourceBranch}" does not exist or has no checkpoints.`);
			}
			const sourceRow = this.branchRow(project, sourceBranch)!;

			// Save any dirty working-tree edits on targetBranch before merging.
			let safetyCommitId: number | undefined;
			if (fsm.safetySaved) {
				const safety = await this.checkpointUnlocked(project, `auto: before merge <- ${sourceBranch}`, { kind: "safety" });
				if (safety.created && safety.commit) safetyCommitId = safety.commit.id;
			}

			const targetHead = this.branchRow(project, targetBranch)?.head ?? null;
			const sourceHead = sourceRow.head;
			if (sourceHead === null) throw new LayerError(`Branch "${sourceBranch}" does not exist or has no checkpoints.`);
			if (targetHead === sourceHead) {
				return {
					merged: true,
					fastForward: true,
					sourceBranch,
					targetBranch,
					...(safetyCommitId === undefined ? {} : { safetyCommitId }),
					applied: 0,
					lww: [],
					conflicts: [],
					message: `Branch "${targetBranch}" is already up to date with "${sourceBranch}".`,
				};
			}

			const lca = this.findLca(targetHead, sourceHead);
			const baseTree = this.treeAt(lca);
			const targetTree = this.treeAt(targetHead);
			const sourceTree = this.treeAt(sourceHead);
			const rules = this.lwwFor(project);
			const sourceAt = this.commitRow(project, sourceHead)?.at ?? this.now();
			const targetAt = targetHead === null ? 0 : (this.commitRow(project, targetHead)?.at ?? 0);

			const allPaths = new Set([...baseTree.keys(), ...targetTree.keys(), ...sourceTree.keys()]);
			const resolved = new Map<string, { bytes?: Buffer; mode: number; hash?: string }>();
			const conflicts: LayerMergeConflict[] = [];
			const lwwApplied: Array<{ path: string; rule: string; kept: "ours" | "theirs" }> = [];
			let applied = 0;

			const sideBytes = (entry: TreeEntry | undefined): Side => {
				if (entry === undefined) return undefined;
				return this.cas.get(entry.object);
			};

			for (const path of [...allPaths].sort()) {
				const b = baseTree.get(path);
				const ours = sourceTree.get(path); // incoming sourceBranch
				const theirs = targetTree.get(path); // current targetBranch

				// Unchanged on incoming source branch: keep targetBranch's version.
				if ((ours?.hash ?? null) === (b?.hash ?? null)) continue;
				// Already identical on both branches.
				if ((ours?.hash ?? null) === (theirs?.hash ?? null)) continue;

				const lwwOpts =
					rules.length > 0 && lwwMatch(rules, path) !== null
						? { rules, ours: sourceAt, theirs: targetAt }
						: undefined;

				const decision = decide(path, sideBytes(b), sideBytes(ours), sideBytes(theirs), {
					labels: [sourceBranch, targetBranch],
					...(lwwOpts === undefined ? {} : { lww: lwwOpts }),
				});

				if ("lww" in decision && decision.lww !== undefined) {
					lwwApplied.push({ path, rule: decision.lww.rule, kept: decision.lww.kept });
				}

				if (decision.op === "skip") {
					continue;
				}
				if (decision.op === "ours") {
					if (ours === undefined) {
						resolved.set(path, { mode: 0 });
					} else {
						const bytes = this.cas.get(ours.object);
						if (bytes === undefined) throw new LayerError(`Missing CAS object for "${path}".`);
						resolved.set(path, { bytes, mode: ours.mode, hash: ours.hash });
					}
					applied += 1;
					continue;
				}
				if (decision.op === "merged") {
					const bytes = Buffer.from(decision.text, "utf8");
					resolved.set(path, { bytes, mode: theirs?.mode ?? ours?.mode ?? 0o644, hash: sha(bytes) });
					applied += 1;
					continue;
				}
				conflicts.push({
					path,
					kind: decision.kind,
					...(decision.hunks ? { hunks: decision.hunks.length } : {}),
				});
			}

			if (conflicts.length > 0) {
				transitionLayerModel(this.modelStateFor(project, targetBranch), {
					type: "merge",
					sourceBranch,
					hasConflict: true,
				});
				return {
					merged: false,
					fastForward: false,
					sourceBranch,
					targetBranch,
					...(safetyCommitId === undefined ? {} : { safetyCommitId }),
					applied: 0,
					lww: lwwApplied,
					conflicts,
					message: `Merge paused: ${conflicts.length} conflict${conflicts.length === 1 ? "" : "s"} (${conflicts.map((c) => `${c.kind}: ${c.path}`).join(", ")}). Nothing was changed on disk.`,
				};
			}

			const toDelete: string[] = [];
			const toWrite: Array<{ entry: TreeEntry; bytes: Buffer }> = [];
			const deltas: Array<{ path: string; bytes?: Buffer; mode?: number }> = [];
			for (const [path, change] of resolved) {
				if (change.bytes === undefined) {
					toDelete.push(path);
					deltas.push({ path });
				} else {
					const hash = change.hash ?? sha(change.bytes);
					toWrite.push({
						entry: { path, object: hash, hash, size: change.bytes.length, mode: change.mode },
						bytes: change.bytes,
					});
					deltas.push({ path, bytes: change.bytes, mode: change.mode });
				}
			}
			await this.applyDiskChanges(project, toDelete, toWrite);

			const fastForward = lca === targetHead;
			const commit = await this.packAndRecordCommit(
				project,
				targetBranch,
				targetHead,
				sourceHead,
				"merge",
				`merge ${sourceBranch} -> ${targetBranch}${fastForward ? " (fast-forward)" : ""}`,
				deltas,
			);

			return {
				merged: true,
				fastForward,
				sourceBranch,
				targetBranch,
				commit,
				...(safetyCommitId === undefined ? {} : { safetyCommitId }),
				applied,
				lww: lwwApplied,
				conflicts: [],
				message: `Merged "${sourceBranch}" into "${targetBranch}" (#${commit.id}, ${applied} file${applied === 1 ? "" : "s"} updated${lwwApplied.length > 0 ? `, ${lwwApplied.length} via .lww` : ""}).`,
			};
		});
	}
}
