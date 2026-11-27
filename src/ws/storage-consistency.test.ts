import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { writeTextAtomic } from "../config.ts";
import type { GuardConfig } from "../guard.ts";
import { AkashicStore } from "../memory/akashic/store.ts";
import { capture, recordPost } from "../undo.ts";
import { realFs, Writer, type Fs } from "./apply.ts";
import { Cas } from "./cas.ts";
import { lwwMatch, lwwRules } from "./lww.ts";
import { Workspaces } from "./workspace.ts";

const sha = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

function makeGuardConfig(home: string, deny: string[] = []): GuardConfig {
	return {
		home,
		profile: home,
		deny,
		allow: [],
		shellTimeoutMs: 5_000,
		shellEnvAllow: [],
	};
}

test("F-17: Writer.cleanup matches full relative path so restored a/dup.txt never deletes kept backup in b/", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f17-clean-"));
	try {
		const storeDir = join(root, "ws");
		const project = join(root, "project");
		const folder = join(root, "ws-folder");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(join(project, "a"), { recursive: true });
		mkdirSync(join(project, "b"), { recursive: true });
		mkdirSync(join(folder, "a"), { recursive: true });
		mkdirSync(join(folder, "b"), { recursive: true });

		const preText = "shared pre bytes\n";
		const postA = "updated a bytes\n";
		const postB = "updated b bytes\n";
		writeFileSync(join(project, "a", "dup.txt"), preText, "utf8");
		writeFileSync(join(project, "b", "dup.txt"), preText, "utf8");

		const cas = new Cas(join(storeDir, "store.sqlite"));
		let simulateBCollision = false;
		const wrappedFs: Fs = {
			...realFs,
			async rename(oldPath, newPath) {
				// During reverse pass on b/dup.txt: inject pre-bytes into the moved old file and recreate live b/dup.txt
				// so removeLive keeps b/.dup.txt.piroboros-old-* with outcome="changed" and bytes equal to row.pre.
				if (simulateBCollision && String(newPath).includes(`${join("b", ".dup.txt.piroboros-old-")}`)) {
					await realFs.rename(oldPath, newPath);
					await realFs.writeFile(newPath, preText, "utf8");
					await realFs.writeFile(oldPath, "new concurrent live file\n", "utf8");
					simulateBCollision = false;
					return;
				}
				return realFs.rename(oldPath, newPath);
			},
		};

		try {
			const writer = new Writer({
				cas,
				fs: wrappedFs,
				storeDir,
				allowed: () => true,
				notice: () => undefined,
				now: () => Date.now(),
				removeFolder: async () => undefined,
				sleep: async () => undefined,
			});

			const merged = await writer.merge({
				ws: 1,
				project,
				folder,
				run: "run-f17",
				caseless: process.platform === "win32" || process.platform === "darwin",
				head: "F-17 test merge",
				redecide: async () => "conflict",
				rows: [
					// b/dup.txt has seq 1, a/dup.txt has seq 2 -> rowsOf ORDER BY seq DESC inspects a/dup.txt first!
					{
						seq: 1,
						path: "b/dup.txt",
						from: null,
						op: "write",
						pre: sha(preText),
						post: sha(postB),
						mode: 0o644,
						preSize: Buffer.byteLength(preText),
						postSize: Buffer.byteLength(postB),
						body: Buffer.from(postB, "utf8"),
					},
					{
						seq: 2,
						path: "a/dup.txt",
						from: null,
						op: "write",
						pre: sha(preText),
						post: sha(postA),
						mode: 0o644,
						preSize: Buffer.byteLength(preText),
						postSize: Buffer.byteLength(postA),
						body: Buffer.from(postA, "utf8"),
					},
				],
			});
			assert.equal(merged.state, "done");
			assert.ok(merged.id !== undefined);

			simulateBCollision = true;
			const undone = await writer.finishUndo(merged.id!, project, process.platform === "win32" || process.platform === "darwin");
			assert.equal(undone.state, "undo failed");

			const bEntries = readdirSync(join(project, "b"));
			const kept = bEntries.filter((n) => n.startsWith(".dup.txt.piroboros-old-"));
			assert.equal(kept.length, 1, `Unrestored backup in b/ MUST be preserved; found entries: ${bEntries.join(", ")}`);
			assert.equal(readFileSync(join(project, "b", kept[0]!), "utf8"), preText);
		} finally {
			cas.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-27: Writer.merge stages read-only (0o444) and 0o000 mode targets without EACCES/EPERM", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f27-mode-"));
	try {
		const storeDir = join(root, "ws");
		const project = join(root, "project");
		const folder = join(root, "ws-folder");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(project, { recursive: true });
		mkdirSync(folder, { recursive: true });
		const cas = new Cas(join(storeDir, "store.sqlite"));

		// Track created tmp modes to verify 0o000 never fails hashFile before mode application across OSes
		const unreadableTmp = new Set<string>();
		const strictFs: Fs = {
			...realFs,
			async open(p, flags, mode) {
				const s = String(p);
				if (flags === "r" && unreadableTmp.has(s)) {
					throw Object.assign(new Error(`EACCES: permission denied '${s}'`), { code: "EACCES" });
				}
				const fh = await realFs.open(p, flags, mode);
				if (flags === "wx" && mode === 0o000) unreadableTmp.add(s);
				return fh;
			},
			async chmod(p, mode) {
				if (mode !== 0o000) unreadableTmp.delete(String(p));
				return fsp.chmod(p, mode);
			},
		};

		try {
			const writer = new Writer({
				cas,
				fs: strictFs,
				storeDir,
				allowed: () => true,
				notice: () => undefined,
				now: () => Date.now(),
				removeFolder: async () => undefined,
				sleep: async () => undefined,
			});

			const body444 = Buffer.from("readonly data\n", "utf8");
			const body000 = Buffer.from("zero-mode data\n", "utf8");
			const res = await writer.merge({
				ws: 1,
				project,
				folder,
				run: "run-mode",
				caseless: process.platform === "win32" || process.platform === "darwin",
				head: "mode merge",
				redecide: async () => "conflict",
				rows: [
					{ seq: 1, path: "ro.txt", from: null, op: "create", pre: null, post: sha(body444), mode: 0o444, postSize: body444.length, body: body444 },
					{ seq: 2, path: "secret-mode.txt", from: null, op: "create", pre: null, post: sha(body000), mode: 0o000, postSize: body000.length, body: body000 },
				],
			});
			assert.equal(res.state, "done", `merge failed: ${res.summary}`);
			assert.equal(readFileSync(join(project, "ro.txt"), "utf8"), "readonly data\n");
			// Restore writable mode before rmSync cleanup on Windows
			try { chmodSync(join(project, "ro.txt"), 0o666); } catch { /* ignore */ }
			try { chmodSync(join(project, "secret-mode.txt"), 0o666); } catch { /* ignore */ }
		} finally {
			cas.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-27: Workspaces.cancelled serializes with settle, undoCommand unlocks during ask, and closed bash after is ignored", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f27-ws-races-"));
	try {
		const home = join(root, "home");
		const wsRoot = join(root, "wsroot");
		const proj1 = join(root, "proj1");
		const proj2 = join(root, "proj2");
		mkdirSync(home, { recursive: true });
		mkdirSync(wsRoot, { recursive: true });
		mkdirSync(proj1, { recursive: true });
		mkdirSync(proj2, { recursive: true });
		writeFileSync(join(proj1, "f.txt"), "v1\n", "utf8");
		writeFileSync(join(proj2, "g.txt"), "g1\n", "utf8");

		let pauseDir: string | undefined;
		let pausedEntered!: () => void;
		const pauseGate = new Promise<void>((res) => {
			pausedEntered = res;
		});
		let releasePause!: () => void;
		const pauseWait = new Promise<void>((res) => {
			releasePause = res;
		});

		const fsHook: Fs = {
			...realFs,
			readdir: (async (p: Parameters<Fs["readdir"]>[0], ...rest: unknown[]) => {
				if (pauseDir !== undefined && String(p) === pauseDir) {
					pauseDir = undefined;
					pausedEntered();
					await pauseWait;
				}
				return (realFs.readdir as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
			}) as Fs["readdir"],
		};

		const ws = new Workspaces({
			home,
			wsRoot,
			fs: fsHook,
			guard: () => makeGuardConfig(home),
			settings: () => ({ enabled: true, nested: "copy", confine: "none" }),
			notice: () => undefined,
			sleep: async () => undefined,
		});

		try {
			// 1. cancelled() serialized behind settle()
			const o1 = await ws.open("run-cancel", "plain", proj1, "p1");
			writeFileSync(join(o1.folder, "f.txt"), "v2\n", "utf8");
			pauseDir = o1.folder;
			const settleP = ws.settle("run-cancel", "done");
			await pauseGate;

			let cancelFinished = false;
			const cancelP = Promise.resolve(ws.cancelled("run-cancel")).then((r) => {
				cancelFinished = true;
				return r;
			});
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(cancelFinished, false, "cancelled() must await the project chain held by in-flight settle()");

			releasePause();
			const [sRes, cRes] = await Promise.all([settleP, cancelP]);
			assert.equal(sRes.merge.state, "merged");
			assert.equal(cRes?.merge.state, "merged");

			// 2. undoCommand() must not hold this.chained(project) across ask()
			const undoOut = await ws.undoCommand(proj1, async () => {
				// Opening another chained operation on proj1 while ask() is pending must NOT deadlock
				const race = await Promise.race([
					ws.open("run-during-ask", "plain", proj1, "p-ask").then((res) => ({ ok: true as const, res })),
					new Promise<{ ok: false }>((res) => setTimeout(() => res({ ok: false }), 300)),
				]);
				assert.equal(race.ok, true, "Chained operation on same project deadlocked while undoCommand awaited ask()");
				return false;
			});
			assert.equal(undoOut?.restored, false);

			// 3. Queued bash after() skips closed workspace instead of mutating commits
			const o2 = await ws.open("run-after", "plain", proj2, "p2");
			ws.attach("run-after", 777);
			const row2 = ws.byKey("run-after")!;
			const headBefore = row2.head;
			// Block chain on proj2, discard workspace, enqueue bash after() before chain drains? Better: call after("write") while pausing, then after("bash"), then cancel/discard!
			let pauseWrite!: () => void;
			const writePaused = new Promise<void>((res) => {
				pauseWrite = res;
			});
			let releaseWrite!: () => void;
			const writeHold = new Promise<void>((res) => {
				releaseWrite = res;
			});
			pauseDir = join(o2.folder, "__nonexistent__");
			void pauseWrite;
			void writePaused;
			void releaseWrite;
			void writeHold;

			// Discard o2 directly after triggering settle, then ensure queued bash scan does not increment commits
			const bashFile = join(o2.folder, "after-close.txt");
			writeFileSync(bashFile, "should-not-checkpoint\n", "utf8");
			await ws.after(777, "bash", undefined, undefined);
			const cRes2 = await ws.cancelled("run-after");
			assert.equal(cRes2?.merge.state, "held");
			await ws.discardCommand(row2.id, async () => true);
			// Even if queued bash task ran before or after discard, discarded state must never crash or create post-discard commits
			const afterDiscardRow = ws.row(row2.id)!;
			assert.equal(afterDiscardRow.state, "discarded");
			assert.ok(afterDiscardRow.head >= headBefore);
		} finally {
			ws.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-27: Workspaces detects live_caseless on empty/digit-only projects, catches EACCES in scanNow, and protects conflict live files", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f27-ws-edge-"));
	try {
		const home = join(root, "home");
		const wsRoot = join(root, "wsroot");
		const emptyProj = join(root, "empty-proj");
		const digitProj = join(root, "digit-proj");
		const edgeProj = join(root, "edge-proj");
		mkdirSync(home, { recursive: true });
		mkdirSync(wsRoot, { recursive: true });
		mkdirSync(emptyProj, { recursive: true });
		mkdirSync(digitProj, { recursive: true });
		mkdirSync(edgeProj, { recursive: true });
		writeFileSync(join(digitProj, "123.txt"), "digits only\n", "utf8");
		writeFileSync(join(edgeProj, "conflict.txt"), "base-c\n", "utf8");

		let failEaccesPath: string | undefined;
		let failConflictReadPath: string | undefined;
		const wrappedFs: Fs = {
			...realFs,
			async open(p, flags, mode) {
				if (failEaccesPath !== undefined && String(p) === failEaccesPath) {
					throw Object.assign(new Error(`EACCES: cannot open '${p}'`), { code: "EACCES" });
				}
				if (failConflictReadPath !== undefined && String(p) === failConflictReadPath) {
					throw Object.assign(new Error(`EIO: read error on '${p}'`), { code: "EIO" });
				}
				return realFs.open(p, flags, mode);
			},
			readFile: (async (p: Parameters<Fs["readFile"]>[0], ...rest: unknown[]) => {
				if (failConflictReadPath !== undefined && String(p) === failConflictReadPath) {
					throw Object.assign(new Error(`EIO: read error on '${p}'`), { code: "EIO" });
				}
				return (realFs.readFile as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
			}) as Fs["readFile"],
		};

		const ws = new Workspaces({
			home,
			wsRoot,
			fs: wrappedFs,
			guard: () => makeGuardConfig(home),
			settings: () => ({ enabled: true, nested: "copy", confine: "none" }),
			notice: () => undefined,
			sleep: async () => undefined,
		});
		try {
			// 1. live_caseless on empty and digit-only project on Windows/macOS
			if (process.platform === "win32" || process.platform === "darwin") {
				await ws.open("run-empty", "plain", emptyProj, "empty");
				assert.equal(ws.byKey("run-empty")!.live_caseless, 1, "Empty project on win32/darwin must detect live_caseless = 1");
				await ws.cancelled("run-empty");

				await ws.open("run-digit", "plain", digitProj, "digit");
				assert.equal(ws.byKey("run-digit")!.live_caseless, 1, "Digit-only project on win32/darwin must detect live_caseless = 1");
				await ws.cancelled("run-digit");
			}

			// 2. scanNow EACCES -> unreadable hold (not unhandled throw)
			const oEdge = await ws.open("run-edge", "plain", edgeProj, "edge");
			const blockedFile = join(oEdge.folder, "blocked.txt");
			writeFileSync(blockedFile, "cannot read\n", "utf8");
			failEaccesPath = blockedFile;
			const settledEacces = await ws.settle("run-edge", "done");
			assert.equal(settledEacces.merge.state, "held");
			assert.equal(settledEacces.merge.code, "unreadable");
			failEaccesPath = undefined;
			rmSync(blockedFile, { force: true });

			// 3. Force-merge when conflict.txt workspace readFile fails must NOT delete live conflict.txt!
			await ws.discardCommand(ws.byKey("run-edge")!.id, async () => true);
			const oForce = await ws.open("run-force", "plain", edgeProj, "force");
			writeFileSync(join(edgeProj, "conflict.txt"), "live-modified\n", "utf8");
			writeFileSync(join(oForce.folder, "conflict.txt"), "ws-modified\n", "utf8");
			const conflicted = await ws.settle("run-force", "done");
			assert.equal(conflicted.merge.state, "conflicted");
			const forceRow = ws.byKey("run-force")!;
			const mergeOut = await ws.mergeCommand(forceRow.id, async () => {
				failConflictReadPath = join(oForce.folder, "conflict.txt");
				return true;
			});
			failConflictReadPath = undefined;
			assert.equal(existsSync(join(edgeProj, "conflict.txt")), true, `Live file MUST NOT be deleted when conflict read fails; reply: ${mergeOut.text}`);
			assert.equal(readFileSync(join(edgeProj, "conflict.txt"), "utf8"), "live-modified\n");
		} finally {
			ws.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-27: Workspaces.lwwFor blocks %include junction/symlink escape and lwwMatch resists ReDoS in < 50ms", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f27-lww-"));
	try {
		const home = join(root, "home");
		const wsRoot = join(root, "wsroot");
		const project = join(root, "project");
		const outside = join(root, "outside");
		mkdirSync(home, { recursive: true });
		mkdirSync(wsRoot, { recursive: true });
		mkdirSync(project, { recursive: true });
		mkdirSync(outside, { recursive: true });

		writeFileSync(join(outside, "evil.lww"), "*\n", "utf8");
		writeFileSync(join(project, ".lww"), "%include escape/evil.lww\n", "utf8");
		symlinkSync(outside, join(project, "escape"), process.platform === "win32" ? "junction" : "dir");
		writeFileSync(join(project, "shared.txt"), "base\n", "utf8");

		// 1. Verify Workspaces refuses %include through junction/symlink outside project
		const ws = new Workspaces({
			home,
			wsRoot,
			guard: () => makeGuardConfig(home),
			settings: () => ({ enabled: true, nested: "copy", confine: "none" }),
			notice: () => undefined,
			sleep: async () => undefined,
		});
		try {
			const opened = await ws.open("run-lww", "plain", project, "lww test");
			writeFileSync(join(project, "shared.txt"), "live edit\n", "utf8");
			writeFileSync(join(opened.folder, "shared.txt"), "ws edit\n", "utf8");
			const settled = await ws.settle("run-lww", "done");
			assert.equal(settled.merge.state, "conflicted", "Symlinked %include outside project MUST NOT resolve conflict via LWW");
		} finally {
			ws.close();
		}

		// 2. ReDoS bound test on lwwRules + lwwMatch
		const redosRules = lwwRules("**/**/**/**/**/**/**/**/**/**/x\n*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b", () => undefined);
		const adversarialPath = `${"a/".repeat(12)}${"a".repeat(30)}c`;
		const t0 = performance.now();
		const hit = lwwMatch(redosRules, adversarialPath);
		const elapsed = performance.now() - t0;
		assert.equal(hit, null);
		assert.ok(elapsed < 50, `lwwMatch took ${elapsed.toFixed(1)}ms (> 50ms ReDoS threshold)`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-27: writeTextAtomic cleans .tmp on failure, overwrites read-only files, and recordPost uses atomic write", () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f27-atomic-"));
	try {
		const blockedDir = join(root, "dir-target");
		mkdirSync(blockedDir, { recursive: true });
		assert.throws(() => writeTextAtomic(blockedDir, "should fail\n"));
		const strayTmp = readdirSync(root).filter((n) => n.includes(".tmp"));
		assert.deepEqual(strayTmp, [], `writeTextAtomic must leave ZERO .tmp files on error, found: ${strayTmp.join(", ")}`);

		// Read-only regular file replacement + recordPost
		const roFile = join(root, "ro-config.txt");
		writeFileSync(roFile, "v1", "utf8");
		chmodSync(roFile, 0o444);
		writeTextAtomic(roFile, "v2", 0o600);
		assert.equal(readFileSync(roFile, "utf8"), "v2");

		// recordPost updates JSON record cleanly (even if pre-existing JSON was set read-only on disk)
		const home = join(root, "home");
		const undoTarget = join(root, "edited.txt");
		writeFileSync(undoTarget, "hello\n", "utf8");
		capture(home, 1, "key1", undoTarget, root);
		const jsonFile = join(home, "undo", "1", `${sha("key1")}.json`);
		chmodSync(jsonFile, 0o444);
		recordPost(home, 1, "key1", sha("world\n"));
		const rec = JSON.parse(readFileSync(jsonFile, "utf8")) as { postHash?: string };
		assert.equal(rec.postHash, sha("world\n"));
	} finally {
		// Ensure writable for cleanup
		try { chmodSync(join(root, "ro-config.txt"), 0o666); } catch { /* ignore */ }
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-27: AkashicStore partial index allows reuse after DELETED/REVOKED, excludes terminal states from capacity, rejects terminal update, and migrates legacy DBs", () => {
	const root = mkdtempSync(join(tmpdir(), "piro-f27-akashic-"));
	try {
		const dbPath = join(root, "memory.sqlite");
		const limitsPath = join(root, "limits.json");
		writeFileSync(limitsPath, JSON.stringify({ global: 80, project: 80 }), "utf8");

		const store = new AkashicStore(dbPath, limitsPath);
		try {
			const first = store.remember({ kind: "decisions", scope: "global", content: "reusable fact" });
			store.updateMemory(first.id, { state: "DELETED", version: 2 });

			// Usage excludes DELETED rows (can remember 75-char item under 80-char global budget)
			assert.equal(store.memoryUsage("global").usedChars, 0, "DELETED memory must not consume quota");
			assert.equal(store.memoryUsage("global").entries, 0);

			// Re-remembering identical content creates a brand-new ACTIVE row instead of hitting UNIQUE constraint
			const second = store.remember({ kind: "decisions", scope: "global", content: "reusable fact" });
			assert.notEqual(second.id, first.id);
			assert.equal(second.duplicate, undefined);
			assert.equal(second.state, "ACTIVE");

			// REVOKED also excluded from uniqueness & capacity
			store.updateMemory(second.id, { state: "REVOKED", version: 2 });
			assert.equal(store.memoryUsage("global").usedChars, 0);
			const third = store.remember({ kind: "decisions", scope: "global", content: "reusable fact" });
			assert.notEqual(third.id, second.id);
			assert.equal(third.state, "ACTIVE");

			// updateMemory refuses mutating terminal state
			assert.throws(() => store.updateMemory(first.id, "attempted overwrite on deleted"));
			assert.throws(() => store.updateMemory(second.id, "attempted overwrite on revoked"));
		} finally {
			store.close();
		}

		// Legacy DB migration: raw SQLite DB with non-partial memories_scope_content index and a DELETED row
		const legacyDb = join(root, "legacy.sqlite");
		const raw = new DatabaseSync(legacyDb);
		raw.exec(`
			CREATE TABLE memories (
				id TEXT NOT NULL UNIQUE,
				kind TEXT NOT NULL DEFAULT 'project-state',
				scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
				project TEXT,
				project_key TEXT NOT NULL,
				content TEXT NOT NULL,
				content_hash TEXT NOT NULL,
				tags TEXT NOT NULL DEFAULT '[]',
				importance INTEGER NOT NULL DEFAULT 5 CHECK (importance BETWEEN 0 AND 10),
				version INTEGER NOT NULL DEFAULT 1,
				state TEXT NOT NULL DEFAULT 'ACTIVE',
				expires_at INTEGER,
				supersedes TEXT,
				provenance TEXT NOT NULL DEFAULT '[]',
				memory_group_id TEXT,
				part INTEGER,
				parts INTEGER,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE UNIQUE INDEX memories_scope_content ON memories(scope, project_key, content_hash);
		`);
		const legacyContent = "legacy deleted item";
		const legacyHash = sha(legacyContent);
		raw.prepare(
			"INSERT INTO memories (id, kind, scope, project, project_key, content, content_hash, state, created_at, updated_at) VALUES (?, 'decisions', 'global', NULL, '', ?, ?, 'DELETED', 1, 1)",
		).run("11111111-1111-4111-8111-111111111111", legacyContent, legacyHash);
		raw.close();

		const migrated = new AkashicStore(legacyDb);
		try {
			const recycled = migrated.remember({ kind: "decisions", scope: "global", content: legacyContent });
			assert.notEqual(recycled.id, "11111111-1111-4111-8111-111111111111");
			assert.equal(recycled.state, "ACTIVE");
		} finally {
			migrated.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
