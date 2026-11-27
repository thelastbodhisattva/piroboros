import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ctx, defineTool, type ToolExecutionApi, type ToolRegistration } from "./durable.ts";
import { createSearch } from "./search.ts";
import { clipShellOutput } from "./shell.ts";

test("F-23.1: clipShellOutput isolates TextDecoder per call and flushes trailing bytes", async () => {
	let chunks: Array<string | Uint8Array> = [];
	const stubTool = defineTool({
		name: "bash",
		description: "run cmd",
		parameters: {} as never,
		replay: "unsafe",
		async execute(_args, api) {
			for (const chunk of chunks) {
				api.output(chunk as never);
			}
			return { output: [{ type: "text", text: "done" }] };
		},
	}) as unknown as ToolRegistration;

	const wrapped = clipShellOutput(stubTool);
	const fakeApi: ToolExecutionApi = {
		conversationId: "conv-shell",
		output: () => {},
	} as unknown as ToolExecutionApi;

	// Call 1 emits large text (> 30,000 so clipped HeadTail output is returned) ending in truncated 2-byte prefix of "€" (E2 82 AC)
	chunks = ["A".repeat(31_000), new Uint8Array([0xe2, 0x82])];
	const r1 = await wrapped.execute({} as never, fakeApi, ctx);
	const txt1 = String((r1.output?.[0] as { text?: string } | undefined)?.text ?? "");
	assert.equal(txt1.endsWith("\uFFFD"), true, "Call 1 must flush incomplete trailing UTF-8 sequence");

	// Call 2 emits lone 0xAC continuation byte + large text -> must NOT assemble "€" from Call 1
	chunks = [new Uint8Array([0xac]), "B".repeat(31_000)];
	const r2 = await wrapped.execute({} as never, fakeApi, ctx);
	const txt2 = String((r2.output?.[0] as { text?: string } | undefined)?.text ?? "");
	assert.equal(txt2.includes("€"), false, "Call 2 must NOT bleed UTF-8 bytes from Call 1");
});

test("F-23.2: createSearch close() destroys in-flight FileFinder and retries after transient loadFff failure", async () => {
	const dir = mkdtempSync(join(tmpdir(), "piroboros-f23-search-"));
	const home = join(dir, "home");
	const cwd = join(dir, "proj");

	try {
		// Case 1: close() called while waitForScan is pending must destroy finder and never add to holders
		let resolveScan!: (v: { ok: true }) => void;
		let finderDestroyed = false;
		const search1 = createSearch({
			home,
			guard: () => ({ home, profile: dir, deny: [], allow: [], shellTimeoutMs: 10_000, shellEnvAllow: [] }),
			loadFff: async () => ({
				binaryExists: () => true,
				FileFinder: {
					create: () => ({
						ok: true as const,
						value: {
							get isDestroyed() { return finderDestroyed; },
							destroy() { finderDestroyed = true; },
							waitForScan: () => new Promise<{ ok: true }>((resolve) => { resolveScan = resolve; }),
						},
					}),
				},
			}) as never,
		});

		const find1 = search1.tools.find((t) => t.name === "find")!;
		const fakeApi = {
			conversationId: "c1",
			snapshot: async () => ({ cwd }),
		} as unknown as ToolExecutionApi;

		const pendingExec = find1.execute({ query: "abc" } as never, fakeApi, ctx).catch((err) => err);
		// Let finderFor reach waitForScan
		await new Promise((r) => setTimeout(r, 20));
		search1.close();
		resolveScan({ ok: true });
		await pendingExec;

		assert.equal(finderDestroyed, true, "In-flight FileFinder created before close() must be destroyed");
		assert.equal(search1.indexCwd(), undefined, "Closed search must NOT retain holder in indexCwd()");

		// Case 2: transient loadFff failure recovers on subsequent call
		let loadAttempts = 0;
		const search2 = createSearch({
			home,
			guard: () => ({ home, profile: dir, deny: [], allow: [], shellTimeoutMs: 10_000, shellEnvAllow: [] }),
			rg: "__nonexistent_rg_for_test__",
			loadFff: async () => {
				loadAttempts += 1;
				if (loadAttempts === 1) throw new Error("transient load failure");
				return {
					binaryExists: () => true,
					FileFinder: {
						create: () => ({
							ok: true as const,
							value: {
								isDestroyed: false,
								destroy() {},
								waitForScan: async () => ({ ok: true }),
								fileSearch: () => ({
									ok: true,
									value: { items: [{ relativePath: "src/ok.ts", score: 1 }], scores: [{ total: 10 }], totalMatched: 1 },
								}),
							},
						}),
					},
				} as never;
			},
		});

		const find2 = search2.tools.find((t) => t.name === "find")!;
		await assert.rejects(() => find2.execute({ query: "ok" } as never, fakeApi, ctx));
		const okRes = await find2.execute({ query: "ok" } as never, fakeApi, ctx);
		assert.equal(loadAttempts, 2, "Transient loadFff failure must NOT stay permanently cached");
		assert.equal((okRes.details as { backend?: string })?.backend, "fff");
		search2.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
