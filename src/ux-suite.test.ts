import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { FileCredentialStore } from "./auth.ts";
import { checkIntegrity, homePaths, readJsonFile, recordIntegrity, writeJsonFile } from "./config.ts";
import { formatDoctorReport, runDoctor } from "./doctor.ts";
import { acquireLock } from "./lock.ts";
import { EXIT, main } from "./main.ts";
import { createAppModels, customProviders, removeCustomModelConfig, removeCustomProviderConfig, upsertCustomModelConfig } from "./models.ts";
import { MemoryStorage } from "./durable.ts";
import { openRuntime } from "./runtime.ts";
import { pickModel, type SetupIO } from "./setup.ts";
import { helpText, runCommand, type Flow } from "./tui/app.ts";
import {
	TUI_BG_PRESETS,
	isValidTuiBg,
	loadAppearance,
	normalizeAppearance,
	normalizeTuiBg,
	resolveTuiSurface,
	saveAppearance,
} from "./tui/appearance.ts";
import { suggest } from "./tui/commands.ts";
import {
	backspaceAt,
	deleteForwardAt,
	deleteWordBefore,
	graphemeLength,
	insertAt,
	moveCursor,
	renderInputWindow,
} from "./tui/editor.ts";
import { chatKey, type ChatState, type Keys } from "./tui/keys.ts";
import { autoContrastFg, hexToOscRgb, themeSequences, tuiSurfaceSequence } from "./tui/theme.ts";
import { readCachedUpdateHint, scheduleUpdateCheck } from "./update.ts";
import { renderWebHtml } from "./web-ui.ts";

const EMPTY_KEYS: Keys = {
	upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, pageUp: false, pageDown: false, home: false, end: false,
	return: false, escape: false, backspace: false, delete: false, tab: false, ctrl: false, meta: false,
};

describe("TUI background changer & appearance integration", () => {
	it("computes high-contrast foregrounds, resolves surfaces, and generates zero-overhead OSC sequences", () => {
		assert.equal(autoContrastFg("#121214"), "#F4F4F5");
		assert.equal(autoContrastFg("#F6F5F1"), "#18181B");
		assert.equal(hexToOscRgb("#1A2B3C"), "rgb:1a/2b/3c");

		assert.equal(isValidTuiBg("obsidian"), true);
		assert.equal(isValidTuiBg("#0b1220"), true);
		assert.equal(isValidTuiBg("invalid-bg"), false);
		assert.equal(normalizeTuiBg("theme"), undefined);
		assert.equal(normalizeTuiBg("OBSIDIAN"), "obsidian");
		assert.equal(normalizeTuiBg("#0B1220"), "#0b1220");

		const appTerm = normalizeAppearance({ theme: "midnight", background: { tuiBg: "terminal" } });
		assert.deepEqual(resolveTuiSurface(appTerm), { mode: "terminal" });

		const appPreset = normalizeAppearance({ theme: "crimson", background: { tuiBg: "paper" } });
		const resolvedPaper = resolveTuiSurface(appPreset);
		assert.equal(resolvedPaper.mode, "color");
		if (resolvedPaper.mode === "color") {
			assert.equal(resolvedPaper.bg, "#F6F5F1");
			assert.equal(resolvedPaper.fg, "#18181B");
		}

		const appTheme = normalizeAppearance({ theme: "midnight", background: { tuiBg: "theme" } });
		assert.equal(appTheme.background.tuiBg, undefined);
		assert.deepEqual(resolveTuiSurface(appTheme), { mode: "color", bg: "#0F172A", fg: "#F1F5F9" });

		const seq = tuiSurfaceSequence({}, true, { mode: "color", bg: "#121214", fg: "#F4F4F5" });
		assert.equal(seq, "\u{1B}]10;rgb:f4/f4/f5\u{7}\u{1B}]11;rgb:12/12/14\u{7}");

		const resetSeq = tuiSurfaceSequence({}, true, { mode: "terminal" });
		assert.equal(resetSeq, "\u{1B}]110\u{7}\u{1B}]111\u{7}");

		const tmuxSeq = tuiSurfaceSequence({ TMUX: "/tmp/tmux-1000/default,1,0" }, true, { mode: "terminal" });
		assert.ok(tmuxSeq?.startsWith("\u{1B}Ptmux;\u{1B}"));

		assert.equal(tuiSurfaceSequence({ NO_COLOR: "1" }, true, { mode: "terminal" }), undefined);
		assert.ok(themeSequences({}, true) !== undefined);
	});

	it("persists tuiBg via /bg command and autocompletes /bg, /thinking, and /help", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-ux-bg-"));
		try {
			const home = join(root, "home");
			const proj = join(root, "proj");
			mkdirSync(home, { recursive: true });
			mkdirSync(proj, { recursive: true });
			const credStore = new InMemoryCredentialStore();
			await credStore.modify("anthropic", async () => ({ type: "api_key", key: "sk-ant-mock" }) as never);
			const models = createAppModels(credStore);
			const modelId = models.getProvider("anthropic")!.getModels().find((m) => m.contextWindow >= 200_000)!.id;
			writeJsonFile(homePaths(home).settings, { main: `anthropic/${modelId}` });
			recordIntegrity(home, ["settings"]);

			const rt = await openRuntime({ home, cwd: proj, persistent: false, storage: new MemoryStorage(), models, noCodemode: true, autostart: false });
			try {
				assert.ok(suggest("/bg ").some((s) => s.complete === "/bg obsidian"));
				assert.ok(suggest("/bg ").some((s) => s.complete === "/bg clear"));
				assert.ok(suggest("/thinking ").some((s) => s.complete === "/thinking high"));
				assert.ok(suggest("/help ").some((s) => s.complete === "/help doctor"));

				// Set a .png wallpaper via /bg <path>, verify /bg <preset> preserves wallpaper, and verify /bg clear removes it
				const validPng = Buffer.from([
					0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
					0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
					0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
					0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
				]);
				const wallPath = join(proj, "desk bg.png");
				writeFileSync(wallPath, validPng);
				const wallOut = runCommand(rt, `/bg "${wallPath}"`);
				assert.match(String(wallOut), /desk bg\.png/u);
				assert.equal(loadAppearance(home).background.ext, ".png");

				const outPreset = runCommand(rt, "/bg midnight");
				assert.equal(outPreset, "TUI background set to midnight");
				assert.equal(loadAppearance(home).background.tuiBg, "midnight");
				assert.equal(loadAppearance(home).background.ext, ".png");

				const outHex = runCommand(rt, "/bg #0A1510");
				assert.equal(outHex, "TUI background set to #0a1510");
				assert.equal(loadAppearance(home).background.tuiBg, "#0a1510");

				// Interactive /bg wallpaper picker flow (Choose wallpaper -> Enter path -> Save .jpeg)
				const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
				const jpegPath = join(proj, "wall.jpeg");
				writeFileSync(jpegPath, validJpeg);
				const flowOut = await runCommand(rt, "/bg", undefined, async (fn) =>
					fn(
						{
							notify: () => undefined,
							confirm: async () => false,
							secret: async () => "",
							text: async () => jpegPath,
							choose: async (title) => {
								if (title.startsWith("TUI background")) return "__wallpaper_pick__";
								if (title.startsWith("Choose wallpaper")) return "path";
								return "__back_bg__";
							},
							openUrl: () => undefined,
						},
						new AbortController().signal,
					),
				);
				assert.match(String(flowOut), /wall\.jpeg/u);
				assert.equal(loadAppearance(home).background.ext, ".jpg");
				assert.equal(loadAppearance(home).background.filename, "wall.jpeg");

				const clearOut = runCommand(rt, "/bg clear");
				assert.match(String(clearOut), /background wallpaper removed/u);
				assert.equal(loadAppearance(home).background.ext, undefined);

				const saved = saveAppearance(home, { ...loadAppearance(home), background: { ...loadAppearance(home).background, tuiBg: "terminal" } });
				assert.equal(saved.background.tuiBg, "terminal");
				assert.equal(TUI_BG_PRESETS.length >= 8, true);

				const thinkOut = runCommand(rt, "/thinking high");
				assert.equal(thinkOut, "thinking set to high; it applies at the next turn");
				assert.equal(rt.settings().thinking, "high");

				const helpOut = runCommand(rt, "/help");
				assert.equal(typeof helpOut, "string");
				assert.match(helpOut as string, /Shift\+Enter/);
				assert.equal(helpText("bg").startsWith("/bg"), true);
			} finally {
				await rt.close();
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("TUI grapheme-safe cursor & multiline editor", () => {
	it("supports left/right/home/end cursor movement, grapheme edits, Ctrl+W, and horizontal window tracking", () => {
		let ed = { text: "", cursor: 0 };
		ed = insertAt(ed, "hello 😀 world");
		assert.equal(graphemeLength(ed.text), 13);
		assert.equal(ed.cursor, 13);

		// Move back 5 graphemes ("world"), insert before "world"
		for (let i = 0; i < 5; i += 1) ed = moveCursor(ed, "left");
		assert.equal(ed.cursor, 8);
		ed = insertAt(ed, "my ");
		assert.equal(ed.text, "hello 😀 my world");
		assert.equal(ed.cursor, 11);

		// Delete whole word "my " backwards -> cursor lands at 8
		ed = deleteWordBefore(ed);
		assert.equal(ed.text, "hello 😀 world");
		assert.equal(ed.cursor, 8);

		// Backspace removes space before "world", then whole 😀 surrogate cluster
		ed = backspaceAt(ed);
		ed = backspaceAt(ed);
		assert.equal(ed.text, "hello world");
		assert.equal(ed.cursor, 6);
		assert.equal(/[\uD800-\uDFFF]/u.test(ed.text), false);

		// deleteForwardAt removes the character at cursor cleanly without moving cursor
		ed = insertAt(ed, " ");
		ed = moveCursor(ed, "left");
		ed = deleteForwardAt(ed);
		assert.equal(ed.text, "hello world");
		assert.equal(ed.cursor, 6);

		// Newline renders cleanly as ↵ inside single-line window with exact cursor column
		const multi = insertAt(moveCursor({ text: "ab", cursor: 2 }, "end"), "\ncd");
		const win = renderInputWindow(multi.text, multi.cursor, 10);
		assert.equal(win.visible, "ab↵cd");
		assert.equal(win.cursorCol, 5);

		// Horizontal scroll keeps cursor visible in narrow box
		const long = "0123456789abcdefghij";
		const midWin = renderInputWindow(long, 3, 8);
		assert.ok(midWin.visible.length <= 8);
		assert.equal(midWin.cursorCol, 3);
	});

	it("routes arrow cursor, Ctrl+A/E/W/U/D, Shift/Alt+Enter, and End cleanly", () => {
		const idleEmpty: ChatState = { busy: false, now: 1, lastCtrlC: 0, draft: false };
		const idleDraft: ChatState = { busy: false, now: 1, lastCtrlC: 0, draft: true };

		assert.deepEqual(chatKey("", { ...EMPTY_KEYS, leftArrow: true }, idleDraft), { t: "cursor", to: "left" });
		assert.deepEqual(chatKey("a", { ...EMPTY_KEYS, ctrl: true }, idleDraft), { t: "cursor", to: "home" });
		assert.deepEqual(chatKey("e", { ...EMPTY_KEYS, ctrl: true }, idleDraft), { t: "cursor", to: "end" });
		assert.deepEqual(chatKey("w", { ...EMPTY_KEYS, ctrl: true }, idleDraft), { t: "deleteWord" });
		assert.deepEqual(chatKey("u", { ...EMPTY_KEYS, ctrl: true }, idleDraft), { t: "clear" });
		assert.deepEqual(chatKey("d", { ...EMPTY_KEYS, ctrl: true }, idleDraft), { t: "deleteForward" });
		assert.deepEqual(chatKey("", { ...EMPTY_KEYS, return: true, shift: true }, idleDraft), { t: "insert", text: "\n" });
		assert.deepEqual(chatKey("", { ...EMPTY_KEYS, return: true, meta: true }, idleDraft), { t: "insert", text: "\n" });
		assert.deepEqual(chatKey("", { ...EMPTY_KEYS, end: true }, idleEmpty), { t: "scroll", to: "end" });
		assert.deepEqual(chatKey("", { ...EMPTY_KEYS, end: true }, idleDraft), { t: "cursor", to: "end" });
	});
});

describe("Diagnostics (doctor), cached update hint, and custom provider management", () => {
	it("runDoctor + main(['doctor']) report healthy status and exit cleanly without taking runtime lock", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-doctor-"));
		try {
			const home = join(root, "home");
			mkdirSync(home, { recursive: true });
			const store = new InMemoryCredentialStore();
			await store.modify("anthropic", async () => ({ type: "api_key", key: "sk-ant-doc" }) as never);
			const models = createAppModels(store);
			const chosen = models.getProvider("anthropic")!.getModels().find((m) => m.contextWindow >= 200_000)!;
			writeJsonFile(homePaths(home).settings, { main: `anthropic/${chosen.id}` });
			recordIntegrity(home, ["settings"]);

			// Even with runtime lock held, `piroboros doctor` succeeds as read-only inspection
			const held = acquireLock(homePaths(home).lock);
			try {
				let stdout = "";
				const code = await main(["doctor"], {
					env: { ...process.env, PIROBOROS_HOME: home },
					isTTY: false,
					stdout: (s) => { stdout += s; },
					stderr: () => {},
					models,
					doctorDeps: {
						profile: root,
						nodeVersion: "22.19.0",
						hasProgram: () => true,
						fffStatus: async () => ({ ok: true, fff: { ok: true }, rg: "rg" } as never),
					},
				});
				assert.equal(code, EXIT.ok, stdout);
				assert.match(stdout, /Summary: healthy/);
				assert.match(stdout, /Main model: anthropic\//);
			} finally {
				held.release();
			}

			// Failing Node check -> report.ok = false and EXIT.failure
			const badReport = await runDoctor({
				home,
				profile: root,
				models,
				nodeVersion: "20.0.0",
				hasProgram: () => false,
				fffStatus: async () => ({ ok: false, fff: { ok: false, reason: "disabled" } } as never),
			});
			assert.equal(badReport.ok, false);
			assert.match(formatDoctorReport(badReport), /\[FAIL\] Node\.js/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("scheduleUpdateCheck respects PIROBOROS_NO_UPDATE_CHECK=1, hits fresh cache, and refreshes stale cache", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-upd-cache-"));
		try {
			const home = join(root, "home");
			const pkgDir = join(root, "node_modules", "piroboros");
			mkdirSync(home, { recursive: true });
			mkdirSync(pkgDir, { recursive: true });
			writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "piroboros", version: "0.4.1" }));

			// 1. Opt-out prevents any fetch or hint
			let fetched = 0;
			let hinted = false;
			scheduleUpdateCheck(
				home,
				() => { hinted = true; },
				{ root: pkgDir, env: { PIROBOROS_NO_UPDATE_CHECK: "1" }, force: true, fetchLatest: async () => { fetched += 1; return "9.9.9"; } },
			);
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(fetched, 0);
			assert.equal(hinted, false);

			// 2. Stale / missing cache runs async check and writes update-check.json
			let latestHint = "";
			scheduleUpdateCheck(
				home,
				(h) => { latestHint = h.summary; },
				{ root: pkgDir, env: {}, force: true, now: 1_000_000, hasCommand: () => true, fetchLatest: async () => "0.9.0" },
			);
			await new Promise((r) => setTimeout(r, 40));
			assert.match(latestHint, /0\.4\.1 -> v0\.9\.0/);
			assert.equal(existsSync(join(home, "update-check.json")), true);
			assert.ok(readCachedUpdateHint(home, "0.4.1"));

			// 3. Within TTL reads from cache without calling fetchLatest again
			fetched = 0;
			latestHint = "";
			scheduleUpdateCheck(
				home,
				(h) => { latestHint = h.summary; },
				{ root: pkgDir, env: {}, force: true, now: 1_000_500, hasCommand: () => true, fetchLatest: async () => { fetched += 1; return "0.9.0"; } },
			);
			assert.match(latestHint, /0\.4\.1 -> v0\.9\.0/);
			assert.equal(fetched, 0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("manages custom providers: tests connection, removes models/providers cleanly, and maintains integrity", async () => {
		const root = mkdtempSync(join(tmpdir(), "piro-custom-mgmt-"));
		try {
			const home = join(root, "home");
			mkdirSync(home, { recursive: true });
			const paths = homePaths(home);
			const store = new FileCredentialStore(paths.auth, paths.authLock);
			const models = createAppModels(store);
			const up1 = upsertCustomModelConfig(undefined, {
				baseUrl: "https://proxy.example.com/v1",
				api: "openai-completions",
				modelId: "alpha-model",
				reasoning: false,
				contextWindow: 200_000,
				maxTokens: 16_384,
			}, new Set(["openai"]));
			const up2 = upsertCustomModelConfig(up1.file, {
				baseUrl: "https://proxy.example.com/v1",
				api: "openai-completions",
				modelId: "beta-model",
				reasoning: true,
				contextWindow: 200_000,
				maxTokens: 16_384,
			}, new Set(["openai"]));
			writeJsonFile(paths.models, up2.file, 0o600);
			recordIntegrity(home, ["models"]);
			await store.modify(up2.providerId, async () => ({ type: "api_key", key: "sk-secret-mgmt-key" }));

			const afterModelRm = removeCustomModelConfig(readJsonFile(paths.models), up2.providerId, "alpha-model", new Set(["openai"]));
			assert.equal(afterModelRm.removedProvider, false);
			assert.equal(afterModelRm.file.providers[up2.providerId]!.models.length, 1);

			const afterProvRm = removeCustomProviderConfig(afterModelRm.file, up2.providerId, new Set(["openai"]));
			assert.equal(afterProvRm.file.providers[up2.providerId], undefined);

			// Restore full file, reload custom providers into `models`, and drive pickModel -> "manage-custom-providers" -> Test connection -> Remove model -> Back
			writeJsonFile(paths.models, up2.file, 0o600);
			recordIntegrity(home, ["models"]);
			const custom = customProviders(models, home);
			assert.equal(custom.reload().ok, true);
			assert.equal(customProviders(models, home).reload().ok, true);

			const notices: string[] = [];
			let step = 0;
			let turns = 0;
			let testedKey = "";
			const io: SetupIO = {
				notify: (_k, msg) => { notices.push(msg); },
				confirm: async () => true,
				secret: async () => "",
				text: async () => "",
				choose: async (title) => {
					assert.ok(++turns < 30, `choose loop exceeded 30 turns; notices=${JSON.stringify(notices)}`);
					if (title === "Pick") {
						step += 1;
						return step === 1 ? "manage-custom-providers" : "skip";
					}
					if (title === "Manage custom provider") {
						if (notices.some((n) => n.includes("Removed"))) return "back-to-providers";
						return up2.providerId;
					}
					if (title.startsWith("Custom provider:")) {
						if (!notices.some((n) => n.includes("verified endpoints"))) return "test";
						if (!notices.some((n) => n.includes("Removed"))) return "rm-model";
						return "back-to-providers";
					}
					if (title.startsWith("Test which")) return "alpha-model";
					if (title.startsWith("Remove which")) return "alpha-model";
					return "back-to-providers";
				},
				openUrl: () => undefined,
			};
			const picked = await pickModel(
				{
					home,
					models,
					store,
					custom,
					deviceId: () => "dev-mgmt",
					existing: {},
					env: {},
					testCustomConnection: async (opts) => {
						testedKey = opts.apiKey;
						return { ok: true, detail: "verified endpoints /models (200)" };
					},
				},
				io,
				"main",
				"Pick",
				undefined,
				true,
				new AbortController().signal,
			);
			assert.equal(picked, "skip");
			assert.equal(testedKey, "sk-secret-mgmt-key");
			assert.equal(notices.some((n) => n.includes("provider_reserved")), false);
			assert.ok(notices.some((n) => n.includes("verified endpoints")));
			assert.ok(notices.some((n) => n.includes("Removed proxy/alpha-model")));
			assert.equal(checkIntegrity(home).tampered, false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("Interactive /model, /setup, /doctor, and Web UI surface", () => {
	it("renders Web UI new controls (ephemeral badge, help button, clickable model/thinking, copy, load-older-btn, conclave actions)", () => {
		const html = renderWebHtml();
		assert.ok(html.includes('id="hdr-ephemeral"'));
		assert.ok(html.includes('id="help-btn"'));
		assert.ok(html.includes('id="chat-model-label"'));
		assert.ok(html.includes("load-older-history"));
		assert.ok(html.includes("entry-copy-btn"));
		assert.ok(html.includes("conclave-actions"));
		assert.ok(html.includes("empty-setup-btn"));
		assert.ok(html.includes("side-thinking-row"));
	});
});
