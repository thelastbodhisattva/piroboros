import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonFile, writeJsonFile } from "./config.ts";
import { redactSensitive } from "./redact.ts";

// Self-updater for `piroboros update` (supports git checkouts and global npm/bun/pnpm installs).

export type PackageManager = "npm" | "bun" | "pnpm";
export const PACKAGE_MANAGERS: readonly PackageManager[] = ["npm", "bun", "pnpm"];

export interface UpdateOptions {
	check?: boolean;
	yes?: boolean;
	manager?: PackageManager;
}

export interface ExecResult {
	status: number | null;
	stdout: string;
	stderr: string;
	error?: Error;
}

export interface UpdateDeps {
	root?: string;
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	isTTY?: boolean;
	out?: (text: string) => void;
	err?: (text: string) => void;
	ask?: (question: string) => Promise<boolean>;
	exec?: (cmd: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => ExecResult;
	fetchLatest?: (packageName: string) => Promise<string | undefined>;
	hasCommand?: (name: string) => boolean;
}

export type InstallInfo =
	| { kind: "git"; root: string; name: string; version: string; manager: PackageManager; hasBuildScript: boolean }
	| { kind: "package"; root: string; name: string; version: string; manager: PackageManager };

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_REQUIREMENT = 2;

const DEPENDENCY_LOCKFILES = new Set(["package.json", "bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml"]);
const PKG_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/u;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

export const isValidPackageName = (name: string): boolean => PKG_NAME_RE.test(name);
export const isValidSemver = (version: string): boolean => SEMVER_RE.test(version.trim());

/** Compare two semver strings (`-1` if `a < b`, `0` if equal, `1` if `a > b`). */
export function compareSemver(a: string, b: string): number {
	const pa = SEMVER_RE.exec(a.trim());
	const pb = SEMVER_RE.exec(b.trim());
	if (pa === null || pb === null) return a.localeCompare(b);
	for (let i = 1; i <= 3; i += 1) {
		const diff = Number(pa[i]) - Number(pb[i]);
		if (diff !== 0) return diff > 0 ? 1 : -1;
	}
	const preA = pa[4];
	const preB = pb[4];
	if (preA === undefined && preB === undefined) return 0;
	if (preA === undefined) return 1;
	if (preB === undefined) return -1;
	const partsA = preA.split(".");
	const partsB = preB.split(".");
	const len = Math.max(partsA.length, partsB.length);
	for (let i = 0; i < len; i += 1) {
		const x = partsA[i];
		const y = partsB[i];
		if (x === undefined) return -1;
		if (y === undefined) return 1;
		const numX = /^\d+$/u.test(x);
		const numY = /^\d+$/u.test(y);
		if (numX && numY) {
			const diff = Number(x) - Number(y);
			if (diff !== 0) return diff > 0 ? 1 : -1;
		} else if (numX !== numY) {
			return numX ? -1 : 1;
		} else if (x !== y) {
			return x < y ? -1 : 1;
		}
	}
	return 0;
}

/** Split `git status --porcelain` lines into tracked modifications and untracked paths. */
export function parseGitPorcelain(stdout: string): { tracked: string[]; untracked: string[] } {
	const tracked: string[] = [];
	const untracked: string[] = [];
	for (const line of stdout.split(/\r?\n/u)) {
		if (line.trim() === "") continue;
		if (line.startsWith("?? ")) untracked.push(line.slice(3));
		else tracked.push(line.slice(3).trim() || line);
	}
	return { tracked, untracked };
}

function quoteCmdArg(arg: string): string {
	if (/[\r\n\0]/u.test(arg)) {
		throw new Error("command argument contains disallowed control characters");
	}
	if (arg !== "" && /^[A-Za-z0-9._:@/\\-]+$/u.test(arg)) return arg;
	return `"${arg.replace(/"/gu, '\\"').replace(/%/gu, "%%")}"`;
}

/** Build a `cmd.exe /d /s /c` invocation for Windows `.cmd` wrappers without Node's shell option. */
export function buildWindowsCmdInvocation(
	cmd: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): { bin: string; argv: string[] } {
	const wrapper = `${cmd}.cmd`;
	if (/[\r\n\0]/u.test(wrapper)) {
		throw new Error("command name contains disallowed control characters");
	}
	const cmdLine = [wrapper, ...args.map(quoteCmdArg)].join(" ");
	return {
		bin: env.ComSpec || "cmd.exe",
		argv: ["/d", "/s", "/c", `"${cmdLine}"`],
	};
}

export function defaultExec(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): NonNullable<UpdateDeps["exec"]> {
	return (cmd, args, options) => {
		const useCmdWrapper = platform === "win32" && (cmd === "npm" || cmd === "pnpm");
		let bin = cmd;
		let spawnArgs = [...args];
		if (useCmdWrapper) {
			try {
				const built = buildWindowsCmdInvocation(cmd, args, env);
				bin = built.bin;
				spawnArgs = built.argv;
			} catch (error) {
				return { status: null, stdout: "", stderr: "", error: error instanceof Error ? error : new Error(String(error)) };
			}
		}
		const res = spawnSync(bin, spawnArgs, {
			cwd: options?.cwd,
			env,
			encoding: "utf8",
			windowsHide: true,
			timeout: options?.timeoutMs ?? 120_000,
			...(useCmdWrapper ? { windowsVerbatimArguments: true } : {}),
		});
		return {
			status: res.status,
			stdout: res.stdout ?? "",
			stderr: res.stderr ?? "",
			...(res.error === undefined ? {} : { error: res.error }),
		};
	};
}

type ExecFn = (cmd: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => ExecResult | Promise<ExecResult>;

function defaultExecAsync(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): ExecFn {
	return (cmd, args, options) =>
		new Promise<ExecResult>((resolvePromise) => {
			const useCmdWrapper = platform === "win32" && (cmd === "npm" || cmd === "pnpm");
			let bin = cmd;
			let spawnArgs = [...args];
			if (useCmdWrapper) {
				try {
					const built = buildWindowsCmdInvocation(cmd, args, env);
					bin = built.bin;
					spawnArgs = built.argv;
				} catch (error) {
					resolvePromise({ status: null, stdout: "", stderr: "", error: error instanceof Error ? error : new Error(String(error)) });
					return;
				}
			}
			let stdout = "";
			let stderr = "";
			let settled = false;
			const child = spawn(bin, spawnArgs, {
				cwd: options?.cwd,
				env,
				windowsHide: true,
				stdio: ["ignore", "pipe", "pipe"],
				...(useCmdWrapper ? { windowsVerbatimArguments: true } : {}),
			});
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				try {
					child.kill();
				} catch {
					// ignore kill failure
				}
				resolvePromise({ status: null, stdout, stderr, error: new Error("command timed out") });
			}, options?.timeoutMs ?? 120_000);
			timer.unref();
			child.stdout?.setEncoding("utf8");
			child.stderr?.setEncoding("utf8");
			child.stdout?.on("data", (d: string) => {
				stdout += d;
			});
			child.stderr?.on("data", (d: string) => {
				stderr += d;
			});
			child.on("error", (error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolvePromise({ status: null, stdout, stderr, error });
			});
			child.on("close", (code) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolvePromise({ status: code, stdout, stderr });
			});
		});
}

export function defaultHasCommand(exec: NonNullable<UpdateDeps["exec"]>): (name: string) => boolean {
	return (name) => {
		const res = exec(name, ["--version"], { timeoutMs: 5_000 });
		return res.error === undefined && res.status === 0;
	};
}

function readPackageMeta(root: string): { name: string; version: string; hasBuildScript: boolean } {
	const raw = readJsonFile(join(root, "package.json"));
	const obj = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	const name = typeof obj.name === "string" && isValidPackageName(obj.name) ? obj.name : "piroboros";
	const version = typeof obj.version === "string" ? obj.version : "0.0.0";
	const scripts = typeof obj.scripts === "object" && obj.scripts !== null && !Array.isArray(obj.scripts) ? (obj.scripts as Record<string, unknown>) : {};
	return { name, version, hasBuildScript: typeof scripts.build === "string" && scripts.build !== "" };
}

/** Detect whether `root` is a git source checkout or an installed package, plus which package manager owns it. */
export function detectInstall(root: string, hasCommand: (name: string) => boolean, forcedManager?: PackageManager): InstallInfo {
	let realRoot = root;
	try {
		realRoot = realpathSync(root);
	} catch {
		// Keep logical root when realpath fails.
	}
	const { name, version, hasBuildScript } = readPackageMeta(realRoot);
	const inNodeModules = /[\\/]node_modules[\\/]/u.test(realRoot);
	if (!inNodeModules && existsSync(join(realRoot, ".git"))) {
		let manager: PackageManager;
		if (forcedManager !== undefined) manager = forcedManager;
		else if ((existsSync(join(realRoot, "bun.lock")) || existsSync(join(realRoot, "bun.lockb"))) && hasCommand("bun")) manager = "bun";
		else if (existsSync(join(realRoot, "pnpm-lock.yaml")) && hasCommand("pnpm")) manager = "pnpm";
		else manager = "npm";
		return { kind: "git", root: realRoot, name, version, manager, hasBuildScript };
	}
	let manager: PackageManager;
	if (forcedManager !== undefined) manager = forcedManager;
	else if (/[\\/]\.bun[\\/]|[\\/]bun[\\/]install[\\/]global/iu.test(realRoot)) manager = "bun";
	else if (/[\\/]pnpm[\\/]/iu.test(realRoot)) manager = "pnpm";
	else if (!hasCommand("npm") && hasCommand("bun")) manager = "bun";
	else manager = "npm";
	return { kind: "package", root: realRoot, name, version, manager };
}

export function execErrorText(res: ExecResult): string {
	if (res.error !== undefined) return redactSensitive(res.error.message);
	const text = (res.stderr || res.stdout || `exit code ${res.status ?? "unknown"}`).trim();
	return redactSensitive(text);
}

function summarizeDirtyPaths(paths: readonly string[]): string {
	const shown = paths.slice(0, 5).join(", ");
	return paths.length > 5 ? `${shown}, +${paths.length - 5} more` : shown;
}

async function inProgressGitOp(root: string, exec: ExecFn): Promise<string | undefined> {
	const dirRes = await exec("git", ["rev-parse", "--git-dir"], { cwd: root });
	if (dirRes.status !== 0) return undefined;
	const rawDir = dirRes.stdout.trim();
	if (rawDir === "") return undefined;
	const gitDir = isAbsolute(rawDir) ? rawDir : resolve(root, rawDir);
	const markers: ReadonlyArray<[string, string]> = [
		["MERGE_HEAD", "merge"],
		["REBASE_HEAD", "rebase"],
		["rebase-merge", "rebase"],
		["rebase-apply", "rebase"],
		["CHERRY_PICK_HEAD", "cherry-pick"],
	];
	for (const [file, label] of markers) {
		if (existsSync(join(gitDir, file))) return label;
	}
	return undefined;
}

async function updateGitCheckout(
	info: Extract<InstallInfo, { kind: "git" }>,
	options: UpdateOptions,
	ctx: {
		isTTY: boolean;
		out: (text: string) => void;
		err: (text: string) => void;
		ask?: (question: string) => Promise<boolean>;
		exec: ExecFn;
		hasCommand: (name: string) => boolean | Promise<boolean>;
	},
): Promise<number> {
	const { exec, out, err, ask, hasCommand } = ctx;
	const { root, version, manager, hasBuildScript } = info;
	if (!(await hasCommand("git"))) {
		err("piroboros update: git was not found on PATH.\n");
		return EXIT_REQUIREMENT;
	}

	const op = await inProgressGitOp(root, exec);
	if (op !== undefined) {
		err(`piroboros update: a git ${op} is already in progress. Finish or abort it before updating.\n`);
		return EXIT_FAILURE;
	}

	const branchRes = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root });
	if (branchRes.status !== 0) {
		err(`piroboros update: could not determine current git branch (${execErrorText(branchRes)}).\n`);
		return EXIT_FAILURE;
	}
	const branch = branchRes.stdout.trim();
	if (branch === "HEAD" || branch === "") {
		err("piroboros update: repository is on a detached HEAD. Check out a branch (for example `git checkout main`) before updating.\n");
		return EXIT_FAILURE;
	}

	let upstream = "";
	const upRes = await exec("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { cwd: root });
	if (upRes.status === 0 && upRes.stdout.trim() !== "") {
		upstream = upRes.stdout.trim();
	} else {
		const fallback = `origin/${branch}`;
		const refRes = await exec("git", ["show-ref", "--verify", "--quiet", `refs/remotes/${fallback}`], { cwd: root });
		if (refRes.status === 0) upstream = fallback;
	}
	if (upstream === "" || !upstream.includes("/")) {
		err(`piroboros update: branch "${branch}" has no upstream tracking branch (for example origin/${branch}).\n`);
		return EXIT_FAILURE;
	}
	const slash = upstream.indexOf("/");
	const remote = upstream.slice(0, slash);
	const remoteBranch = upstream.slice(slash + 1);

	const statusRes = await exec("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: root });
	if (statusRes.status !== 0) {
		err(`piroboros update: failed to check git working tree (${execErrorText(statusRes)}).\n`);
		return EXIT_FAILURE;
	}
	const dirty = parseGitPorcelain(statusRes.stdout);
	const dirtyAll = [...dirty.tracked, ...dirty.untracked];
	const isDirty = dirtyAll.length > 0;
	if (!options.check && isDirty) {
		err(`piroboros update: working tree is not clean (${dirtyAll.length} uncommitted/untracked item(s): ${summarizeDirtyPaths(dirtyAll)}). Commit, stash, or clean local changes before updating.\n`);
		return EXIT_FAILURE;
	}

	const fetchRes = await exec("git", ["fetch", "--tags", "--quiet", "--", remote, remoteBranch], { cwd: root });
	if (fetchRes.status !== 0) {
		err(`piroboros update: git fetch ${remote} ${remoteBranch} failed (${execErrorText(fetchRes)}).\n`);
		return EXIT_FAILURE;
	}

	const localShaRes = await exec("git", ["rev-parse", "HEAD"], { cwd: root });
	const remoteShaRes = await exec("git", ["rev-parse", upstream], { cwd: root });
	const countRes = await exec("git", ["rev-list", "--left-right", "--count", `HEAD...${upstream}`], { cwd: root });
	if (localShaRes.status !== 0 || remoteShaRes.status !== 0 || countRes.status !== 0) {
		err("piroboros update: could not compare local HEAD with upstream.\n");
		return EXIT_FAILURE;
	}
	const localSha = localShaRes.stdout.trim();
	const remoteSha = remoteShaRes.stdout.trim();
	const [aheadRaw = "0", behindRaw = "0"] = countRes.stdout.trim().split(/\s+/u);
	const ahead = Number(aheadRaw);
	const behind = Number(behindRaw);
	const shortLocal = localSha.slice(0, 7);
	const shortRemote = remoteSha.slice(0, 7);

	if (behind === 0 && ahead === 0) {
		out(`piroboros v${version} (${branch}@${shortLocal}) is already up to date.\n`);
		if (options.check && isDirty) {
			out(`warning: working tree has ${dirtyAll.length} uncommitted/untracked item(s).\n`);
		}
		return EXIT_OK;
	}
	if (behind === 0 && ahead > 0) {
		out(`piroboros v${version} (${branch}@${shortLocal}) is ${ahead} commit(s) ahead of ${upstream}; nothing to pull.\n`);
		return EXIT_OK;
	}
	if (behind > 0 && ahead > 0) {
		err(`piroboros update: branch "${branch}" has diverged from ${upstream} (${ahead} ahead, ${behind} behind). Reconcile manually (for example git pull --rebase) before updating.\n`);
		return EXIT_FAILURE;
	}

	const logRes = await exec("git", ["log", "--oneline", "-n", "10", `HEAD..${upstream}`], { cwd: root });
	const commitLines = logRes.status === 0 ? logRes.stdout.trim().split(/\r?\n/u).filter((l) => l !== "") : [];
	out(`Update available for piroboros v${version} (${branch}: ${shortLocal} -> ${shortRemote}, ${behind} commit${behind === 1 ? "" : "s"}):\n`);
	for (const line of commitLines) out(`  ${line}\n`);
	if (behind > commitLines.length && commitLines.length > 0) out(`  ... and ${behind - commitLines.length} more\n`);

	if (options.check) {
		if (isDirty) {
			out(`warning: working tree has ${dirtyAll.length} uncommitted/untracked item(s) (${summarizeDirtyPaths(dirtyAll)}); clean them before running "piroboros update".\n`);
		}
		out('Run "piroboros update" to apply.\n');
		return EXIT_OK;
	}

	if (!options.yes && ctx.isTTY && ask !== undefined) {
		if (!(await ask(`Apply this update (${behind} commit${behind === 1 ? "" : "s"})?`))) {
			out("update cancelled; nothing was changed\n");
			return EXIT_FAILURE;
		}
	}

	const pullRes = await exec("git", ["pull", "--ff-only", "--", remote, remoteBranch], { cwd: root });
	if (pullRes.status !== 0) {
		err(`piroboros update: git pull --ff-only failed (${execErrorText(pullRes)}).\n`);
		return EXIT_FAILURE;
	}

	const diffRes = await exec("git", ["diff", "--name-only", `${localSha}..${remoteSha}`], { cwd: root });
	const changedFiles = diffRes.status === 0 ? diffRes.stdout.trim().split(/\r?\n/u).filter((f) => f !== "") : [];
	const needsInstall = !existsSync(join(root, "node_modules")) || changedFiles.some((f) => DEPENDENCY_LOCKFILES.has(f));

	if (needsInstall) {
		const installArgs =
			manager === "bun"
				? ["install", "--frozen-lockfile"]
				: manager === "pnpm"
					? ["install", "--frozen-lockfile"]
					: existsSync(join(root, "package-lock.json"))
						? ["ci"]
						: ["install"];
		out(`Syncing dependencies via ${manager} ${installArgs.join(" ")}...\n`);
		const instRes = await exec(manager, installArgs, { cwd: root, timeoutMs: 300_000 });
		if (instRes.status !== 0) {
			err(`piroboros update: dependency install failed (${execErrorText(instRes)}).\n`);
			return EXIT_FAILURE;
		}
	} else {
		out("Dependencies unchanged; skipping install.\n");
	}

	const needsBuild =
		hasBuildScript &&
		(existsSync(join(root, "dist")) || changedFiles.some((f) => f.startsWith("src/") || /^tsconfig.*\.json$/u.test(f)));
	if (needsBuild) {
		out("Building compiled dist/...\n");
		const localTsc = join(root, "node_modules", "typescript", "bin", "tsc");
		const buildRes = existsSync(localTsc)
			? await exec(process.execPath, [localTsc, "-p", "tsconfig.build.json"], { cwd: root, timeoutMs: 180_000 })
			: await exec(manager, ["run", "build"], { cwd: root, timeoutMs: 180_000 });
		if (buildRes.status !== 0) {
			err(`piroboros update: build failed (${execErrorText(buildRes)}).\n`);
			return EXIT_FAILURE;
		}
	}

	const updatedMeta = readPackageMeta(root);
	out(`Updated piroboros: v${version} (${shortLocal}) -> v${updatedMeta.version} (${shortRemote}).\n`);
	return EXIT_OK;
}

async function defaultFetchLatest(
	packageName: string,
	exec: ExecFn,
	hasCommand: (name: string) => boolean | Promise<boolean>,
): Promise<string | undefined> {
	if (!isValidPackageName(packageName)) return undefined;
	if (await hasCommand("npm")) {
		const viewRes = await exec("npm", ["view", packageName, "version"], { timeoutMs: 20_000 });
		if (viewRes.status === 0) {
			const ver = viewRes.stdout.trim();
			if (isValidSemver(ver)) return ver;
		}
	}
	try {
		const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(packageName)}/latest`, {
			signal: AbortSignal.timeout(10_000),
			headers: { accept: "application/json" },
		});
		if (!res.ok) return undefined;
		const data = (await res.json()) as { version?: unknown };
		return typeof data.version === "string" && isValidSemver(data.version) ? data.version.trim() : undefined;
	} catch {
		return undefined;
	}
}

async function updateInstalledPackage(
	info: Extract<InstallInfo, { kind: "package" }>,
	options: UpdateOptions,
	ctx: {
		isTTY: boolean;
		out: (text: string) => void;
		err: (text: string) => void;
		ask?: (question: string) => Promise<boolean>;
		exec: ExecFn;
		fetchLatest?: (packageName: string) => Promise<string | undefined>;
		hasCommand: (name: string) => boolean | Promise<boolean>;
	},
): Promise<number> {
	const { name, version, manager } = info;
	const { out, err, ask, exec, hasCommand } = ctx;
	if (!isValidPackageName(name)) {
		err(`piroboros update: invalid package name "${name}".\n`);
		return EXIT_FAILURE;
	}

	const rawLatest = ctx.fetchLatest !== undefined ? await ctx.fetchLatest(name) : await defaultFetchLatest(name, exec, hasCommand);
	const latest = rawLatest?.trim().replace(/^v/u, "");
	if (latest === undefined || !isValidSemver(latest)) {
		err(`piroboros update: could not determine the latest published version of ${name}.\n`);
		return EXIT_FAILURE;
	}

	if (compareSemver(latest, version) <= 0) {
		out(`piroboros v${version} is already up to date (latest: v${latest}).\n`);
		return EXIT_OK;
	}

	out(`Update available for ${name}: v${version} -> v${latest} (via ${manager}).\n`);
	if (options.check) {
		out(`Run "piroboros update" to install v${latest}.\n`);
		return EXIT_OK;
	}

	if (!options.yes && ctx.isTTY && ask !== undefined) {
		if (!(await ask(`Install ${name}@${latest} globally via ${manager}?`))) {
			out("update cancelled; nothing was changed\n");
			return EXIT_FAILURE;
		}
	}

	const spec = `${name}@${latest}`;
	const args = manager === "npm" ? ["install", "-g", spec] : ["add", "-g", spec];
	out(`Running ${manager} ${args.join(" ")}...\n`);
	const res = await exec(manager, args, { timeoutMs: 300_000 });
	if (res.status !== 0) {
		err(`piroboros update: ${manager} global update failed (${execErrorText(res)}).\n`);
		return EXIT_FAILURE;
	}
	out(`Updated ${name}: v${version} -> v${latest} (via ${manager}).\n`);
	return EXIT_OK;
}

/** Run `piroboros update` against a git checkout or an installed package. */
export async function runUpdate(options: UpdateOptions = {}, deps: UpdateDeps = {}): Promise<number> {
	const root = deps.root ?? dirname(dirname(fileURLToPath(import.meta.url)));
	const platform = deps.platform ?? process.platform;
	const env = deps.env ?? process.env;
	const isTTY = deps.isTTY ?? Boolean(process.stdout.isTTY);
	const out = deps.out ?? ((text: string) => process.stdout.write(text));
	const err = deps.err ?? ((text: string) => process.stderr.write(text));
	const exec = deps.exec ?? defaultExec(platform, env);
	const hasCommand = deps.hasCommand ?? defaultHasCommand(exec);

	const info = detectInstall(root, hasCommand, options.manager);
	if (info.kind === "git") {
		return updateGitCheckout(info, options, { isTTY, out, err, ask: deps.ask, exec, hasCommand });
	}
	return updateInstalledPackage(info, options, {
		isTTY,
		out,
		err,
		ask: deps.ask,
		exec,
		fetchLatest: deps.fetchLatest,
		hasCommand,
	});
}

/* --- cached non-blocking update check hint ------------------------------------------------------------ */

export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
const UPDATE_CACHE_FILE = "update-check.json";

export interface UpdateHint {
	current: string;
	latest: string;
	kind: "git" | "package";
	summary: string;
}

interface UpdateCacheRecord {
	checkedAt: number;
	current: string;
	latest?: string;
	kind: "git" | "package";
	available: boolean;
	summary?: string;
}

function readUpdateCache(home: string): UpdateCacheRecord | undefined {
	try {
		const raw = readJsonFile(join(home, UPDATE_CACHE_FILE));
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
		const obj = raw as Record<string, unknown>;
		if (typeof obj.checkedAt !== "number" || !Number.isFinite(obj.checkedAt) || typeof obj.current !== "string") return undefined;
		return {
			checkedAt: obj.checkedAt,
			current: obj.current,
			...(typeof obj.latest === "string" ? { latest: obj.latest } : {}),
			kind: obj.kind === "git" ? "git" : "package",
			available: obj.available === true,
			...(typeof obj.summary === "string" ? { summary: obj.summary } : {}),
		};
	} catch {
		return undefined;
	}
}

/** Return a cached update hint if `update-check.json` exists and still shows a newer version. */
export function readCachedUpdateHint(home: string, currentVersion?: string): UpdateHint | undefined {
	const rec = readUpdateCache(home);
	if (rec === undefined || !rec.available || rec.latest === undefined || rec.summary === undefined) return undefined;
	if (currentVersion !== undefined && compareSemver(rec.latest, currentVersion) <= 0 && rec.kind === "package") return undefined;
	return { current: rec.current, latest: rec.latest, kind: rec.kind, summary: rec.summary };
}

/**
 * Check cached update state immediately, or run a single quiet non-blocking background check once every 24h.
 * No-ops automatically under test runners and when `PIROBOROS_NO_UPDATE_CHECK=1`.
 */
export function scheduleUpdateCheck(
	home: string,
	onHint: (hint: UpdateHint) => void,
	deps: UpdateDeps & { force?: boolean; now?: number; manager?: PackageManager } = {},
): void {
	const env = deps.env ?? process.env;
	if (env.PIROBOROS_NO_UPDATE_CHECK === "1") return;
	if (deps.force !== true && (env.NODE_TEST_CONTEXT !== undefined || env.PIROBOROS_TEST === "1")) return;

	const now = deps.now ?? Date.now();
	const root = deps.root ?? dirname(dirname(fileURLToPath(import.meta.url)));
	const platform = deps.platform ?? process.platform;
	const { version: currentVersion } = readPackageMeta(root);

	const cached = readUpdateCache(home);
	if (cached !== undefined && now - cached.checkedAt < UPDATE_CHECK_TTL_MS && cached.current === currentVersion) {
		if (cached.available && cached.latest !== undefined && cached.summary !== undefined) {
			if (cached.kind === "package" && compareSemver(cached.latest, currentVersion) <= 0) return;
			onHint({ current: currentVersion, latest: cached.latest, kind: cached.kind, summary: cached.summary });
		}
		return;
	}

	const runAsync = async (): Promise<void> => {
		try {
			const exec: ExecFn = deps.exec ?? defaultExecAsync(platform, env);
			const hasCommand = deps.hasCommand ?? (async (name: string) => {
				const res = await exec(name, ["--version"], { timeoutMs: 5_000 });
				return res.error === undefined && res.status === 0;
			});
			const info = detectInstall(root, () => true, deps.manager);
			let outText = "";
			const ctx = {
				isTTY: false,
				out: (t: string) => { outText += t; },
				err: () => {},
				exec,
				hasCommand,
			};
			const code = info.kind === "git"
				? await updateGitCheckout(info, { check: true }, ctx)
				: await updateInstalledPackage(info, { check: true }, { ...ctx, fetchLatest: deps.fetchLatest });
			if (code !== EXIT_OK) return;
			let record: UpdateCacheRecord;
			const pkgMatch = /Update available for [^:]+:\s+v([^\s]+)\s+->\s+v([^\s]+)/u.exec(outText);
			const gitMatch = /Update available for piroboros v([^\s]+)\s+\([^:]+:\s+([a-f0-9]+)\s+->\s+([a-f0-9]+),\s+(\d+\s+commit[s]?)\)/iu.exec(outText);
			if (pkgMatch !== null) {
				const latest = pkgMatch[2]!;
				const summary = `Update available: v${info.version} -> v${latest}. Run "piroboros update" to install.`;
				record = { checkedAt: now, current: info.version, latest, kind: "package", available: true, summary };
				onHint({ current: info.version, latest, kind: "package", summary });
			} else if (gitMatch !== null) {
				const latest = gitMatch[3]!;
				const commits = gitMatch[4]!;
				const summary = `Update available: ${commits} behind upstream (${gitMatch[2]} -> ${latest}). Run "piroboros update".`;
				record = { checkedAt: now, current: info.version, latest, kind: "git", available: true, summary };
				onHint({ current: info.version, latest, kind: "git", summary });
			} else {
				record = { checkedAt: now, current: info.version, kind: info.kind, available: false };
			}
			writeJsonFile(join(home, UPDATE_CACHE_FILE), record);
		} catch {
			// Background update check failures stay silent.
		}
	};
	// Defer real subprocess/network update checks off the hot startup path; mocked tests run immediately.
	if (deps.exec === undefined && deps.fetchLatest === undefined && deps.hasCommand === undefined) {
		setTimeout(() => { void runAsync(); }, 1500).unref();
		return;
	}
	void runAsync();
}

