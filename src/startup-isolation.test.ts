import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { USAGE } from "./main.ts";

const ROOT_DIR = process.cwd();
const FORBIDDEN_TUI_RE = /(?:\/|^)(?:ink|react|react-reconciler|yoga-layout)(?:\/|$)/i;
const FORBIDDEN_HELP_RE = /(?:\/|^)(?:ink|react|react-reconciler|yoga-layout|@earendil-works\/pi-ai|@earendil-works\/pi-durable|typebox)(?:\/|$)/i;

function inspectLoadedModules(script: string, extraEnv: Record<string, string> = {}): string[] {
	const hook = [
		'import { registerHooks } from "node:module";',
		"const loaded = [];",
		"registerHooks({ resolve(specifier, ctx, next) { const r = next(specifier, ctx); loaded.push(r.url); return r; } });",
		script,
		'process.stdout.write("\\n__LOADED__" + JSON.stringify(loaded));',
	].join("\n");
	const out = execFileSync(process.execPath, ["--input-type=module", "-e", hook], {
		cwd: ROOT_DIR,
		encoding: "utf8",
		env: { ...process.env, ...extraEnv },
	});
	const marker = out.lastIndexOf("__LOADED__");
	assert.notEqual(marker, -1, `Expected module list marker in output:\n${out}`);
	return JSON.parse(out.slice(marker + "__LOADED__".length)) as string[];
}

test("bin/piroboros.mjs --help matches main.ts USAGE byte-for-byte and stays fast", () => {
	const samples: number[] = [];
	let stdout = "";
	for (let i = 0; i < 3; i += 1) {
		const t0 = performance.now();
		stdout = execFileSync(process.execPath, ["bin/piroboros.mjs", "--help"], {
			cwd: ROOT_DIR,
			encoding: "utf8",
		});
		samples.push(performance.now() - t0);
	}
	assert.equal(stdout, `${USAGE}\n`);
	samples.sort((a, b) => a - b);
	const isCi = process.env.CI === "true";
	const helpCeilingMs = isCi ? (process.platform === "win32" ? 1_500 : 400) : 250;
	assert.ok(samples[1]! <= helpCeilingMs, `Expected median --help <= ${helpCeilingMs} ms, got ${samples[1]!.toFixed(1)} ms`);
});

test("src/main.ts --help loads zero heavy runtime or TUI packages", () => {
	const loaded = inspectLoadedModules('const { main } = await import("./src/main.ts"); await main(["--help"], { stdout: () => {} });');
	const bad = loaded.filter((u) => FORBIDDEN_HELP_RE.test(u));
	assert.deepEqual(bad, [], `Unexpected heavy modules loaded on --help: ${bad.join(", ")}`);
	if (existsSync(join(ROOT_DIR, "dist/main.js"))) {
		const distLoaded = inspectLoadedModules('const { main } = await import("./dist/main.js"); await main(["--help"], { stdout: () => {} });');
		const distBad = distLoaded.filter((u) => FORBIDDEN_HELP_RE.test(u));
		assert.deepEqual(distBad, [], `Unexpected heavy modules loaded on compiled --help: ${distBad.join(", ")}`);
	}
});

test("src/web-server.ts and compiled dist/web-server.js never import ink or react", () => {
	const loaded = inspectLoadedModules('await import("./src/web-server.ts");', { PIROBOROS_WEB_NO_AUTOSTART: "1" });
	const bad = loaded.filter((u) => FORBIDDEN_TUI_RE.test(u));
	assert.deepEqual(bad, [], `src/web-server.ts loaded ink/react modules: ${bad.join(", ")}`);
	if (existsSync(join(ROOT_DIR, "dist/web-server.js"))) {
		const distLoaded = inspectLoadedModules('await import("./dist/web-server.js");', { PIROBOROS_WEB_NO_AUTOSTART: "1" });
		const distBad = distLoaded.filter((u) => FORBIDDEN_TUI_RE.test(u));
		assert.deepEqual(distBad, [], `dist/web-server.js loaded ink/react modules: ${distBad.join(", ")}`);
	}
});

test("cold startWeb() boots fast and immediately serves GET / and GET /api/state", async () => {
	const home = mkdtempSync(join(tmpdir(), "piroboros-cold-web-"));
	try {
		const entry = existsSync(join(ROOT_DIR, "dist/web-server.js")) ? "./dist/web-server.js" : "./src/web-server.ts";
		const out = execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				[
					`const { startWeb } = await import(${JSON.stringify(entry)});`,
					"const t0 = performance.now();",
					`const s = await startWeb({ host: "127.0.0.1", port: 0, home: ${JSON.stringify(home)}, registerSignalHandlers: false });`,
					"const bootMs = performance.now() - t0;",
					'const rootRes = await fetch(`${s.url}/`);',
					"const html = await rootRes.text();",
					'const stateRes = await fetch(`${s.url}/api/state`, { headers: { Authorization: `Bearer ${s.sessionToken}` } });',
					"const stateJson = await stateRes.json();",
					"await s.close();",
					'process.stdout.write("\\n__WEB__" + JSON.stringify({ bootMs, rootStatus: rootRes.status, htmlLen: html.length, stateStatus: stateRes.status, version: stateJson.version, suggestRev: stateJson.suggestRev }));',
				].join("\n"),
			],
			{
				cwd: ROOT_DIR,
				encoding: "utf8",
				env: { ...process.env, PIROBOROS_WEB_NO_AUTOSTART: "1" },
			},
		);
		const marker = out.lastIndexOf("__WEB__");
		assert.notEqual(marker, -1, `Expected __WEB__ marker in output:\n${out}`);
		const result = JSON.parse(out.slice(marker + "__WEB__".length)) as {
			bootMs: number;
			rootStatus: number;
			htmlLen: number;
			stateStatus: number;
			version: string;
			suggestRev: number;
		};
		const isCi = process.env.CI === "true";
		const webBootCeilingMs = isCi ? (process.platform === "win32" ? 4_000 : 1_000) : 500;
		assert.ok(result.bootMs < webBootCeilingMs, `Expected cold startWeb() < ${webBootCeilingMs} ms, got ${result.bootMs.toFixed(1)} ms`);
		assert.equal(result.rootStatus, 200);
		assert.ok(result.htmlLen > 1_000, "Expected non-empty rendered HTML response");
		assert.equal(result.stateStatus, 200);
		assert.equal(typeof result.version, "string");
		assert.equal(typeof result.suggestRev, "number");
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
