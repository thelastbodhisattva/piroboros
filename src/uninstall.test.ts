import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { describe, it } from "node:test";
import { workspaceHomeHash } from "./config.ts";
import { acquireLock } from "./lock.ts";
import { EXIT, main, USAGE } from "./main.ts";
import { planUninstall, runUninstall } from "./uninstall.ts";
import type { ExecResult } from "./update.ts";

function makeFakePackage(root: string, subPath: readonly string[] = ["lib", "node_modules", "piroboros"]): string {
	const pkgDir = join(root, ...subPath);
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "piroboros", version: "0.5.0" }, null, 2) + "\n");
	return pkgDir;
}

function makeFakeGitCheckout(root: string): string {
	const repoDir = join(root, "checkout");
	mkdirSync(join(repoDir, ".git"), { recursive: true });
	writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "piroboros", version: "0.5.0" }, null, 2) + "\n");
	return repoDir;
}

describe("planUninstall", () => {
	it("detects global npm/bun/pnpm packages vs git checkouts and resolves wsHomeDir", () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "piro-uninst-plan-")));
		try {
			const profile = join(root, "profile");
			const home = join(profile, ".piroboros-test");
			const wsRoot = join(root, "ws-root");
			mkdirSync(profile, { recursive: true });

			const npmPkg = makeFakePackage(root, ["npm", "node_modules", "piroboros"]);
			const npmPlan = planUninstall({}, { root: npmPkg, home, wsRoot, profile, hasCommand: () => true });
			assert.equal(npmPlan.install.kind, "package");
			assert.deepEqual(npmPlan.packageCommand, { cmd: "npm", args: ["uninstall", "-g", "piroboros"] });
			assert.equal(npmPlan.wsHomeDir, join(wsRoot, workspaceHomeHash(home)));

			const bunPkg = makeFakePackage(root, [".bun", "install", "global", "node_modules", "piroboros"]);
			const bunPlan = planUninstall({}, { root: bunPkg, home, wsRoot, profile, hasCommand: () => true });
			assert.deepEqual(bunPlan.packageCommand, { cmd: "bun", args: ["remove", "-g", "piroboros"] });

			const pnpmPkg = makeFakePackage(root, ["pnpm", "global", "5", "node_modules", "piroboros"]);
			const pnpmPlan = planUninstall({}, { root: pnpmPkg, home, wsRoot, profile, hasCommand: () => true });
			assert.deepEqual(pnpmPlan.packageCommand, { cmd: "pnpm", args: ["remove", "-g", "piroboros"] });

			const gitRepo = makeFakeGitCheckout(root);
			const gitPlan = planUninstall({ manager: "bun" }, { root: gitRepo, home, wsRoot, profile, platform: "linux", hasCommand: () => true });
			assert.equal(gitPlan.install.kind, "git");
			assert.equal(gitPlan.packageCommand, undefined);
			assert.equal(gitPlan.manualUnlinkCommand, "bun unlink");
			assert.match(gitPlan.manualRemoveRootCommand ?? "", /rm -rf/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("refuses unsafe or invalid home and wsRoot paths", () => {
		const root = mkdtempSync(join(tmpdir(), "piro-uninst-guard-"));
		try {
			const profile = join(root, "profile");
			const home = join(profile, ".piroboros");
			const wsRoot = join(root, "ws-root");
			const gitRepo = makeFakeGitCheckout(root);
			mkdirSync(profile, { recursive: true });

			assert.throws(() => planUninstall({}, { root: gitRepo, home: "relative-home", wsRoot, profile, hasCommand: () => true }), /absolute path/u);
			assert.throws(() => planUninstall({}, { root: gitRepo, home: parse(root).root, wsRoot, profile, hasCommand: () => true }), /filesystem root/u);
			assert.throws(() => planUninstall({}, { root: gitRepo, home: profile, wsRoot, profile, hasCommand: () => true }), /profile directory/u);
			assert.throws(() => planUninstall({}, { root: gitRepo, home: join(profile, ".ssh", "piro"), wsRoot, profile, hasCommand: () => true }), /\.ssh/u);

			assert.throws(() => planUninstall({}, { root: gitRepo, home, wsRoot: "relative-ws", profile, hasCommand: () => true }), /absolute path/u);
			assert.throws(() => planUninstall({}, { root: gitRepo, home, wsRoot: parse(root).root, profile, hasCommand: () => true }), /filesystem root/u);
			assert.throws(() => planUninstall({}, { root: gitRepo, home, wsRoot: profile, profile, hasCommand: () => true }), /profile directory/u);
			assert.throws(() => planUninstall({}, { root: gitRepo, home, wsRoot: join(profile, ".ssh"), profile, hasCommand: () => true }), /\.ssh/u);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("runUninstall", () => {
	it("--dry-run prints the plan and touches neither disk nor package manager", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-uninst-dry-"));
		try {
			const profile = join(root, "profile");
			const pkg = makeFakePackage(root);
			const home = join(root, "home");
			const wsRoot = join(root, "wsroot");
			const wsHomeDir = join(wsRoot, workspaceHomeHash(home));
			mkdirSync(home, { recursive: true });
			mkdirSync(wsHomeDir, { recursive: true });
			writeFileSync(join(home, "settings.json"), "{}\n");

			let execCalls = 0;
			let stdout = "";
			let stderr = "";
			const code = await runUninstall(
				{ dryRun: true },
				{
					root: pkg,
					profile,
					home,
					wsRoot,
					isTTY: false,
					out: (t) => { stdout += t; },
					err: (t) => { stderr += t; },
					hasCommand: () => true,
					exec: () => { execCalls += 1; return { status: 0, stdout: "", stderr: "" }; },
				},
			);
			assert.equal(code, 0);
			assert.equal(stderr, "");
			assert.equal(execCalls, 0);
			assert.equal(existsSync(home), true);
			assert.equal(existsSync(wsHomeDir), true);
			assert.match(stdout, /Dry run: nothing was removed/u);
			assert.match(stdout, /npm uninstall -g piroboros/u);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("refuses non-TTY uninstall without --yes", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-uninst-nontty-"));
		try {
			const pkg = makeFakePackage(root);
			const home = join(root, "home");
			const wsRoot = join(root, "wsroot");
			mkdirSync(home, { recursive: true });

			let execCalls = 0;
			let stderr = "";
			const code = await runUninstall(
				{},
				{
					root: pkg,
					profile: root,
					home,
					wsRoot,
					isTTY: false,
					out: () => {},
					err: (t) => { stderr += t; },
					hasCommand: () => true,
					exec: () => { execCalls += 1; return { status: 0, stdout: "", stderr: "" }; },
				},
			);
			assert.equal(code, 2);
			assert.equal(execCalls, 0);
			assert.equal(existsSync(home), true);
			assert.match(stderr, /without --yes/u);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("handles interactive TTY decline and accept", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-uninst-tty-"));
		try {
			const pkg = makeFakePackage(root);
			const home = join(root, "home");
			const wsRoot = join(root, "wsroot");
			mkdirSync(home, { recursive: true });

			let stdout = "";
			let execCalls = 0;
			const declined = await runUninstall(
				{},
				{
					root: pkg,
					profile: root,
					home,
					wsRoot,
					isTTY: true,
					ask: async () => false,
					out: (t) => { stdout += t; },
					err: () => {},
					hasCommand: () => true,
					exec: () => { execCalls += 1; return { status: 0, stdout: "", stderr: "" }; },
				},
			);
			assert.equal(declined, 1);
			assert.equal(execCalls, 0);
			assert.equal(existsSync(home), true);
			assert.match(stdout, /uninstall cancelled/u);

			stdout = "";
			const accepted = await runUninstall(
				{},
				{
					root: pkg,
					profile: root,
					home,
					wsRoot,
					isTTY: true,
					ask: async () => true,
					out: (t) => { stdout += t; },
					err: () => {},
					hasCommand: () => true,
					exec: () => { execCalls += 1; return { status: 0, stdout: "", stderr: "" }; },
				},
			);
			assert.equal(accepted, 0);
			assert.equal(execCalls, 1);
			assert.equal(existsSync(home), false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("uninstalls global package, removes home + wsHomeDir, and keeps sibling workspaces intact", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-uninst-full-"));
		try {
			const pkg = makeFakePackage(root, [".bun", "install", "global", "node_modules", "piroboros"]);
			const home = join(root, "home");
			const wsRoot = join(root, "wsroot");
			const wsHomeDir = join(wsRoot, workspaceHomeHash(home));
			const siblingWsDir = join(wsRoot, "otherhome1234");
			mkdirSync(home, { recursive: true });
			mkdirSync(wsHomeDir, { recursive: true });
			mkdirSync(siblingWsDir, { recursive: true });
			writeFileSync(join(home, "chat.sqlite"), "dummy");
			writeFileSync(join(wsHomeDir, "ws1"), "dummy");
			writeFileSync(join(siblingWsDir, "keep"), "keep");

			const calls: Array<{ cmd: string; args: readonly string[]; cwd?: string }> = [];
			const code = await runUninstall(
				{ yes: true },
				{
					root: pkg,
					profile: root,
					home,
					wsRoot,
					isTTY: false,
					out: () => {},
					err: (t) => { assert.fail(`unexpected stderr: ${t}`); },
					hasCommand: () => true,
					exec: (cmd, args, opts): ExecResult => {
						calls.push({ cmd, args, cwd: opts?.cwd });
						return { status: 0, stdout: "removed", stderr: "" };
					},
				},
			);
			assert.equal(code, 0);
			assert.equal(calls.length, 1);
			assert.equal(calls[0]!.cmd, "bun");
			assert.deepEqual(calls[0]!.args, ["remove", "-g", "piroboros"]);
			assert.equal(calls[0]!.cwd, tmpdir());
			assert.equal(existsSync(home), false);
			assert.equal(existsSync(wsHomeDir), false);
			assert.equal(existsSync(siblingWsDir), true);
			assert.equal(readFileSync(join(siblingWsDir, "keep"), "utf8"), "keep");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves user data when global package uninstall fails", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-uninst-fail-"));
		try {
			const pkg = makeFakePackage(root);
			const home = join(root, "home");
			const wsRoot = join(root, "wsroot");
			const wsHomeDir = join(wsRoot, workspaceHomeHash(home));
			mkdirSync(home, { recursive: true });
			mkdirSync(wsHomeDir, { recursive: true });

			let stderr = "";
			const code = await runUninstall(
				{ yes: true },
				{
					root: pkg,
					profile: root,
					home,
					wsRoot,
					out: () => {},
					err: (t) => { stderr += t; },
					hasCommand: () => true,
					exec: () => ({ status: 1, stdout: "", stderr: "EACCES: permission denied" }),
				},
			);
			assert.equal(code, 1);
			assert.match(stderr, /global uninstall failed/u);
			assert.equal(existsSync(home), true);
			assert.equal(existsSync(wsHomeDir), true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("--keep-data removes global package without deleting home or workspaces", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-uninst-keep-"));
		try {
			const pkg = makeFakePackage(root);
			const home = join(root, "home");
			const wsRoot = join(root, "wsroot");
			const wsHomeDir = join(wsRoot, workspaceHomeHash(home));
			mkdirSync(home, { recursive: true });
			mkdirSync(wsHomeDir, { recursive: true });

			let stdout = "";
			const code = await runUninstall(
				{ yes: true, keepData: true },
				{
					root: pkg,
					profile: root,
					home,
					wsRoot,
					out: (t) => { stdout += t; },
					err: () => {},
					hasCommand: () => true,
					exec: () => ({ status: 0, stdout: "", stderr: "" }),
				},
			);
			assert.equal(code, 0);
			assert.equal(existsSync(home), true);
			assert.equal(existsSync(wsHomeDir), true);
			assert.match(stdout, /kept \(--keep-data\)/u);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps git source checkout intact while cleaning data directories", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-uninst-git-"));
		try {
			const repo = makeFakeGitCheckout(root);
			const home = join(root, "home");
			const wsRoot = join(root, "wsroot");
			const wsHomeDir = join(wsRoot, workspaceHomeHash(home));
			mkdirSync(home, { recursive: true });
			mkdirSync(wsHomeDir, { recursive: true });

			let stdout = "";
			const code = await runUninstall(
				{ yes: true },
				{
					root: repo,
					profile: root,
					home,
					wsRoot,
					out: (t) => { stdout += t; },
					err: () => {},
					hasCommand: () => true,
				},
			);
			assert.equal(code, 0);
			assert.equal(existsSync(repo), true);
			assert.equal(existsSync(home), false);
			assert.equal(existsSync(wsHomeDir), false);
			assert.equal(existsSync(wsRoot), false);
			assert.match(stdout, /left untouched/u);
			assert.match(stdout, /unlink/u);

			// Second run with no data exits cleanly without prompting even in non-TTY without --yes.
			stdout = "";
			const noopCode = await runUninstall(
				{},
				{
					root: repo,
					profile: root,
					home,
					wsRoot,
					isTTY: false,
					out: (t) => { stdout += t; },
					err: () => {},
					hasCommand: () => true,
				},
			);
			assert.equal(noopCode, 0);
			assert.match(stdout, /No installed package or piroboros data directories to remove/u);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns EXIT_LOCK_BUSY when another process holds lock.sqlite and deletes cleanly once released", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-uninst-lock-"));
		try {
			const repo = makeFakeGitCheckout(root);
			const home = join(root, "home");
			const wsRoot = join(root, "wsroot");
			mkdirSync(home, { recursive: true });
			const lockPath = join(home, "lock.sqlite");
			const held = acquireLock(lockPath);
			try {
				let stderr = "";
				const busyCode = await runUninstall(
					{ yes: true },
					{
						root: repo,
						profile: root,
						home,
						wsRoot,
						out: () => {},
						err: (t) => { stderr += t; },
						hasCommand: () => true,
					},
				);
				assert.equal(busyCode, EXIT.busy);
				assert.match(stderr, /another piroboros process is using this home/u);
				assert.equal(existsSync(home), true);
			} finally {
				held.release();
			}

			// Now that no external process holds lock.sqlite, uninstall acquires -> releases -> deletes home cleanly even on Windows.
			const cleanCode = await runUninstall(
				{ yes: true },
				{
					root: repo,
					profile: root,
					home,
					wsRoot,
					out: () => {},
					err: (t) => { assert.fail(`unexpected stderr: ${t}`); },
					hasCommand: () => true,
				},
			);
			assert.equal(cleanCode, 0);
			assert.equal(existsSync(home), false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("main CLI uninstall integration", () => {
	it("routes uninstall --help, rejects bad flags, and does not create missing PIROBOROS_HOME on --dry-run", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-uninst-cli-"));
		try {
			let out = "";
			let err = "";
			const helpCode = await main(["uninstall", "--help"], {
				stdout: (t) => { out += t; },
				stderr: (t) => { err += t; },
			});
			assert.equal(helpCode, EXIT.ok);
			assert.equal(out, `${USAGE}\n`);
			assert.equal(err, "");

			err = "";
			const badFlag = await main(["uninstall", "--bogus"], { stdout: () => {}, stderr: (t) => { err += t; } });
			assert.equal(badFlag, EXIT.requirement);
			assert.match(err, /unknown uninstall flag: --bogus/u);

			err = "";
			const badModel = await main(["uninstall", "--model", "a/b"], { stdout: () => {}, stderr: (t) => { err += t; } });
			assert.equal(badModel, EXIT.requirement);
			assert.match(err, /cannot be used with uninstall/u);

			err = "";
			const badManager = await main(["uninstall", "--manager", "yarn"], { stdout: () => {}, stderr: (t) => { err += t; } });
			assert.equal(badManager, EXIT.requirement);
			assert.match(err, /--manager must be one of/u);

			const missingHome = join(root, "missing-home");
			const wsRoot = join(root, "wsroot");
			const pkg = makeFakePackage(root);
			out = "";
			err = "";
			const dryCode = await main(["uninstall", "--dry-run", "--manager", "pnpm"], {
				profile: root,
				env: { PIROBOROS_HOME: missingHome },
				stdout: (t) => { out += t; },
				stderr: (t) => { err += t; },
				uninstallDeps: { root: pkg, wsRoot, hasCommand: () => true },
			});
			assert.equal(dryCode, EXIT.ok);
			assert.equal(err, "");
			assert.equal(existsSync(missingHome), false);
			assert.match(out, /pnpm remove -g piroboros/u);
			assert.match(out, /Dry run: nothing was removed/u);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
