import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { writeTextAtomic } from "./atomic-fs.ts";
import { AkashicStore } from "./memory/akashic/store.ts";
import { Cas } from "./ws/cas.ts";
import { LayerStore } from "./ws/layers.ts";
import { Workspaces } from "./ws/workspace.ts";

const ROOT_DIR = process.cwd();
const WORKER_BATCH_SIZE = 5;

function errno(code: string, message: string): NodeJS.ErrnoException {
	const err = new Error(message) as NodeJS.ErrnoException;
	err.code = code;
	return err;
}

function assertQuickCheckOk(dbPath: string): void {
	const db = new DatabaseSync(dbPath);
	try {
		const row = db.prepare("PRAGMA quick_check(1)").get() as { quick_check?: unknown } | undefined;
		assert.equal(row?.quick_check, "ok", `Expected PRAGMA quick_check(1) = ok for ${dbPath}`);
	} finally {
		db.close();
	}
}

async function runPooled<T>(count: number, concurrency: number, fn: (index: number) => Promise<T>): Promise<T[]> {
	const results: T[] = new Array(count);
	let next = 0;
	const workers = Array.from({ length: Math.min(concurrency, count) }, async () => {
		for (;;) {
			const idx = next++;
			if (idx >= count) return;
			results[idx] = await fn(idx);
		}
	});
	const settled = await Promise.allSettled(workers);
	const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
	if (failed !== undefined) throw failed.reason;
	return results;
}

async function spawnAndSigkill(
	script: string,
	args: string[],
	triggerToken: string,
	delayAfterTriggerMs: number,
): Promise<{ stdout: string; stderr: string; signal: NodeJS.Signals | null; code: number | null }> {
	return await new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script, ...args], {
			cwd: ROOT_DIR,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, PIROBOROS_TEST: "1" },
		});
		let stdout = "";
		let stderr = "";
		let killScheduled = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const safetyTimer = setTimeout(() => {
			if (!child.killed) {
				try { child.kill("SIGKILL"); } catch { /* ignore */ }
			}
			reject(new Error(`Worker timed out after 15s (stdout=${JSON.stringify(stdout)}, stderr=${JSON.stringify(stderr)})`));
		}, 15_000);

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
			if (!killScheduled && stdout.includes(triggerToken)) {
				killScheduled = true;
				killTimer = setTimeout(() => {
					try { child.kill("SIGKILL"); } catch { /* already exited */ }
				}, delayAfterTriggerMs);
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", (err) => {
			clearTimeout(safetyTimer);
			if (killTimer !== undefined) clearTimeout(killTimer);
			reject(err);
		});
		child.on("close", (code, signal) => {
			clearTimeout(safetyTimer);
			if (killTimer !== undefined) clearTimeout(killTimer);
			resolve({ stdout, stderr, signal, code });
		});
	});
}

test("AtomicFsOps fault injection: transient EPERM/EBUSY retries succeed cleanly without leftover temp files", () => {
	const dir = mkdtempSync(join(tmpdir(), "piro-fault-retry-"));
	try {
		const target = join(dir, "state.json");
		writeTextAtomic(target, '{"v":1}\n');

		let epermCount = 0;
		writeTextAtomic(target, '{"v":2}\n', 0o600, {
			renameSync(from, to) {
				if (epermCount < 2) {
					epermCount += 1;
					throw errno("EPERM", "simulated AV file lock");
				}
				const fsMod = process.getBuiltinModule("node:fs") as typeof import("node:fs");
				fsMod.renameSync(from, to);
			},
		});
		assert.equal(epermCount, 2);
		assert.equal(readFileSync(target, "utf8"), '{"v":2}\n');
		assert.deepEqual(readdirSync(dir), ["state.json"]);

		let ebusyCount = 0;
		writeTextAtomic(target, '{"v":3}\n', 0o600, {
			renameSync(from, to) {
				if (ebusyCount < 2) {
					ebusyCount += 1;
					throw errno("EBUSY", "simulated transient busy lock");
				}
				const fsMod = process.getBuiltinModule("node:fs") as typeof import("node:fs");
				fsMod.renameSync(from, to);
			},
		});
		assert.equal(ebusyCount, 2);
		assert.equal(readFileSync(target, "utf8"), '{"v":3}\n');
		assert.deepEqual(readdirSync(dir), ["state.json"]);
	} finally {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("AtomicFsOps fault injection: exhausted rename retries, EIO on write, and ENOSPC on fsync preserve prior target and unlink temp files", () => {
	const dir = mkdtempSync(join(tmpdir(), "piro-fault-fail-"));
	try {
		const target = join(dir, "config.json");
		writeTextAtomic(target, '{"intact":true,"gen":0}\n');

		assert.throws(
			() => writeTextAtomic(target, '{"intact":false}\n', 0o600, {
				renameSync() {
					throw errno("EPERM", "persistent lock");
				},
			}),
			(err: unknown) => (err as NodeJS.ErrnoException).code === "EPERM",
		);
		assert.equal(readFileSync(target, "utf8"), '{"intact":true,"gen":0}\n');
		assert.deepEqual(readdirSync(dir), ["config.json"]);

		let closedOnWriteErr = false;
		const fsMod = process.getBuiltinModule("node:fs") as typeof import("node:fs");
		assert.throws(
			() => writeTextAtomic(target, '{"intact":false}\n', 0o600, {
				writeFileSync() {
					throw errno("EIO", "simulated disk I/O error");
				},
				closeSync(fd) {
					closedOnWriteErr = true;
					fsMod.closeSync(fd);
				},
			}),
			(err: unknown) => (err as NodeJS.ErrnoException).code === "EIO",
		);
		assert.equal(closedOnWriteErr, true);
		assert.equal(readFileSync(target, "utf8"), '{"intact":true,"gen":0}\n');
		assert.deepEqual(readdirSync(dir), ["config.json"]);

		let closedOnFsyncErr = false;
		assert.throws(
			() => writeTextAtomic(target, '{"intact":false}\n', 0o600, {
				fsyncSync() {
					throw errno("ENOSPC", "simulated no space left on device");
				},
				closeSync(fd) {
					closedOnFsyncErr = true;
					fsMod.closeSync(fd);
				},
			}),
			(err: unknown) => (err as NodeJS.ErrnoException).code === "ENOSPC",
		);
		assert.equal(closedOnFsyncErr, true);
		assert.equal(readFileSync(target, "utf8"), '{"intact":true,"gen":0}\n');
		assert.deepEqual(readdirSync(dir), ["config.json"]);
	} finally {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("SQLite quick_check rejects corrupted database files on open for Cas and AkashicStore", () => {
	const dir = mkdtempSync(join(tmpdir(), "piro-corrupt-db-"));
	try {
		const casPath = join(dir, "cas.sqlite");
		const cas = new Cas(casPath);
		cas.close();
		// Flip bytes beyond the header inside the SQLite file to simulate page corruption while keeping header intact or corrupting btree.
		const fd1 = openSync(casPath, "r+");
		writeFileSync(fd1, Buffer.alloc(1024, 0xff), { encoding: null } as never);
		closeSync(fd1);
		assert.throws(() => new Cas(casPath));

		const akPath = join(dir, "akashic.db");
		const ak = new AkashicStore(akPath);
		ak.remember({ content: "hello durability", kind: "project-state", scope: "project", project: dir });
		ak.close();
		const buf = readFileSync(akPath);
		const corruptBuf = Buffer.from(buf);
		corruptBuf.fill(0x5a, 0, Math.min(256, corruptBuf.length));
		writeFileSync(akPath, corruptBuf);
		assert.throws(() => new AkashicStore(akPath));
	} finally {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("SIGKILL chaos (15 runs): writeTextAtomic JSON files never tear or corrupt across randomized kills", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-sigkill-json-"));
	const worker = `
		import { writeSync } from "node:fs";
		import { writeTextAtomic } from "./src/atomic-fs.ts";
		const target = process.argv[1];
		writeTextAtomic(target, JSON.stringify({ seq: 0, payload: "init-" + "x".repeat(512) }));
		writeSync(1, "READY\\n");
		let seq = 1;
		for (;;) {
			writeTextAtomic(target, JSON.stringify({ seq, payload: "rev-" + seq + "-" + "y".repeat(2048) }));
			seq += 1;
			await new Promise((r) => setTimeout(r, 1));
		}
	`;
	try {
		await runPooled(15, WORKER_BATCH_SIZE, async (i) => {
			const target = join(root, `state-${i}.json`);
			const delayMs = 8 + ((i * 11) % 38);
			await spawnAndSigkill(worker, [target], "READY\n", delayMs);
			const parsed = JSON.parse(readFileSync(target, "utf8")) as { seq: number; payload: string };
			assert.equal(typeof parsed.seq, "number");
			if (parsed.seq === 0) {
				assert.ok(parsed.payload.startsWith("init-"));
			} else {
				assert.ok(parsed.payload.startsWith(`rev-${parsed.seq}-`));
				assert.equal(parsed.payload.length, `rev-${parsed.seq}-`.length + 2048);
			}
		});
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("SIGKILL chaos (15 runs): AkashicStore.remember survives kills with quick_check=ok and zero acknowledged data loss", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-sigkill-akashic-"));
	const worker = `
		import { writeSync } from "node:fs";
		import { AkashicStore } from "./src/memory/akashic/store.ts";
		const dbPath = process.argv[1];
		const proj = process.argv[2];
		const store = new AkashicStore(dbPath);
		for (let i = 1; i <= 500; i += 1) {
			const content = "chaos memory #" + i + " " + "k".repeat(256);
			store.remember({ content, kind: "project-state", scope: "project", project: proj, tags: ["chaos"], importance: 7 });
			writeSync(1, "ACK:" + i + "\\n");
			await new Promise((r) => setTimeout(r, 2));
		}
	`;
	try {
		await runPooled(15, WORKER_BATCH_SIZE, async (i) => {
			const dir = join(root, `run-${i}`);
			mkdirSync(dir, { recursive: true });
			const dbPath = join(dir, "akashic.db");
			const delayMs = 10 + ((i * 13) % 45);
			const res = await spawnAndSigkill(worker, [dbPath, dir], "ACK:1\n", delayMs);
			const acked = [...res.stdout.matchAll(/^ACK:(\d+)\r?\n/gmu)].map((m) => Number(m[1]));
			assert.ok(acked.length >= 1, `Run ${i}: expected at least 1 acknowledged memory before SIGKILL`);
			const maxAck = Math.max(...acked);

			assertQuickCheckOk(dbPath);
			const reopened = new AkashicStore(dbPath);
			try {
				const all = reopened.listMemories({ scope: "project", project: dir, limit: 1000 });
				const contents = new Set(all.map((m) => m.content));
				for (let n = 1; n <= maxAck; n += 1) {
					assert.ok(contents.has(`chaos memory #${n} ${"k".repeat(256)}`), `Run ${i}: missing acknowledged memory #${n}`);
				}
			} finally {
				reopened.close();
			}
		});
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("SIGKILL chaos (15 runs): LayerStore checkpoint and rewind remain intact and rewindable after kills", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-sigkill-layers-"));
	const worker = `
		import { writeFileSync, writeSync } from "node:fs";
		import { join } from "node:path";
		import { Cas } from "./src/ws/cas.ts";
		import { LayerStore } from "./src/ws/layers.ts";
		const dbPath = process.argv[1];
		const home = process.argv[2];
		const project = process.argv[3];
		const cas = new Cas(dbPath);
		const layers = new LayerStore({
			cas,
			guard: () => ({ home, allow: [], deny: [], shellTimeoutMs: 5000, shellEnvAllow: [] }),
		});
		await layers.checkpoint(project, "base");
		writeSync(1, "READY\\n");
		for (let n = 1; n <= 200; n += 1) {
			writeFileSync(join(project, "src.txt"), "step-" + n + "\\n");
			await layers.checkpoint(project, "step-" + n);
			await layers.rewind(project, "HEAD~1");
		}
	`;
	try {
		await runPooled(15, WORKER_BATCH_SIZE, async (i) => {
			const dir = join(root, `run-${i}`);
			const home = join(dir, "home");
			const project = join(dir, "project");
			mkdirSync(home, { recursive: true });
			mkdirSync(project, { recursive: true });
			writeFileSync(join(project, "src.txt"), "baseline-content\n", "utf8");
			writeFileSync(join(project, "keep.txt"), "unchanged-file\n", "utf8");

			const dbPath = join(dir, "cas.sqlite");
			const delayMs = 8 + ((i * 9) % 40);
			await spawnAndSigkill(worker, [dbPath, home, project], "READY\n", delayMs);

			assertQuickCheckOk(dbPath);
			const cas = new Cas(dbPath);
			try {
				const layers = new LayerStore({
					cas,
					guard: () => ({ home, allow: [], deny: [], shellTimeoutMs: 5000, shellEnvAllow: [] }),
				});
				const st = await layers.status(project, 25);
				assert.ok(st.commits.length >= 1, `Run ${i}: expected baseline checkpoint commit`);
				const baseCommit = st.commits[st.commits.length - 1]!;
				await layers.rewind(project, String(baseCommit.id));
				assert.equal(readFileSync(join(project, "src.txt"), "utf8"), "baseline-content\n");
				assert.equal(readFileSync(join(project, "keep.txt"), "utf8"), "unchanged-file\n");
			} finally {
				cas.close();
			}
		});
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("SIGKILL chaos (10 runs): Workspaces merge + recover preserves atomic pre-or-post snapshot integrity", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-sigkill-ws-"));
	const worker = `
		import { writeFileSync, writeSync } from "node:fs";
		import { join } from "node:path";
		import { Workspaces } from "./src/ws/workspace.ts";
		const home = process.argv[1];
		const wsRoot = process.argv[2];
		const project = process.argv[3];
		const ws = new Workspaces({
			home,
			wsRoot,
			guard: () => ({ home, profile: home, allow: [], deny: [], shellTimeoutMs: 5000, shellEnvAllow: [] }),
			settings: () => ({ enabled: true, nested: "copy", confine: "none" }),
			notice: () => undefined,
			sleep: async () => undefined,
		});
		const opened = await ws.open("run-chaos", "plain", project, "chaos merge");
		for (let f = 0; f < 16; f += 1) {
			writeFileSync(join(opened.folder, "file-" + f + ".txt"), "post-merge-" + f + "-" + "z".repeat(4096) + "\\n");
		}
		writeSync(1, "MERGING\\n");
		await ws.settle("run-chaos", "done");
	`;
	try {
		await runPooled(10, WORKER_BATCH_SIZE, async (i) => {
			const dir = join(root, `run-${i}`);
			const home = join(dir, "home");
			const wsRoot = join(dir, "wsroot");
			const project = join(dir, "project");
			mkdirSync(home, { recursive: true });
			mkdirSync(wsRoot, { recursive: true });
			mkdirSync(project, { recursive: true });
			for (let f = 0; f < 16; f += 1) {
				writeFileSync(join(project, `file-${f}.txt`), `pre-merge-${f}-${"a".repeat(256)}\n`, "utf8");
			}

			const delayMs = 2 + ((i * 5) % 34);
			await spawnAndSigkill(worker, [home, wsRoot, project], "MERGING\n", delayMs);

			const dbPath = join(home, "ws", "store.sqlite");
			assertQuickCheckOk(dbPath);
			const ws = new Workspaces({
				home,
				wsRoot,
				guard: () => ({ home, profile: home, allow: [], deny: [], shellTimeoutMs: 5000, shellEnvAllow: [] }),
				settings: () => ({ enabled: true, nested: "copy", confine: "none" }),
				notice: () => undefined,
				sleep: async () => undefined,
			});
			try {
				await ws.recover();
				assertQuickCheckOk(dbPath);
				const firstVal = readFileSync(join(project, "file-0.txt"), "utf8");
				const expectPost = firstVal.startsWith("post-merge-0-");
				const expectPre = firstVal.startsWith("pre-merge-0-");
				assert.ok(expectPost || expectPre, `Run ${i}: unexpected torn file-0 content: ${firstVal.slice(0, 40)}`);
				for (let f = 0; f < 16; f += 1) {
					const got = readFileSync(join(project, `file-${f}.txt`), "utf8");
					const expected = expectPost
						? `post-merge-${f}-${"z".repeat(4096)}\n`
						: `pre-merge-${f}-${"a".repeat(256)}\n`;
					assert.equal(got, expected, `Run ${i}: inconsistent/partial file-${f}.txt after recover()`);
					assert.equal(existsSync(join(project, `file-${f}.txt`)), true);
				}
			} finally {
				ws.cas.close();
			}
		});
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
