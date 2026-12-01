import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyWindowsTerminalBackground,
	clearWindowsTerminalBackground,
	DEFAULT_APPEARANCE,
	deleteBackgroundImage,
	getTheme,
	isValidThemeId,
	loadAppearance,
	loadBackgroundImageFromPath,
	normalizeAppearance,
	readBackgroundImage,
	resolveConfinedBackgroundPath,
	saveAppearance,
	saveBackgroundImage,
	scanLocalBackgroundImages,
	THEMES,
	validateImageUpload,
} from "./appearance.ts";
import { suggest, unknownCommand } from "./commands.ts";
import { itermBackgroundImageSequence } from "./theme.ts";

// Minimal valid 1x1 PNG (magic header + IHDR/IDAT/IEND) and minimal JPEG SOI/EOI bytes
const VALID_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

test("THEMES registry provides complete dark and light presets with safe lookup", () => {
	assert.equal(THEMES.length, 6);
	assert.ok(THEMES.some((t) => t.mode === "dark"));
	assert.ok(THEMES.some((t) => t.mode === "light" && t.id === "paper"));
	assert.equal(isValidThemeId("midnight"), true);
	assert.equal(isValidThemeId("nonexistent"), false);
	assert.equal(getTheme("amber").name, "Amber CRT");
	assert.equal(getTheme("invalid").id, "crimson");
});

test("normalizeAppearance validates and clamps theme, opacity, blur, paneOpacity, and fit", () => {
	const cleaned = normalizeAppearance({
		theme: "paper",
		background: {
			opacity: 99,
			blur: -10,
			paneOpacity: 0.1,
			fit: "tile",
		},
	});
	assert.equal(cleaned.theme, "paper");
	assert.equal(cleaned.background.opacity, 1);
	assert.equal(cleaned.background.blur, 0);
	assert.equal(cleaned.background.paneOpacity, 0.55);
	assert.equal(cleaned.background.fit, "tile");

	const fallback = normalizeAppearance({ theme: "bogus", background: { fit: "stretch", opacity: Number.NaN } });
	assert.equal(fallback.theme, DEFAULT_APPEARANCE.theme);
	assert.equal(fallback.background.fit, DEFAULT_APPEARANCE.background.fit);
	assert.equal(fallback.background.opacity, DEFAULT_APPEARANCE.background.opacity);
});

test("validateImageUpload accepts valid .png, .jpg, and .jpeg and rejects unsupported or spoofed files", () => {
	const pngRes = validateImageUpload("my-wallpaper.PNG", VALID_PNG);
	assert.equal(pngRes.ok, true);
	if (pngRes.ok) {
		assert.equal(pngRes.ext, ".png");
		assert.equal(pngRes.mime, "image/png");
		assert.equal(pngRes.safeLabel, "my-wallpaper.PNG");
	}

	const jpgRes = validateImageUpload("desk.jpg", VALID_JPEG);
	assert.equal(jpgRes.ok, true);
	if (jpgRes.ok) {
		assert.equal(jpgRes.ext, ".jpg");
		assert.equal(jpgRes.mime, "image/jpeg");
	}

	const jpegRes = validateImageUpload("../../sunset.jpeg", VALID_JPEG);
	assert.equal(jpegRes.ok, true);
	if (jpegRes.ok) {
		assert.equal(jpegRes.ext, ".jpg");
		assert.equal(jpegRes.safeLabel, "sunset.jpeg");
	}

	// Unsupported extensions
	assert.equal(validateImageUpload("vector.svg", Buffer.from("<svg></svg>")).ok, false);
	assert.equal(validateImageUpload("anim.gif", Buffer.from("GIF89a")).ok, false);
	assert.equal(validateImageUpload("notes.txt", Buffer.from("hello")).ok, false);

	// Spoofed magic bytes (wrong content for extension)
	assert.equal(validateImageUpload("fake.png", Buffer.from("<script>alert(1)</script>")).ok, false);
	assert.equal(validateImageUpload("mismatch.png", VALID_JPEG).ok, false);
	assert.equal(validateImageUpload("mismatch.jpg", VALID_PNG).ok, false);

	// Empty and oversized
	assert.equal(validateImageUpload("empty.png", new Uint8Array()).ok, false);
	assert.equal(validateImageUpload("huge.png", VALID_PNG, 10).ok, false);
});

test("appearance and background image persistence work cleanly inside confined temp home", () => {
	const tempHome = mkdtempSync(join(tmpdir(), "piroboros-appearance-test-"));
	try {
		const initial = loadAppearance(tempHome);
		assert.equal(initial.theme, "crimson");
		assert.equal(initial.background.ext, undefined);

		const updated = saveAppearance(tempHome, {
			...initial,
			theme: "emerald",
			background: { ...initial.background, opacity: 0.65, blur: 4, paneOpacity: 0.82, fit: "contain" },
		});
		assert.equal(updated.theme, "emerald");

		// Save PNG background
		const savedPng = saveBackgroundImage(tempHome, "studio.png", VALID_PNG, updated);
		assert.equal(savedPng.ok, true);
		if (savedPng.ok) {
			assert.equal(savedPng.appearance.background.ext, ".png");
			assert.equal(savedPng.appearance.background.filename, "studio.png");
			const readBack = readBackgroundImage(tempHome, savedPng.appearance.background.ext);
			assert.ok(readBack !== undefined);
			assert.equal(readBack!.mime, "image/png");
			assert.deepEqual(readBack!.bytes, VALID_PNG);

			// Replace with JPEG — old PNG should be replaced cleanly
			const savedJpg = saveBackgroundImage(tempHome, "mountain.jpeg", VALID_JPEG, savedPng.appearance);
			assert.equal(savedJpg.ok, true);
			if (savedJpg.ok) {
				assert.equal(savedJpg.appearance.background.ext, ".jpg");
				assert.equal(readBackgroundImage(tempHome, ".png"), undefined);
				const readJpg = readBackgroundImage(tempHome, ".jpg");
				assert.ok(readJpg !== undefined);
				assert.equal(readJpg!.mime, "image/jpeg");

				// Reload from disk confirms full persistence
				const reloaded = loadAppearance(tempHome);
				assert.equal(reloaded.theme, "emerald");
				assert.equal(reloaded.background.ext, ".jpg");
				assert.equal(reloaded.background.opacity, 0.65);

				// Delete removes file and clears metadata
				const cleared = deleteBackgroundImage(tempHome, reloaded);
				assert.equal(cleared.background.ext, undefined);
				assert.equal(readBackgroundImage(tempHome, ".jpg"), undefined);
			}
		}

		// Confined path check stays inside backgrounds dir
		const confined = resolveConfinedBackgroundPath(tempHome, ".png");
		assert.ok(confined.startsWith(join(tempHome, "backgrounds")));
	} finally {
		rmSync(tempHome, { recursive: true, force: true });
	}
});

test("/theme command is registered and autocompletes theme presets", () => {
	assert.equal(unknownCommand("/theme"), undefined);
	assert.equal(unknownCommand("/theme paper"), undefined);
	const items = suggest("/theme ");
	assert.equal(items.length, THEMES.length);
	assert.ok(items.some((item) => item.complete === "/theme crimson"));
	assert.ok(items.some((item) => item.complete === "/theme paper"));
	const filtered = suggest("/theme mid");
	assert.equal(filtered.length, 1);
	assert.equal(filtered[0]!.complete, "/theme midnight");
});

test("F-25.5: failed saveBackgroundImage swap keeps previous background file intact and leaves no .tmp files", () => {
	const tempHome = mkdtempSync(join(tmpdir(), "piro-bg-swap-"));
	try {
		const base = loadAppearance(tempHome);
		const first = saveBackgroundImage(tempHome, "keep.jpg", VALID_JPEG, base);
		assert.equal(first.ok, true);
		if (!first.ok) return;

		// Block the target `.png` destination path with a directory so renameSync throws EISDIR/EPERM.
		const conflictingPng = resolveConfinedBackgroundPath(tempHome, ".png");
		mkdirSync(conflictingPng, { recursive: true });

		assert.throws(() => saveBackgroundImage(tempHome, "fail.png", VALID_PNG, first.appearance));

		const kept = readBackgroundImage(tempHome, ".jpg");
		assert.ok(kept !== undefined, "Old custom.jpg must still exist if new custom.png rename fails");
		assert.deepEqual(kept!.bytes, VALID_JPEG);

		const leftover = readdirSync(join(tempHome, "backgrounds")).filter((f) => f.endsWith(".tmp"));
		assert.deepEqual(leftover, [], "Failed swap must leave zero .tmp files");
	} finally {
		rmSync(tempHome, { recursive: true, force: true });
	}
});

test("wallpaper path loading, local folder scanning, iTerm2 OSC, and Windows Terminal sync", () => {
	const root = mkdtempSync(join(tmpdir(), "piro-bg-wallpaper-"));
	try {
		const home = join(root, "home");
		const pics = join(root, "Pictures");
		const nested = join(pics, "Wallpapers");
		const hiddenDir = join(pics, ".git");
		mkdirSync(home, { recursive: true });
		mkdirSync(nested, { recursive: true });
		mkdirSync(hiddenDir, { recursive: true });

		const spacedPng = join(nested, "my studio bg.png");
		const goodJpeg = join(pics, "sunset.jpeg");
		const hiddenPng = join(hiddenDir, "ignored.png");
		const gifFile = join(pics, "anim.gif");
		writeFileSync(spacedPng, VALID_PNG);
		writeFileSync(goodJpeg, VALID_JPEG);
		writeFileSync(hiddenPng, VALID_PNG);
		writeFileSync(gifFile, Buffer.from("GIF89a"));

		// Quoted path with spaces loads and persists safely
		const loadedPng = loadBackgroundImageFromPath(home, `"${spacedPng}"`, root, loadAppearance(home));
		assert.equal(loadedPng.ok, true);
		if (loadedPng.ok) {
			assert.equal(loadedPng.appearance.background.ext, ".png");
			assert.equal(loadedPng.appearance.background.filename, "my studio bg.png");
			assert.equal(loadedPng.storedPath, resolveConfinedBackgroundPath(home, ".png"));
		}

		// Unsupported extension or bad magic fails cleanly
		const badGif = loadBackgroundImageFromPath(home, gifFile, root, loadAppearance(home));
		assert.equal(badGif.ok, false);
		const missing = loadBackgroundImageFromPath(home, join(pics, "nope.jpg"), root, loadAppearance(home));
		assert.equal(missing.ok, false);

		// Local scanner finds .png and .jpeg while ignoring dot-directories and .gif
		const scanned = scanLocalBackgroundImages([{ dir: pics, label: "Pictures" }]);
		const names = scanned.map((s) => s.name);
		assert.equal(names.includes("my studio bg.png"), true);
		assert.equal(names.includes("sunset.jpeg"), true);
		assert.equal(names.includes("ignored.png"), false);
		assert.equal(names.includes("anim.gif"), false);

		// iTerm2 escape sequence generation & tmux wrapping
		assert.equal(itermBackgroundImageSequence("/tmp/a.png", {}), undefined);
		const itermSeq = itermBackgroundImageSequence("/tmp/a.png", { TERM_PROGRAM: "iTerm.app" });
		assert.match(itermSeq ?? "", /1337;SetBackgroundImageFile=/u);
		const itermTmux = itermBackgroundImageSequence(undefined, { TERM_PROGRAM: "iTerm.app", TMUX: "/tmp/tmux-1" });
		assert.match(itermTmux ?? "", /^\u{1B}Ptmux;/u);

		// Windows Terminal backup, update, JSONC safety refusal, and cleanup
		const wtJson = join(root, "wt-settings.json");
		const wtBackup = join(home, "wt-backup.json");
		writeFileSync(wtJson, JSON.stringify({ profiles: { defaults: { fontSize: 12 } } }, null, 2));
		const applied = applyWindowsTerminalBackground(wtJson, resolveConfinedBackgroundPath(home, ".png"), 0.35, "cover", wtBackup);
		assert.equal(applied.ok, true);
		assert.equal(JSON.parse(readFileSync(wtBackup, "utf8")).profiles.defaults.backgroundImage, undefined);
		const updatedWt = JSON.parse(readFileSync(wtJson, "utf8"));
		assert.equal(updatedWt.profiles.defaults.backgroundImageOpacity, 0.35);
		assert.equal(updatedWt.profiles.defaults.backgroundImageStretchMode, "uniformToFill");

		const clearedWt = clearWindowsTerminalBackground(wtJson, join(home, "backgrounds"));
		assert.deepEqual(clearedWt, { ok: true, cleared: true });
		assert.equal(JSON.parse(readFileSync(wtJson, "utf8")).profiles.defaults.backgroundImage, undefined);

		// JSONC with comments refuses safely without mutating the file
		const wtJsonc = join(root, "wt-jsonc.json");
		const rawJsonc = "// user comment\n{\n  \"profiles\": {}\n}\n";
		writeFileSync(wtJsonc, rawJsonc);
		const jsoncRes = applyWindowsTerminalBackground(wtJsonc, resolveConfinedBackgroundPath(home, ".png"), 0.5, "contain");
		assert.equal(jsoncRes.ok, false);
		assert.equal(readFileSync(wtJsonc, "utf8"), rawJsonc);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
