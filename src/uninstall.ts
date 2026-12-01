import { existsSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNotRealHomeInTests, ConfigError, homePaths, resolveHome, workspaceHomeHash, wsRootFor } from "./config.ts";
import { acquireLock, EXIT_LOCK_BUSY, LockBusyError, type HeldLock } from "./lock.ts";
import { canonicalize, isInside, samePath, segments } from "./paths.ts";
import {
	defaultExec, defaultHasCommand, detectInstall, execErrorText, isValidPackageName,
	type ExecResult, type InstallInfo, type PackageManager,
} from "./update.ts";

// Clean uninstaller for `piroboros uninstall`: removes global npm/bun/pnpm packages, PIROBOROS_HOME,
// and home-scoped workspaces while preserving git source checkouts. Static imports only so package
// deletion mid-run cannot break module resolution.

export interface UninstallOptions {
	dryRun?: boolean;
	yes?: boolean;
	keepData?: boolean;
	manager?: PackageManager;
}

export interface UninstallDeps {
	root?: string;
	home?: string;
	profile?: string;
	wsRoot?: string;
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	isTTY?: boolean;
	out?: (text: string) => void;
	err?: (text: string) => void;
	ask?: (question: string) => Promise<boolean>;
	exec?: (cmd: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => ExecResult;
	hasCommand?: (name: string) => boolean;
	exists?: (path: string) => boolean;
	rm?: (path: string) => void;
	isDirEmpty?: (path: string) => boolean;
}

export interface UninstallPlan {
	install: InstallInfo;
	packageCommand?: { cmd: PackageManager; args: readonly string[] };
	manualUnlinkCommand?: string;
	manualRemoveRootCommand?: string;
	home: string;
	homeExists: boolean;
	wsRoot: string;
	wsHomeDir: string;
	wsHomeExists: boolean;
	keepData: boolean;
}

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_REQUIREMENT = 2;

function validateWsRoot(rawWsRoot: string, profile: string): string {
	if (!isAbsolute(rawWsRoot)) {
		throw new ConfigError("wsroot_invalid", "workspace root must be an absolute path");
	}
	let wsRoot: string;
	try {
		wsRoot = canonicalize(rawWsRoot);
	} catch (error) {
		throw new ConfigError("wsroot_invalid", `workspace root cannot be used: ${(error as Error).message}`);
	}
	if (parse(wsRoot).root === wsRoot) {
		throw new ConfigError("wsroot_invalid", "workspace root must not be a filesystem root");
	}
	const profileRoot = canonicalize(profile);
	if (samePath(wsRoot, profileRoot)) {
		throw new ConfigError("wsroot_invalid", "workspace root must not be the profile directory");
	}
	const ssh = canonicalize(join(profile, ".ssh"));
	if (isInside(wsRoot, ssh)) {
		throw new ConfigError("wsroot_invalid", "workspace root must not contain the .ssh directory");
	}
	if (segments(wsRoot).includes(".ssh")) {
		throw new ConfigError("wsroot_invalid", "workspace root must not be inside a .ssh directory");
	}
	return wsRoot;
}

/** Resolve and validate every target path and package-manager command before removing anything. */
export function planUninstall(options: UninstallOptions = {}, deps: UninstallDeps = {}): UninstallPlan {
	const root = deps.root ?? dirname(dirname(fileURLToPath(import.meta.url)));
	const platform = deps.platform ?? process.platform;
	const env = deps.env ?? process.env;
	const profile = deps.profile ?? homedir();
	const exec = deps.exec ?? defaultExec(platform, env);
	const hasCommand = deps.hasCommand ?? defaultHasCommand(exec);
	const exists = deps.exists ?? existsSync;

	const home = deps.home !== undefined
		? resolveHome({ ...env, PIROBOROS_HOME: deps.home }, profile)
		: resolveHome(env, profile);
	const wsRoot = validateWsRoot(deps.wsRoot ?? wsRootFor(platform, env, profile), profile);
	const wsHomeDir = join(wsRoot, workspaceHomeHash(home));
	if (!isInside(wsRoot, wsHomeDir) || samePath(wsRoot, wsHomeDir)) {
		throw new ConfigError("wsroot_invalid", `workspace home path ${wsHomeDir} is invalid`);
	}

	const install = detectInstall(root, hasCommand, options.manager);
	const keepData = options.keepData === true;
	const homeExists = exists(home);
	const wsHomeExists = exists(wsHomeDir);

	if (install.kind === "package") {
		const args = install.manager === "npm" ? ["uninstall", "-g", install.name] : ["remove", "-g", install.name];
		return {
			install,
			packageCommand: { cmd: install.manager, args },
			home,
			homeExists,
			wsRoot,
			wsHomeDir,
			wsHomeExists,
			keepData,
		};
	}

	const manualUnlinkCommand = install.manager === "npm"
		? `npm unlink -g ${install.name}`
		: install.manager === "bun"
			? "bun unlink"
			: `pnpm unlink --global ${install.name}`;
	const manualRemoveRootCommand = platform === "win32"
		? `Remove-Item -Recurse -Force "${install.root}"`
		: `rm -rf "${install.root}"`;

	return {
		install,
		manualUnlinkCommand,
		manualRemoveRootCommand,
		home,
		homeExists,
		wsRoot,
		wsHomeDir,
		wsHomeExists,
		keepData,
	};
}

/** Format an uninstall plan for display before confirmation or dry-run exit. */
export function formatUninstallPlan(plan: UninstallPlan): string {
	const lines: string[] = [`piroboros v${plan.install.version} uninstall plan:`];
	if (plan.packageCommand !== undefined) {
		lines.push(`  Global package (${plan.packageCommand.cmd}): ${plan.packageCommand.cmd} ${plan.packageCommand.args.join(" ")}`);
	} else {
		lines.push(`  Source checkout (kept; remove manually): ${plan.install.root}`);
	}
	if (plan.keepData) {
		lines.push("  Data directories: kept (--keep-data)");
	} else {
		lines.push(`  Home directory: ${plan.home} (${plan.homeExists ? "exists" : "not present"})`);
		lines.push(`  Workspaces: ${plan.wsHomeDir} (${plan.wsHomeExists ? "exists" : "not present"})`);
	}
	return lines.join("\n");
}

/** Run `piroboros uninstall` safely against global installs, data directories, and source checkouts. */
export async function runUninstall(options: UninstallOptions = {}, deps: UninstallDeps = {}): Promise<number> {
	const platform = deps.platform ?? process.platform;
	const env = deps.env ?? process.env;
	const profile = deps.profile ?? homedir();
	const isTTY = deps.isTTY ?? Boolean(process.stdout.isTTY);
	const out = deps.out ?? ((text: string) => process.stdout.write(text));
	const err = deps.err ?? ((text: string) => process.stderr.write(text));
	const exec = deps.exec ?? defaultExec(platform, env);
	const hasCommand = deps.hasCommand ?? defaultHasCommand(exec);
	const exists = deps.exists ?? existsSync;
	const rm = deps.rm ?? ((path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	const isDirEmpty = deps.isDirEmpty ?? ((path: string) => {
		try {
			return readdirSync(path).length === 0;
		} catch {
			return false;
		}
	});

	let plan: UninstallPlan;
	try {
		plan = planUninstall(options, { ...deps, platform, env, profile, exec, hasCommand, exists });
	} catch (error) {
		err(`piroboros uninstall: ${error instanceof Error ? error.message : String(error)}\n`);
		return EXIT_REQUIREMENT;
	}

	out(`${formatUninstallPlan(plan)}\n`);
	if (options.dryRun) {
		out("Dry run: nothing was removed.\n");
		return EXIT_OK;
	}

	if (plan.packageCommand !== undefined && !isValidPackageName(plan.install.name)) {
		err(`piroboros uninstall: invalid package name "${plan.install.name}".\n`);
		return EXIT_FAILURE;
	}

	const willRemoveData = !plan.keepData && (plan.homeExists || plan.wsHomeExists);
	const hasAutoWork = plan.packageCommand !== undefined || willRemoveData;
	if (!hasAutoWork) {
		out("No installed package or piroboros data directories to remove.\n");
		if (plan.install.kind === "git") {
			out(`If linked globally, unlink with: ${plan.manualUnlinkCommand}\n`);
			out(`To delete the source directory manually: ${plan.manualRemoveRootCommand}\n`);
		}
		return EXIT_OK;
	}

	if (deps.rm === undefined && willRemoveData) {
		try {
			assertNotRealHomeInTests(plan.home, env, profile);
		} catch (error) {
			err(`piroboros uninstall: ${error instanceof Error ? error.message : String(error)}\n`);
			return EXIT_REQUIREMENT;
		}
		const underTest = env.NODE_TEST_CONTEXT !== undefined || env.PIROBOROS_TEST === "1";
		if (underTest && samePath(plan.wsRoot, canonicalize(wsRootFor(platform, process.env, homedir())))) {
			err("piroboros uninstall: refusing to touch real workspace root in tests\n");
			return EXIT_REQUIREMENT;
		}
	}

	let lock: HeldLock | undefined;
	if (willRemoveData && deps.exists === undefined && existsSync(homePaths(plan.home).lock)) {
		try {
			lock = acquireLock(homePaths(plan.home).lock);
		} catch (error) {
			if (error instanceof LockBusyError) {
				err(`piroboros: ${error.message}\n`);
				return EXIT_LOCK_BUSY;
			}
			throw error;
		}
	}

	try {
		if (!options.yes) {
			if (!isTTY || deps.ask === undefined) {
				err("piroboros uninstall: refusing to uninstall in non-interactive mode without --yes (-y). Re-run with --dry-run to preview or --yes to confirm.\n");
				return EXIT_REQUIREMENT;
			}
			if (!(await deps.ask("Proceed with uninstall?"))) {
				out("uninstall cancelled; nothing was removed\n");
				return EXIT_FAILURE;
			}
		}

		// Uninstall the global package first so data remains intact if the package manager fails.
		if (plan.packageCommand !== undefined) {
			const { cmd, args } = plan.packageCommand;
			if (!hasCommand(cmd)) {
				err(`piroboros uninstall: ${cmd} is not available in PATH. Pass --manager <npm|bun|pnpm> or uninstall ${plan.install.name} manually.\n`);
				return EXIT_REQUIREMENT;
			}
			out(`Running ${cmd} ${args.join(" ")}...\n`);
			const res = exec(cmd, args, { cwd: tmpdir(), timeoutMs: 180_000 });
			if (res.error !== undefined || res.status !== 0) {
				err(`piroboros uninstall: ${cmd} global uninstall failed (${execErrorText(res)}).\n`);
				return EXIT_FAILURE;
			}
			out(`Removed global package ${plan.install.name} via ${cmd}.\n`);
		}

		if (!plan.keepData) {
			// Release the lock database handle before removing PIROBOROS_HOME on Windows.
			lock?.release();
			lock = undefined;

			if (plan.wsHomeExists) {
				try {
					rm(plan.wsHomeDir);
				} catch (error) {
					err(`piroboros uninstall: failed to remove ${plan.wsHomeDir}: ${error instanceof Error ? error.message : String(error)}\n`);
					return EXIT_FAILURE;
				}
				out(`Removed workspaces: ${plan.wsHomeDir}\n`);
				if (exists(plan.wsRoot) && isDirEmpty(plan.wsRoot)) {
					try {
						rm(plan.wsRoot);
					} catch {
						// Ignore races if another process touched wsRoot concurrently.
					}
				}
			}

			if (plan.homeExists) {
				try {
					rm(plan.home);
				} catch (error) {
					err(`piroboros uninstall: failed to remove ${plan.home}: ${error instanceof Error ? error.message : String(error)}\n`);
					return EXIT_FAILURE;
				}
				out(`Removed data directory: ${plan.home}\n`);
			}
		}

		if (plan.install.kind === "git") {
			out(`Source checkout at ${plan.install.root} was left untouched.\n`);
			out(`If linked globally, unlink with: ${plan.manualUnlinkCommand}\n`);
			out(`To delete the source directory manually: ${plan.manualRemoveRootCommand}\n`);
		}

		out("piroboros uninstall complete.\n");
		return EXIT_OK;
	} finally {
		lock?.release();
	}
}
