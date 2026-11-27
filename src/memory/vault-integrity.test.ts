import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryHost } from "./host.ts";
import { AkashicStore } from "./akashic/store.ts";
import { VaultError, VaultManager, writeVaultConfig } from "./akashic/vault.ts";

test("F-16: VaultManager refuses directory junction/symlink escape and dangling symlinks during mirror()", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f16-sym-"));
	try {
		const dbPath = join(root, "memory.sqlite");
		const cfgPath = join(root, "vault.json");
		const clonePath = join(root, "clone");
		const outsideDir = join(root, "outside");
		mkdirSync(join(clonePath, ".git"), { recursive: true });
		mkdirSync(outsideDir, { recursive: true });
		writeFileSync(join(clonePath, "AGENTS.md"), "# AGENTS.md\n", "utf8");

		// Escape via NTFS directory junction (Windows) or symlink (POSIX)
		const linkType = process.platform === "win32" ? "junction" : "dir";
		symlinkSync(outsideDir, join(clonePath, "decisions"), linkType);

		const store = new AkashicStore(dbPath);
		const runner = async () => ({ stdout: "", stderr: "" });
		const vault = new VaultManager(
			store,
			{ repoUrl: "file:///tmp/vault.git", clonePath, autoCommit: false, autoPush: false },
			cfgPath,
			runner,
		);
		try {
			const res = await vault.write(() => store.remember({ kind: "decisions", scope: "global", content: "escape probe decision" }));
			assert.notEqual(res.vault, undefined, "mirror() through symlinked directory MUST fail");
			assert.deepEqual(readdirSync(outsideDir), [], "mirror() must write ZERO files outside clonePath");

			// Dangling junction/symlink must also fail cleanly instead of being skipped by existsSync()
			rmSync(join(clonePath, "decisions"), { recursive: true, force: true });
			symlinkSync(join(outsideDir, "nonexistent-target"), join(clonePath, "decisions"), linkType);
			const resDangling = await vault.write(() =>
				store.remember({ kind: "decisions", scope: "global", content: "dangling probe decision" }),
			);
			assert.notEqual(resDangling.vault, undefined, "mirror() with dangling symlink MUST fail loudly");
		} finally {
			store.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-16: truncated vault.json does not leak SQLite handles on MemoryHost startup error and writeVaultConfig is atomic", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f16-cfg-"));
	try {
		const home = join(root, "home");
		mkdirSync(join(home, "akashic"), { recursive: true });
		const cfgPath = join(home, "akashic", "vault.json");
		writeFileSync(cfgPath, '{"repoUrl": "https://github.com/org/private", "clonePath": ', "utf8");

		assert.throws(() => new MemoryHost({ home }), VaultError);

		// SQLite database must NOT stay locked/leaked after constructor failure
		const dbPath = join(home, "akashic", "memory.sqlite");
		rmSync(dbPath, { force: true });

		// writeVaultConfig when target is a directory must throw and leave zero stray .tmp files
		const targetDir = join(root, "blocked-cfg");
		mkdirSync(targetDir, { recursive: true });
		assert.throws(() =>
			writeVaultConfig(
				{ repoUrl: "file:///tmp/repo.git", clonePath: join(root, "c"), autoCommit: false, autoPush: false },
				targetDir,
			),
		);
		const leftTmp = readdirSync(root).filter((n) => n.includes(".tmp"));
		assert.deepEqual(leftTmp, [], `Failed writeVaultConfig must leave zero .tmp files, found: ${leftTmp.join(", ")}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-16: MemoryHost.close() waits for queued in-flight VaultManager jobs before closing SQLite", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f16-close-"));
	try {
		const home = join(root, "home");
		const clonePath = join(home, "akashic", "vault");
		mkdirSync(join(clonePath, ".git"), { recursive: true });
		writeVaultConfig(
			{ repoUrl: "file:///tmp/repo.git", clonePath, autoCommit: false, autoPush: false },
			join(home, "akashic", "vault.json"),
		);

		let releaseGit: (() => void) | undefined;
		let resolveStarted!: () => void;
		const runnerStarted = new Promise<void>((res) => {
			resolveStarted = res;
		});
		const runner = async () => {
			resolveStarted();
			await new Promise<void>((res) => {
				releaseGit = res;
			});
			return { stdout: "", stderr: "" };
		};

		const host = new MemoryHost({ home, runner });
		let pendingErr: unknown;
		const job = host.vault
			.write(() => host.store.remember({ kind: "decisions", scope: "global", content: "in-flight during close" }))
			.catch((e: unknown) => {
				pendingErr = e;
			});
		try {
			await runnerStarted;

			let closeResolved = false;
			const closing = Promise.resolve(host.close()).then(() => {
				closeResolved = true;
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(closeResolved, false, "MemoryHost.close() must await in-flight VaultManager job before closing SQLite");

			releaseGit?.();
			await closing;
			await job;
			assert.equal(pendingErr, undefined);
			assert.equal(host.store.isOpen, false);
		} finally {
			releaseGit?.();
			await job;
			await host.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
