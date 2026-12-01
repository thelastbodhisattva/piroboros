import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, relative, resolve } from "node:path";
import { allowEntryProblem, extraRootProblem, piAgentDir, type ConclaveReadScope } from "./config.ts";
import {
	AgentDoc, createEditTool, createReadTool, createWriteTool, createBashTool, ctx, defineExtension, hook, isTaskLive, ROOT, ToolTask, wrapTool,
	type BashPrepare, type Context, type Extension, type HarnessType, type HookApi, type ToolRegistration,
} from "./durable.ts";
import { canonicalize, canonicalizeAsync, isInside, PathRefused, samePath, segments, stripTrailingDotsAndSpaces } from "./paths.ts";
import { clipShellOutput } from "./shell.ts";
import { capture, captureLost, countBash, recordPost } from "./undo.ts";
import { canonicalizeBranchKey, isReadOnlyTool, SPAWN_TOOLS, type AgentTreeController } from "./state/agent-tree-fsm.ts";
import { verifySkillReadHash } from "./state/skill-trust-fsm.ts";

// guard: the extension that mediates every file tool and every shell call, in every conversation.
// It is selected first in every conversation, so its wraps and hooks apply before anything else.
//
// - read/write/edit: the target path is canonicalized (links, junctions, 8.3 names resolved) and compared,
//   case-insensitively, with the hard-deny roots. Deny roots are resolved on every check, so a root that
//   appears later is still honored, and an absent root never throws.
// - basename rules: .env, .env.local and .env.*.local are denied anywhere. .envrc and env.ts are not.
// - read exception (checkRead, the read tool only): files under <home>/skills may be read, secret names excepted.
//   write, edit, find and grep, and every other deny root, keep the strict checkPath.
// - allow (settings.guard.allow, P27f): a project folder opened inside one deny root, for read, write, edit, find and grep.
//   An entry counts only when allowEntryProblem accepts it and no link or junction lies in its path below the deny root;
//   it lifts only the first deny root that contains it, so every other root, and any deny root inside it, still refuse.
//   Inside it WIDE_SECRET names, .aws/.ssh/.gnupg folders and (for write and edit) .git folders are refused.
// - shell: only an allowlisted environment reaches the child, and every call carries a timeout no larger
//   than shellTimeoutMs (the guard is the only place that rewrites tool arguments).
// - read before write: write and edit to an existing file are refused unless this conversation read it and the
//   content is unchanged since. The map (conversation, path) -> content hash lives in memory, so a restart means
//   the model reads again. A new file needs no read. Files changed by a bash command are not tracked: bash is
//   not confined by the guard beyond its environment, timeout and writer rules.
// - writers: only the root, while no pipeline is live, or the recorded Vesperia child may write or run a
//   shell. Liveness comes from the task record and fails closed.

export interface GuardConfig {
	/** PIROBOROS_HOME; denied together with everything under it. */
	home: string;
	/** The user profile; ~/.pi, ~/.ssh and ~/.claude are denied. */
	profile?: string;
	/** settings.guard.deny. */
	deny: readonly string[];
	/** settings.guard.allow. */
	allow: readonly string[];
	/** Additional authorized directories Conclave members may access safely outside cwd. */
	extraRoots?: readonly string[];
	/** How broadly Conclave children may read outside cwd ("project" default, "cwd", or "anywhere"). */
	childReadScope?: ConclaveReadScope;
	/** Notice for an allow entry that is ignored; the caller shows each text once. */
	warn?(message: string): void;
	/** Cap for every shell call, in milliseconds. */
	shellTimeoutMs: number;
	/** settings.shellEnvAllow, added to the built-in allowlist. */
	shellEnvAllow: readonly string[];
}

export interface PipelineState {
	/** Task id of the live Conclave pipeline, if the `conclave` doc records one. */
	taskId?: string;
	/** Conversation id of the recorded Vesperia child. */
	vesperia?: number;
}

/** What the guard asks of the Workspaces of Vesperia's runs (P27d1). Without one, every run is in place. */
export interface GuardWorkspace {
	/** Whether this conversation runs in a Workspace. */
	has(conversationId: number): boolean;
	/** After a write, edit or bash call of a Workspace conversation: checkpoint the path, or scan. Never throws. */
	after(conversationId: number, tool: string, path: unknown, cwd: string | undefined): Promise<void>;
	/** GIT_CEILING_DIRECTORIES for a shell whose cwd is in a plain Workspace. */
	ceiling(cwd: string): string | undefined;
}

export interface GuardDeps {
	/** Read on every check, so /reload can replace the configuration. */
	config(): GuardConfig;
	workspace?: GuardWorkspace;
	/** Reads the recorded pipeline; undefined means none. A throw is treated as a live pipeline. */
	pipeline?(): Promise<PipelineState | undefined>;
	/** True while the root's turn was started by Conclave reports alone (F3). A throw blocks, like any unreadable state. */
	reportOnly?(): Promise<boolean>;
	/** Shared AgentTree controller enforcing runtime capability firewall (read-only scouts/verifiers) & single-writer leases. */
	agentTree?: AgentTreeController;
	/** Resolve the physical workspace/branch write-lease key for a conversation cwd. */
	branchKeyFor?(cwd: string | undefined): string | undefined;
	/** One-line notice to the user (the runtime's notice channel); used when the undo store fails. */
	warn?(message: string): void;
	/** Verify a loaded project skill file has not changed since approved discovery (H3). */
	verifySkillRead?(canonicalPath: string): { ok: true } | { ok: false; reason: string };
	/** Approved skill descriptors for automatic SHA-256 read verification when `verifySkillRead` is omitted. */
	skills?(): ReadonlyArray<{ file: string; hash: string }>;
}

const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["bash"]);
const PATH_TOOLS = new Set(["read", "write", "edit"]);

// Variables a bash child may inherit. Everything else, including every secret, is dropped.
//  PATH: finds programs. HOME, USER, LOGNAME: identity that tools like git expect. LANG, LC_ALL: text encoding.
//  TMPDIR: scratch space on Linux and macOS.
export const ENV_ALLOW = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR"] as const;
//  Windows only. SystemRoot: Windows programs and Git Bash will not start without it. TEMP, TMP: scratch space.
//  USERPROFILE: Git Bash derives HOME from it when HOME is unset.
export const ENV_ALLOW_WINDOWS = ["SystemRoot", "TEMP", "TMP", "USERPROFILE"] as const;
// Always set: colors off, so tool output reads as plain text.
const ENV_FIXED = { NO_COLOR: "1", TERM: "dumb" } as const;

const ENV_BASENAME = [/^\.env$/iu, /^\.env\.local$/iu, /^\.env\..+\.local$/iu];

export function denyRoots(
	config: GuardConfig,
	realMemo?: Map<string, string>,
	statMemo?: Map<string, Stats | null>,
	canonMemo?: Map<string, string>,
): string[] {
	const profile = config.profile ?? homedir();
	const pi = join(profile, ".pi");
	// A PI_CODING_AGENT_DIR outside <profile>/.pi holds the same credentials, so it is a deny root too.
	const agent = piAgentDir(profile);
	const resolvedPi = resolve(pi);
	const resolvedAgent = resolve(agent);
	let piContainsAgent = samePath(resolvedPi, resolvedAgent);
	if (!piContainsAgent) {
		try {
			piContainsAgent = isInside(
				canonicalize(pi, undefined, realMemo, statMemo, canonMemo),
				canonicalize(agent, undefined, realMemo, statMemo, canonMemo),
			);
		} catch {
			piContainsAgent = isInside(resolvedPi, resolvedAgent);
		}
	}
	return [config.home, pi, join(profile, ".ssh"), join(profile, ".claude"), ...(piContainsAgent ? [] : [agent]), ...config.deny];
}

// A verb counts when no word character or hyphen touches it on either side, so `skill`, `killer` and `kill-port` pass
// while `kill -9`, `/bin/kill` and `taskkill.exe` match. Even `echo kill` is blocked: simple beats exact here.
const KILL_VERB = /(?<![\w-])(?:taskkill|tskill|stop-process|spps|pkill|killall|kill)(?![\w-])/iu;
const WMIC_KILL = /\bwmic\b[^\n]*\bprocess\b[^\n]*\b(?:delete|terminate)\b/iu;

/**
 * True for a shell command that kills processes. This is a tripwire against accidents (taskkill /IM node.exe would
 * end piroboros and every other node process), not confinement: bash is not sandboxed and can be worded around it.
 */
export function killsProcess(command: unknown): boolean {
	return typeof command === "string" && (KILL_VERB.test(command) || WMIC_KILL.test(command));
}

const CREDENTIAL_NAME = /^(?:auth\.json|mcp-auth\.json|\.git-credentials|\.netrc|_netrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?!.*\.pub$).*)$/iu;
const WORD_BREAK = /[\s'"`;|&<>()]/u;

/**
 * A reason when a shell command plainly reaches a protected location, else undefined. Like killsProcess this is a
 * tripwire against accidents (an agent in an allowed folder climbing out of it), not confinement: bash is not
 * sandboxed and a command can be worded around it with variables, globs or a script. It matches text, not a parsed shell.
 * Rules: a deny root named in any common spelling (unless inside a guard.allow folder and not a credential name),
 * a credential file name, and a `..` that leaves the allowed folder the working directory sits in.
 */
export function shellPathRefusal(command: unknown, cwd: string | undefined, config: GuardConfig): string | undefined {
	if (typeof command !== "string") return undefined;
	const hint = "; use the file tools for files inside the allowed folder (this check is a tripwire, not confinement)";
	const caseFold = process.platform === "win32" || process.platform === "darwin";
	const text = (caseFold ? command.toLowerCase() : command).replaceAll("\\", "/");
	const folders = allowedFolders(config);
	const profile = config.profile ?? homedir();
	for (const root of denyRoots(config)) {
		const abs = resolve(root);
		const fwd = abs.replaceAll("\\", "/");
		const drive = /^([a-z]):/iu.exec(fwd)?.[1];
		const home = isInside(profile, abs) ? relative(profile, abs).replaceAll("\\", "/") : undefined;
		const forms = [fwd, ...(drive ? [`/${drive}${fwd.slice(2)}`, `/mnt/${drive}${fwd.slice(2)}`] : []), ...(home !== undefined ? ["~/", "$HOME/", "${HOME}/", "%USERPROFILE%/", "$env:USERPROFILE/"].map((p) => (home === "" ? p.slice(0, -1) : p + home)) : [])];
		for (const form of forms) {
			const needle = caseFold ? form.toLowerCase() : form;
			for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
				const end = at + needle.length;
				if (/[\w.-]/u.test(text[end] ?? "")) continue; // `~/.pine` is not `~/.pi`
				const target = resolve(fwd + text.slice(end).split(WORD_BREAK, 1)[0]);
				let real = target;
				try { real = canonicalize(target); } catch { /* keep the lexical path */ }
				if (!folders.some((f) => isInside(f.entry, real)) || matchesSecretName(WIDE_SECRET, real.split(/[\\/]/u).pop() ?? "")) return `the command names a protected location${hint}`;
			}
		}
	}
	const tokens = command.split(/[\s'"`;|&<>()=]+/u).filter(Boolean);
	if (tokens.some((t) => matchesSecretName([CREDENTIAL_NAME], t.split(/[\\/]/u).pop() ?? ""))) return `the command names a credential file${hint}`;
	try {
		const here = cwd ? canonicalize(cwd) : undefined;
		const folder = here === undefined ? undefined : folders.find((f) => isInside(f.entry, here));
		if (here !== undefined && folder && tokens.some((t) => t.split(/[\\/]/u).includes("..") && !isInside(folder.entry, resolve(here, t)))) return `the command leaves the allowed folder${hint}`;
	} catch { /* an unreadable cwd leaves rules 1 and 2 only */ }
	return undefined;
}

export interface PathVerdict {
	allowed: boolean;
	reason?: string;
}

// Names that never open under the read exception for <home>/skills, whatever folder they sit in.
const SECRET_BASENAME = [...ENV_BASENAME, /\.(?:pem|key|p12|pfx|kdbx)$/iu, /^id_(?:rsa|dsa|ed25519|ecdsa)/iu, /\.sqlite/iu, /^(?:auth\.json|\.netrc|\.npmrc)$/iu];

/** True when a read of `target` (canonical) falls under the home exception: inside the real <home>/skills, and not a secret name. */
function homeSkillsRead(
	target: string,
	base: string,
	config: GuardConfig,
	realMemo?: Map<string, string>,
	statMemo?: Map<string, Stats | null>,
	canonMemo?: Map<string, string>,
): boolean {
	// The canonical skills folder must be exactly <home>/skills: a link or junction that points it elsewhere opens nothing.
	const skills = canonicalize(join(config.home, "skills"), undefined, realMemo, statMemo, canonMemo);
	return samePath(skills, join(canonicalize(config.home, undefined, realMemo, statMemo, canonMemo), "skills")) && isInside(skills, target) && !matchesSecretName(SECRET_BASENAME, base);
}

// Names refused inside an allowed folder: the secret names above plus whole-basename credential files (source files such as tokenizer.ts stay open).
export const WIDE_SECRET = [
	...SECRET_BASENAME,
	/^\.env\.(?!(?:example|sample|template)$).+/iu, /^\.envrc$/iu, /^_netrc$/iu, /^\.git-credentials$/iu, /^\.pypirc$/iu, /\.db$/iu, /^mcp-auth\.json$/iu,
	/^credentials(?:\.(?:json|yaml|yml|toml|ini|csv|xml))?$/iu, /^tokens?(?:\.(?:json|txt|yaml|yml))?$/iu, /^secrets?(?:\.(?:json|yaml|yml|toml|env|txt))?$/iu, /^service-account.*\.json$/iu,
];
const SECRET_DIRS = new Set([".aws", ".ssh", ".gnupg"]);

/** An allow entry that counts: its canonical entry and the index of the one deny root it lifts. Others are ignored with a notice. */
function allowedFolders(config: GuardConfig): { entry: string; at: number }[] {
	if (config.allow.length === 0) return [];
	const profile = config.profile ?? homedir();
	const roots = denyRoots(config);
	const barred = [config.home, join(profile, ".ssh"), join(profile, ".claude")];
	const out: { entry: string; at: number }[] = [];
	for (const entry of config.allow) {
		const ignore = (why: string): void => config.warn?.(`guard.allow: ${entry} is ignored: ${why}`);
		const problem = allowEntryProblem(entry, config.deny, profile, config.home);
		if (problem !== undefined) { ignore(problem); continue; }
		const lexical = resolve(entry);
		const at = roots.findIndex((root) => isInside(resolve(root), lexical) && !samePath(resolve(root), lexical));
		if (at < 0) continue;
		try {
			// No link or junction anywhere below the deny root: the canonical entry is the lexical one resolved against the canonical root.
			const entryReal = canonicalize(lexical);
			if (!samePath(entryReal, join(canonicalize(roots[at]!), relative(resolve(roots[at]!), lexical)))) { ignore("a link or junction lies in its path"); continue; }
			if (barred.some((root) => isInside(canonicalize(root), entryReal))) { ignore("it resolves into the piroboros data directory, ~/.ssh or ~/.claude"); continue; }
			out.push({ entry: entryReal, at });
		} catch { ignore("it could not be evaluated"); }
	}
	return out;
}

/** The notices for allow entries that do not count; the runtime calls it at start so the user sees them before the first tool call. */
export function checkAllowEntries(config: GuardConfig): void {
	allowedFolders(config);
}

const isGitSegment = (part: string): boolean => stripTrailingDotsAndSpaces(part).toLowerCase() === ".git";

export const matchesSecretName = (patterns: readonly RegExp[], base: string): boolean => {
	const trimmed = stripTrailingDotsAndSpaces(base);
	return patterns.some((pattern) => pattern.test(base) || (trimmed.length > 0 && pattern.test(trimmed)));
};

async function homeSkillsReadAsync(
	target: string,
	base: string,
	config: GuardConfig,
	realMemo?: Map<string, Promise<string>>,
	statMemo?: Map<string, Promise<Stats | null>>,
	canonMemo?: Map<string, Promise<string>>,
): Promise<boolean> {
	const [skills, homeReal] = await Promise.all([
		canonicalizeAsync(join(config.home, "skills"), undefined, realMemo, statMemo, canonMemo),
		canonicalizeAsync(config.home, undefined, realMemo, statMemo, canonMemo),
	]);
	return samePath(skills, join(homeReal, "skills")) && isInside(skills, target) && !matchesSecretName(SECRET_BASENAME, base);
}

// Names refused inside an allowed folder `entry`, or undefined.
function allowedNameRefusal(entry: string, target: string, base: string, write: boolean): string | undefined {
	const below = segments(relative(entry, target));
	if (matchesSecretName(WIDE_SECRET, base)) return "that file name looks like a credential file";
	if (below.some((part) => SECRET_DIRS.has(stripTrailingDotsAndSpaces(part).toLowerCase()))) return "that folder holds credentials";
	if (write && below.some(isGitSegment)) return "the .git folder is not writable by tools";
	return undefined;
}

function evaluate(
	path: unknown,
	cwd: string | undefined,
	config: GuardConfig,
	read: boolean,
	write = false,
	innerDenyRoots?: string[],
	targetAlreadyCanonical = false,
): PathVerdict {
	try {
		if (typeof path !== "string") return { allowed: false, reason: "the path argument is missing or not text" };
		const realMemo = new Map<string, string>();
		const statMemo = new Map<string, Stats | null>();
		const canonMemo = new Map<string, string>();
		const target = targetAlreadyCanonical ? path : canonicalize(path, cwd, realMemo, statMemo, canonMemo);
		const lastSep = Math.max(target.lastIndexOf("/"), target.lastIndexOf("\\"));
		const base = lastSep < 0 ? target : target.slice(lastSep + 1);
		if (matchesSecretName(ENV_BASENAME, base)) return { allowed: false, reason: "environment files (.env) are not accessible to tools" };
		if (write && segments(target).some(isGitSegment)) return { allowed: false, reason: "the .git folder is not writable by tools" };
		const folders = allowedFolders(config);
		for (const [at, root] of denyRoots(config, realMemo, statMemo, canonMemo).entries()) {
			let canonicalRoot: string;
			try {
				canonicalRoot = canonicalize(root, undefined, realMemo, statMemo, canonMemo);
			} catch {
				return { allowed: false, reason: "a protected location could not be evaluated" };
			}
			if (innerDenyRoots !== undefined && isInside(target, canonicalRoot)) {
				innerDenyRoots.push(canonicalRoot);
			}
			if (!isInside(canonicalRoot, target)) continue;
			// The exception is for the home root only (the first deny root), per root: every other deny root still refuses a path inside it.
			if (read && at === 0 && homeSkillsRead(target, base, config, realMemo, statMemo, canonMemo)) continue;
			// An allowed folder lifts the one root it sits in; any other root that holds the target, or sits inside the folder, still refuses.
			const folder = folders.find((f) => f.at === at && isInside(f.entry, target));
			if (folder === undefined) return { allowed: false, reason: "that location holds credentials or application data and is protected" };
			const refusal = allowedNameRefusal(folder.entry, target, base, write);
			if (refusal !== undefined) return { allowed: false, reason: refusal };
		}
		return { allowed: true };
	} catch (error) {
		return { allowed: false, reason: error instanceof PathRefused ? `path refused: ${error.message}` : "the path could not be evaluated" };
	}
}

/** Decide whether a tool may touch `path`. Any failure to evaluate the path is a refusal. */
export function checkPath(path: unknown, cwd: string | undefined, config: GuardConfig, write = false): PathVerdict {
	return evaluate(path, cwd, config, false, write);
}

/** checkPath for reading: also allows files under <home>/skills (the user's installed skills), secrets excluded. Writes never use it. */
export function checkRead(path: unknown, cwd: string | undefined, config: GuardConfig): PathVerdict {
	return evaluate(path, cwd, config, true);
}

/**
 * Single-pass directory-root `checkRead` that also collects any canonical deny roots contained inside `path`,
 * avoiding a duplicate `denyRoots()` + `canonicalize()` pass on every `LayerStore.scanProject()` call.
 */
export function checkReadWithInnerDenyRoots(
	path: unknown,
	cwd: string | undefined,
	config: GuardConfig,
	opts?: { targetAlreadyCanonical?: boolean },
): { verdict: PathVerdict; innerDenyRoots: string[] } {
	const innerDenyRoots: string[] = [];
	const verdict = evaluate(path, cwd, config, true, false, innerDenyRoots, opts?.targetAlreadyCanonical === true);
	return { verdict, innerDenyRoots: verdict.allowed ? innerDenyRoots : [] };
}

/**
 * Async parallel equivalent of `checkReadWithInnerDenyRoots()` that resolves deny roots concurrently via `fsp.realpath`.
 */
export async function checkReadWithInnerDenyRootsAsync(
	path: unknown,
	cwd: string | undefined,
	config: GuardConfig,
	opts?: { targetAlreadyCanonical?: boolean },
): Promise<{ verdict: PathVerdict; innerDenyRoots: string[] }> {
	const innerDenyRoots: string[] = [];
	try {
		if (typeof path !== "string") return { verdict: { allowed: false, reason: "the path argument is missing or not text" }, innerDenyRoots: [] };
		const realMemo = new Map<string, Promise<string>>();
		const statMemo = new Map<string, Promise<Stats | null>>();
		const canonMemo = new Map<string, Promise<string>>();
		const profile = config.profile ?? homedir();
		const pi = join(profile, ".pi");
		const agent = piAgentDir(profile);
		const resolvedPi = resolve(pi);
		const resolvedAgent = resolve(agent);
		const samePiAgent = samePath(resolvedPi, resolvedAgent);
		const rawCandidates = [config.home, pi, join(profile, ".ssh"), join(profile, ".claude"), ...(samePiAgent ? [] : [agent]), ...config.deny];
		const [target, resolvedCandidates] = await Promise.all([
			opts?.targetAlreadyCanonical === true ? Promise.resolve(path) : canonicalizeAsync(path, cwd, realMemo, statMemo, canonMemo),
			Promise.all(
				rawCandidates.map((root) =>
					canonicalizeAsync(root, undefined, realMemo, statMemo, canonMemo).then(
						(value) => ({ ok: true as const, value }),
						() => ({ ok: false as const }),
					),
				),
			),
		]);
		const lastSep = Math.max(target.lastIndexOf("/"), target.lastIndexOf("\\"));
		const base = lastSep < 0 ? target : target.slice(lastSep + 1);
		if (matchesSecretName(ENV_BASENAME, base)) {
			return { verdict: { allowed: false, reason: "environment files (.env) are not accessible to tools" }, innerDenyRoots: [] };
		}
		const folders = allowedFolders(config);
		let piContainsAgent = samePiAgent;
		if (!piContainsAgent) {
			const piEntry = resolvedCandidates[1]!;
			const agentEntry = resolvedCandidates[4]!;
			piContainsAgent = piEntry.ok && agentEntry.ok ? isInside(piEntry.value, agentEntry.value) : isInside(resolvedPi, resolvedAgent);
		}
		const resolvedRoots =
			!samePiAgent && piContainsAgent
				? [...resolvedCandidates.slice(0, 4), ...resolvedCandidates.slice(5)]
				: resolvedCandidates;
		for (let at = 0; at < resolvedRoots.length; at += 1) {
			const entry = resolvedRoots[at]!;
			if (!entry.ok) {
				return { verdict: { allowed: false, reason: "a protected location could not be evaluated" }, innerDenyRoots: [] };
			}
			const canonicalRoot = entry.value;
			if (isInside(target, canonicalRoot)) {
				innerDenyRoots.push(canonicalRoot);
			}
			if (!isInside(canonicalRoot, target)) continue;
			if (at === 0 && (await homeSkillsReadAsync(target, base, config, realMemo, statMemo, canonMemo))) continue;
			const folder = folders.find((f) => f.at === at && isInside(f.entry, target));
			if (folder === undefined) {
				return { verdict: { allowed: false, reason: "that location holds credentials or application data and is protected" }, innerDenyRoots: [] };
			}
			const refusal = allowedNameRefusal(folder.entry, target, base, false);
			if (refusal !== undefined) return { verdict: { allowed: false, reason: refusal }, innerDenyRoots: [] };
		}
		return { verdict: { allowed: true }, innerDenyRoots };
	} catch (error) {
		return {
			verdict: { allowed: false, reason: error instanceof PathRefused ? `path refused: ${error.message}` : "the path could not be evaluated" },
			innerDenyRoots: [],
		};
	}
}

/** The environment a shell child receives: the allowlist only, nothing inherited. */
export function shellEnv(config: GuardConfig, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const names = [...ENV_ALLOW, ...(process.platform === "win32" ? ENV_ALLOW_WINDOWS : []), ...config.shellEnvAllow];
	const env: Record<string, string> = {};
	for (const name of names) {
		const value = source[name];
		if (value !== undefined) env[name] = value;
	}
	return { ...env, ...ENV_FIXED };
}

export const GUARD_HASH_MAX_BYTES = 32 * 1024 * 1024;
const HASH_TOO_LARGE = "too-large";

const hashFile = (path: string): string => {
	const fd = openSync(path, "r");
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > GUARD_HASH_MAX_BYTES) return HASH_TOO_LARGE;
		const hasher = createHash("sha256");
		const buf = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, st.size)));
		let total = 0;
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n === 0) break;
			total += n;
			if (total > GUARD_HASH_MAX_BYTES) return HASH_TOO_LARGE;
			hasher.update(buf.subarray(0, n));
		}
		return hasher.digest("hex");
	} finally {
		closeSync(fd);
	}
};

export interface Guard {
	extension: Extension;
	/** Provide the opened harness, which the liveness check reads task records through. */
	bindHarness(harness: Pick<HarnessType, "getTask">): void;
	shellPrepare: BashPrepare;
	/** The current guard configuration; /conclave undo reads the home and the path rules from it. */
	config(): GuardConfig;
	/** The base tools, built so that the shell tool takes its environment from this guard. */
	tools(): ToolRegistration[];
}

// Bounds on the read records. Dropping one only means a later write asks for a fresh read, so it fails closed.
export const MAX_PATHS = 2_000;
export const MAX_CONVERSATIONS = 64;
export const MAX_PENDING = 256;

/** Drop the oldest entries of a Map until at most `max` remain. */
export function trim(map: Map<unknown, unknown>, max: number): void {
	for (const key of map.keys()) {
		if (map.size <= max) return;
		map.delete(key);
	}
}

export function createGuard(deps: GuardDeps): Guard {
	let harness: Pick<HarnessType, "getTask"> | undefined;
	// conversation -> path key -> content hash at the last read or own write
	const seen = new Map<number, Map<string, string>>();
	// hash taken before a read runs, recorded only if the read succeeds, so a change during the read is caught later
	const pending = new Map<string, { id: number; key: string; hash: string }>();
	// call.id -> immutable PolicyContext captured during beforeTool so afterTool uses the exact same decision snapshot
	const callPolicies = new Map<string, { cwd?: string; canonicalPath?: string; inPlace: boolean; vesperia: boolean }>();
	const keyOf = (path: unknown, cwd: string | undefined): string => {
		const key = canonicalize(String(path), cwd);
		return process.platform === "win32" || process.platform === "darwin" ? key.toLowerCase() : key;
	};
	const hashIfFile = (path: string): string | undefined => {
		try { return statSync(path).isFile() ? hashFile(path) : undefined; } catch { return undefined; }
	};
	const remember = (id: number, key: string, hash: string): void => {
		if (hash === HASH_TOO_LARGE) return;
		const map = seen.get(id) ?? new Map<string, string>();
		seen.delete(id);
		seen.set(id, map); // most recently used last
		map.delete(key);
		map.set(key, hash);
		trim(map, MAX_PATHS);
		trim(seen, MAX_CONVERSATIONS);
	};
	/** Why a write or edit to this path must wait for a read; undefined when it may go ahead. */
	const readFirst = (id: number, path: unknown, cwd: string | undefined): string | undefined => {
		const target = canonicalize(String(path), cwd);
		let isFile = false;
		try { isFile = statSync(target).isFile(); } catch { return undefined; } // does not exist: a new file
		if (!isFile) return undefined;
		const known = seen.get(id)?.get(keyOf(path, cwd));
		if (known === undefined) return "that file exists and has not been read in this conversation; read it first";
		const current = hashIfFile(target);
		if (current === HASH_TOO_LARGE) return "that file exceeds the 32 MiB write-verification cap";
		return current === known ? undefined : "that file changed since it was read; read it again";
	};

	/** True when the recorded Vesperia child is this conversation. An unreadable record means no. */
	const isVesperia = async (id: number): Promise<boolean> => {
		try { return (await deps.pipeline?.())?.vesperia === id; } catch { return false; }
	};

	const writerDenied = async(conversationId: number): Promise<string | undefined> => {
		let state: PipelineState | undefined;
		try {
			state = deps.pipeline ? await deps.pipeline() : undefined;
		} catch {
			return "the Conclave state could not be read, so writes are paused (fail closed)";
		}
		if (state?.vesperia !== undefined && conversationId === state.vesperia) return undefined;
		if (conversationId !== ROOT) return "only the root conversation or the Vesperia child may write or run commands";
		if (state?.taskId !== undefined) {
			if (harness === undefined) return "the guard is not bound to a harness, so a live Conclave pipeline cannot be ruled out";
			if (await isTaskLive(harness, state.taskId)) return "a Conclave pipeline is running or paused; use /conclave cancel to stop it before writing from the root";
		}
		// F3: reports are untrusted data. A turn made only of reports may not write or run commands until the user sends something.
		try {
			if (deps.reportOnly && (await deps.reportOnly())) return "this turn was started by Conclave reports, which are untrusted data; send a message to allow writes and commands";
		} catch {
			return "the turn's origin could not be read, so writes are paused (fail closed)";
		}
		return undefined;
	};

	/** Walk up from `cwd` looking for the enclosing `.git` root, stopping before filesystem root or `profile`. */
	const enclosingGitRoot = (cwd: string, profile: string): string | undefined => {
		let profReal: string;
		try { profReal = canonicalize(profile); } catch { profReal = resolve(profile); }
		let cur = canonicalize(cwd);
		for (;;) {
			if (parse(cur).root === cur || samePath(cur, profReal)) return undefined;
			if (existsSync(join(cur, ".git"))) return cur;
			const parent = dirname(cur);
			if (parent === cur) return undefined;
			cur = parent;
		}
	};

	/** Canonicalize explicitly configured `guard.extraRoots`, filtering out any entry that fails safety rules or symlinks into protected dirs. */
	const validExtraRoots = (config: GuardConfig): string[] => {
		if (!config.extraRoots || config.extraRoots.length === 0) return [];
		const profile = config.profile ?? homedir();
		const barred = [config.home, join(profile, ".ssh"), join(profile, ".claude"), join(profile, ".pi"), piAgentDir(profile)];
		const out: string[] = [];
		for (const entry of config.extraRoots) {
			if (extraRootProblem(entry, config.deny, config.allow, profile, config.home) !== undefined) continue;
			try {
				const real = canonicalize(entry);
				if (parse(real).root === real || samePath(real, canonicalize(profile))) continue;
				const hitsBarred = barred.some((b) => {
					try { return isInside(canonicalize(b), real); } catch { return isInside(resolve(b), real); }
				});
				if (!hitsBarred) out.push(real);
			} catch { /* ignore unreadable extra root */ }
		}
		return out;
	};

	// Child conversations (Conclave members): flexible read scope + authorized extraRoots while preserving denyRoots & Workspace isolation.
	const contained = (path: unknown, cwd: string | undefined, config: GuardConfig, isRead: boolean, inWorkspace: boolean): PathVerdict => {
		try {
			if (cwd === undefined || cwd === "") return { allowed: false, reason: "this conversation has no working directory, so file access is refused" };
			if (typeof path !== "string") return { allowed: false, reason: "the path argument is missing or not text" };
			const target = canonicalize(path, cwd);
			if (isInside(canonicalize(cwd), target)) return { allowed: true };
			const extra = validExtraRoots(config);
			if (isRead) {
				const scope = config.childReadScope ?? "project";
				if (scope === "anywhere") return { allowed: true };
				if (scope === "project") {
					const gitRoot = enclosingGitRoot(cwd, config.profile ?? homedir());
					if (gitRoot !== undefined && isInside(gitRoot, target)) return { allowed: true };
				}
				if (extra.some((root) => isInside(root, target))) return { allowed: true };
				if (allowedFolders(config).some((folder) => isInside(folder.entry, target))) return { allowed: true };
			} else if (!inWorkspace && extra.some((root) => isInside(root, target))) {
				return { allowed: true };
			}
			// A shell in WSL shows a Windows path as /mnt/<drive>/...; file tools want the Windows form.
			const wsl = process.platform === "win32" ? /^\/mnt\/([a-z])\/(.*)$/iu.exec(path) : null;
			const scopeHint = isRead ? " (expand with conclave.readScope or guard.extraRoots)" : " (expand in-place with guard.extraRoots)";
			return {
				allowed: false,
				reason: `this conversation may only ${isRead ? "read" : "touch"} files under its working directory${scopeHint}${wsl === null ? "" : `; ${path} is the Linux view of ${wsl[1]!.toUpperCase()}:\\${wsl[2]!.replaceAll("/", "\\")}, use that form`}`,
			};
		} catch {
			return { allowed: false, reason: "the path could not be evaluated" };
		}
	};

	const shellPrepare: BashPrepare = (execution) => {
		execution.inheritEnv = false;
		execution.env = shellEnv(deps.config());
		// A plain Workspace has no repository: git must not find the one above it.
		const ceiling = deps.workspace?.ceiling(execution.cwd);
		if (ceiling !== undefined) execution.env.GIT_CEILING_DIRECTORIES = ceiling;
	};

	const beforeTool = async (call: { name: string; id?: string; arguments: unknown }, api: HookApi, context?: Context) => {
		const config = deps.config();
		const args = (call.arguments ?? {}) as Record<string, unknown>;
		const id = api.conversationId as number;
		const snapCtx = context ?? ctx;
		const signal = snapCtx.abortSignal;
		signal?.throwIfAborted();
		let cwd: string | undefined;
		let canonicalPath: string | undefined;
		// Depth <= 1 defense-in-depth: child conversations can NEVER invoke subagent spawn tools.
		if (id !== (ROOT as number) && SPAWN_TOOLS.has(call.name)) {
			return { block: `blocked by guard: MaxDepthBounded: child conversation ${id} may not invoke spawn tool '${call.name}'` };
		}
		// Fail-closed Runtime Capability Firewall & Symlink-Proof Single-Writer lease enforcement
		// (enforces read-only allow-list at dispatch without stripping write tools from forked-prefix scouts' LLM `tools` schema).
		if (deps.agentTree !== undefined) {
			const agentId = id === (ROOT as number) ? "root" : deps.agentTree.agentIdForConversation(id);
			if (agentId === undefined) {
				if (id !== (ROOT as number) && !isReadOnlyTool(call.name)) {
					return { block: `blocked by guard: child conversation ${id} is unbound and cannot run mutating tool '${call.name}'` };
				}
			} else {
				const nonReadOnly = !isReadOnlyTool(call.name);
				if (nonReadOnly && cwd === undefined) {
					try { cwd = (await api.snapshot(AgentDoc, api.conversationId, snapCtx))?.cwd; } catch (err) {
						if (signal?.aborted) throw err;
						cwd = undefined;
					}
					signal?.throwIfAborted();
				}
				let rawBranch: string | undefined;
				if (nonReadOnly) {
					if (PATH_TOOLS.has(call.name) && typeof args.path === "string" && args.path.trim() !== "") {
						try {
							canonicalPath = canonicalize(args.path, cwd);
						} catch (error) {
							return { block: `blocked by guard: ${error instanceof PathRefused ? error.message : "the path could not be evaluated"}` };
						}
						if (id !== (ROOT as number) && !deps.workspace?.has(id) && validExtraRoots(config).some((r) => isInside(r, canonicalPath!))) {
							rawBranch = deps.branchKeyFor?.(cwd) ?? cwd;
						} else {
							rawBranch = canonicalPath;
						}
					} else {
						rawBranch = deps.branchKeyFor?.(cwd) ?? cwd;
					}
				}
				const branchKey = rawBranch !== undefined && rawBranch !== "" ? canonicalizeBranchKey(rawBranch, cwd) : undefined;
				const cap = deps.agentTree.checkToolDispatch(agentId, call.name, branchKey === undefined ? undefined : { branchKey });
				if (!cap.allowed) return { block: `blocked by guard: ${cap.reason}` };
			}
		}
		if (PATH_TOOLS.has(call.name)) {
			if (cwd === undefined) {
				try { cwd = (await api.snapshot(AgentDoc, api.conversationId, snapCtx))?.cwd; } catch (err) {
					if (signal?.aborted) throw err;
					cwd = undefined;
				}
				signal?.throwIfAborted();
			}
			const verdict = call.name === "read" ? checkRead(args.path, cwd, config) : checkPath(args.path, cwd, config, WRITE_TOOLS.has(call.name));
			if (!verdict.allowed) return { block: `blocked by guard: ${verdict.reason}` };
			if (canonicalPath === undefined) {
				try {
					canonicalPath = canonicalize(String(args.path), cwd);
				} catch (error) {
					return { block: `blocked by guard: ${error instanceof PathRefused ? error.message : "the path could not be evaluated"}` };
				}
			}
			if (call.name === "read") {
				if (deps.verifySkillRead !== undefined) {
					const skillCheck = deps.verifySkillRead(canonicalPath);
					if (!skillCheck.ok) return { block: `blocked by guard: ${skillCheck.reason}` };
				} else if (deps.skills !== undefined) {
					const skillRes = verifySkillReadHash(deps.skills(), canonicalPath, hashIfFile(canonicalPath));
					if (!skillRes.allowed) return { block: `blocked by guard: ${skillRes.reason}` };
				}
			}
			if (id !== (ROOT as number)) {
				const inside = contained(canonicalPath, cwd, config, call.name === "read", deps.workspace?.has(id) === true);
				if (!inside.allowed) return { block: `blocked by guard: ${inside.reason}` };
			}
		}
		if (WRITE_TOOLS.has(call.name) || SHELL_TOOLS.has(call.name) || call.name === "codemode") {
			const denied = await writerDenied(id);
			if (denied !== undefined) return { block: `blocked by guard: ${denied}` };
		}
		if (SHELL_TOOLS.has(call.name) && killsProcess(args.command)) return { block: "blocked by guard: process-kill commands are not allowed from the agent" };
		if (SHELL_TOOLS.has(call.name)) {
			if (cwd === undefined) {
				try { cwd = (await api.snapshot(AgentDoc, api.conversationId, snapCtx))?.cwd; } catch (err) {
					if (signal?.aborted) throw err;
					cwd = undefined;
				}
				signal?.throwIfAborted();
			}
			const refusal = shellPathRefusal(args.command, cwd, config);
			if (refusal !== undefined) return { block: `blocked by guard: ${refusal}` };
		}
		if (WRITE_TOOLS.has(call.name)) {
			const refusal = readFirst(id, canonicalPath ?? args.path, cwd);
			if (refusal !== undefined) return { block: `blocked by guard: ${refusal}` };
		}
		// Every block check has passed. In place, a Vesperia write or edit saves the pre-image first (a Workspace run has the CAS instead); a storage error never stops the call.
		const inPlace = !deps.workspace?.has(id);
		const vesperia = (WRITE_TOOLS.has(call.name) || SHELL_TOOLS.has(call.name)) ? await isVesperia(id) : false;
		if (call.id !== undefined) {
			callPolicies.set(call.id, { cwd, canonicalPath, inPlace, vesperia });
			trim(callPolicies, MAX_PENDING);
		}
		if (WRITE_TOOLS.has(call.name) && cwd !== undefined && inPlace && vesperia) {
			const path = canonicalPath ?? canonicalize(String(args.path), cwd);
			const key = keyOf(path, cwd);
			try { capture(config.home, id, key, path, cwd); } catch (error) {
				// Fail open: the write goes ahead. Try to list the file as not restorable; if that fails too, warn.
				try { captureLost(config.home, id, key, path, cwd, error); } catch { deps.warn?.(`undo: could not save a copy of ${path}; /conclave undo will not list it`); }
			}
		}
		// countBash failing stays silent: a missing count only understates the bash calls in the undo preview.
		if (SHELL_TOOLS.has(call.name) && inPlace && vesperia) {
			try { countBash(config.home, id); } catch { /* fail open */ }
		}
		if (call.name === "read" && call.id !== undefined && canonicalPath !== undefined) {
			const hash = hashIfFile(canonicalPath);
			if (hash !== undefined && hash !== HASH_TOO_LARGE) {
				pending.set(call.id, { id, key: keyOf(canonicalPath, cwd), hash });
				trim(pending, MAX_PENDING);
			}
		}
		if (SHELL_TOOLS.has(call.name)) {
			const cap = Math.max(1, Math.ceil(config.shellTimeoutMs / 1000));
			const asked = typeof args.timeout === "number" && Number.isFinite(args.timeout) && args.timeout > 0 ? args.timeout : cap;
			return { arguments: { ...args, timeout: Math.min(asked, cap) } as never };
		}
		if (PATH_TOOLS.has(call.name) && canonicalPath !== undefined && args.path !== canonicalPath) {
			return { arguments: { ...args, path: canonicalPath } as never };
		}
		return undefined;
	};

	const afterTool = async (call: { name: string; id?: string; arguments: unknown }, result: { isError?: boolean }, api: HookApi) => {
		const entry = call.id === undefined ? undefined : pending.get(call.id);
		const snap = call.id === undefined ? undefined : callPolicies.get(call.id);
		if (call.id !== undefined) {
			pending.delete(call.id);
			callPolicies.delete(call.id);
		}
		// A failing bash command may have written files, so the Workspace checkpoint runs before the error return.
		const id = api.conversationId as number;
		const inPlace = snap !== undefined ? snap.inPlace : !deps.workspace?.has(id);
		if (!inPlace && (WRITE_TOOLS.has(call.name) || SHELL_TOOLS.has(call.name))) {
			let cwd = snap?.cwd;
			if (cwd === undefined) {
				try { cwd = (await api.snapshot(AgentDoc, api.conversationId, ctx))?.cwd; } catch { cwd = undefined; }
			}
			await deps.workspace!.after(id, call.name, ((call.arguments ?? {}) as Record<string, unknown>).path, cwd);
		}
		if (result.isError) return undefined;
		if (entry !== undefined) remember(entry.id, entry.key, entry.hash);
		if (WRITE_TOOLS.has(call.name)) {
			const args = (call.arguments ?? {}) as Record<string, unknown>;
			let cwd = snap?.cwd;
			if (cwd === undefined) {
				try { cwd = (await api.snapshot(AgentDoc, api.conversationId, ctx))?.cwd; } catch { cwd = undefined; }
			}
			let targetPath = snap?.canonicalPath;
			let pathKey: string | undefined;
			try {
				targetPath = targetPath ?? canonicalize(String(args.path), cwd);
				pathKey = keyOf(targetPath, cwd);
			} catch {
				targetPath = undefined;
				pathKey = undefined;
			}
			if (targetPath !== undefined && pathKey !== undefined) {
				const hash = hashIfFile(targetPath);
				if (hash !== undefined && hash !== HASH_TOO_LARGE) {
					remember(api.conversationId as number, pathKey, hash);
					const vesperia = snap !== undefined ? snap.vesperia : await isVesperia(id);
					if (inPlace && vesperia) try { recordPost(deps.config().home, api.conversationId as number, pathKey, hash); } catch { deps.warn?.("undo: could not record the final state of a written file; /conclave undo may skip it"); }
				}
			}
		}
		return undefined;
	};

	const read = createReadTool();
	const extension = defineExtension({
		name: "guard",
		wraps: [wrapTool(read, (tool) => ({ ...tool, replay: "safe" as const }))],
		hooks: [hook(ToolTask, { beforeTool, afterTool })],
	});

	return {
		extension,
		bindHarness(h) { harness = h; },
		shellPrepare,
		config: deps.config,
		tools() {
			return [read, createWriteTool(), createEditTool(), clipShellOutput(createBashTool({ prepare: shellPrepare }))] as ToolRegistration[];
		},
	};
}

/**
 * Every stored selection must list `guard` first. Returns the conversations that do not. The caller reconfigures
 * the root and refuses to use any other offender.
 */
export async function conversationsWithoutGuardFirst(harness: HarnessType): Promise<number[]> {
	const ids = await harness.commit(async (tx) => {
		const found: number[] = [];
		let cursor: Parameters<typeof tx.scanConversations>[2];
		for (;;) {
			const page = await tx.scanConversations({}, 100, cursor);
			for (const conversation of page.items) found.push(conversation.id as number);
			if (page.next === undefined) break;
			cursor = page.next;
		}
		return found;
	}, ctx);
	const bad: number[] = [];
	for (const id of ids) {
		const selection = (await harness.snapshot(AgentDoc, id as never, ctx))?.extensions;
		if (Array.isArray(selection) && selection[0] !== "guard") bad.push(id);
		if (selection !== undefined && !Array.isArray(selection) && selection.remove?.includes("guard")) bad.push(id);
	}
	return bad;
}
