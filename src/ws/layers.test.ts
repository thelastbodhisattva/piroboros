import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { suggest } from "../tui/commands.ts";
import { Cas } from "./cas.ts";
import { DEFAULT_BRANCH, LayerError, LayerStore, validateBranchName } from "./layers.ts";

async function createDirLink(targetDir: string, linkPath: string): Promise<void> {
	// Windows NTFS directory junctions work without SeCreateSymbolicLinkPrivilege;
	// never catch EPERM here so directory reparse-point coverage is always enforced.
	await fsp.symlink(resolve(targetDir), linkPath, process.platform === "win32" ? "junction" : "dir");
}

async function tryCreateFileSymlink(targetFile: string, linkPath: string): Promise<boolean> {
	try {
		await fsp.symlink(targetFile, linkPath, "file");
		return true;
	} catch (err) {
		if (process.platform === "win32" && (err as NodeJS.ErrnoException | null)?.code === "EPERM") {
			return false;
		}
		throw err;
	}
}

async function makeFixture(extraDeny: string[] = []): Promise<{
	root: string;
	project: string;
	cas: Cas;
	layers: LayerStore;
	cleanup: () => Promise<void>;
}> {
	const root = await fsp.mkdtemp(join(tmpdir(), "piroboros-layers-test-"));
	const home = join(root, "home");
	const project = join(root, "project");
	const dbPath = join(root, "store.sqlite");
	await fsp.mkdir(home, { recursive: true });
	await fsp.mkdir(project, { recursive: true });
	const cas = new Cas(dbPath);
	const layers = new LayerStore({
		cas,
		guard: () => ({
			home,
			allow: [],
			deny: extraDeny.map((p) => join(project, p)),
			shellTimeoutMs: 10_000,
			shellEnvAllow: [],
		}),
	});
	return {
		root,
		project,
		cas,
		layers,
		cleanup: async () => {
			cas.close();
			await fsp.rm(root, { recursive: true, force: true });
		},
	};
}

describe("validateBranchName", () => {
	it("accepts clean branch names and rejects traversal or invalid characters", () => {
		assert.equal(validateBranchName("exp-1"), "exp-1");
		assert.equal(validateBranchName("feat/layer_ui.2"), "feat/layer_ui.2");
		assert.equal(validateBranchName("  hotfix  "), "hotfix");

		for (const bad of ["", "   ", "../escape", "a..b", "a//b", "a/", "a.", "-flag", "bad name", "a".repeat(60)]) {
			assert.throws(() => validateBranchName(bad), LayerError);
		}
	});
});

describe("LayerStore snapshots, deduplication, and GC safety", () => {
	it("deduplicates identical blobs in shared CAS and preserves them across Cas.gc()", async () => {
		const fx = await makeFixture();
		try {
			await fsp.writeFile(join(fx.project, "a.txt"), "shared content\nline 2\n");
			await fsp.writeFile(join(fx.project, "b.txt"), "shared content\nline 2\n");
			await fsp.writeFile(join(fx.project, "c.txt"), "unique content\n");

			const c1 = await fx.layers.checkpoint(fx.project, "initial baseline");
			assert.equal(c1.created, true);
			assert.equal(c1.changed, 3);
			assert.equal(c1.commit?.id, 1);

			// Two identical files share a single CAS object -> 2 total objects, not 3
			const status1 = await fx.layers.status(fx.project);
			assert.equal(status1.trackedFiles, 3);
			assert.equal(status1.casObjects, 2);
			assert.equal(status1.dirtyCount, 0);

			// No-op checkpoint when clean
			const noop = await fx.layers.checkpoint(fx.project, "should skip");
			assert.equal(noop.created, false);

			// Incremental delta checkpoint
			await fsp.writeFile(join(fx.project, "c.txt"), "updated unique content\n");
			const c2 = await fx.layers.checkpoint(fx.project, "edit c");
			assert.equal(c2.created, true);
			assert.equal(c2.changed, 1);
			assert.equal(c2.commit?.parent, c1.commit?.id);

			// Shared Cas.gc() must keep all objects referenced by layer_entries
			const removed = fx.cas.gc();
			assert.equal(removed, 0);

			const st2 = await fx.layers.status(fx.project);
			assert.equal(st2.casObjects, 3);
		} finally {
			await fx.cleanup();
		}
	});

	it("excludes secrets, guard-denied paths, and out-of-root symlinks during scanning", async () => {
		const fx = await makeFixture(["private"]);
		try {
			const outsideSecret = join(fx.root, "outside.txt");
			const outsideDir = join(fx.root, "outside-dir");
			const outsideDirSecret = join(outsideDir, "outside-dir-secret.txt");
			await fsp.writeFile(outsideSecret, "TOP_SECRET_OUTSIDE");
			await fsp.mkdir(outsideDir, { recursive: true });
			await fsp.writeFile(outsideDirSecret, "TOP_SECRET_OUTSIDE_DIR");
			await fsp.writeFile(join(fx.project, "app.ts"), "export const ok = true;\n");
			await fsp.writeFile(join(fx.project, ".env"), "API_KEY=sk-secret-123\n");
			await fsp.writeFile(join(fx.project, ".env.local"), "TOKEN=secret\n");
			await fsp.mkdir(join(fx.project, "private"), { recursive: true });
			await fsp.writeFile(join(fx.project, "private", "vault.txt"), "DENIED_BY_GUARD\n");

			const dirEscape = join(fx.project, "escape-dir");
			await createDirLink(outsideDir, dirEscape);
			assert.equal((await fsp.lstat(dirEscape)).isSymbolicLink(), true, "escape-dir MUST be a real OS symlink/junction");

			const fileEscape = join(fx.project, "escape-link.txt");
			const createdFileSymlink = await tryCreateFileSymlink(outsideSecret, fileEscape);
			if (createdFileSymlink) {
				assert.equal((await fsp.lstat(fileEscape)).isSymbolicLink(), true, "escape-link.txt MUST be a real OS symlink");
			}

			const saved = await fx.layers.checkpoint(fx.project, "safe scan");
			assert.equal(saved.created, true);
			assert.equal(saved.changed, 1);

			const st = await fx.layers.status(fx.project);
			assert.equal(st.trackedFiles, 1);
			assert.equal(st.dirtyCount, 0);
			assert.equal(await fsp.readFile(outsideSecret, "utf8"), "TOP_SECRET_OUTSIDE");
			assert.equal(await fsp.readFile(outsideDirSecret, "utf8"), "TOP_SECRET_OUTSIDE_DIR");
		} finally {
			await fx.cleanup();
		}
	});
});

describe("LayerStore branching, auto-safety switching, and reversible rewind", () => {
	it("supports zero-copy branching, auto-safety checkpoint on switch, and exact file restoration", async () => {
		const fx = await makeFixture();
		try {
			await fsp.writeFile(join(fx.project, "index.ts"), "export const v = 1;\n");

			// Creating branch on an empty project auto-creates baseline commit
			const created = await fx.layers.createBranch(fx.project, "exp-v2");
			assert.equal(created.switched, true);
			assert.equal(created.branch.name, "exp-v2");
			assert.ok(created.baselineCommitId !== undefined);

			// Modify and add a file on exp-v2 WITHOUT manually saving a checkpoint
			await fsp.writeFile(join(fx.project, "index.ts"), "export const v = 2;\n");
			await fsp.writeFile(join(fx.project, "exp-only.ts"), "export const experimental = true;\n");

			// Switch back to main -> auto-saves safety checkpoint on exp-v2, restores v1, removes exp-only.ts
			const swMain = await fx.layers.switchBranch(fx.project, DEFAULT_BRANCH);
			assert.equal(swMain.branch, DEFAULT_BRANCH);
			assert.ok(swMain.safetyCommitId !== undefined);
			assert.equal(await fsp.readFile(join(fx.project, "index.ts"), "utf8"), "export const v = 1;\n");
			await assert.rejects(() => fsp.stat(join(fx.project, "exp-only.ts")));

			// Switch back to exp-v2 -> restores auto-saved v2 and exp-only.ts cleanly
			const swExp = await fx.layers.switchBranch(fx.project, "exp-v2");
			assert.equal(swExp.branch, "exp-v2");
			assert.equal(await fsp.readFile(join(fx.project, "index.ts"), "utf8"), "export const v = 2;\n");
			assert.equal(await fsp.readFile(join(fx.project, "exp-only.ts"), "utf8"), "export const experimental = true;\n");

			// Deleting active or main branch is rejected
			await assert.rejects(() => fx.layers.deleteBranch(fx.project, "exp-v2"), LayerError);
			await assert.rejects(() => fx.layers.deleteBranch(fx.project, DEFAULT_BRANCH), LayerError);

			// Switching back to main allows deleting exp-v2
			await fx.layers.switchBranch(fx.project, DEFAULT_BRANCH);
			await fx.layers.deleteBranch(fx.project, "exp-v2");
			const st = await fx.layers.status(fx.project);
			assert.deepEqual(st.branches.map((b) => b.name), [DEFAULT_BRANCH]);
		} finally {
			await fx.cleanup();
		}
	});

	it("rewinds working tree cleanly and keeps rewind reversible via safety checkpoint", async () => {
		const fx = await makeFixture();
		try {
			await fsp.writeFile(join(fx.project, "notes.txt"), "state one\n");
			const c1 = await fx.layers.checkpoint(fx.project, "v1");
			assert.ok(c1.commit);

			await fsp.writeFile(join(fx.project, "notes.txt"), "state two\n");
			await fsp.writeFile(join(fx.project, "extra.txt"), "extra file\n");
			const c2 = await fx.layers.checkpoint(fx.project, "v2");
			assert.ok(c2.commit);

			// Dirty edit before rewind -> should be preserved as a safety checkpoint
			await fsp.writeFile(join(fx.project, "notes.txt"), "dirty state three\n");
			const rw = await fx.layers.rewind(fx.project, `#${c1.commit.id}`);
			assert.equal(rw.targetId, c1.commit.id);
			assert.ok(rw.safetyCommitId !== undefined);
			assert.equal(await fsp.readFile(join(fx.project, "notes.txt"), "utf8"), "state one\n");
			await assert.rejects(() => fsp.stat(join(fx.project, "extra.txt")));

			// Rewind forward to the safety checkpoint -> recovers the dirty state!
			await fx.layers.rewind(fx.project, `#${rw.safetyCommitId}`);
			assert.equal(await fsp.readFile(join(fx.project, "notes.txt"), "utf8"), "dirty state three\n");
			assert.equal(await fsp.readFile(join(fx.project, "extra.txt"), "utf8"), "extra file\n");
		} finally {
			await fx.cleanup();
		}
	});
});

describe("LayerStore 3-way merge, .lww resolution, and diffs", () => {
	it("performs clean 3-way line merges, refuses overlapping conflicts non-destructively, and honors .lww rules", async () => {
		const fx = await makeFixture();
		try {
			const baseDoc = "header\nline-a\nline-b\nline-c\nline-d\nfooter\n";
			await fsp.writeFile(join(fx.project, "doc.txt"), baseDoc);
			await fx.layers.checkpoint(fx.project, "base");

			// Branch A modifies top section
			await fx.layers.createBranch(fx.project, "feat-top");
			await fsp.writeFile(join(fx.project, "doc.txt"), "header-from-feat\nline-a\nline-b\nline-c\nline-d\nfooter\n");
			await fx.layers.checkpoint(fx.project, "feat top edit");

			// Main modifies bottom section
			await fx.layers.switchBranch(fx.project, DEFAULT_BRANCH);
			await fsp.writeFile(join(fx.project, "doc.txt"), "header\nline-a\nline-b\nline-c\nline-d\nfooter-from-main\n");
			await fx.layers.checkpoint(fx.project, "main bottom edit");

			// 3-way merge combines both non-overlapping edits cleanly
			const cleanMerge = await fx.layers.merge(fx.project, "feat-top");
			assert.equal(cleanMerge.merged, true);
			assert.equal(cleanMerge.fastForward, false);
			assert.equal(cleanMerge.conflicts.length, 0);
			assert.ok(cleanMerge.commit?.mergeParent !== null);
			assert.equal(
				await fsp.readFile(join(fx.project, "doc.txt"), "utf8"),
				"header-from-feat\nline-a\nline-b\nline-c\nline-d\nfooter-from-main\n",
			);

			// Now create an overlapping conflict on line 1
			await fx.layers.createBranch(fx.project, "conflict-branch");
			await fsp.writeFile(join(fx.project, "doc.txt"), "CONFLICT-THEIRS\nline-a\nline-b\nline-c\nline-d\nfooter-from-main\n");
			await fx.layers.checkpoint(fx.project, "theirs conflict");

			await fx.layers.switchBranch(fx.project, DEFAULT_BRANCH);
			await fsp.writeFile(join(fx.project, "doc.txt"), "CONFLICT-OURS\nline-a\nline-b\nline-c\nline-d\nfooter-from-main\n");
			await fx.layers.checkpoint(fx.project, "ours conflict");

			// Refused non-destructively!
			const blocked = await fx.layers.merge(fx.project, "conflict-branch");
			assert.equal(blocked.merged, false);
			assert.equal(blocked.conflicts.length, 1);
			assert.equal(blocked.conflicts[0]?.path, "doc.txt");
			assert.equal(
				await fsp.readFile(join(fx.project, "doc.txt"), "utf8"),
				"CONFLICT-OURS\nline-a\nline-b\nline-c\nline-d\nfooter-from-main\n",
			);

			// Adding a .lww rule resolves the overlapping conflict deterministically
			await fsp.writeFile(join(fx.project, ".lww"), "doc.txt\n");
			await fx.layers.checkpoint(fx.project, "add lww rule");
			const resolved = await fx.layers.merge(fx.project, "conflict-branch");
			assert.equal(resolved.merged, true);
			assert.equal(resolved.lww.length, 1);
			assert.equal(resolved.lww[0]?.path, "doc.txt");
		} finally {
			await fx.cleanup();
		}
	});

	it("computes accurate file diffs against HEAD and historical checkpoints", async () => {
		const fx = await makeFixture();
		try {
			await fsp.writeFile(join(fx.project, "hello.txt"), "alpha\nbeta\n");
			const c1 = await fx.layers.checkpoint(fx.project, "v1");
			assert.ok(c1.commit);

			await fsp.writeFile(join(fx.project, "hello.txt"), "alpha\ngamma\ndelta\n");
			await fsp.writeFile(join(fx.project, "new.txt"), "fresh\n");

			const diff = await fx.layers.diff(fx.project, "HEAD");
			assert.equal(diff.commitId, c1.commit.id);
			assert.equal(diff.files.length, 2);
			const helloDiff = diff.files.find((f) => f.path === "hello.txt");
			assert.ok(helloDiff);
			assert.equal(helloDiff.kind, "modified");
			assert.equal(helloDiff.additions, 2);
			assert.equal(helloDiff.deletions, 1);
			assert.match(helloDiff.patch, /\+ gamma/u);
			assert.match(helloDiff.patch, /- beta/u);
		} finally {
			await fx.cleanup();
		}
	});
});

describe("/layer slash command autocomplete", () => {
	it("suggests /layer and all its subcommands", () => {
		const top = suggest("/lay", [], [], []);
		assert.ok(top.some((s) => s.label === "/layer"));

		const subs = suggest("/layer ", [], [], []).map((s) => s.label);
		for (const expected of ["status", "save", "log", "diff", "branch", "switch", "rewind", "merge", "delete"]) {
			assert.ok(subs.includes(expected), `missing subcommand ${expected}`);
		}
	});
});

describe("LayerStore briefCache staleness boundary (Risk 3)", () => {
	it("keeps status()/diff() strictly live on external filesystem edits, refreshes briefCache on status(), and invalidates on local mutations", async () => {
		const fx = await makeFixture();
		try {
			await fsp.writeFile(join(fx.project, "main.ts"), "export const v = 1;\n");
			await fx.layers.checkpoint(fx.project, "baseline");

			// Warm passive UI briefCache
			const b0 = await fx.layers.brief(fx.project);
			assert.equal(b0.dirtyCount, 0);
			assert.equal(b0.commitsCount, 1);

			// External filesystem edit (outside LayerStore) immediately after brief()
			await fsp.writeFile(join(fx.project, "main.ts"), "export const v = 2; // external edit\n");
			await fsp.writeFile(join(fx.project, "added.ts"), "export const extra = true;\n");

			// Within the 3s TTL, passive brief() returns cached UI telemetry, while { fresh: true } bypasses it
			const bCached = await fx.layers.brief(fx.project);
			assert.equal(bCached.dirtyCount, 0, "Passive UI brief() serves cached value within 3s TTL");

			// Agent/tool paths (status() & diff()) MUST observe external edits immediately (zero staleness)
			const st = await fx.layers.status(fx.project);
			assert.equal(st.dirtyCount, 2, "status() must immediately see external edits");
			const diff = await fx.layers.diff(fx.project, "HEAD");
			assert.equal(diff.files.length, 2, "diff() must immediately see external edits");

			// Running live status() also syncs briefCache so passive UI telemetry is never older than status()
			const bSynced = await fx.layers.brief(fx.project);
			assert.equal(bSynced.dirtyCount, 2, "briefCache must sync with latest live status() observation");

			// Local mutation (checkpoint) immediately invalidates briefCache
			await fx.layers.checkpoint(fx.project, "save external edits");
			const bAfterCheckpoint = await fx.layers.brief(fx.project);
			assert.equal(bAfterCheckpoint.dirtyCount, 0);
			assert.equal(bAfterCheckpoint.commitsCount, 2);

			// External edit + explicit { fresh: true } bypass
			await fsp.writeFile(join(fx.project, "main.ts"), "export const v = 3; // fresh check\n");
			const bFresh = await fx.layers.brief(fx.project, { fresh: true });
			assert.equal(bFresh.dirtyCount, 1, "brief({ fresh: true }) must bypass TTL cache immediately");

			// Local branch creation & switch immediately invalidate briefCache
			await fx.layers.createBranch(fx.project, "feat-fresh", { switchTo: true });
			const bBranch = await fx.layers.brief(fx.project);
			assert.equal(bBranch.branch, "feat-fresh");
			assert.equal(bBranch.branchesCount, 2);

			await fx.layers.switchBranch(fx.project, DEFAULT_BRANCH);
			const bSwitched = await fx.layers.brief(fx.project);
			assert.equal(bSwitched.branch, DEFAULT_BRANCH);
		} finally {
			await fx.cleanup();
		}
	});
});
