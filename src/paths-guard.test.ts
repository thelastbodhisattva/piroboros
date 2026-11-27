import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT, ctx, ROOT, withCancel, type Context } from "./durable.ts";
import { createGuard, type GuardConfig } from "./guard.ts";
import { canonicalize, PathRefused } from "./paths.ts";

function makeConfig(home: string, deny: string[] = []): GuardConfig {
	return {
		home,
		profile: home,
		deny,
		allow: [],
		shellTimeoutMs: 5_000,
		shellEnvAllow: [],
	};
}

function getBeforeTool(guard: ReturnType<typeof createGuard>) {
	const fn = (
		guard.extension.hooks?.[0] as
			| {
					handlers?: {
						beforeTool?: (
							call: { name: string; id?: string; arguments: unknown },
							api: unknown,
							context?: Context,
						) => Promise<{ block?: string; arguments?: unknown } | undefined>;
					};
			  }
			| undefined
	)?.handlers?.beforeTool;
	assert.ok(fn, "guard beforeTool hook must be defined");
	return fn;
}

test("F-03: canonicalize rejects Windows forward-slash device paths and normalizes //./C:/ drive paths", () => {
	if (process.platform !== "win32") return;

	for (const bad of [
		"//./GLOBALROOT/Device/HarddiskVolume1/Windows/System32",
		"//?/GLOBALROOT/Device/HarddiskVolume1",
		"//./Volume{00000000-0000-0000-0000-000000000000}/x",
		"//./pipe/foo",
		"//?/UNC/evil-host/share/file",
	]) {
		assert.throws(() => canonicalize(bad), PathRefused, `Expected PathRefused for ${bad}`);
	}

	const norm = canonicalize("//./C:/Windows/System32");
	assert.equal(norm.toLowerCase(), "c:\\windows\\system32");
});

test("F-03: canonicalize resolves dangling symlinks/junctions, chained links, and throws PathRefused on cycles", () => {
	const root = mkdtempSync(join(tmpdir(), "piro-paths-"));
	const rootReal = realpathSync.native(root);
	try {
		const home = join(root, "home");
		const ws = join(root, "ws");
		const outside = join(root, "outside");
		mkdirSync(home, { recursive: true });
		mkdirSync(ws, { recursive: true });
		mkdirSync(outside, { recursive: true });

		const linkType = process.platform === "win32" ? "junction" : "dir";
		const linkDir = join(ws, "escape");
		const targetSub = join(outside, "nonexistent");
		// Target does not exist -> dangling junction/symlink
		symlinkSync(targetSub, linkDir, linkType);

		const resolved = canonicalize(join(linkDir, "payload.txt"));
		assert.equal(resolved, join(rootReal, "outside", "nonexistent", "payload.txt"));

		// Chained dangling links: a -> b -> outside/missing
		const linkB = join(ws, "b");
		const linkA = join(ws, "a");
		symlinkSync(join(outside, "missing"), linkB, linkType);
		symlinkSync(linkB, linkA, linkType);
		assert.equal(canonicalize(join(linkA, "sub", "file.ts")), join(rootReal, "outside", "missing", "sub", "file.ts"));

		// 2-node link cycle: cycA -> cycB -> cycA
		const cycA = join(ws, "cycA");
		const cycB = join(ws, "cycB");
		symlinkSync(cycB, cycA, linkType);
		symlinkSync(cycA, cycB, linkType);
		assert.throws(() => canonicalize(join(cycA, "x.txt")), PathRefused);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-03 + writerDenied: guard blocks report-only codemode, dangling-junction write escapes, and propagates aborts", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-guard-"));
	try {
		const home = join(root, "home");
		const ws = join(root, "ws");
		const outside = join(root, "outside");
		mkdirSync(home, { recursive: true });
		mkdirSync(ws, { recursive: true });
		mkdirSync(outside, { recursive: true });

		const linkType = process.platform === "win32" ? "junction" : "dir";
		const linkDir = join(ws, "escape");
		symlinkSync(join(outside, "nonexistent"), linkDir, linkType);

		const config = makeConfig(home);
		const guardReportOnly = createGuard({
			config: () => config,
			reportOnly: async () => true,
		});
		const beforeReportOnly = getBeforeTool(guardReportOnly);
		const rootApi = {
			conversationId: ROOT,
			snapshot: async () => ({ cwd: ws }),
		};

		const cmRes = await beforeReportOnly({ name: "codemode", arguments: { code: "return 1;" } }, rootApi, ctx);
		assert.match(cmRes?.block ?? "", /blocked by guard:/i);

		const guardChild = createGuard({
			config: () => config,
			pipeline: async () => ({ vesperia: 2 }),
		});
		const beforeChild = getBeforeTool(guardChild);
		const childApi = {
			conversationId: 2,
			snapshot: async () => ({ cwd: ws }),
		};
		const escapeWrite = await beforeChild(
			{ name: "write", arguments: { path: "escape/pwn.txt", content: "hi" } },
			childApi,
			ctx,
		);
		assert.match(escapeWrite?.block ?? "", /working directory/i);

		// Aborted context must NOT swallow abort and fall back to cwd = undefined
		const { context: cancelledCtx, cancel } = withCancel(BACKGROUND_CONTEXT);
		cancel(new DOMException("aborted", "AbortError"));
		const abortApi = {
			conversationId: ROOT,
			snapshot: async (_doc: unknown, _id: unknown, callCtx: Context) => {
				callCtx.abortSignal?.throwIfAborted();
				return { cwd: ws };
			},
		};
		await assert.rejects(
			() => beforeChild({ name: "write", arguments: { path: "inside.txt", content: "hi" } }, abortApi, cancelledCtx),
			/abort/i,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
