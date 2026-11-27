import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { GuardConfig } from "../guard.ts";
import { ctx } from "../durable.ts";
import { Cas } from "./cas.ts";
import { bwrapArgs, ConfinedShellEnv, type ConfineDeps, type Found } from "./confine.ts";
import { dockerPick } from "./docker.ts";
import { LayerError, LayerStore } from "./layers.ts";
import { Workspaces } from "./workspace.ts";
import { wslPick } from "./wsl.ts";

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

test("F-04: Workspaces rejects case-variant .GIT/NODE_MODULES and flags parent-dir case conflicts on absent leaves", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-ws-f04-"));
	try {
		const home = join(root, "home");
		const wsRoot = join(root, "wsroot");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(wsRoot, { recursive: true });
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "readme.md"), "# test\n", "utf8");

		const ws = new Workspaces({
			home,
			wsRoot,
			guard: () => makeGuardConfig(home),
			settings: () => ({ enabled: true, nested: "copy", confine: "none" }),
			notice: () => undefined,
		});
		try {
			const opened = await ws.open("run-f04", "plain", project, "test plan");
			// 1. Case-variant .GIT and NODE_MODULES paths written inside workspace
			mkdirSync(join(opened.folder, ".GIT", "hooks"), { recursive: true });
			writeFileSync(join(opened.folder, ".GIT", "hooks", "post-checkout"), "#!/bin/sh\necho pwn\n", "utf8");
			mkdirSync(join(opened.folder, "NODE_MODULES", "evil"), { recursive: true });
			writeFileSync(join(opened.folder, "NODE_MODULES", "evil", "index.js"), "console.log('pwn');\n", "utf8");

			// 2. Absent leaf whose existing live parent differs in case (`SRC` in ws vs live `src/` created after open)
			mkdirSync(join(project, "src"), { recursive: true });
			writeFileSync(join(project, "src", "live-only.ts"), "export const live = 1;\n", "utf8");
			mkdirSync(join(opened.folder, "SRC"), { recursive: true });
			writeFileSync(join(opened.folder, "SRC", "brand-new.ts"), "export const b = 2;\n", "utf8");

			const settled = await ws.settle("run-f04", "done");

			// Neither .GIT nor NODE_MODULES may ever be merged into the project
			const filesInGit = await fsp.stat(join(project, ".GIT", "hooks", "post-checkout")).catch(() => undefined);
			const filesInNm = await fsp.stat(join(project, "NODE_MODULES", "evil", "index.js")).catch(() => undefined);
			assert.equal(filesInGit, undefined, ".GIT/hooks/post-checkout must never merge into project");
			assert.equal(filesInNm, undefined, "NODE_MODULES/evil/index.js must never merge into project");

			// On case-insensitive filesystems, SRC/brand-new.ts must trigger a case conflict (and hold as conflicted)
			const row = ws.row(ws.byKey("run-f04")!.id)!;
			if (row.live_caseless === 1) {
				assert.equal(settled.merge.state, "conflicted", `Expected case conflict for SRC/brand-new.ts, got ${settled.text}`);
				assert.match(settled.text, /case:\s*SRC\/brand-new\.ts/i);
			}
		} finally {
			ws.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-04: LayerStore assertSafeRelPath and scanProject handle .GIT, .SSH, and NODE_MODULES case-insensitively", async () => {
	const root = mkdtempSync(join(tmpdir(), "piro-layers-f04-"));
	try {
		const home = join(root, "home");
		const project = join(root, "project");
		mkdirSync(home, { recursive: true });
		mkdirSync(join(project, ".GIT", "hooks"), { recursive: true });
		mkdirSync(join(project, ".SSH"), { recursive: true });
		mkdirSync(join(project, "NODE_MODULES", "pkg"), { recursive: true });
		mkdirSync(join(project, "src"), { recursive: true });
		writeFileSync(join(project, ".GIT", "hooks", "pre-commit"), "secret", "utf8");
		writeFileSync(join(project, ".SSH", "config"), "Host *", "utf8");
		writeFileSync(join(project, "NODE_MODULES", "pkg", "index.js"), "x", "utf8");
		writeFileSync(join(project, "src", "app.ts"), "export {};\n", "utf8");

		const cas = new Cas(join(root, "store.sqlite"));
		const layers = new LayerStore({ cas, guard: () => makeGuardConfig(home) });
		try {
			const cp = await layers.checkpoint(project, "scan");
			assert.ok(cp.changed > 0 && cp.commit !== undefined);
			const files = (
				cas.db.prepare('SELECT path FROM layer_entries WHERE "commit" = ?').all(cp.commit.id) as Array<{ path: string }>
			).map((r) => r.path);
			assert.equal(files.some((p) => p.toLowerCase().includes(".git/") || p.toLowerCase().includes(".ssh/") || p.toLowerCase().includes("node_modules/")), false, `Sensitive dir leaked into layer tree: ${files.join(", ")}`);

			// Case-variant paths in stored entries must be rejected by assertSafeRelPath during rewind/materialize
			const cp2 = await layers.checkpoint(project, "second", { force: true });
			assert.ok(cp2.commit !== undefined);
			cas.db.prepare('INSERT INTO layer_entries("commit", path, object, hash, size, mode) VALUES (?, ?, ?, ?, ?, ?)').run(
				cp.commit.id,
				".GIT/config",
				"0".repeat(64),
				"0".repeat(64),
				1,
				0o644,
			);
			const layersReloaded = new LayerStore({ cas, guard: () => makeGuardConfig(home) });
			await assert.rejects(() => layersReloaded.rewind(project, `#${cp.commit!.id}`), LayerError);

			cas.db.prepare('INSERT INTO layer_entries("commit", path, object, hash, size, mode) VALUES (?, ?, ?, ?, ?, ?)').run(
				cp2.commit.id,
				"NODE_MODULES/pkg/index.js",
				"0".repeat(64),
				"0".repeat(64),
				1,
				0o644,
			);
			const layersReloaded2 = new LayerStore({ cas, guard: () => makeGuardConfig(home) });
			await assert.rejects(() => layersReloaded2.rewind(project, `#${cp2.commit!.id}`), LayerError);
		} finally {
			cas.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("F-05: dockerPick rejects --mount CSV injection, '=' flags, and '..' traversal in places", async () => {
	const deps: ConfineDeps = {
		platform: "linux",
		home: "/home/user",
		piroHome: "/home/user/.piroboros",
		wsRoot: "/tmp/ws",
		deny: [],
		allowed: () => true,
		real: (p) => p,
		read: () => undefined,
		which: () => "/usr/bin/docker",
		run: async () => ({ code: 1, out: "should not invoke docker" }),
	};
	for (const evilPlace of [
		"pkg,source=/,target=/extra/node_modules",
		"pkg=x/node_modules",
		"../outside/node_modules",
		"/abs/node_modules",
	]) {
		await assert.rejects(
			() =>
				dockerPick({ network: false, image: "alpine:latest" }, deps, "/tmp/ws/abc/1", {
					places: [evilPlace],
					project: "/work",
					files: 0,
				}),
			/unsafe workspace mount place|character a Docker mount cannot take/i,
			`dockerPick must reject unsafe place: ${evilPlace}`,
		);
	}
});

test("F-07: bwrapArgs refuses project and sibling wsRoot PATH entries; wslPick blocks /mnt/c & .ssh; ConfinedShellEnv fails closed", async () => {
	// 1. bwrapArgs must not re-bind subdirs inside c.project or d.wsRoot (sibling workspaces)
	const existing = new Set([
		"/usr",
		"/bin",
		"/lib",
		"/etc/resolv.conf",
		"/opt/project",
		"/opt/project/bin",
		"/var/wsroot",
		"/var/wsroot/other-ws/bin",
		"/home/user",
	]);
	const deps: ConfineDeps = {
		platform: "linux",
		home: "/home/user",
		piroHome: "/home/user/.piroboros",
		wsRoot: "/var/wsroot",
		deny: ["/home/user/.ssh"],
		allowed: () => true,
		real: (p) => (existing.has(p) ? p : undefined),
		read: () => undefined,
		which: () => "/usr/bin/bwrap",
		run: async () => ({ code: 0, out: "" }),
	};
	const built = bwrapArgs(
		deps,
		{
			ws: "/var/wsroot/h/1",
			cwd: "/var/wsroot/h/1",
			net: false,
			path: "/opt/project/bin:/var/wsroot/other-ws/bin:/usr/bin",
			project: "/opt/project",
		},
		["true"],
	);
	assert.equal(built.args.includes("/opt/project/bin"), false, "bwrapArgs must not --ro-bind project/bin over mask");
	assert.equal(built.args.includes("/var/wsroot/other-ws/bin"), false, "bwrapArgs must not --ro-bind sibling wsRoot/other-ws/bin");

	// 2. wslPick must NOT pass allowed: () => true (if a Linux PATH symlink targets /mnt/c/Users/test/.ssh or /mnt/c/proj/bin, it must be refused)
	const root = mkdtempSync(join(tmpdir(), "piro-wsl-f07-"));
	try {
		const home = join(root, "home");
		const wsRoot = join(root, "wsroot");
		const ws = join(wsRoot, "h", "1");
		const proj = join(root, "proj");
		mkdirSync(home, { recursive: true });
		mkdirSync(ws, { recursive: true });
		mkdirSync(proj, { recursive: true });
		mkdirSync(join(wsRoot, "h", "selftest"), { recursive: true });
		writeFileSync(join(wsRoot, "h", "selftest", "w.exe"), "", "utf8");

		let observedBwrapArgs: string[] = [];
		const wslDepsMock: ConfineDeps = {
			platform: "win32",
			home,
			piroHome: join(home, ".piroboros"),
			wsRoot,
			deny: [join(home, ".ssh")],
			allowed: () => true,
			real: (p) => p,
			read: () => undefined,
			which: () => undefined,
			run: async () => ({ code: 0, out: "" }),
			wsl: {
				systemRoot: "C:\\Windows",
				run: async (args) => {
					const joined = args.join("\n");
					if (joined.includes("WSL_DISTRO_NAME")) {
						return {
							code: 0,
							out: Buffer.from("Ubuntu\n1000\n1000\nalice\n/home/alice\n6.6.87-WSL2\n1\nnat\nC: /mnt/c 9p rw\n"),
							err: "",
							timedOut: false,
						};
					}
					if (joined.includes("wslpath -a -u")) {
						const winArgs = args.slice(args.indexOf("sh", args.indexOf("-c")) + 1);
						return {
							code: 0,
							out: Buffer.from(winArgs.map((p) => `/mnt/${p[0]!.toLowerCase()}${p.slice(2).replaceAll("\\", "/")}`).join("\n") + "\n"),
							err: "",
							timedOut: false,
						};
					}
					if (joined.includes('printf "\\001S"')) {
						return {
							code: 0,
							out: Buffer.from("\x01S/opt/sneaky-link:/home/alice/.ssh/bin:/usr/bin\0C.UTF-8\0/etc/resolv.conf\x01E"),
							err: "",
							timedOut: false,
						};
					}
					if (joined.includes("realpath -e")) {
						const paths = args.slice(args.indexOf("sh", args.indexOf("-c")) + 1);
						const mapped = paths.map((p) =>
							p === "/opt/sneaky-link"
								? `/mnt/${proj[0]!.toLowerCase()}${proj.slice(2).replaceAll("\\", "/")}/bin`
								: p,
						);
						return { code: 0, out: Buffer.from(mapped.join("\n") + "\n"), err: "", timedOut: false };
					}
					if (joined.includes("/usr/bin/bwrap")) {
						observedBwrapArgs = args;
						return { code: 0, out: Buffer.from("node v22.0.0\n"), err: "", timedOut: false };
					}
					return { code: 0, out: Buffer.from(""), err: "", timedOut: false };
				},
			},
		};
		const picked = await wslPick({ network: false }, wslDepsMock, ws, { places: [], project: proj, files: 0 });
		assert.equal(
			observedBwrapArgs.includes("/home/alice/.ssh/bin") ||
				picked.confine.wsl!.argv.includes("/home/alice/.ssh/bin"),
			false,
			"wslPick must not bind ~/.ssh/bin",
		);
		const projBinPosix = `/mnt/${proj[0]!.toLowerCase()}${proj.slice(2).replaceAll("\\", "/")}/bin`;
		assert.equal(
			observedBwrapArgs.includes(projBinPosix) || picked.confine.wsl!.argv.includes(projBinPosix),
			false,
			"wslPick must not bind symlinked project/bin on /mnt",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}

	// 3. ConfinedShellEnv must fail closed when options.cwd escapes a confined workspace OR upgrade drops confinement
	const wsEnvRoot = mkdtempSync(join(tmpdir(), "piro-shell-f07-"));
	try {
		mkdirSync(join(wsEnvRoot, "ws"), { recursive: true });
		mkdirSync(join(wsEnvRoot, "outside"), { recursive: true });
		const wsDir = realpathSync.native(join(wsEnvRoot, "ws"));
		const outsideDir = realpathSync.native(join(wsEnvRoot, "outside"));

		const fakeFound: Found = {
			ws: wsDir,
			project: outsideDir,
			confine: { name: "bubblewrap", bwrap: "/nonexistent-bwrap", net: false },
			deps,
		};
		const confinedShell = new ConfinedShellEnv(
			{ cwd: wsDir },
			(c) => (realpathSync.native(c) === wsDir ? fakeFound : undefined),
		);
		const escapedRes = await confinedShell.exec("echo should-never-run", { cwd: outsideDir }, ctx);
		assert.equal(escapedRes.ok, false, "ConfinedShellEnv must fail closed when options.cwd leaves confined workspace");
		if (!escapedRes.ok) {
			assert.equal(escapedRes.error.code, "spawn_error");
		}
	} finally {
		rmSync(wsEnvRoot, { recursive: true, force: true });
	}
});
