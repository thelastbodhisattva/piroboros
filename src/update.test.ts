import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { acquireLock } from "./lock.ts";
import { EXIT, main } from "./main.ts";
import { compareSemver, defaultExec, detectInstall, parseGitPorcelain, runUpdate, type ExecResult } from "./update.ts";

function git(cwd: string, args: readonly string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function setupLocalGitRepo(root: string): { bare: string; clone: string; upstreamWork: string } {
	const bare = join(root, "origin.git");
	const upstreamWork = join(root, "upstream-work");
	const clone = join(root, "checkout");
	mkdirSync(bare, { recursive: true });
	execFileSync("git", ["init", "--bare", "-b", "main", bare], { cwd: root, windowsHide: true });
	execFileSync("git", ["clone", bare, upstreamWork], { cwd: root, windowsHide: true });
	git(upstreamWork, ["config", "user.email", "test@example.com"]);
	git(upstreamWork, ["config", "user.name", "Test User"]);
	mkdirSync(join(upstreamWork, "src"), { recursive: true });
	mkdirSync(join(upstreamWork, "node_modules"), { recursive: true });
	writeFileSync(
		join(upstreamWork, "package.json"),
		JSON.stringify({ name: "piroboros", version: "0.4.1", scripts: { build: "echo built" } }, null, 2) + "\n",
	);
	writeFileSync(join(upstreamWork, "bun.lock"), "{}\n");
	writeFileSync(join(upstreamWork, "src", "index.ts"), "export const v = 1;\n");
	git(upstreamWork, ["add", "-A"]);
	git(upstreamWork, ["commit", "-m", "initial"]);
	git(upstreamWork, ["push", "-u", "origin", "main"]);

	execFileSync("git", ["clone", bare, clone], { cwd: root, windowsHide: true });
	git(clone, ["config", "user.email", "test@example.com"]);
	git(clone, ["config", "user.name", "Test User"]);
	mkdirSync(join(clone, "node_modules"), { recursive: true });
	return { bare, clone, upstreamWork };
}

describe("update helpers", () => {
	it("compareSemver orders versions and prereleases accurately", () => {
		assert.equal(compareSemver("0.4.1", "0.4.1"), 0);
		assert.equal(compareSemver("v0.4.2", "0.4.1"), 1);
		assert.equal(compareSemver("0.4.1", "0.5.0"), -1);
		assert.equal(compareSemver("1.0.0", "1.0.0-rc.1"), 1);
		assert.equal(compareSemver("1.0.0-alpha.2", "1.0.0-alpha.10"), -1);
	});

	it("parseGitPorcelain separates tracked modifications from untracked files", () => {
		const parsed = parseGitPorcelain(" M src/main.ts\nA  src/new.ts\n?? temp.txt\n");
		assert.deepEqual(parsed.tracked, ["src/main.ts", "src/new.ts"]);
		assert.deepEqual(parsed.untracked, ["temp.txt"]);
	});

	it("detectInstall distinguishes git checkouts vs bun/pnpm/npm package installs", () => {
		const root = mkdtempSync(join(tmpdir(), "piro-detect-"));
		try {
			const pkgDir = join(root, ".bun", "install", "global", "node_modules", "piroboros");
			mkdirSync(pkgDir, { recursive: true });
			writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "piroboros", version: "0.4.1" }));
			const bunPkg = detectInstall(pkgDir, () => true);
			assert.equal(bunPkg.kind, "package");
			assert.equal(bunPkg.manager, "bun");

			const forced = detectInstall(pkgDir, () => true, "pnpm");
			assert.equal(forced.manager, "pnpm");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("git checkout updates", () => {
	it("handles up-to-date, --check, dirty-tree safety refusal, and clean fast-forward with smart sync/build", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-git-upd-"));
		try {
			const { clone, upstreamWork } = setupLocalGitRepo(root);
			let stdout = "";
			let stderr = "";
			const resetOut = (): void => {
				stdout = "";
				stderr = "";
			};

			// 1. Already up to date
			let code = await runUpdate(
				{ check: true },
				{ root: clone, isTTY: false, out: (s) => { stdout += s; }, err: (s) => { stderr += s; } },
			);
			assert.equal(code, 0, stderr);
			assert.match(stdout, /already up to date/i);

			// Push a src-only commit upstream
			writeFileSync(join(upstreamWork, "src", "index.ts"), "export const v = 2;\n");
			git(upstreamWork, ["add", "src/index.ts"]);
			git(upstreamWork, ["commit", "-m", "feat: bump v to 2"]);
			git(upstreamWork, ["push"]);
			const upstreamHead = git(upstreamWork, ["rev-parse", "HEAD"]);
			const cloneBefore = git(clone, ["rev-parse", "HEAD"]);

			// 2. Dirty working tree: --check succeeds with warning, mutating update refuses without pulling
			writeFileSync(join(clone, "untracked.tmp"), "dirty");
			resetOut();
			code = await runUpdate(
				{ check: true },
				{ root: clone, isTTY: false, out: (s) => { stdout += s; }, err: (s) => { stderr += s; } },
			);
			assert.equal(code, 0);
			assert.match(stdout, /Update available/);
			assert.match(stdout, /feat: bump v to 2/);
			assert.match(stdout, /warning: working tree/i);
			assert.equal(git(clone, ["rev-parse", "HEAD"]), cloneBefore);

			resetOut();
			code = await runUpdate(
				{ yes: true },
				{ root: clone, isTTY: false, out: (s) => { stdout += s; }, err: (s) => { stderr += s; } },
			);
			assert.equal(code, 1);
			assert.match(stderr, /working tree is not clean/i);
			assert.equal(git(clone, ["rev-parse", "HEAD"]), cloneBefore);
			rmSync(join(clone, "untracked.tmp"));

			// Also test dirty tracked modification refusal
			writeFileSync(join(clone, "src", "index.ts"), "export const v = 999;\n");
			resetOut();
			code = await runUpdate(
				{ yes: true },
				{ root: clone, isTTY: false, out: (s) => { stdout += s; }, err: (s) => { stderr += s; } },
			);
			assert.equal(code, 1);
			assert.match(stderr, /working tree is not clean/i);
			git(clone, ["checkout", "--", "src/index.ts"]);

			// 3. Clean fast-forward with src-only change: skips install, runs build because src/ changed
			mkdirSync(join(clone, "dist"), { recursive: true });
			const ranManagerCmds: Array<{ cmd: string; args: readonly string[] }> = [];
			const realExec = (cmd: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }): ExecResult => {
				if (cmd === "npm" || cmd === "bun" || cmd === "pnpm") {
					ranManagerCmds.push({ cmd, args });
					return { status: 0, stdout: "ok\n", stderr: "" };
				}
				const out = execFileSync(cmd, [...args], { cwd: options?.cwd, encoding: "utf8", windowsHide: true });
				return { status: 0, stdout: out, stderr: "" };
			};
			resetOut();
			code = await runUpdate(
				{ yes: true, manager: "npm" },
				{
					root: clone,
					isTTY: false,
					out: (s) => { stdout += s; },
					err: (s) => { stderr += s; },
					hasCommand: () => true,
					exec: (cmd, args, opts) => {
						try {
							return realExec(cmd, args, opts);
						} catch (e) {
							const errObj = e as { status?: number; stdout?: string; stderr?: string };
							return { status: errObj.status ?? 1, stdout: errObj.stdout ?? "", stderr: errObj.stderr ?? "" };
						}
					},
				},
			);
			assert.equal(code, 0, stderr);
			assert.equal(git(clone, ["rev-parse", "HEAD"]), upstreamHead);
			assert.match(stdout, /Dependencies unchanged; skipping install/);
			assert.equal(ranManagerCmds.length, 1);
			assert.deepEqual(ranManagerCmds[0], { cmd: "npm", args: ["run", "build"] });

			// 4. Upstream commit modifying package.json + version -> triggers dependency install + build
			writeFileSync(
				join(upstreamWork, "package.json"),
				JSON.stringify({ name: "piroboros", version: "0.4.2", scripts: { build: "echo built" } }, null, 2) + "\n",
			);
			git(upstreamWork, ["add", "package.json"]);
			git(upstreamWork, ["commit", "-m", "chore: release 0.4.2"]);
			git(upstreamWork, ["push"]);
			ranManagerCmds.length = 0;
			resetOut();
			code = await runUpdate(
				{ yes: true, manager: "bun" },
				{
					root: clone,
					isTTY: false,
					out: (s) => { stdout += s; },
					err: (s) => { stderr += s; },
					hasCommand: () => true,
					exec: (cmd, args, opts) => {
						try {
							return realExec(cmd, args, opts);
						} catch (e) {
							const errObj = e as { status?: number; stdout?: string; stderr?: string };
							return { status: errObj.status ?? 1, stdout: errObj.stdout ?? "", stderr: errObj.stderr ?? "" };
						}
					},
				},
			);
			assert.equal(code, 0, stderr);
			assert.equal(readFileSync(join(clone, "package.json"), "utf8").includes("0.4.2"), true);
			assert.match(stdout, /v0\.4\.1 .* -> v0\.4\.2/);
			assert.deepEqual(ranManagerCmds, [
				{ cmd: "bun", args: ["install", "--frozen-lockfile"] },
				{ cmd: "bun", args: ["run", "build"] },
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("refuses detached HEAD and diverged branches cleanly", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-git-safety-"));
		try {
			const { clone, upstreamWork } = setupLocalGitRepo(root);

			// Detached HEAD
			const headSha = git(clone, ["rev-parse", "HEAD"]);
			git(clone, ["checkout", "--detach", headSha]);
			let stderr = "";
			let code = await runUpdate({ check: true }, { root: clone, isTTY: false, out: () => {}, err: (s) => { stderr += s; } });
			assert.equal(code, 1);
			assert.match(stderr, /detached HEAD/i);

			// Re-attach and diverge
			git(clone, ["checkout", "main"]);
			writeFileSync(join(clone, "local.txt"), "local\n");
			git(clone, ["add", "local.txt"]);
			git(clone, ["commit", "-m", "local commit"]);
			writeFileSync(join(upstreamWork, "remote.txt"), "remote\n");
			git(upstreamWork, ["add", "remote.txt"]);
			git(upstreamWork, ["commit", "-m", "remote commit"]);
			git(upstreamWork, ["push"]);

			stderr = "";
			code = await runUpdate({ yes: true }, { root: clone, isTTY: false, out: () => {}, err: (s) => { stderr += s; } });
			assert.equal(code, 1);
			assert.match(stderr, /diverged/i);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("global package install updates & CLI integration", () => {
	it("handles up-to-date, --check, cancel, and pinned bun/npm updates for packaged installs", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-pkg-upd-"));
		try {
			const pkgDir = join(root, "node_modules", "piroboros");
			mkdirSync(pkgDir, { recursive: true });
			writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "piroboros", version: "0.4.1" }));

			const calls: Array<{ cmd: string; args: readonly string[] }> = [];
			let stdout = "";
			let code = await runUpdate(
				{ check: true, manager: "npm" },
				{
					root: pkgDir,
					isTTY: false,
					out: (s) => { stdout += s; },
					err: () => {},
					hasCommand: () => true,
					fetchLatest: async () => "0.4.1",
					exec: (cmd, args) => {
						calls.push({ cmd, args });
						return { status: 0, stdout: "", stderr: "" };
					},
				},
			);
			assert.equal(code, 0);
			assert.match(stdout, /already up to date/i);
			assert.equal(calls.length, 0);

			// --check with newer version
			stdout = "";
			code = await runUpdate(
				{ check: true, manager: "bun" },
				{
					root: pkgDir,
					isTTY: false,
					out: (s) => { stdout += s; },
					err: () => {},
					hasCommand: () => true,
					fetchLatest: async () => "0.5.0",
					exec: (cmd, args) => {
						calls.push({ cmd, args });
						return { status: 0, stdout: "", stderr: "" };
					},
				},
			);
			assert.equal(code, 0);
			assert.match(stdout, /v0\.4\.1 -> v0\.5\.0 \(via bun\)/);
			assert.equal(calls.length, 0);

			// Interactive decline cancels cleanly
			stdout = "";
			code = await runUpdate(
				{ manager: "bun" },
				{
					root: pkgDir,
					isTTY: true,
					ask: async () => false,
					out: (s) => { stdout += s; },
					err: () => {},
					hasCommand: () => true,
					fetchLatest: async () => "0.5.0",
					exec: (cmd, args) => {
						calls.push({ cmd, args });
						return { status: 0, stdout: "", stderr: "" };
					},
				},
			);
			assert.equal(code, 1);
			assert.match(stdout, /update cancelled/i);
			assert.equal(calls.length, 0);

			// Apply pinned global install via bun
			stdout = "";
			code = await runUpdate(
				{ yes: true, manager: "bun" },
				{
					root: pkgDir,
					isTTY: false,
					out: (s) => { stdout += s; },
					err: () => {},
					hasCommand: () => true,
					fetchLatest: async () => "0.5.0",
					exec: (cmd, args) => {
						calls.push({ cmd, args });
						return { status: 0, stdout: "", stderr: "" };
					},
				},
			);
			assert.equal(code, 0);
			assert.deepEqual(calls, [{ cmd: "bun", args: ["add", "-g", "piroboros@0.5.0"] }]);
			assert.match(stdout, /Updated piroboros: v0\.4\.1 -> v0\.5\.0 \(via bun\)/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("main() routes update --check lock-free, respects lock on mutating update, and rejects bad flags", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-main-upd-"));
		try {
			const home = join(root, "home");
			const pkgDir = join(root, "node_modules", "piroboros");
			mkdirSync(home, { recursive: true });
			mkdirSync(pkgDir, { recursive: true });
			writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "piroboros", version: "0.4.1" }));

			// Bad flag -> EXIT.requirement (2)
			let errText = "";
			let code = await main(["update", "--manager", "yarn"], {
				env: { ...process.env, PIROBOROS_HOME: home },
				isTTY: false,
				stdout: () => {},
				stderr: (s) => { errText += s; },
			});
			assert.equal(code, EXIT.requirement);
			assert.match(errText, /--manager must be one of/);

			// Hold process lock: --check still runs (read-only), mutating update exits EXIT.busy (3)
			const held = acquireLock(join(home, "lock.sqlite"));
			try {
				let outText = "";
				code = await main(["update", "--check"], {
					env: { ...process.env, PIROBOROS_HOME: home },
					isTTY: false,
					stdout: (s) => { outText += s; },
					stderr: () => {},
					updateDeps: {
						root: pkgDir,
						hasCommand: () => true,
						fetchLatest: async () => "0.4.1",
					},
				});
				assert.equal(code, EXIT.ok);
				assert.match(outText, /already up to date/i);

				errText = "";
				code = await main(["update", "--yes"], {
					env: { ...process.env, PIROBOROS_HOME: home },
					isTTY: false,
					stdout: () => {},
					stderr: (s) => { errText += s; },
					updateDeps: { root: pkgDir },
				});
				assert.equal(code, EXIT.busy);
			} finally {
				held.release();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("avoids shell-option DEP0190 warnings when executing npm/pnpm on Windows", () => {
		assert.equal(/\{\s*shell:\s*true/u.test(readFileSync("src/update.ts", "utf8")), false);
		assert.equal(/\{\s*shell:\s*true/u.test(readFileSync("bin/web.mjs", "utf8")), false);
		if (process.platform === "win32") {
			const res = defaultExec(process.platform, process.env)("npm", ["--version"]);
			assert.equal(res.error, undefined);
			assert.equal(res.status, 0);
			assert.match(res.stdout.trim(), /^\d+\.\d+/u);
			// Verify calling under --throw-deprecation fails on zero DEP0190 warnings.
			const checkOut = execFileSync(
				process.execPath,
				[
					"--throw-deprecation",
					"--input-type=module",
					"-e",
					'import { defaultExec } from "./src/update.ts"; const r = defaultExec(process.platform, process.env)("npm", ["--version"]); if (r.status !== 0) process.exit(1);',
				],
				{ encoding: "utf8", windowsHide: true },
			);
			assert.equal(typeof checkOut, "string");
		}
	});
});
