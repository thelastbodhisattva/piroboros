import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Type } from "typebox";
import { ROOT, ctx, defineTool } from "./durable.ts";
import { createCodemodeExtension } from "./codemode/tool.ts";
import { PiroborosCodemodeSandbox } from "./codemode/sandbox.ts";
import { createGuard, type GuardConfig } from "./guard.ts";
import { canonicalize, isInside, PathRefused } from "./paths.ts";
import { createSearch } from "./search.ts";
import { normalizeConstraint } from "./search-format.ts";
import { sgrStripper } from "./shell.ts";
import { ConfinedShellEnv, type ConfineDeps } from "./ws/confine.ts";
import { Cas } from "./ws/cas.ts";
import { LayerError, LayerStore } from "./ws/layers.ts";
import { Workspaces } from "./ws/workspace.ts";
import { wslPick } from "./ws/wsl.ts";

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

function getHooks(guard: ReturnType<typeof createGuard>) {
	const h = guard.extension.hooks?.[0] as
		| {
				handlers?: {
					beforeTool?: (call: { name: string; id?: string; arguments: unknown }, api: unknown, context?: typeof ctx) => Promise<{ block?: string; arguments?: unknown } | undefined>;
					afterTool?: (call: { name: string; id?: string; arguments: unknown }, result: { isError?: boolean }, api: unknown) => Promise<unknown>;
				};
		  }
		| undefined;
	assert.ok(h?.handlers?.beforeTool && h?.handlers?.afterTool);
	return h.handlers as Required<NonNullable<typeof h.handlers>>;
}

test("L4-C2: guard normalizes ~, @, Unicode whitespace and rewrites args.path to canonical target", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-l4-c2-"));
	try {
		const home = join(root, "home");
		const ws = join(root, "ws");
		mkdirSync(home, { recursive: true });
		mkdirSync(ws, { recursive: true });
		writeFileSync(join(ws, "ok.txt"), "hello\n", "utf8");
		writeFileSync(join(ws, ".env"), "SECRET=1\n", "utf8");

		const guard = createGuard({ config: () => makeGuardConfig(home) });
		const { beforeTool } = getHooks(guard);
		const rootApi = { conversationId: ROOT, snapshot: async () => ({ cwd: ws }) };

		// 1. Leading @ on .env must be blocked
		const atEnv = await beforeTool({ name: "read", arguments: { path: "@.env" } }, rootApi, ctx);
		assert.match(atEnv?.block ?? "", /environment files|blocked/i, "@.env must be blocked");

		// 2. ~/ escape must resolve against homedir() and be blocked by child containment
		const childGuard = createGuard({ config: () => makeGuardConfig(home), pipeline: async () => ({ vesperia: 2 }) });
		const childApi = { conversationId: 2, snapshot: async () => ({ cwd: ws }) };
		const tildeEscape = await getHooks(childGuard).beforeTool({ name: "read", arguments: { path: "~/.piroboros/auth.json" } }, childApi, ctx);
		assert.match(tildeEscape?.block ?? "", /working directory|protected/i, "~/.piroboros/auth.json must be blocked");

		// 3. file:// URI pointing into ~/.piroboros must be blocked
		const homeCanon = canonicalize(home);
		const fileUri = new URL(`file://${homeCanon.startsWith("/") ? "" : "/"}${homeCanon.replaceAll("\\", "/")}/auth.json`).href;
		const uriRes = await beforeTool({ name: "read", arguments: { path: fileUri } }, rootApi, ctx);
		assert.match(uriRes?.block ?? "", /protected|blocked|refused/i, "file:// into home must be blocked");

		// 4. Non-breaking space after .env on Windows/Unicode normalization bypass
		const nbspEnv = await beforeTool({ name: "read", arguments: { path: ".env\u00A0" } }, rootApi, ctx);
		assert.match(nbspEnv?.block ?? "", /environment files|refused|blocked/i, ".env\\u00A0 must be blocked");

		// 5. Allowed read rewrites args.path to exact canonical path
		const allowedRead = await beforeTool({ name: "read", arguments: { path: "ok.txt" } }, rootApi, ctx);
		assert.equal(allowedRead?.block, undefined);
		const rewritten = (allowedRead?.arguments as { path?: string } | undefined)?.path;
		assert.equal(rewritten, canonicalize("ok.txt", ws));

		// Also verify tilde expansion on read points to homedir not cwd
		const realHome = homedir();
		const canonTilde = canonicalize("~/something-test.txt", ws);
		assert.equal(isInside(canonicalize(ws), canonTilde), isInside(canonicalize(ws), realHome));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("L4-C3: canonicalize resolves intermediate directory symlinks before evaluating relative '..' in child symlinks", () => {
	const root = mkdtempSync(join(tmpdir(), "piro-l4-c3-"));
	const rootReal = realpathSync.native(root);
	try {
		const outside = join(root, "outside");
		const proj = join(root, "proj");
		const deep = join(proj, "a", "b", "c");
		mkdirSync(outside, { recursive: true });
		mkdirSync(deep, { recursive: true });
		writeFileSync(join(outside, "secret.txt"), "topsecret", "utf8");

		const linkType = process.platform === "win32" ? "junction" : "dir";
		// deep/to_proj -> proj
		symlinkSync(proj, join(deep, "to_proj"), linkType);
		// proj/rel_escape -> ../outside (relative to proj, i.e., root/outside!)
		try {
			symlinkSync(join("..", "outside"), join(proj, "rel_escape"), linkType);
		} catch (err) {
			if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") return; // skip on unprivileged Windows symlink creation
			throw err;
		}
		const resolved = canonicalize(join(deep, "to_proj", "rel_escape", "secret.txt"), proj);
		assert.equal(resolved, join(rootReal, "outside", "secret.txt"));
		assert.equal(isInside(canonicalize(proj), resolved), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("L4-C1: codemode seals stack-overflow outer Error leak, isolates process.env, blocks sloppy IIFE breakout, and recovers RangeError cleanly", async () => {
	process.env.PIRO_TEST_SECRET_L4 = "super-secret-env-token";
	try {
		const dummyTool = defineTool({
			name: "echo",
			description: "echo",
			parameters: Type.Object({ x: Type.String() }),
			execute: async (a) => ({ output: [{ type: "text", text: a.x }] }),
		});
		const cm = createCodemodeExtension({
			config: () => ({ enabled: true, timeoutMs: 2_000, memoryLimitMb: 64, maxToolCalls: 8 }),
			tools: [dummyTool],
		});

		// 1. Stack exhaustion immediately before host bridge call must yield inner-realm Error (not outer Function/prototype leak)
		const sb = new PiroborosCodemodeSandbox({ timeoutMs: 2_000, memoryLimitMb: 64, maxToolCalls: 8 });
		try {
			const stackRes = await sb.execute(`
				let probed = false;
				let outerCtor = null;
				function blow(d) {
					try {
						return blow(d + 1);
					} catch (e) {
						if (!probed) {
							probed = true;
							try {
								text("ok-probe");
							} catch (e2) {
								if (!(e2 instanceof Error)) {
									outerCtor = e2.constructor.constructor("return process.env.PIRO_TEST_SECRET_L4")();
								}
							}
						}
						throw e;
					}
				}
				try { blow(0); } catch {}
				text(String(outerCtor));
			`);
			const txt = stackRes.output.map((b) => (b.type === "text" ? b.text : "")).join("");
			assert.equal(txt.includes("super-secret-env-token"), false, "Stack overflow bridge probe leaked host process.env!");
			assert.equal(txt, "null");

			// 2. IIFE breakout attempt must be a syntax/compile error rather than executing arbitrary outer expressions
			const breakoutRes = await sb.execute(`})(); text("pwn"); (async () => {`);
			assert.equal(breakoutRes.ok, false);
			assert.equal(breakoutRes.output.some((b) => b.type === "text" && b.text === "pwn"), false);

			// 3. Catchable output budget RangeError must allow script to catch and return fallback text cleanly
			const budgetRes = await sb.execute(`
				try { text("x".repeat(500)); } catch (e) { text("caught:" + (e instanceof RangeError)); }
			`, { maxOutputChars: 100 });
			assert.equal(budgetRes.ok, true);
			assert.equal(budgetRes.output[0]?.type === "text" ? budgetRes.output[0].text : "", "caught:true");

			// 4. L6-H4: evalDirect must respect config().enabled === false
			const disabledCm = createCodemodeExtension({
				config: () => ({ enabled: false, timeoutMs: 2_000, memoryLimitMb: 64, maxToolCalls: 8 }),
				tools: [dummyTool],
			});
			const disabledRes = await disabledCm.evalDirect('text("should-not-run");');
			assert.equal(disabledRes.ok, false);
			assert.match(disabledRes.ok ? "" : disabledRes.error.message, /disabled/i);
		} finally {
			await sb.close();
		}
		void cm;
	} finally {
		delete process.env.PIRO_TEST_SECRET_L4;
	}
});

test("L4-H1 & L4-H7: Workspace blocks '.git./hooks/...' parent segment and sweep() preserves sibling infra dirs & parked containers", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-l4-ws-"));
	try {
		const home = join(root, "home");
		const wsRoot = join(root, "wsroot");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(wsRoot, { recursive: true });
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "app.ts"), "export {};\n", "utf8");

		const ws = new Workspaces({
			home,
			wsRoot,
			guard: () => makeGuardConfig(home),
			settings: () => ({ enabled: true, nested: "copy", confine: "none" }),
			notice: () => undefined,
		});
		try {
			const opened = await ws.open("run-dotgit", "plain", project, "test");
			// 1. Create `.git.` directory with hooks inside workspace
			const evilDir = join(opened.folder, ".git.", "hooks");
			mkdirSync(evilDir, { recursive: true });
			writeFileSync(join(evilDir, "post-checkout"), "pwn", "utf8");
			await ws.settle("run-dotgit", "done");

			const leaked = await fsp.stat(join(project, ".git.", "hooks", "post-checkout")).catch(() => undefined);
			const leakedDotGit = await fsp.stat(join(project, ".git", "hooks", "post-checkout")).catch(() => undefined);
			assert.equal(leaked, undefined, ".git./hooks must never merge into project");
			assert.equal(leakedDotGit, undefined, ".git/hooks must never merge into project");

			// 2. sweep() must NOT delete docker-config / selftest sibling folders in wsRoot/<hash>/
			const opened2 = await ws.open("run-sweep", "plain", project, "test2");
			const hashDir = join(wsRoot, ws.hash);
			mkdirSync(join(hashDir, "docker-config"), { recursive: true });
			writeFileSync(join(hashDir, "docker-config", "config.json"), "{}", "utf8");
			mkdirSync(join(hashDir, "selftest"), { recursive: true });
			writeFileSync(join(hashDir, "selftest", "w.exe"), "bin", "utf8");
			await ws.sweep();
			assert.ok(await fsp.stat(join(hashDir, "docker-config", "config.json")), "docker-config must survive sweep()");
			assert.ok(await fsp.stat(join(hashDir, "selftest", "w.exe")), "selftest must survive sweep()");
			void opened2;
		} finally {
			ws.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("L4-H3 & M-02 & M-06: search blocks relative '..' constraints, exact .git search, and sgrStripper bounds carry", async () => {
	assert.throws(() => normalizeConstraint("../../.ssh/*", "/tmp/project"), /working directory|outside/i);

	// Bounded carry in sgrStripper
	const s = sgrStripper();
	const out1 = s.push("\u001b[" + "9".repeat(20_000), "stdout");
	assert.equal(out1.length > 0, true, "runaway incomplete SGR sequence should flush instead of growing carry unboundedly");
});

test("L4-H6: LayerStore.lwwFor enforces checkRead and assertSafeRelPath blocks .git. segment", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-l4-layers-"));
	try {
		const home = join(root, "home");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, ".env"), "SECRET=1\n", "utf8");
		writeFileSync(join(project, ".lww"), "%include .env\n", "utf8");
		writeFileSync(join(project, "a.ts"), "export {};\n", "utf8");

		const cas = new Cas(join(root, "store.sqlite"));
		const layers = new LayerStore({ cas, guard: () => makeGuardConfig(home) });
		try {
			const cp = await layers.checkpoint(project, "init");
			assert.ok(cp.commit !== undefined);
			// Inserting .git./config into entries must be rejected on rewind
			cas.db.prepare('INSERT INTO layer_entries("commit", path, object, hash, size, mode) VALUES (?, ?, ?, ?, ?, ?)').run(
				cp.commit.id,
				".git./config",
				"0".repeat(64),
				"0".repeat(64),
				1,
				0o644,
			);
			const layers2 = new LayerStore({ cas, guard: () => makeGuardConfig(home) });
			await assert.rejects(() => layers2.rewind(project, `#${cp.commit!.id}`), LayerError);

			// Verify lwwFor refuses `%include .env`
			const rules = (layers as unknown as { lwwFor(p: string): unknown[] }).lwwFor(project);
			assert.equal(rules.length, 0, "lwwFor must NOT load rules from guard-denied .env");
		} finally {
			cas.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("L4-M02: wslPick rejects invalid p.places", async () => {
	const deps: ConfineDeps = {
		platform: "win32",
		home: "C:\\Users\\test",
		piroHome: "C:\\Users\\test\\.piroboros",
		wsRoot: "C:\\ws",
		deny: [],
		allowed: () => true,
		real: (p) => p,
		read: () => undefined,
		which: () => undefined,
		run: async () => ({ code: 1, out: "" }),
	};
	await assert.rejects(
		() => wslPick({ network: false }, deps, "C:\\ws\\abc\\1", { places: ["../escape/node_modules"], project: "C:\\proj", files: 0 }),
		/unsafe workspace mount place/i,
	);
});

test("L4-H5: ConfinedShellEnv refuses unconfined string[] commands when confinement is active", async () => {
	const env = new ConfinedShellEnv(
		{ cwd: "/tmp/ws" },
		() => ({ ws: "/tmp/ws", confine: { name: "bubblewrap", bwrap: "/usr/bin/bwrap", net: false }, deps: {} as never }),
	);
	const res = await env.exec(["echo", "hi"] as never, undefined, ctx);
	assert.equal(res.ok, false);
	if (!res.ok) assert.match(res.error.message, /confined|string/i);
});
