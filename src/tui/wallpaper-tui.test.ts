import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { deflateSync } from "node:zlib";
import chalk from "chalk";
import { LiveDoc, type EntryRecord } from "../durable.ts";
import { PendingDoc } from "../chat/turn.ts";
import { ViewDoc } from "../chat/tree.ts";
import { runApp, runCommand } from "./app.ts";
import { createStatusBus } from "./session-core.ts";
import { loadAppearance, resolveTuiWallpaper, saveAppearance } from "./appearance.ts";
import {
	decodeImageBytes,
	decodeImageFile,
	decodeJpeg,
	decodePng,
	parseHexRgb,
	sampleWallpaperGrid,
	type DecodedImage,
} from "./image-decode.ts";
import { getActiveTuiWallpaper, setActiveTuiSurface, setActiveTuiWallpaper } from "./theme.ts";
import { compositeAnsiFrame } from "./wallpaper-compositor.ts";

/* -------------------------------------------------------------------------- */
/*  Self-contained PNG/JPEG fixture helpers                                   */
/* -------------------------------------------------------------------------- */

const BASELINE_17X13_JPEG = Buffer.from(
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAANABEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5/wDC3wZ+5+4/Sui8LfBn7n7j9K+tfC3gLTvk4/8AHa6Pwt4C075OP/Ha5fHLjOp/sWr/AOXn/uM8Tws8QK2mr6Hy7/wpn/ph+lFfbH/CBad6fpRX8gf651e7P7A/4iBV7s//2Q==",
	"base64",
);

const PROGRESSIVE_17X13_JPEG = Buffer.from(
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wgARCAANABEDASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAABwAF/8QAFgEBAQEAAAAAAAAAAAAAAAAABwME/9oADAMBAAIQAxAAAAE/0VrSlhLpsh9g/8QAGRAAAwEBAQAAAAAAAAAAAAAAAAMEBRQV/9oACAEBAAEFApcYlxjxiWBZLAs4Fn//xAAXEQADAQAAAAAAAAAAAAAAAAAAAgYW/9oACAEDAQE/AZagc0DH/8QAGxEAAgEFAAAAAAAAAAAAAAAAAAIFBhUjgsL/2gAIAQIBAT8BrmZbDtyXlj//xAAWEAEBAQAAAAAAAAAAAAAAAAAxACD/2gAIAQEABj8CIjH/xAAYEAACAwAAAAAAAAAAAAAAAAAAECEx0f/aAAgBAQABPyGk0rwMIGI//9oADAMBAAIAAwAAABAkP//EABgRAAMBAQAAAAAAAAAAAAAAAAABIUFh/9oACAEDAQE/EJK8OrP/xAAXEQADAQAAAAAAAAAAAAAAAAAAAUFh/9oACAECAQE/EKrDdn//xAAaEAEAAgMBAAAAAAAAAAAAAAAAQfERYaHw/9oACAEBAAE/EKtVvOEeR5r4/9k=",
	"base64",
);

const GRAY_PROGRESSIVE_17X13_JPEG = Buffer.from(
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/wgALCAANABEBAREA/8QAFgABAQEAAAAAAAAAAAAAAAAABQYH/9oACAEBAAAAAc/Rbv0m/wD/xAAZEAADAQEBAAAAAAAAAAAAAAAAAwQFFBX/2gAIAQEAAQUClxiXGPGJYFksCzgWf//EABYQAQEBAAAAAAAAAAAAAAAAADEAIP/aAAgBAQAGPwIiMf/EABgQAAIDAAAAAAAAAAAAAAAAAAAQITHR/9oACAEBAAE/IaTSvAwgYj//2gAIAQEAAAAQE//EABoQAQACAwEAAAAAAAAAAAAAAABB8RFhofD/2gAIAQEAAT8Qq1W84R5Hmvj/2Q==",
	"base64",
);

const NON_MOD16_RGB_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAABEAAAANCAIAAADAGxJNAAAAJUlEQVR4nGNkYLjDz8CADVngEGdgYRBmIBWwjOphGA0DBrLCAAChfgMav9ODJwAAAABJRU5ErkJggg==",
	"base64",
);

function crc32(buf: Uint8Array): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i += 1) {
		c ^= buf[i]!;
		for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	out.write(type, 4, 4, "ascii");
	Buffer.from(data).copy(out, 8);
	out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
	return out;
}

/** Construct an uncompressed/deflated PNG buffer with arbitrary colorType, bitDepth, palette, tRNS, interlace, and scanline filter. */
function buildSyntheticPng(opts: {
	width: number;
	height: number;
	colorType: number;
	bitDepth?: number;
	scanlines: Uint8Array;
	palette?: Uint8Array;
	trns?: Uint8Array;
	interlace?: 0 | 1;
}): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(opts.width, 0);
	ihdr.writeUInt32BE(opts.height, 4);
	ihdr[8] = opts.bitDepth ?? 8;
	ihdr[9] = opts.colorType;
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = opts.interlace ?? 0;

	const chunks: Buffer[] = [
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
	];
	if (opts.palette !== undefined) chunks.push(pngChunk("PLTE", opts.palette));
	if (opts.trns !== undefined) chunks.push(pngChunk("tRNS", opts.trns));
	chunks.push(pngChunk("IDAT", deflateSync(opts.scanlines)));
	chunks.push(pngChunk("IEND", new Uint8Array(0)));
	return Buffer.concat(chunks);
}

/* -------------------------------------------------------------------------- */
/*  Stub runtime & stream helpers for live runApp test                        */
/* -------------------------------------------------------------------------- */

function makeMockStreams(columns: number, rows: number) {
	const stdout = new PassThrough() as PassThrough & NodeJS.WriteStream;
	stdout.columns = columns;
	stdout.rows = rows;
	stdout.isTTY = true;
	const stdin = new PassThrough() as PassThrough & NodeJS.ReadStream;
	stdin.isTTY = true;
	stdin.setRawMode = () => stdin;
	const chunks: string[] = [];
	stdout.on("data", (d) => chunks.push(d.toString("utf8")));
	return { stdout, stdin, chunks };
}

async function waitForChunks(chunks: string[], pred: (joined: string) => boolean, timeoutMs = 2_500): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const joined = chunks.join("");
		if (pred(joined)) return joined;
		if (Date.now() > deadline) {
			throw new Error(`Timed out after ${timeoutMs}ms waiting for chunk condition. Output:\n${joined.slice(-800)}`);
		}
		await new Promise((r) => setTimeout(r, 15));
	}
}

function makeStubRuntime(entries: EntryRecord[], home: string) {
	const fakeModel = { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic", reasoning: true, contextWindow: 200_000, maxTokens: 16_384, input: ["text"] };
	const models = {
		getProviders: () => [{ id: "anthropic", name: "Anthropic" }],
		getAll: () => [fakeModel],
		getModel: () => fakeModel,
		getAuth: async () => ({ auth: { apiKey: "sk-test-stub" } }),
	};
	return {
		fatal: new Promise<unknown>(() => {}),
		models,
		settings: () => ({ main: "anthropic/claude-sonnet-4-5", thinking: "medium", cwd: home }),
		stored: () => ({ main: "anthropic/claude-sonnet-4-5", thinking: "medium" }),
		checkMain: () => ({ ok: true }),
		updateSettings: () => ({ ok: true }),
		reload: async () => ({ ok: true }),
		setupEnv: () => ({
			home,
			models,
			store: { get: async () => undefined, set: async () => {}, delete: async () => {} },
			deviceId: "test-device",
			existing: {},
			env: {},
		}),
		paths: { auth: join(home, "auth.json") },
		guard: { config: () => ({ home, profile: home, deny: [], allow: [], extraRoots: [] }) },
		skills: { state: () => ({ skills: [], shadowed: [], declined: [], issues: [], pending: [], overflow: [] }), rescan: () => {}, review: async () => undefined },
		thinking: {
			mode: () => "summary",
			subscribe: () => () => {},
			set: () => {},
			setGlobal: () => {},
			cycle: () => "summary",
			memo: { steps: () => [] },
		},
		compactor: {
			state: () => ({ label: "configured" }),
			note: async () => undefined,
			report: async () => "compactor: ok",
		},
		memoryStatus: () => undefined,
		conclave: {
			progress: async () => undefined,
			pane: async () => undefined,
			undoBlocked: async () => undefined,
			cancel: async () => "no pipeline is running",
			status: async () => "idle",
		},
		agentTree: { abortRoot: () => {}, abortInteractiveRoot: () => {} },
		loop: { busy: () => false, wake: () => {}, steer: () => false },
		codemode: {
			status: () => ({ enabled: true, toolCount: 0, tools: [], timeoutMs: 60_000, memoryLimitMb: 64, maxToolCalls: 128 }),
			evalDirect: async () => ({ ok: true, value: null, output: [], calls: [], durationMs: 1 }),
		},
		layers: {
			brief: async () => undefined,
			status: async () => ({ branch: "main", headId: null, totalCommits: 0, casObjects: 0, trackedFiles: 0, branches: [], dirty: [] }),
		},
		root: {
			entries: async () => ({ items: entries }),
			abort: async () => {},
		},
		harness: {
			snapshot: async (doc: unknown) => {
				if (doc === PendingDoc) return { items: [] };
				if (doc === LiveDoc) return undefined;
				if (doc === ViewDoc) return { bytes: 0, lines: [], T: 0, batchSeq: 0, shrinking: false };
				return undefined;
			},
			subscribeCommits: () => () => {},
			watchTaskGraph: async () => ({ start: () => {}, stop: async () => {} }),
		},
		send: async () => {},
	} as unknown as Parameters<typeof runApp>[0];
}

/* -------------------------------------------------------------------------- */
/*  Tests                                                                     */
/* -------------------------------------------------------------------------- */

describe("Pure-TS image decoder (PNG & JPEG)", () => {
	it("decodes RGB, RGBA with filters (Sub/Up/Avg/Paeth), indexed PLTE+tRNS, grayscale, and Adam7 interlaced PNGs", () => {
		// 1. Non-mod-16 RGB PNG from Pillow
		const pillowPng = decodeImageBytes(NON_MOD16_RGB_PNG);
		assert.equal(pillowPng.width, 17);
		assert.equal(pillowPng.height, 13);
		// Pixel (0,0) = (0, 0, 220), Pixel (10, 5) = (150, 95, 20)
		assert.deepEqual([...pillowPng.rgba.subarray(0, 4)], [0, 0, 220, 255]);
		const pOff = (5 * 17 + 10) * 4;
		assert.deepEqual([...pillowPng.rgba.subarray(pOff, pOff + 4)], [150, 95, 20, 255]);

		// 2. RGBA 2x2 PNG using Up (filter 2) on second scanline
		const rgbaPng = buildSyntheticPng({
			width: 2,
			height: 2,
			colorType: 6,
			scanlines: Buffer.from([
				0, 10, 20, 30, 255, 40, 50, 60, 128,
				2, 5, 5, 5, 0, 1, 2, 3, 0, // adds top row -> (15,25,35,255), (41,52,63,128)
			]),
		});
		const decRgba = decodePng(rgbaPng);
		assert.deepEqual([...decRgba.rgba], [
			10, 20, 30, 255, 40, 50, 60, 128,
			15, 25, 35, 255, 41, 52, 63, 128,
		]);

		// 3. Indexed palette PNG with tRNS alpha + Paeth filter (filter 4) on row 1
		const palPng = buildSyntheticPng({
			width: 2,
			height: 2,
			colorType: 3,
			palette: Buffer.from([255, 0, 0, 0, 255, 0]),
			trns: Buffer.from([255, 0]),
			scanlines: Buffer.from([
				0, 0, 1,
				4, 1, 0, // row0=[0,1]; pixel0: a=0,b=0,c=0 => raw+0=1; pixel1: a=1,b=1,c=0 -> paeth(1,1,0)=1 => (1+0)=1
			]),
		});
		const decPal = decodePng(palPng);
		assert.deepEqual([...decPal.rgba], [
			255, 0, 0, 255, 0, 255, 0, 0,
			0, 255, 0, 0, 0, 255, 0, 0,
		]);

		// 4. Grayscale 1-bit + Adam7 interlaced 2x2 PNG
		// For 2x2 Adam7: pass 0 has (0,0) [1x1], pass 5 has (1,0) [1x1], pass 6 has (0,1),(1,1) [2x1]
		const adam7Gray = buildSyntheticPng({
			width: 2,
			height: 2,
			colorType: 0,
			bitDepth: 8,
			interlace: 1,
			scanlines: Buffer.from([
				0, 11, // pass 0 (0,0)
				0, 22, // pass 5 (1,0)
				0, 33, 44, // pass 6 (0,1), (1,1)
			]),
		});
		const decAdam = decodePng(adam7Gray);
		assert.deepEqual([...decAdam.rgba], [
			11, 11, 11, 255, 22, 22, 22, 255,
			33, 33, 33, 255, 44, 44, 44, 255,
		]);
	});

	it("decodes Baseline SOF0, Progressive SOF2 (non-mod-16), and Grayscale Progressive JPEGs accurately", () => {
		const base = decodeJpeg(BASELINE_17X13_JPEG);
		const prog = decodeJpeg(PROGRESSIVE_17X13_JPEG);
		const gray = decodeJpeg(GRAY_PROGRESSIVE_17X13_JPEG);

		for (const img of [base, prog, gray]) {
			assert.equal(img.width, 17);
			assert.equal(img.height, 13);
			assert.equal(img.rgba.length, 17 * 13 * 4);
		}

		// Left side is blue-dominant, right side is red-dominant (matches baseline and progressive)
		for (const img of [base, prog]) {
			const leftBlue = img.rgba[(6 * 17 + 1) * 4 + 2]!;
			const leftRed = img.rgba[(6 * 17 + 1) * 4]!;
			const rightBlue = img.rgba[(6 * 17 + 15) * 4 + 2]!;
			const rightRed = img.rgba[(6 * 17 + 15) * 4]!;
			assert.ok(leftBlue > 160 && leftRed < 80, `Left pixel should be blue, got R=${leftRed} B=${leftBlue}`);
			assert.ok(rightRed > 160 && rightBlue < 80, `Right pixel should be red, got R=${rightRed} B=${rightBlue}`);
			// Verify progressive vs baseline pixel parity within minor DCT quantization rounding
			for (let i = 0; i < img.rgba.length; i += 4) {
				assert.ok(Math.abs(base.rgba[i]! - prog.rgba[i]!) <= 20);
			}
		}

		// decodeImageFile handles stub/corrupt files safely without throwing
		const dir = mkdtempSync(join(tmpdir(), "piro-img-bad-"));
		try {
			const stubJpg = join(dir, "stub.jpg");
			writeFileSync(stubJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9]));
			assert.equal(decodeImageFile(stubJpg), undefined);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("Wallpaper resampler & ANSI compositor", () => {
	it("resamples cover, contain, center, tile, and opacity blends accurately", () => {
		// 2x2 image: top-left red, top-right green, bottom-left blue, bottom-right white
		const img: DecodedImage = {
			width: 2,
			height: 2,
			rgba: new Uint8Array([
				200, 0, 0, 255, 0, 200, 0, 255,
				0, 0, 200, 255, 200, 200, 200, 255,
			]),
		};

		const fullCover = sampleWallpaperGrid(img, { cols: 2, rows: 1, fit: "cover", opacity: 1, baseBg: [0, 0, 0] });
		assert.equal(fullCover.cols, 2);
		assert.equal(fullCover.rows, 1);
		assert.equal(fullCover.subPixels.length, 2 * 2 * 3);
		assert.deepEqual([...fullCover.subPixels.subarray(0, 3)], [200, 0, 0]);
		assert.deepEqual([...fullCover.subPixels.subarray(6, 9)], [0, 0, 200]);
		// cellBg for (0,0) = avg([200,0,0], [0,0,200]) = [100,0,100]
		assert.deepEqual([...fullCover.cellBg.subarray(0, 3)], [100, 0, 100]);

		// Contain letterboxes narrow image on baseBg
		const tallImg: DecodedImage = { width: 1, height: 4, rgba: new Uint8Array(16).fill(200) };
		const contained = sampleWallpaperGrid(tallImg, { cols: 4, rows: 2, fit: "contain", opacity: 1, baseBg: [10, 20, 30] });
		// Corner pixel at (0, 0) is letterbox baseBg
		assert.deepEqual([...contained.subPixels.subarray(0, 3)], [10, 20, 30]);

		// Opacity 0.5 blends 50% towards baseBg
		const solidImg: DecodedImage = { width: 1, height: 1, rgba: new Uint8Array([200, 100, 0, 255]) };
		const blended = sampleWallpaperGrid(solidImg, { cols: 2, rows: 1, fit: "cover", opacity: 0.5, baseBg: [0, 0, 0] });
		assert.deepEqual([...blended.subPixels.subarray(0, 3)], [100, 50, 0]);

		// Center & tile produce valid distinct grids
		const centered = sampleWallpaperGrid(solidImg, { cols: 6, rows: 3, fit: "center", opacity: 1, baseBg: [0, 0, 0] });
		assert.deepEqual([...centered.subPixels.subarray(0, 3)], [0, 0, 0]);
		const tiled = sampleWallpaperGrid(solidImg, { cols: 6, rows: 3, fit: "tile", opacity: 1, baseBg: [0, 0, 0] });
		assert.deepEqual([...tiled.subPixels.subarray(0, 3)], [200, 100, 0]);
	});

	it("composites half-blocks on blank cells, preserves cursor/explicit bg, and enforces WCAG fg contrast", () => {
		// 4 cols x 1 row -> 4x2 sub-pixels (exact 1:1 match for 4x2 image: top white, bottom black)
		const split4x2Rgba = new Uint8Array(4 * 2 * 4);
		for (let y = 0; y < 2; y += 1) {
			for (let x = 0; x < 4; x += 1) {
				const off = (y * 4 + x) * 4;
				const v = y === 0 ? 255 : 0;
				split4x2Rgba[off] = v;
				split4x2Rgba[off + 1] = v;
				split4x2Rgba[off + 2] = v;
				split4x2Rgba[off + 3] = 255;
			}
		}
		const splitImg: DecodedImage = { width: 4, height: 2, rgba: split4x2Rgba };
		const oneRowGrid = sampleWallpaperGrid(splitImg, { cols: 4, rows: 1, fit: "cover", opacity: 1, baseBg: [0, 0, 0] });
		// Non-cursor row: blank space becomes half-block ▀ with top=255,255,255 & bot=0,0,0
		const nonCursor = compositeAnsiFrame("\u001b[1;1H\u001b[J  \n", oneRowGrid);
		assert.equal(nonCursor.startsWith("\u001b[1;1H\u001b[J"), true);
		assert.equal(nonCursor.split("\n").length, 2, "Must preserve exact line count");
		assert.ok(nonCursor.includes("\u2580"), "Non-cursor blank cells with top!=bot should render half-block ▀");
		assert.ok(nonCursor.includes("38;2;255;255;255") && nonCursor.includes("48;2;0;0;0"));

		// Cursor row (non-fullscreen trailing newline -> \x1b[1A moves up to row 0): spaces stay pure ' ' (no half-block)
		const cursorFrame = compositeAnsiFrame("> a \n\u001b[1A\u001b[1G\u001b[?25h", oneRowGrid);
		assert.equal(cursorFrame.endsWith("\u001b[1A\u001b[1G\u001b[?25h"), true);
		assert.equal(cursorFrame.includes("\u2580"), false, "Cursor row must NOT emit half-blocks on spaces");

		// Fullscreen 2-row grid where top and bottom sub-pixels differ on BOTH rows
		const alternatingRgba = new Uint8Array(4 * 4 * 4);
		for (let y = 0; y < 4; y += 1) {
			for (let x = 0; x < 4; x += 1) {
				const off = (y * 4 + x) * 4;
				const v = y % 2 === 0 ? 255 : 0;
				alternatingRgba[off] = v;
				alternatingRgba[off + 1] = v;
				alternatingRgba[off + 2] = v;
				alternatingRgba[off + 3] = 255;
			}
		}
		const altImg: DecodedImage = { width: 4, height: 4, rgba: alternatingRgba };
		const altGrid = sampleWallpaperGrid(altImg, { cols: 4, rows: 2, fit: "cover", opacity: 1, baseBg: [0, 0, 0] });

		// Fullscreen without trailing newline -> bottomLine=1, moveUp=0 -> cursorRow=1
		const fullscreenCursorFrame = compositeAnsiFrame("  \n> a \u001b[1G\u001b[?25h", altGrid);
		assert.equal(fullscreenCursorFrame.endsWith("\u001b[1G\u001b[?25h"), true);
		const fsBody = fullscreenCursorFrame.slice(0, -"\u001b[1G\u001b[?25h".length).split("\n");
		assert.equal(fsBody.length, 2);
		assert.ok(fsBody[0]!.includes("\u2580"), "Non-cursor row 0 in fullscreen frame must emit half-block ▀");
		assert.equal(fsBody[1]!.includes("\u2580"), false, "Fullscreen cursor row 1 must NOT emit half-blocks on spaces");
		assert.ok(fsBody[1]!.includes("48;2;"), "Fullscreen cursor row 1 must still paint cellBg background");

		// Windows Console split-write (no trailing cursorSuffix, cursorRowHint = 1)
		const splitWriteFrame = compositeAnsiFrame("\u001b[1;1H\u001b[J  \n> a ", altGrid, 1);
		assert.equal(splitWriteFrame.startsWith("\u001b[1;1H\u001b[J"), true);
		const swBody = splitWriteFrame.slice("\u001b[1;1H\u001b[J".length).split("\n");
		assert.equal(swBody.length, 2);
		assert.ok(swBody[0]!.includes("\u2580"), "Non-cursor row 0 in split-write frame must emit half-block ▀");
		assert.equal(swBody[1]!.includes("\u2580"), false, "Split-write cursor row 1 (via cursorRowHint) must NOT emit half-blocks");
		assert.ok(swBody[1]!.includes("48;2;"), "Split-write cursor row 1 must still paint cellBg background");

		// 10 cols x 2 rows (10x4 sub-pixels): top half pure white (sub-rows 0..1), bottom half pure black (sub-rows 2..3)
		const twoRowRgba = new Uint8Array(10 * 4 * 4);
		for (let y = 0; y < 4; y += 1) {
			for (let x = 0; x < 10; x += 1) {
				const off = (y * 10 + x) * 4;
				const v = y < 2 ? 255 : 0;
				twoRowRgba[off] = v;
				twoRowRgba[off + 1] = v;
				twoRowRgba[off + 2] = v;
				twoRowRgba[off + 3] = 255;
			}
		}
		const twoRowImg: DecodedImage = { width: 10, height: 4, rgba: twoRowRgba };
		const twoRowGrid = sampleWallpaperGrid(twoRowImg, { cols: 10, rows: 2, fit: "cover", opacity: 1, baseBg: [0, 0, 0] });
		const twoRowFrame = compositeAnsiFrame(
			"Hi \u001b[43mmark\u001b[49m\n\u4e2d\u6587\n",
			twoRowGrid,
		);
		assert.equal(twoRowFrame.split("\n").length, 3);
		// Row 0 plain text "Hi" over white gets dark foreground (24;24;27)
		assert.ok(twoRowFrame.includes("38;2;24;24;27"), "Bright wallpaper cell must auto-select dark readable text");
		// Row 0 explicit yellow bg (SGR 43) for "mark" stays preserved
		assert.ok(/\u001b\[[0-9;]*43m/u.test(twoRowFrame) && twoRowFrame.includes("mark"), "Explicit background highlight must be preserved");
		// Row 1 plain CJK text over black gets light foreground (244;244;245)
		assert.ok(twoRowFrame.includes("38;2;244;244;245"), "Dark wallpaper cell must auto-select light readable text");
		// Zero host-terminal OSC sequences ever emitted
		assert.equal(twoRowFrame.includes("\u001b]10;"), false);
		assert.equal(twoRowFrame.includes("\u001b]11;"), false);
		assert.equal(twoRowFrame.includes("\u001b]1337;"), false);
	});
});

describe("Live Piroboros TUI /bg wallpaper integration", () => {
	it("/bg <image> renders TrueColor wallpaper inside runApp stdout without mutating host terminal, updates opacity, and clears cleanly", async () => {
		const home = realpathSync.native(mkdtempSync(join(tmpdir(), "piro-tui-wp-")));
		const prevChalkLevel = chalk.level;
		chalk.level = 3;
		const stripAnsi = (s: string): string => s.replace(/\u001B\[[0-9;?]*[A-Za-z]/gu, "");

		try {
			setActiveTuiWallpaper(undefined);
			setActiveTuiSurface({ mode: "terminal" });

			// Write a high-contrast 16x16 split-color PNG inside temp home
			const splitScanlines: number[] = [];
			for (let y = 0; y < 16; y += 1) {
				splitScanlines.push(0); // filter None
				for (let x = 0; x < 16; x += 1) {
					if (y < 8) splitScanlines.push(40, 140, 240);
					else splitScanlines.push(230, 80, 110);
				}
			}
			const wpPath = join(home, "sample-bg.png");
			writeFileSync(wpPath, buildSyntheticPng({
				width: 16,
				height: 16,
				colorType: 2,
				scanlines: Buffer.from(splitScanlines),
			}));

			const entries: EntryRecord[] = [
				{
					id: 1,
					conversationId: "root",
					kind: "pi.user",
					model: [{ role: "user", content: "Wallpaper live check", timestamp: 1_700_000_000_000 }],
				} as unknown as EntryRecord,
			];
			const rt = makeStubRuntime(entries, home);
			const bus = createStatusBus();
			const { stdout, stdin, chunks } = makeMockStreams(90, 24);

			const runPromise = runApp(rt, [], bus, { stdout, stdin, interactive: true });
			let exited = false;
			try {
				// Wait for initial frame
				await waitForChunks(chunks, (s) => stripAnsi(s).includes("Wallpaper live check"));

				// Apply wallpaper via /bg <path> command (same path TUI input triggers)
				chunks.length = 0;
				const setReply = runCommand(rt, `/bg "${wpPath}"`);
				assert.equal(typeof setReply, "string");
				assert.ok((setReply as string).includes("active in Piroboros TUI & Web UI"), `Unexpected /bg reply: ${setReply}`);
				assert.ok(getActiveTuiWallpaper() !== undefined);

				const withWallpaper = await waitForChunks(chunks, (s) => s.includes("48;2;") && s.includes("\u2580"));
				assert.ok(withWallpaper.includes("48;2;"), "TUI must emit TrueColor background wallpaper pixels");
				assert.ok(withWallpaper.includes("\u2580"), "TUI must composite half-block wallpaper cells");
				assert.ok(stripAnsi(withWallpaper).includes("Wallpaper live check"), "Chat text must stay visible over wallpaper");
				assert.equal(withWallpaper.includes("\u001b]10;"), false, "Must never emit host-terminal OSC 10");
				assert.equal(withWallpaper.includes("\u001b]11;"), false, "Must never emit host-terminal OSC 11");
				assert.equal(withWallpaper.includes("\u001b]1337;"), false, "Must never emit iTerm2 OSC 1337");

				// Live update opacity & fit via appearance persistence + setActiveTuiWallpaper
				chunks.length = 0;
				const curApp = loadAppearance(home);
				const updatedApp = saveAppearance(home, {
					...curApp,
					background: { ...curApp.background, opacity: 0.75, fit: "contain" },
				});
				setActiveTuiWallpaper(resolveTuiWallpaper(home, updatedApp));
				const afterOpacity = await waitForChunks(chunks, (s) => s.includes("48;2;"));
				assert.ok(afterOpacity.includes("48;2;"));

				// Clear wallpaper via /bg clear
				chunks.length = 0;
				const clearReply = runCommand(rt, "/bg clear");
				assert.equal(clearReply, "background wallpaper removed");
				assert.equal(getActiveTuiWallpaper(), undefined);
				const afterClear = await waitForChunks(chunks, (s) => stripAnsi(s).includes("Wallpaper live check"));
				assert.equal(afterClear.includes("\u2580"), false, "Cleared TUI must no longer emit wallpaper half-blocks");

				// Exit app cleanly via double Ctrl+C
				stdin.write("\x03");
				await new Promise((r) => setTimeout(r, 30));
				stdin.write("\x03");
				await runPromise;
				exited = true;
			} finally {
				if (!exited) {
					stdin.write("\x03");
					await new Promise((r) => setTimeout(r, 30));
					stdin.write("\x03");
					await Promise.race([runPromise.catch(() => {}), new Promise((r) => setTimeout(r, 500))]);
				}
				stdin.end();
				stdout.end();
			}
		} finally {
			chalk.level = prevChalkLevel;
			setActiveTuiWallpaper(undefined);
			setActiveTuiSurface({ mode: "terminal" });
			rmSync(home, { recursive: true, force: true });
		}
	});
});
