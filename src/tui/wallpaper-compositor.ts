import stringWidth from "string-width";
import { parseHexRgb, sampleWallpaperGrid, type WallpaperGrid } from "./image-decode.ts";
import { autoContrastRgb, getActiveTuiCursorRow, getActiveTuiWallpaper } from "./theme.ts";

/**
 * Pure ANSI TrueColor half-block (`▀`) wallpaper compositor.
 * Intercepts complete rendered TUI frames and composites per-cell wallpaper pixels
 * behind Piroboros's own content without mutating host terminal settings or OSC 10/11.
 */

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const ATTR_BOLD = 1;
const ATTR_DIM = 2;
const ATTR_ITALIC = 4;
const ATTR_UNDERLINE = 8;
const ATTR_INVERSE = 16;
const ATTR_STRIKE = 32;

interface SgrState {
	attrs: number;
	fg: string | undefined;
	bg: string | undefined;
}

const LEADING_CSI_RE = /^(?:\u001b\[[\x20-\x3f]*[\x40-\x6c\x6e-\x7e])+/u;
const TRAILING_CSI_RE = /(?:\u001b\[[\x20-\x3f]*[\x40-\x6c\x6e-\x7e])+$/u;
const CURSOR_UP_RE = /\u001b\[(\d*)A/u;

function applySgrSequence(rawParams: string, state: SgrState): void {
	if (rawParams === "") {
		state.attrs = 0;
		state.fg = undefined;
		state.bg = undefined;
		return;
	}
	const parts = rawParams.split(";");
	for (let i = 0; i < parts.length; i += 1) {
		const token = parts[i]!;
		if (token === "" || token === "0") {
			state.attrs = 0;
			state.fg = undefined;
			state.bg = undefined;
			continue;
		}
		if (token.includes(":")) {
			const sub = token.split(":");
			if (sub[0] === "38") {
				if (sub[1] === "2" && sub.length >= 5) {
					state.fg = `38;2;${sub.at(-3)};${sub.at(-2)};${sub.at(-1)}`;
				} else if (sub[1] === "5" && sub.length >= 3) {
					state.fg = `38;5;${sub[2]}`;
				}
				continue;
			}
			if (sub[0] === "48") {
				if (sub[1] === "2" && sub.length >= 5) {
					state.bg = `48;2;${sub.at(-3)};${sub.at(-2)};${sub.at(-1)}`;
				} else if (sub[1] === "5" && sub.length >= 3) {
					state.bg = `48;5;${sub[2]}`;
				}
				continue;
			}
			continue;
		}
		const code = Number.parseInt(token, 10);
		if (!Number.isFinite(code)) continue;
		if (code === 1) state.attrs |= ATTR_BOLD;
		else if (code === 2) state.attrs |= ATTR_DIM;
		else if (code === 3) state.attrs |= ATTR_ITALIC;
		else if (code === 4) state.attrs |= ATTR_UNDERLINE;
		else if (code === 7) state.attrs |= ATTR_INVERSE;
		else if (code === 9) state.attrs |= ATTR_STRIKE;
		else if (code === 22) state.attrs &= ~(ATTR_BOLD | ATTR_DIM);
		else if (code === 23) state.attrs &= ~ATTR_ITALIC;
		else if (code === 24) state.attrs &= ~ATTR_UNDERLINE;
		else if (code === 27) state.attrs &= ~ATTR_INVERSE;
		else if (code === 29) state.attrs &= ~ATTR_STRIKE;
		else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) state.fg = String(code);
		else if (code === 39) state.fg = undefined;
		else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) state.bg = String(code);
		else if (code === 49) state.bg = undefined;
		else if (code === 38 && i + 1 < parts.length) {
			const mode = parts[i + 1];
			if (mode === "5" && i + 2 < parts.length) {
				state.fg = `38;5;${parts[i + 2]}`;
				i += 2;
			} else if (mode === "2" && i + 4 < parts.length) {
				state.fg = `38;2;${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`;
				i += 4;
			}
		} else if (code === 48 && i + 1 < parts.length) {
			const mode = parts[i + 1];
			if (mode === "5" && i + 2 < parts.length) {
				state.bg = `48;5;${parts[i + 2]}`;
				i += 2;
			} else if (mode === "2" && i + 4 < parts.length) {
				state.bg = `48;2;${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`;
				i += 4;
			}
		}
	}
}

function pushAttrBits(codes: string[], mask: number): void {
	if (mask & ATTR_BOLD) codes.push("1");
	if (mask & ATTR_DIM) codes.push("2");
	if (mask & ATTR_ITALIC) codes.push("3");
	if (mask & ATTR_UNDERLINE) codes.push("4");
	if (mask & ATTR_INVERSE) codes.push("7");
	if (mask & ATTR_STRIKE) codes.push("9");
}

function transitionSgr(cur: SgrState, nextAttrs: number, nextFg: string | undefined, nextBg: string | undefined): string {
	if (cur.attrs === nextAttrs && cur.fg === nextFg && cur.bg === nextBg) return "";
	const codes: string[] = [];
	const clearedAttrs = cur.attrs & ~nextAttrs;
	if (clearedAttrs !== 0) {
		codes.push("0");
		pushAttrBits(codes, nextAttrs);
		if (nextFg !== undefined) codes.push(nextFg);
		if (nextBg !== undefined) codes.push(nextBg);
	} else {
		const addedAttrs = nextAttrs & ~cur.attrs;
		pushAttrBits(codes, addedAttrs);
		if (nextFg !== cur.fg) codes.push(nextFg ?? "39");
		if (nextBg !== cur.bg) codes.push(nextBg ?? "49");
	}
	cur.attrs = nextAttrs;
	cur.fg = nextFg;
	cur.bg = nextBg;
	return codes.length === 0 ? "" : `\u001b[${codes.join(";")}m`;
}

function contrastFgToken(r: number, g: number, b: number): string {
	const [fr, fg, fb] = autoContrastRgb(r, g, b);
	return `38;2;${fr};${fg};${fb}`;
}

function emitBlankCell(
	grid: WallpaperGrid,
	x: number,
	y: number,
	isCursorRow: boolean,
	emitted: SgrState,
): string {
	if (x >= grid.cols) return " ";
	const cellOff = (y * grid.cols + x) * 3;
	if (isCursorRow) {
		const r = grid.cellBg[cellOff]!;
		const g = grid.cellBg[cellOff + 1]!;
		const b = grid.cellBg[cellOff + 2]!;
		return `${transitionSgr(emitted, 0, contrastFgToken(r, g, b), `48;2;${r};${g};${b}`)} `;
	}
	const topOff = (y * 2 * grid.cols + x) * 3;
	const botOff = ((y * 2 + 1) * grid.cols + x) * 3;
	const tr = grid.subPixels[topOff]!;
	const tg = grid.subPixels[topOff + 1]!;
	const tb = grid.subPixels[topOff + 2]!;
	const br = grid.subPixels[botOff]!;
	const bg = grid.subPixels[botOff + 1]!;
	const bb = grid.subPixels[botOff + 2]!;
	if (tr === br && tg === bg && tb === bb) {
		return `${transitionSgr(emitted, 0, emitted.fg, `48;2;${tr};${tg};${tb}`)} `;
	}
	return `${transitionSgr(emitted, 0, `38;2;${tr};${tg};${tb}`, `48;2;${br};${bg};${bb}`)}\u2580`;
}

function compositeRow(row: string, y: number, grid: WallpaperGrid, isCursorRow: boolean): string {
	if (y >= grid.rows) return row;

	const parsed: SgrState = { attrs: 0, fg: undefined, bg: undefined };
	const emitted: SgrState = { attrs: 0, fg: undefined, bg: undefined };
	const out: string[] = [];

	let col = 0;
	let i = 0;
	const len = row.length;

	const emitSegment = (seg: string, w: number): void => {
		if (col >= grid.cols) {
			out.push(transitionSgr(emitted, parsed.attrs, parsed.fg, parsed.bg), seg);
			col += w;
			return;
		}
		if (parsed.bg !== undefined || (parsed.attrs & ATTR_INVERSE) !== 0) {
			out.push(transitionSgr(emitted, parsed.attrs, parsed.fg, parsed.bg), seg);
			col += w;
			return;
		}
		if (seg === " " && (parsed.attrs & (ATTR_UNDERLINE | ATTR_STRIKE)) === 0) {
			out.push(emitBlankCell(grid, col, y, isCursorRow, emitted));
			col += 1;
			return;
		}
		const cellOff = (y * grid.cols + col) * 3;
		const r = grid.cellBg[cellOff]!;
		const g = grid.cellBg[cellOff + 1]!;
		const b = grid.cellBg[cellOff + 2]!;
		const fgToken = parsed.fg ?? contrastFgToken(r, g, b);
		out.push(transitionSgr(emitted, parsed.attrs, fgToken, `48;2;${r};${g};${b}`), seg);
		col += w;
	};

	while (i < len) {
		if (row.charCodeAt(i) === 0x1b) {
			const next = i + 1 < len ? row.charCodeAt(i + 1) : -1;
			if (next === 0x5b /* '[' */) {
				// CSI sequence
				let j = i + 2;
				while (j < len) {
					const ch = row.charCodeAt(j);
					if (ch >= 0x40 && ch <= 0x7e) break;
					j += 1;
				}
				if (j < len) {
					const finalCh = row.charCodeAt(j);
					if (finalCh === 0x6d /* 'm' */) {
						applySgrSequence(row.slice(i + 2, j), parsed);
					} else {
						out.push(row.slice(i, j + 1));
					}
					i = j + 1;
					continue;
				}
			} else if (next === 0x5d /* ']' */) {
				// OSC sequence ending in BEL (\x07) or ST (\x1b\\)
				let j = i + 2;
				let end = -1;
				while (j < len) {
					if (row.charCodeAt(j) === 0x07) {
						end = j + 1;
						break;
					}
					if (row.charCodeAt(j) === 0x1b && j + 1 < len && row.charCodeAt(j + 1) === 0x5c) {
						end = j + 2;
						break;
					}
					j += 1;
				}
				if (end !== -1) {
					out.push(row.slice(i, end));
					i = end;
					continue;
				}
			}
			i += 1;
			continue;
		}

		// Collect contiguous non-ESC text run
		const start = i;
		let allAscii = true;
		while (i < len) {
			const code = row.charCodeAt(i);
			if (code === 0x1b) break;
			if (code < 0x20 || code > 0x7e) allAscii = false;
			i += 1;
		}

		if (allAscii) {
			for (let k = start; k < i; k += 1) {
				emitSegment(row[k]!, 1);
			}
		} else {
			for (const { segment } of GRAPHEME_SEGMENTER.segment(row.slice(start, i))) {
				if (segment === "\r") continue;
				const w = stringWidth(segment);
				if (w === 0) {
					out.push(segment);
				} else {
					emitSegment(segment, w);
				}
			}
		}
	}

	while (col < grid.cols) {
		out.push(emitBlankCell(grid, col, y, isCursorRow, emitted));
		col += 1;
	}

	if (emitted.attrs !== 0 || emitted.fg !== undefined || emitted.bg !== undefined) {
		out.push("\u001b[0m");
	}
	return out.join("");
}

/**
 * Composite `grid` behind an Ink ANSI frame string while preserving leading/trailing
 * cursor/erase CSI sequences and keeping exact line count (`\n` boundaries).
 */
export function compositeAnsiFrame(chunk: string, grid: WallpaperGrid, cursorRowHint?: number): string {
	if (!chunk.includes("\n")) return chunk;

	const leadingMatch = LEADING_CSI_RE.exec(chunk);
	const leading = leadingMatch ? leadingMatch[0] : "";
	let rest = leading === "" ? chunk : chunk.slice(leading.length);

	const trailingMatch = TRAILING_CSI_RE.exec(rest);
	const trailing = trailingMatch ? trailingMatch[0] : "";
	const body = trailing === "" ? rest : rest.slice(0, rest.length - trailing.length);

	if (!body.includes("\n")) return chunk;

	const rawLines = body.split("\n");
	const hasTrailingNewline = body.endsWith("\n");
	const visibleCount = hasTrailingNewline ? rawLines.length - 1 : rawLines.length;

	let cursorRow = -1;
	if (trailing.includes("\u001b[?25h")) {
		const upMatch = CURSOR_UP_RE.exec(trailing);
		const moveUp = upMatch ? Number.parseInt(upMatch[1] === "" ? "1" : upMatch[1]!, 10) : 0;
		cursorRow = rawLines.length - 1 - moveUp;
	} else if (cursorRowHint !== undefined) {
		cursorRow = cursorRowHint;
	}

	for (let y = 0; y < visibleCount; y += 1) {
		rawLines[y] = compositeRow(rawLines[y]!, y, grid, y === cursorRow);
	}

	return leading + rawLines.join("\n") + trailing;
}

function colorsAllowedForStream(target: NodeJS.WriteStream, env: NodeJS.ProcessEnv): boolean {
	if (env.FORCE_COLOR === "0" || env.FORCE_COLOR === "false") return false;
	if (env.NO_COLOR !== undefined && env.NO_COLOR !== "" && env.FORCE_COLOR === undefined) return false;
	if (!target.isTTY) return false;
	if (typeof target.getColorDepth === "function" && target.getColorDepth() < 8) return false;
	return true;
}

/**
 * Wrap `target` stdout stream in a lightweight Proxy that composites the active Piroboros
 * TUI wallpaper onto full Ink frames without mutating the host terminal.
 */
export function createWallpaperStdout(
	target: NodeJS.WriteStream,
	env: NodeJS.ProcessEnv = process.env,
): NodeJS.WriteStream {
	let cachedKey = "";
	let cachedGrid: WallpaperGrid | undefined;

	const resolveGrid = (): WallpaperGrid | undefined => {
		const wp = getActiveTuiWallpaper();
		if (wp === undefined || !colorsAllowedForStream(target, env)) return undefined;
		const cols = Math.max(1, (target.columns || 80) - 1);
		const rows = Math.max(1, target.rows || 24);
		const gridKey = `${wp.key}|${cols}x${rows}`;
		if (cachedKey !== gridKey || cachedGrid === undefined) {
			cachedGrid = sampleWallpaperGrid(wp.image, {
				cols,
				rows,
				fit: wp.fit,
				opacity: wp.opacity,
				baseBg: parseHexRgb(wp.baseBg),
			});
			cachedKey = gridKey;
		}
		return cachedGrid;
	};

	return new Proxy(target, {
		get(obj, prop, receiver) {
			if (prop === "write") {
				return function writeWithWallpaper(chunk: unknown, ...rest: unknown[]): boolean {
					if (typeof chunk === "string" && chunk.includes("\n")) {
						const grid = resolveGrid();
						if (grid !== undefined) {
							const composited = compositeAnsiFrame(chunk, grid, getActiveTuiCursorRow());
							return (obj.write as (...args: unknown[]) => boolean)(composited, ...rest);
						}
					}
					return (obj.write as (...args: unknown[]) => boolean)(chunk, ...rest);
				};
			}
			const value = Reflect.get(obj, prop, receiver);
			return typeof value === "function" ? value.bind(obj) : value;
		},
	});
}
