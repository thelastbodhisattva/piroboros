import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { GuardConfig } from "../guard.ts";
import { initialLayerModelState, transitionLayerModel } from "../state/layer-fsm.ts";
import { Cas, GC_GRACE } from "./cas.ts";
import { LayerError, LayerStore } from "./layers.ts";
import { TEXT_MAX } from "./merge.ts";

function makeGuard(home: string, deny: string[] = []): GuardConfig {
	return {
		home,
		profile: home,
		deny,
		allow: [],
		shellTimeoutMs: 5_000,
		shellEnvAllow: [],
	};
}

test("F-12.1: LayerStore never overwrites a tracked file that grew > TEXT_MAX (1 MiB) during rewind or switchBranch", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f12-big-"));
	try {
		const home = join(root, "home");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });
		const cas = new Cas(join(root, "store.sqlite"));
		const layers = new LayerStore({ cas, guard: () => makeGuard(home) });
		try {
			const bigPath = join(project, "big.bin");
			writeFileSync(bigPath, "small-initial-bytes\n", "utf8");
			const cp1 = await layers.checkpoint(project, "init");
			assert.ok(cp1.commit);
			await layers.createBranch(project, "alt", { switchTo: false });

			// Tracked file grows beyond TEXT_MAX (1 MiB)
			const bigBuf = Buffer.alloc(TEXT_MAX + 65_536, 0x41);
			writeFileSync(bigPath, bigBuf);

			await assert.rejects(() => layers.rewind(project, `#${cp1.commit!.id}`), LayerError);
			assert.equal(statSync(bigPath).size, bigBuf.length, "rewind must preserve oversized tracked file intact");

			await assert.rejects(() => layers.switchBranch(project, "alt"), LayerError);
			assert.equal(statSync(bigPath).size, bigBuf.length, "switchBranch must preserve oversized tracked file intact");
		} finally {
			cas.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-12.2: LayerStore preserves case-only renames across switchBranch and merge on case-insensitive filesystems", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f12-case-"));
	try {
		const home = join(root, "home");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });
		const cas = new Cas(join(root, "store.sqlite"));
		const layers = new LayerStore({ cas, guard: () => makeGuard(home) });
		try {
			writeFileSync(join(project, "Foo.txt"), "upper-v1\n", "utf8");
			await layers.checkpoint(project, "upper");

			await layers.createBranch(project, "case-br", { switchTo: true });
			// Two-step case-only rename on Windows/macOS
			renameSync(join(project, "Foo.txt"), join(project, "Foo.txt.tmp"));
			renameSync(join(project, "Foo.txt.tmp"), join(project, "foo.txt"));
			writeFileSync(join(project, "foo.txt"), "lower-v2\n", "utf8");
			await layers.checkpoint(project, "lower");

			// Switch main <-> case-br: file must never vanish!
			await layers.switchBranch(project, "main");
			assert.equal(readFileSync(join(project, "Foo.txt"), "utf8"), "upper-v1\n");

			await layers.switchBranch(project, "case-br");
			assert.equal(readFileSync(join(project, "foo.txt"), "utf8"), "lower-v2\n");

			// Also test merging a branch where Foo.txt is added while foo.txt is deleted
			await layers.switchBranch(project, "main");
			// Recreate Foo.txt? main already has Foo.txt; merge case-br (which replaced Foo.txt with foo.txt) into main
			// Make main untouched since branch point so sourceBranch's foo.txt replaces Foo.txt cleanly
			const merged = await layers.merge(project, "case-br");
			assert.equal(merged.merged, true, merged.message);
			assert.equal(readFileSync(join(project, "foo.txt"), "utf8"), "lower-v2\n");
		} finally {
			cas.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-12.3: LayerStore handles file<->dir transitions, read-only files, and rolls back mid-apply failures", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f12-dir-"));
	try {
		const home = join(root, "home");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });
		const cas = new Cas(join(root, "store.sqlite"));
		const layers = new LayerStore({ cas, guard: () => makeGuard(home) });
		try {
			// 1. file <-> dir transition
			writeFileSync(join(project, "foo"), "as-file\n", "utf8");
			await layers.checkpoint(project, "as-file");
			await layers.createBranch(project, "dir-br", { switchTo: true });
			rmSync(join(project, "foo"));
			mkdirSync(join(project, "foo"), { recursive: true });
			writeFileSync(join(project, "foo", "bar.ts"), "export const x = 1;\n", "utf8");
			await layers.checkpoint(project, "as-dir");

			await layers.switchBranch(project, "main");
			assert.equal(statSync(join(project, "foo")).isFile(), true);
			assert.equal(readFileSync(join(project, "foo"), "utf8"), "as-file\n");

			await layers.switchBranch(project, "dir-br");
			assert.equal(statSync(join(project, "foo")).isDirectory(), true);
			assert.equal(readFileSync(join(project, "foo", "bar.ts"), "utf8"), "export const x = 1;\n");

			// 2. Read-only (0o444) target on Windows must still switch/overwrite cleanly
			await layers.switchBranch(project, "main");
			writeFileSync(join(project, "ro.txt"), "v1\n", "utf8");
			const cpRo = await layers.checkpoint(project, "ro1");
			writeFileSync(join(project, "ro.txt"), "v2-ro\n", "utf8");
			chmodSync(join(project, "ro.txt"), 0o444);
			await layers.rewind(project, `#${cpRo.commit!.id}`);
			chmodSync(join(project, "ro.txt"), 0o644);
			assert.equal(readFileSync(join(project, "ro.txt"), "utf8"), "v1\n");

			// 3. Mid-apply failure rolls back partial changes (Branch 1 has a.txt=old + b.txt=old; Branch 2 has a.txt=new + b.txt=new)
			await layers.createBranch(project, "rb-a", { switchTo: true });
			writeFileSync(join(project, "a.txt"), "a-old\n", "utf8");
			writeFileSync(join(project, "b.txt"), "b-old\n", "utf8");
			await layers.checkpoint(project, "rb-a");

			await layers.createBranch(project, "rb-b", { switchTo: true });
			writeFileSync(join(project, "a.txt"), "a-new\n", "utf8");
			writeFileSync(join(project, "b.txt"), "b-new\n", "utf8");
			await layers.checkpoint(project, "rb-b");

			await layers.switchBranch(project, "rb-a");
			// Guard denies b.txt only AFTER a.txt has been updated to "a-new\n" during apply
			const layersDynamic = new LayerStore({
				cas,
				guard: () => {
					const aContent = readFileSync(join(project, "a.txt"), "utf8");
					return makeGuard(home, aContent === "a-new\n" ? [join(project, "b.txt")] : []);
				},
			});
			await assert.rejects(() => layersDynamic.switchBranch(project, "rb-b"));
			// Rollback must restore a.txt to "a-old\n" and leave activeBranch as "rb-a"
			assert.equal(readFileSync(join(project, "a.txt"), "utf8"), "a-old\n");
			assert.equal(readFileSync(join(project, "b.txt"), "utf8"), "b-old\n");
			assert.equal((await layers.status(project)).branch, "rb-a");
		} finally {
			cas.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-12.4: LayerStore detects same-tick same-size writes and invalidates statMemo/layer_stat on rewind", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f12-stat-"));
	try {
		const home = join(root, "home");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });
		const cas = new Cas(join(root, "store.sqlite"));
		const layers = new LayerStore({ cas, guard: () => makeGuard(home) });
		try {
			const tickFile = join(project, "tick.txt");
			writeFileSync(tickFile, "aaaa", "utf8");
			const cp1 = await layers.checkpoint(project, "first");
			assert.ok(cp1.commit);
			const st1 = statSync(tickFile);

			// Same-tick same-size overwrite (identical mtime tick within 25 ms racy-git window)
			writeFileSync(tickFile, "bbbb", "utf8");
			utimesSync(tickFile, st1.atime, st1.mtime);
			const cp2 = await layers.checkpoint(project, "second");
			assert.equal(cp2.created, true, "same-tick same-size write MUST be detected and checkpointed");

			// Mutate to cccc then rewind to #cp2 -> must restore "bbbb", NOT stale "aaaa", and status() must be clean
			writeFileSync(tickFile, "cccc", "utf8");
			await layers.rewind(project, `#${cp2.commit!.id}`);
			assert.equal(readFileSync(tickFile, "utf8"), "bbbb");
			const st = await layers.status(project);
			assert.equal(st.dirtyCount, 0, "status() after rewind must see updated stat cache and report clean");
		} finally {
			cas.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-12.5: createBranch({ switchTo: true }) while dirty saves safety commit and satisfies LayerLifecycle.tla NoDataLossOnSwitch", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f12-cb-"));
	try {
		const home = join(root, "home");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });
		const cas = new Cas(join(root, "store.sqlite"));
		const layers = new LayerStore({ cas, guard: () => makeGuard(home) });
		try {
			writeFileSync(join(project, "a.txt"), "v1\n", "utf8");
			await layers.checkpoint(project, "v1");

			// Edit on main without checkpointing
			writeFileSync(join(project, "a.txt"), "v2-dirty\n", "utf8");
			await layers.createBranch(project, "feat", { switchTo: true });

			// Switch back to main MUST preserve "v2-dirty" via safety checkpoint before switching!
			await layers.switchBranch(project, "main");
			assert.equal(readFileSync(join(project, "a.txt"), "utf8"), "v2-dirty\n");

			// Verify FSM transition model enforces NoDataLossOnSwitch for create_branch(switchTo: true)
			let m = initialLayerModelState();
			m = transitionLayerModel(m, { type: "checkpoint" }).state;
			m = transitionLayerModel(m, { type: "edit_file" }).state;
			const nextCommitBefore = m.nextCommitId;
			const cb = transitionLayerModel(m, { type: "create_branch", name: "exp", switchTo: true });
			assert.equal(cb.ok, true);
			assert.equal(cb.safetySaved, true, "FSM create_branch while dirty with switchTo=true must report safetySaved");
			assert.equal(cb.state.safetyCommits, m.safetyCommits + 1);
			assert.equal(cb.state.branches.main, nextCommitBefore);
		} finally {
			cas.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-13: concurrent status/switchBranch, briefCache closed workspace clearing, and Cas.gc() dangling-object protection", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f13-"));
	try {
		const home = join(root, "home");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });

		let now = 1_000_000;
		let wsSummary: { id: number; state: "open"; hold: null; holdLabel: null; changedCount: number; checkpoints: number } | undefined = {
			id: 1,
			state: "open",
			hold: null,
			holdLabel: null,
			changedCount: 2,
			checkpoints: 1,
		};
		const cas = new Cas(join(root, "store.sqlite"), () => now);
		const layers = new LayerStore({
			cas,
			guard: () => makeGuard(home),
			workspaces: { summary: () => wsSummary },
			now: () => now,
		});
		try {
			writeFileSync(join(project, "app.ts"), "export const v = 1;\n", "utf8");
			await layers.checkpoint(project, "init");
			await layers.createBranch(project, "exp", { switchTo: false });

			// 1. briefCache must not retain closed workspace after wsSummary becomes undefined
			const b1 = await layers.brief(project);
			assert.equal(b1.workspace?.id, 1);
			wsSummary = undefined;
			const b2 = await layers.brief(project);
			assert.equal(b2.workspace, undefined, "brief() must clear stale workspace when workspace closed");

			// 2. Concurrent status() + switchBranch() + follow-up status()
			const [stBefore, swRes, stAfter] = await Promise.all([
				layers.status(project, 25),
				layers.switchBranch(project, "exp"),
				layers.status(project, 25),
			]);
			assert.equal(swRes.branch, "exp");
			assert.equal(stAfter.branch, "exp", `follow-up status() after switchBranch must see 'exp', got '${stBefore.branch}' -> '${stAfter.branch}'`);

			// 3. Cas.gc() firing between cas.missing() and commit must NEVER leave dangling CAS objects
			const dupBytes = Buffer.from("gc-raced-duplicate-content\n", "utf8");
			const dupHash = cas.put(dupBytes);
			writeFileSync(join(project, "dup.txt"), dupBytes);

			const origMissing = cas.missing.bind(cas);
			let triggeredGc = false;
			cas.missing = (ids: string[]) => {
				const res = origMissing(ids);
				if (!triggeredGc && ids.includes(dupHash)) {
					triggeredGc = true;
					now += GC_GRACE + 60_000;
					cas.gc();
				}
				return res;
			};
			try {
				const cpGc = await layers.checkpoint(project, "race-gc");
				assert.ok(cpGc.commit);
				const entry = cas.db
					.prepare('SELECT object FROM layer_entries WHERE "commit" = ? AND path = ?')
					.get(cpGc.commit!.id, "dup.txt") as { object: string } | undefined;
				assert.ok(entry?.object);
				assert.notEqual(cas.get(entry!.object), undefined, "committed layer_entry object MUST exist in CAS even if gc() raced");
			} finally {
				cas.missing = origMissing;
			}
		} finally {
			cas.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-27.1: LayerStore branch deletion prunes unreachable commits/objects cleanly", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f27-prune-"));
	try {
		const home = join(root, "home");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });

		let now = 1_000_000;
		const cas = new Cas(join(root, "store.sqlite"), () => now);
		const layers = new LayerStore({ cas, guard: () => makeGuard(home), now: () => now });
		try {
			writeFileSync(join(project, "base.txt"), "base\n", "utf8");
			await layers.checkpoint(project, "base");
			await layers.createBranch(project, "tmp-br", { switchTo: true });

			const uniqueContent = "branch-only-unique-blob-that-should-be-pruned\n";
			writeFileSync(join(project, "branch-only.txt"), uniqueContent, "utf8");
			const cpBranch = await layers.checkpoint(project, "tmp-only");
			const branchCommitId = cpBranch.commit!.id;
			const branchBlob = (
				cas.db.prepare('SELECT object FROM layer_entries WHERE "commit" = ? AND path = ?').get(branchCommitId, "branch-only.txt") as { object: string }
			).object;

			await layers.switchBranch(project, "main");
			await layers.deleteBranch(project, "tmp-br");

			const commitRow = cas.db.prepare("SELECT id FROM layer_commits WHERE id = ?").get(branchCommitId);
			assert.equal(commitRow, undefined, "unreachable commit from deleted branch must be pruned from layer_commits");

			now += GC_GRACE + 60_000;
			cas.gc();
			assert.equal(cas.get(branchBlob), undefined, "pruned branch blob must be reclaimed by Cas.gc()");
		} finally {
			cas.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-27.1b: LayerStore refuses checkpoint with phantom deletions when LAYER_FILE_CAP is exceeded and does not count >TEXT_MAX files toward cap", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f27-cap-"));
	try {
		const home = join(root, "home");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(join(project, "aa"), { recursive: true });

		const cas = new Cas(join(root, "store.sqlite"));
		const layers = new LayerStore({ cas, guard: () => makeGuard(home) });
		try {
			writeFileSync(join(project, "aa", "keep-me.txt"), "precious\n", "utf8");
			const cp1 = await layers.checkpoint(project, "keep");
			assert.ok(cp1.commit);

			// Create 10,002 small files in subdirs popped before `aa/` + 2 oversized (>TEXT_MAX) files
			const big = Buffer.alloc(TEXT_MAX + 1024, 0x42);
			for (let d = 0; d < 20; d++) {
				const sub = join(project, `zz-${String(d).padStart(2, "0")}`);
				mkdirSync(sub, { recursive: true });
				for (let f = 0; f < 501; f++) {
					writeFileSync(join(sub, `f-${f}.txt`), "x");
				}
			}
			writeFileSync(join(project, "zz-19", "big-1.bin"), big);
			writeFileSync(join(project, "zz-19", "big-2.bin"), big);

			await assert.rejects(() => layers.checkpoint(project, "over-cap"), LayerError);
		} finally {
			cas.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
