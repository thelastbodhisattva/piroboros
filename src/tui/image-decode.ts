import { readFileSync, statSync } from "node:fs";
import { inflateSync } from "node:zlib";

/** Pure-TS PNG (zlib) and JPEG (Baseline SOF0, Extended SOF1, Progressive SOF2) decoder and half-block resampler. */

export interface DecodedImage {
	width: number;
	height: number;
	/** Packed RGBA bytes of length `width * height * 4`. */
	rgba: Uint8Array;
}

export type WallpaperFit = "cover" | "contain" | "center" | "tile";

export interface WallpaperGrid {
	cols: number;
	rows: number;
	/** Length `cols * rows * 2 * 3` (row-major over `rows * 2` sub-rows, R/G/B pre-blended with baseBg at opacity). */
	subPixels: Uint8Array;
	/** Length `cols * rows * 3` (average of top & bottom sub-pixel per terminal cell, R/G/B). */
	cellBg: Uint8Array;
}

const MAX_DIM = 8_192;
const MAX_PIXELS = 32_000_000;
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;

function clampByte(v: number): number {
	return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

function validateDimensions(width: number, height: number): void {
	if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > MAX_DIM || height > MAX_DIM) {
		throw new Error(`Image dimensions out of bounds (${width}x${height})`);
	}
	if (width * height > MAX_PIXELS) {
		throw new Error(`Image pixel count exceeds limit (${width * height})`);
	}
}

/* -------------------------------------------------------------------------- */
/*  PNG Decoder                                                               */
/* -------------------------------------------------------------------------- */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const ADAM7_X_START = [0, 4, 0, 2, 0, 1, 0] as const;
const ADAM7_X_STEP = [8, 8, 4, 4, 2, 2, 1] as const;
const ADAM7_Y_START = [0, 0, 4, 0, 2, 0, 1] as const;
const ADAM7_Y_STEP = [8, 8, 8, 4, 4, 2, 2] as const;

function readUint32BE(buf: Uint8Array, offset: number): number {
	return (
		((buf[offset]! << 24) >>> 0) |
		(buf[offset + 1]! << 16) |
		(buf[offset + 2]! << 8) |
		buf[offset + 3]!
	) >>> 0;
}

function readUint16BE(buf: Uint8Array, offset: number): number {
	return (buf[offset]! << 8) | buf[offset + 1]!;
}

function readUint16LE(buf: Uint8Array, offset: number): number {
	return buf[offset]! | (buf[offset + 1]! << 8);
}

function readUint32LE(buf: Uint8Array, offset: number): number {
	return (
		buf[offset]! |
		(buf[offset + 1]! << 8) |
		(buf[offset + 2]! << 16) |
		((buf[offset + 3]! << 24) >>> 0)
	) >>> 0;
}

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	if (pb <= pc) return b;
	return c;
}

function pngChannels(colorType: number): number {
	switch (colorType) {
		case 0:
			return 1;
		case 2:
			return 3;
		case 3:
			return 1;
		case 4:
			return 2;
		case 6:
			return 4;
		default:
			throw new Error(`Unsupported PNG color type ${colorType}`);
	}
}

function validatePngBitDepth(colorType: number, bitDepth: number): void {
	const valid =
		(colorType === 0 && (bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16)) ||
		(colorType === 2 && (bitDepth === 8 || bitDepth === 16)) ||
		(colorType === 3 && (bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8)) ||
		(colorType === 4 && (bitDepth === 8 || bitDepth === 16)) ||
		(colorType === 6 && (bitDepth === 8 || bitDepth === 16));
	if (!valid) {
		throw new Error(`Unsupported PNG colorType=${colorType} bitDepth=${bitDepth}`);
	}
}

function unfilterPass(
	raw: Uint8Array,
	startOffset: number,
	passW: number,
	passH: number,
	channels: number,
	bitDepth: number,
): { scanlines: Uint8Array; nextOffset: number } {
	const bitsPerPixel = channels * bitDepth;
	const rowBytes = Math.ceil((passW * bitsPerPixel) / 8);
	const filterBpp = Math.max(1, Math.floor(bitsPerPixel / 8));
	const out = new Uint8Array(passH * rowBytes);
	let offset = startOffset;

	for (let y = 0; y < passH; y += 1) {
		if (offset + 1 + rowBytes > raw.length) {
			throw new Error("Truncated PNG image data");
		}
		const filter = raw[offset]!;
		offset += 1;
		const rowOutOff = y * rowBytes;
		const prevRowOff = (y - 1) * rowBytes;

		for (let i = 0; i < rowBytes; i += 1) {
			const xVal = raw[offset + i]!;
			const a = i >= filterBpp ? out[rowOutOff + i - filterBpp]! : 0;
			const b = y > 0 ? out[prevRowOff + i]! : 0;
			const c = y > 0 && i >= filterBpp ? out[prevRowOff + i - filterBpp]! : 0;
			let recon: number;
			switch (filter) {
				case 0:
					recon = xVal;
					break;
				case 1:
					recon = (xVal + a) & 0xff;
					break;
				case 2:
					recon = (xVal + b) & 0xff;
					break;
				case 3:
					recon = (xVal + ((a + b) >>> 1)) & 0xff;
					break;
				case 4:
					recon = (xVal + paethPredictor(a, b, c)) & 0xff;
					break;
				default:
					throw new Error(`Invalid PNG filter type ${filter}`);
			}
			out[rowOutOff + i] = recon;
		}
		offset += rowBytes;
	}

	return { scanlines: out, nextOffset: offset };
}

function scaleLowBitToByte(sample: number, bitDepth: number): number {
	if (bitDepth === 8) return sample;
	if (bitDepth === 1) return sample ? 255 : 0;
	if (bitDepth === 2) return sample * 85;
	if (bitDepth === 4) return sample * 17;
	return sample >>> 8;
}

function decodePassPixelsToRgba(
	scanlines: Uint8Array,
	passW: number,
	passH: number,
	colorType: number,
	bitDepth: number,
	palette: Uint8Array | undefined,
	trns: Uint8Array | undefined,
	rgba: Uint8Array,
	fullW: number,
	xStart: number,
	xStep: number,
	yStart: number,
	yStep: number,
): void {
	const channels = pngChannels(colorType);
	const bitsPerPixel = channels * bitDepth;
	const rowBytes = Math.ceil((passW * bitsPerPixel) / 8);

	for (let py = 0; py < passH; py += 1) {
		const rowOff = py * rowBytes;
		const dstY = yStart + py * yStep;

		for (let px = 0; px < passW; px += 1) {
			const dstX = xStart + px * xStep;
			const dstIdx = (dstY * fullW + dstX) * 4;

			if (colorType === 3) {
				let idxVal: number;
				if (bitDepth === 8) {
					idxVal = scanlines[rowOff + px]!;
				} else {
					const bitPos = px * bitDepth;
					const byteVal = scanlines[rowOff + (bitPos >>> 3)]!;
					const shift = 8 - bitDepth - (bitPos & 7);
					idxVal = (byteVal >>> shift) & ((1 << bitDepth) - 1);
				}
				if (palette === undefined || idxVal * 3 + 2 >= palette.length) {
					throw new Error("PNG palette index out of range");
				}
				rgba[dstIdx] = palette[idxVal * 3]!;
				rgba[dstIdx + 1] = palette[idxVal * 3 + 1]!;
				rgba[dstIdx + 2] = palette[idxVal * 3 + 2]!;
				rgba[dstIdx + 3] = trns !== undefined && idxVal < trns.length ? trns[idxVal]! : 255;
				continue;
			}

			if (bitDepth < 8) {
				const bitPos = px * bitDepth;
				const byteVal = scanlines[rowOff + (bitPos >>> 3)]!;
				const shift = 8 - bitDepth - (bitPos & 7);
				const rawSample = (byteVal >>> shift) & ((1 << bitDepth) - 1);
				const g = scaleLowBitToByte(rawSample, bitDepth);
				const trnsGray = trns !== undefined && trns.length >= 2 ? readUint16BE(trns, 0) : -1;
				rgba[dstIdx] = g;
				rgba[dstIdx + 1] = g;
				rgba[dstIdx + 2] = g;
				rgba[dstIdx + 3] = rawSample === trnsGray ? 0 : 255;
				continue;
			}

			if (bitDepth === 8) {
				const srcOff = rowOff + px * channels;
				if (colorType === 0) {
					const g = scanlines[srcOff]!;
					const trnsGray = trns !== undefined && trns.length >= 2 ? readUint16BE(trns, 0) : -1;
					rgba[dstIdx] = g;
					rgba[dstIdx + 1] = g;
					rgba[dstIdx + 2] = g;
					rgba[dstIdx + 3] = g === trnsGray ? 0 : 255;
				} else if (colorType === 2) {
					const r = scanlines[srcOff]!;
					const g = scanlines[srcOff + 1]!;
					const b = scanlines[srcOff + 2]!;
					const hasTrns =
						trns !== undefined &&
						trns.length >= 6 &&
						r === readUint16BE(trns, 0) &&
						g === readUint16BE(trns, 2) &&
						b === readUint16BE(trns, 4);
					rgba[dstIdx] = r;
					rgba[dstIdx + 1] = g;
					rgba[dstIdx + 2] = b;
					rgba[dstIdx + 3] = hasTrns ? 0 : 255;
				} else if (colorType === 4) {
					const g = scanlines[srcOff]!;
					const a = scanlines[srcOff + 1]!;
					rgba[dstIdx] = g;
					rgba[dstIdx + 1] = g;
					rgba[dstIdx + 2] = g;
					rgba[dstIdx + 3] = a;
				} else {
					rgba[dstIdx] = scanlines[srcOff]!;
					rgba[dstIdx + 1] = scanlines[srcOff + 1]!;
					rgba[dstIdx + 2] = scanlines[srcOff + 2]!;
					rgba[dstIdx + 3] = scanlines[srcOff + 3]!;
				}
				continue;
			}

			// bitDepth === 16
			const srcOff = rowOff + px * channels * 2;
			if (colorType === 0) {
				const rawG = readUint16BE(scanlines, srcOff);
				const g = rawG >>> 8;
				const trnsGray = trns !== undefined && trns.length >= 2 ? readUint16BE(trns, 0) : -1;
				rgba[dstIdx] = g;
				rgba[dstIdx + 1] = g;
				rgba[dstIdx + 2] = g;
				rgba[dstIdx + 3] = rawG === trnsGray ? 0 : 255;
			} else if (colorType === 2) {
				const r16 = readUint16BE(scanlines, srcOff);
				const g16 = readUint16BE(scanlines, srcOff + 2);
				const b16 = readUint16BE(scanlines, srcOff + 4);
				const hasTrns =
					trns !== undefined &&
					trns.length >= 6 &&
					r16 === readUint16BE(trns, 0) &&
					g16 === readUint16BE(trns, 2) &&
					b16 === readUint16BE(trns, 4);
				rgba[dstIdx] = r16 >>> 8;
				rgba[dstIdx + 1] = g16 >>> 8;
				rgba[dstIdx + 2] = b16 >>> 8;
				rgba[dstIdx + 3] = hasTrns ? 0 : 255;
			} else if (colorType === 4) {
				const g = scanlines[srcOff]!;
				const a = scanlines[srcOff + 2]!;
				rgba[dstIdx] = g;
				rgba[dstIdx + 1] = g;
				rgba[dstIdx + 2] = g;
				rgba[dstIdx + 3] = a;
			} else {
				rgba[dstIdx] = scanlines[srcOff]!;
				rgba[dstIdx + 1] = scanlines[srcOff + 2]!;
				rgba[dstIdx + 2] = scanlines[srcOff + 4]!;
				rgba[dstIdx + 3] = scanlines[srcOff + 6]!;
			}
		}
	}
}

export function decodePng(bytes: Uint8Array): DecodedImage {
	if (bytes.length < 33) throw new Error("PNG file too short");
	for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
		if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error("Invalid PNG signature");
	}

	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = 0;
	let interlace = 0;
	let sawIhdr = false;
	let palette: Uint8Array | undefined;
	let trns: Uint8Array | undefined;
	const idatParts: Uint8Array[] = [];

	let pos = 8;
	while (pos + 12 <= bytes.length) {
		const length = readUint32BE(bytes, pos);
		const type = String.fromCharCode(bytes[pos + 4]!, bytes[pos + 5]!, bytes[pos + 6]!, bytes[pos + 7]!);
		const dataStart = pos + 8;
		const dataEnd = dataStart + length;
		if (dataEnd + 4 > bytes.length) throw new Error("Truncated PNG chunk");

		if (type === "IHDR") {
			if (sawIhdr || length !== 13) throw new Error("Invalid PNG IHDR");
			width = readUint32BE(bytes, dataStart);
			height = readUint32BE(bytes, dataStart + 4);
			validateDimensions(width, height);
			bitDepth = bytes[dataStart + 8]!;
			colorType = bytes[dataStart + 9]!;
			const compression = bytes[dataStart + 10]!;
			const filterMethod = bytes[dataStart + 11]!;
			interlace = bytes[dataStart + 12]!;
			if (compression !== 0 || filterMethod !== 0 || (interlace !== 0 && interlace !== 1)) {
				throw new Error("Unsupported PNG header parameters");
			}
			validatePngBitDepth(colorType, bitDepth);
			sawIhdr = true;
		} else if (type === "PLTE") {
			if (length === 0 || length % 3 !== 0) throw new Error("Invalid PNG PLTE");
			palette = bytes.subarray(dataStart, dataEnd);
		} else if (type === "tRNS") {
			trns = bytes.subarray(dataStart, dataEnd);
		} else if (type === "IDAT") {
			if (!sawIhdr) throw new Error("PNG IDAT before IHDR");
			idatParts.push(bytes.subarray(dataStart, dataEnd));
		} else if (type === "IEND") {
			break;
		}
		pos = dataEnd + 4;
	}

	if (!sawIhdr || idatParts.length === 0) throw new Error("Incomplete PNG image");
	if (colorType === 3 && palette === undefined) throw new Error("Indexed PNG missing PLTE");

	const totalCompressed = idatParts.reduce((sum, p) => sum + p.length, 0);
	const compressed = new Uint8Array(totalCompressed);
	let cOff = 0;
	for (const part of idatParts) {
		compressed.set(part, cOff);
		cOff += part.length;
	}

	const channels = pngChannels(colorType);
	const bitsPerPixel = channels * bitDepth;
	const expectedRawBytes =
		interlace === 0
			? height * (1 + Math.ceil((width * bitsPerPixel) / 8))
			: Array.from({ length: 7 }, (_, p) => {
					const pw = Math.ceil((width - ADAM7_X_START[p]!) / ADAM7_X_STEP[p]!);
					const ph = Math.ceil((height - ADAM7_Y_START[p]!) / ADAM7_Y_STEP[p]!);
					return pw > 0 && ph > 0 ? ph * (1 + Math.ceil((pw * bitsPerPixel) / 8)) : 0;
				}).reduce((a, b) => a + b, 0);

	const raw = inflateSync(compressed, { maxOutputLength: expectedRawBytes + 65_536 });
	const rgba = new Uint8Array(width * height * 4);

	if (interlace === 0) {
		const { scanlines } = unfilterPass(raw, 0, width, height, channels, bitDepth);
		decodePassPixelsToRgba(scanlines, width, height, colorType, bitDepth, palette, trns, rgba, width, 0, 1, 0, 1);
	} else {
		let offset = 0;
		for (let p = 0; p < 7; p += 1) {
			const pw = Math.ceil((width - ADAM7_X_START[p]!) / ADAM7_X_STEP[p]!);
			const ph = Math.ceil((height - ADAM7_Y_START[p]!) / ADAM7_Y_STEP[p]!);
			if (pw <= 0 || ph <= 0) continue;
			const res = unfilterPass(raw, offset, pw, ph, channels, bitDepth);
			offset = res.nextOffset;
			decodePassPixelsToRgba(
				res.scanlines,
				pw,
				ph,
				colorType,
				bitDepth,
				palette,
				trns,
				rgba,
				width,
				ADAM7_X_START[p]!,
				ADAM7_X_STEP[p]!,
				ADAM7_Y_START[p]!,
				ADAM7_Y_STEP[p]!,
			);
		}
	}

	return { width, height, rgba };
}

/* -------------------------------------------------------------------------- */
/*  JPEG Decoder (Baseline SOF0, Extended SOF1, Progressive SOF2 + EXIF)      */
/* -------------------------------------------------------------------------- */

const JPEG_ZIGZAG = new Uint8Array([
	0, 1, 8, 16, 9, 2, 3, 10,
	17, 24, 32, 25, 18, 11, 4, 5,
	12, 19, 26, 33, 40, 48, 41, 34,
	27, 20, 13, 6, 7, 14, 21, 28,
	35, 42, 49, 56, 57, 50, 43, 36,
	29, 22, 15, 23, 30, 37, 44, 51,
	58, 59, 52, 45, 38, 31, 39, 46,
	53, 60, 61, 54, 47, 55, 62, 63,
]);

// Precompute exact orthonormal 1D DCT-II inverse basis matrix: C[x][u] = alpha(u) * cos((2x+1) * u * pi / 16)
const IDCT_COS = (() => {
	const table = new Float64Array(64);
	const invSqrt2 = 1 / Math.SQRT2;
	for (let x = 0; x < 8; x += 1) {
		for (let u = 0; u < 8; u += 1) {
			const cu = u === 0 ? invSqrt2 : 1;
			table[x * 8 + u] = 0.5 * cu * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
		}
	}
	return table;
})();

function idct8x8(zzCoeffs: Int32Array, qtable: Int32Array, outPixels: Uint8Array): void {
	const block = new Float64Array(64);
	for (let i = 0; i < 64; i += 1) {
		block[JPEG_ZIGZAG[i]!] = zzCoeffs[i]! * qtable[i]!;
	}

	const temp = new Float64Array(64);
	// 1D IDCT along rows
	for (let y = 0; y < 8; y += 1) {
		const rowOff = y * 8;
		for (let x = 0; x < 8; x += 1) {
			const cosOff = x * 8;
			let sum = 0;
			for (let u = 0; u < 8; u += 1) {
				sum += block[rowOff + u]! * IDCT_COS[cosOff + u]!;
			}
			temp[rowOff + x] = sum;
		}
	}
	// 1D IDCT along columns + level shift (+128) + clamp [0, 255]
	for (let y = 0; y < 8; y += 1) {
		const cosOff = y * 8;
		for (let x = 0; x < 8; x += 1) {
			let sum = 128;
			for (let v = 0; v < 8; v += 1) {
				sum += temp[v * 8 + x]! * IDCT_COS[cosOff + v]!;
			}
			outPixels[y * 8 + x] = clampByte(sum);
		}
	}
}

interface HuffmanTable {
	minCode: Int32Array;
	maxCode: Int32Array;
	valPtr: Int32Array;
	huffVal: Uint8Array;
}

function buildHuffmanTable(counts: Uint8Array, values: Uint8Array): HuffmanTable {
	const minCode = new Int32Array(17);
	const maxCode = new Int32Array(17).fill(-1);
	const valPtr = new Int32Array(17);

	let code = 0;
	let k = 0;
	for (let bits = 1; bits <= 16; bits += 1) {
		const count = counts[bits - 1]!;
		valPtr[bits] = k;
		minCode[bits] = code;
		if (count > 0) {
			maxCode[bits] = code + count - 1;
			code += count;
			k += count;
		}
		code <<= 1;
	}
	return { minCode, maxCode, valPtr, huffVal: values };
}

class JpegBitReader {
	readonly data: Uint8Array;
	pos: number;
	bitsData = 0;
	bitsCount = 0;
	marker: number | undefined;

	constructor(data: Uint8Array, startPos: number) {
		this.data = data;
		this.pos = startPos;
	}

	private readRawByte(): number {
		if (this.marker !== undefined || this.pos >= this.data.length) return 0;
		const b = this.data[this.pos++]!;
		if (b === 0xff) {
			while (this.pos < this.data.length && this.data[this.pos] === 0xff) {
				this.pos += 1;
			}
			if (this.pos >= this.data.length) {
				this.marker = 0xd9;
				return 0;
			}
			const next = this.data[this.pos++]!;
			if (next === 0x00) return 0xff;
			// Encountered a marker (RST0..RST7 or next segment marker); pad bitstream with 0s until handled
			this.marker = next;
			return 0;
		}
		return b;
	}

	readBit(): number {
		if (this.bitsCount === 0) {
			this.bitsData = this.readRawByte();
			this.bitsCount = 8;
		}
		this.bitsCount -= 1;
		return (this.bitsData >>> this.bitsCount) & 1;
	}

	readBits(len: number): number {
		if (len === 0) return 0;
		let v = 0;
		for (let i = 0; i < len; i += 1) {
			v = (v << 1) | this.readBit();
		}
		return v;
	}

	receiveExtend(len: number): number {
		if (len === 0) return 0;
		const v = this.readBits(len);
		const threshold = 1 << (len - 1);
		return v < threshold ? v + (-1 << len) + 1 : v;
	}

	decodeHuffman(table: HuffmanTable): number {
		let code = 0;
		for (let bits = 1; bits <= 16; bits += 1) {
			code = (code << 1) | this.readBit();
			const max = table.maxCode[bits]!;
			if (max >= 0 && code <= max) {
				const idx = table.valPtr[bits]! + (code - table.minCode[bits]!);
				if (idx < 0 || idx >= table.huffVal.length) throw new Error("Corrupt JPEG Huffman symbol");
				return table.huffVal[idx]!;
			}
		}
		throw new Error("Invalid JPEG Huffman code");
	}

	alignToByteAndConsumeRestart(expectedRstIndex: number): boolean {
		this.bitsData = 0;
		this.bitsCount = 0;
		if (this.marker === undefined) {
			// Skip any fill/pad 0xff bytes before marker
			while (this.pos < this.data.length) {
				const b = this.data[this.pos]!;
				if (b !== 0xff) break;
				let j = this.pos + 1;
				while (j < this.data.length && this.data[j] === 0xff) j += 1;
				if (j >= this.data.length) break;
				const m = this.data[j]!;
				if (m === 0x00) break;
				this.pos = j + 1;
				this.marker = m;
				break;
			}
		}
		if (this.marker !== undefined && this.marker >= 0xd0 && this.marker <= 0xd7) {
			if (this.marker === 0xd0 + (expectedRstIndex & 7)) {
				this.marker = undefined;
				return true;
			}
			this.marker = undefined;
			return true;
		}
		return false;
	}

	endScanPosition(): number {
		if (this.marker !== undefined) {
			// Step back to the 0xFF marker byte so outer parser reads the marker cleanly
			return Math.max(0, this.pos - 2);
		}
		while (this.pos < this.data.length) {
			if (this.data[this.pos] === 0xff) {
				let j = this.pos + 1;
				while (j < this.data.length && this.data[j] === 0xff) j += 1;
				if (j < this.data.length && this.data[j] !== 0x00) {
					return j - 1;
				}
			}
			this.pos += 1;
		}
		return this.pos;
	}
}

interface JpegComponent {
	id: number;
	h: number;
	v: number;
	quantId: number;
	blocksPerLine: number;
	blocksPerColumn: number;
	/** Allocated horizontal block stride (mcusPerLine * h) for unified baseline + progressive indexing. */
	stride: number;
	rows: number;
	/** Pre-allocated Int32Array[stride * rows] each holding 64 zigzag coefficients. */
	blocks: Int32Array[];
	dcPred: number;
}

function parseExifOrientation(bytes: Uint8Array, start: number, end: number): number {
	// Needs "Exif\0\0" + TIFF header (minimum 14 bytes)
	if (end - start < 14) return 1;
	if (
		bytes[start] !== 0x45 ||
		bytes[start + 1] !== 0x78 ||
		bytes[start + 2] !== 0x69 ||
		bytes[start + 3] !== 0x66 ||
		bytes[start + 4] !== 0x00 ||
		bytes[start + 5] !== 0x00
	) {
		return 1;
	}
	const tiff = start + 6;
	const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
	const big = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
	if (!little && !big) return 1;
	const u16 = (off: number): number => (little ? readUint16LE(bytes, off) : readUint16BE(bytes, off));
	const u32 = (off: number): number => (little ? readUint32LE(bytes, off) : readUint32BE(bytes, off));
	if (u16(tiff + 2) !== 42) return 1;
	const ifdOffset = u32(tiff + 4);
	const ifdPos = tiff + ifdOffset;
	if (ifdPos + 2 > end) return 1;
	const count = u16(ifdPos);
	for (let i = 0; i < count; i += 1) {
		const entry = ifdPos + 2 + i * 12;
		if (entry + 12 > end) break;
		if (u16(entry) === 0x0112) {
			const val = u16(entry + 8);
			return val >= 1 && val <= 8 ? val : 1;
		}
	}
	return 1;
}

function applyExifOrientation(img: DecodedImage, orientation: number): DecodedImage {
	if (orientation <= 1 || orientation > 8) return img;
	const { width: w, height: h, rgba: src } = img;
	const swapped = orientation >= 5;
	const outW = swapped ? h : w;
	const outH = swapped ? w : h;
	const dst = new Uint8Array(outW * outH * 4);

	for (let y = 0; y < h; y += 1) {
		for (let x = 0; x < w; x += 1) {
			let nx = x;
			let ny = y;
			switch (orientation) {
				case 2:
					nx = w - 1 - x;
					break;
				case 3:
					nx = w - 1 - x;
					ny = h - 1 - y;
					break;
				case 4:
					ny = h - 1 - y;
					break;
				case 5:
					nx = y;
					ny = x;
					break;
				case 6:
					nx = h - 1 - y;
					ny = x;
					break;
				case 7:
					nx = h - 1 - y;
					ny = w - 1 - x;
					break;
				case 8:
					nx = y;
					ny = w - 1 - x;
					break;
			}
			const sOff = (y * w + x) * 4;
			const dOff = (ny * outW + nx) * 4;
			dst[dOff] = src[sOff]!;
			dst[dOff + 1] = src[sOff + 1]!;
			dst[dOff + 2] = src[sOff + 2]!;
			dst[dOff + 3] = src[sOff + 3]!;
		}
	}
	return { width: outW, height: outH, rgba: dst };
}

export function decodeJpeg(bytes: Uint8Array): DecodedImage {
	if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
		throw new Error("Invalid JPEG signature");
	}

	const quantTables: Array<Int32Array | undefined> = [undefined, undefined, undefined, undefined];
	const huffDc: Array<HuffmanTable | undefined> = [undefined, undefined, undefined, undefined];
	const huffAc: Array<HuffmanTable | undefined> = [undefined, undefined, undefined, undefined];

	let width = 0;
	let height = 0;
	let maxH = 1;
	let maxV = 1;
	let mcusPerLine = 0;
	let mcusPerColumn = 0;
	let progressive = false;
	let restartInterval = 0;
	let adobeTransform: number | undefined;
	let orientation = 1;
	let components: JpegComponent[] = [];

	let pos = 2;
	while (pos + 1 < bytes.length) {
		// Advance to next marker
		while (pos < bytes.length && bytes[pos] !== 0xff) pos += 1;
		while (pos < bytes.length && bytes[pos] === 0xff) pos += 1;
		if (pos >= bytes.length) break;
		const marker = bytes[pos++]!;
		if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) continue;
		if (marker === 0xd9) break; // EOI

		if (pos + 2 > bytes.length) throw new Error("Truncated JPEG marker length");
		const segLen = readUint16BE(bytes, pos);
		const segStart = pos + 2;
		const segEnd = pos + segLen;
		if (segLen < 2 || segEnd > bytes.length) throw new Error("Truncated JPEG segment");

		if (marker === 0xdb) {
			// DQT (can hold multiple tables)
			let p = segStart;
			while (p < segEnd) {
				const pqTq = bytes[p++]!;
				const precision = (pqTq >>> 4) & 0x0f;
				const tableId = pqTq & 0x0f;
				if (tableId > 3 || (precision !== 0 && precision !== 1)) throw new Error("Invalid JPEG DQT");
				const q = new Int32Array(64);
				if (precision === 0) {
					if (p + 64 > segEnd) throw new Error("Truncated JPEG DQT");
					for (let i = 0; i < 64; i += 1) q[i] = bytes[p++]!;
				} else {
					if (p + 128 > segEnd) throw new Error("Truncated JPEG 16-bit DQT");
					for (let i = 0; i < 64; i += 1) {
						q[i] = readUint16BE(bytes, p);
						p += 2;
					}
				}
				quantTables[tableId] = q;
			}
		} else if (marker === 0xc4) {
			// DHT (can hold multiple tables)
			let p = segStart;
			while (p < segEnd) {
				if (p + 17 > segEnd) throw new Error("Truncated JPEG DHT");
				const tcTh = bytes[p++]!;
				const tableClass = (tcTh >>> 4) & 0x0f; // 0 = DC, 1 = AC
				const tableId = tcTh & 0x0f;
				if (tableId > 3 || tableClass > 1) throw new Error("Invalid JPEG DHT header");
				const counts = bytes.subarray(p, p + 16);
				p += 16;
				let total = 0;
				for (let i = 0; i < 16; i += 1) total += counts[i]!;
				if (p + total > segEnd) throw new Error("Truncated JPEG DHT values");
				const values = bytes.subarray(p, p + total);
				p += total;
				const table = buildHuffmanTable(counts, values);
				if (tableClass === 0) huffDc[tableId] = table;
				else huffAc[tableId] = table;
			}
		} else if (marker === 0xdd) {
			// DRI
			if (segEnd - segStart >= 2) {
				restartInterval = readUint16BE(bytes, segStart);
			}
		} else if (marker === 0xe1) {
			// APP1 EXIF Orientation
			orientation = parseExifOrientation(bytes, segStart, segEnd);
		} else if (marker === 0xee) {
			// APP14 Adobe ("Adobe\0")
			if (
				segEnd - segStart >= 12 &&
				bytes[segStart] === 0x41 &&
				bytes[segStart + 1] === 0x64 &&
				bytes[segStart + 2] === 0x6f &&
				bytes[segStart + 3] === 0x62 &&
				bytes[segStart + 4] === 0x65
			) {
				adobeTransform = bytes[segStart + 11]!;
			}
		} else if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
			// SOF0 (Baseline), SOF1 (Extended Sequential), SOF2 (Progressive)
			if (components.length > 0) throw new Error("Multiple SOF frames in JPEG are not supported");
			progressive = marker === 0xc2;
			if (segEnd - segStart < 6) throw new Error("Truncated JPEG SOF");
			const precision = bytes[segStart]!;
			if (precision !== 8) throw new Error(`Unsupported JPEG sample precision ${precision}`);
			height = readUint16BE(bytes, segStart + 1);
			width = readUint16BE(bytes, segStart + 3);
			validateDimensions(width, height);
			const numComponents = bytes[segStart + 5]!;
			if (numComponents !== 1 && numComponents !== 3 && numComponents !== 4) {
				throw new Error(`Unsupported JPEG component count ${numComponents}`);
			}
			if (segEnd - (segStart + 6) < numComponents * 3) throw new Error("Truncated JPEG SOF components");

			const rawComps: Array<{ id: number; h: number; v: number; quantId: number }> = [];
			for (let i = 0; i < numComponents; i += 1) {
				const off = segStart + 6 + i * 3;
				const id = bytes[off]!;
				const hv = bytes[off + 1]!;
				const h = (hv >>> 4) & 0x0f;
				const v = hv & 0x0f;
				const quantId = bytes[off + 2]!;
				if (h < 1 || h > 4 || v < 1 || v > 4) throw new Error("Invalid JPEG sampling factors");
				if (h > maxH) maxH = h;
				if (v > maxV) maxV = v;
				rawComps.push({ id, h, v, quantId });
			}

			mcusPerLine = Math.ceil(width / 8 / maxH);
			mcusPerColumn = Math.ceil(height / 8 / maxV);
			components = rawComps.map((c) => {
				const blocksPerLine = Math.ceil((width * c.h) / maxH / 8);
				const blocksPerColumn = Math.ceil((height * c.v) / maxV / 8);
				const stride = Math.max(blocksPerLine, mcusPerLine * c.h);
				const rows = Math.max(blocksPerColumn, mcusPerColumn * c.v);
				const totalBlocks = stride * rows;
				const blocks = Array.from({ length: totalBlocks }, () => new Int32Array(64));
				return { ...c, blocksPerLine, blocksPerColumn, stride, rows, blocks, dcPred: 0 };
			});
		} else if (marker >= 0xc3 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
			throw new Error(`Unsupported JPEG frame SOF${marker - 0xc0}`);
		} else if (marker === 0xda) {
			// SOS: Entropy-coded scan data follows segEnd
			if (components.length === 0) throw new Error("JPEG SOS before SOF");
			const ns = bytes[segStart]!;
			if (ns < 1 || segStart + 1 + ns * 2 + 3 > segEnd) throw new Error("Truncated JPEG SOS");
			const scanSpecs: Array<{ comp: JpegComponent; dcId: number; acId: number }> = [];
			for (let i = 0; i < ns; i += 1) {
				const cs = bytes[segStart + 1 + i * 2]!;
				const tdTa = bytes[segStart + 2 + i * 2]!;
				const comp = components.find((c) => c.id === cs);
				if (comp === undefined) throw new Error(`Unknown JPEG component ${cs} in SOS`);
				scanSpecs.push({ comp, dcId: (tdTa >>> 4) & 0x0f, acId: tdTa & 0x0f });
			}
			const ss = bytes[segStart + 1 + ns * 2]!;
			const se = bytes[segStart + 2 + ns * 2]!;
			const ahAl = bytes[segStart + 3 + ns * 2]!;
			const ah = (ahAl >>> 4) & 0x0f;
			const al = ahAl & 0x0f;

			const reader = new JpegBitReader(bytes, segEnd);
			decodeScan(reader, scanSpecs, {
				progressive,
				mcusPerLine,
				mcusPerColumn,
				ss,
				se,
				ah,
				al,
				restartInterval,
				huffDc,
				huffAc,
			});
			pos = reader.endScanPosition();
			continue;
		}

		pos = segEnd;
	}

	if (components.length === 0 || width === 0 || height === 0) {
		throw new Error("JPEG contains no decodable image frame");
	}

	// Render IDCT blocks into full-resolution component planes
	const planes: Uint8Array[] = components.map((comp) => {
		const qtable = quantTables[comp.quantId];
		if (qtable === undefined) throw new Error(`Missing JPEG quantization table ${comp.quantId}`);
		const planeW = comp.stride * 8;
		const planeH = comp.rows * 8;
		const plane = new Uint8Array(planeW * planeH);
		const blockOut = new Uint8Array(64);

		for (let by = 0; by < comp.rows; by += 1) {
			for (let bx = 0; bx < comp.stride; bx += 1) {
				idct8x8(comp.blocks[by * comp.stride + bx]!, qtable, blockOut);
				const dstYBase = by * 8;
				const dstXBase = bx * 8;
				for (let py = 0; py < 8; py += 1) {
					const srcRow = py * 8;
					const dstRow = (dstYBase + py) * planeW + dstXBase;
					for (let px = 0; px < 8; px += 1) {
						plane[dstRow + px] = blockOut[srcRow + px]!;
					}
				}
			}
		}
		return plane;
	});

	const rgba = new Uint8Array(width * height * 4);
	const p0 = planes[0]!;
	const c0 = components[0]!;
	const s0 = c0.stride * 8;

	if (components.length === 1) {
		for (let y = 0; y < height; y += 1) {
			const sy = Math.floor((y * c0.v) / maxV);
			for (let x = 0; x < width; x += 1) {
				const sx = Math.floor((x * c0.h) / maxH);
				const g = p0[sy * s0 + sx]!;
				const off = (y * width + x) * 4;
				rgba[off] = g;
				rgba[off + 1] = g;
				rgba[off + 2] = g;
				rgba[off + 3] = 255;
			}
		}
		return applyExifOrientation({ width, height, rgba }, orientation);
	}

	const c1 = components[1]!;
	const c2 = components[2]!;
	const p1 = planes[1]!;
	const p2 = planes[2]!;
	const s1 = c1.stride * 8;
	const s2 = c2.stride * 8;

	if (components.length === 3) {
		const isDirectRgb = adobeTransform === 0;
		for (let y = 0; y < height; y += 1) {
			const sy0 = Math.floor((y * c0.v) / maxV);
			const sy1 = Math.floor((y * c1.v) / maxV);
			const sy2 = Math.floor((y * c2.v) / maxV);
			for (let x = 0; x < width; x += 1) {
				const v0 = p0[sy0 * s0 + Math.floor((x * c0.h) / maxH)]!;
				const v1 = p1[sy1 * s1 + Math.floor((x * c1.h) / maxH)]!;
				const v2 = p2[sy2 * s2 + Math.floor((x * c2.h) / maxH)]!;
				const off = (y * width + x) * 4;
				if (isDirectRgb) {
					rgba[off] = v0;
					rgba[off + 1] = v1;
					rgba[off + 2] = v2;
				} else {
					const cb = v1 - 128;
					const cr = v2 - 128;
					rgba[off] = clampByte(v0 + 1.402 * cr);
					rgba[off + 1] = clampByte(v0 - 0.344136 * cb - 0.714136 * cr);
					rgba[off + 2] = clampByte(v0 + 1.772 * cb);
				}
				rgba[off + 3] = 255;
			}
		}
		return applyExifOrientation({ width, height, rgba }, orientation);
	}

	// 4 components: CMYK or Adobe YCCK
	const c3 = components[3]!;
	const p3 = planes[3]!;
	const s3 = c3.stride * 8;
	const isYcck = adobeTransform === 2;
	for (let y = 0; y < height; y += 1) {
		const sy0 = Math.floor((y * c0.v) / maxV);
		const sy1 = Math.floor((y * c1.v) / maxV);
		const sy2 = Math.floor((y * c2.v) / maxV);
		const sy3 = Math.floor((y * c3.v) / maxV);
		for (let x = 0; x < width; x += 1) {
			const v0 = p0[sy0 * s0 + Math.floor((x * c0.h) / maxH)]!;
			const v1 = p1[sy1 * s1 + Math.floor((x * c1.h) / maxH)]!;
			const v2 = p2[sy2 * s2 + Math.floor((x * c2.h) / maxH)]!;
			const kInv = p3[sy3 * s3 + Math.floor((x * c3.h) / maxH)]!;
			const off = (y * width + x) * 4;
			if (isYcck) {
				const cb = v1 - 128;
				const cr = v2 - 128;
				const r0 = clampByte(v0 + 1.402 * cr);
				const g0 = clampByte(v0 - 0.344136 * cb - 0.714136 * cr);
				const b0 = clampByte(v0 + 1.772 * cb);
				rgba[off] = clampByte((r0 * kInv) / 255);
				rgba[off + 1] = clampByte((g0 * kInv) / 255);
				rgba[off + 2] = clampByte((b0 * kInv) / 255);
			} else {
				rgba[off] = clampByte((v0 * kInv) / 255);
				rgba[off + 1] = clampByte((v1 * kInv) / 255);
				rgba[off + 2] = clampByte((v2 * kInv) / 255);
			}
			rgba[off + 3] = 255;
		}
	}
	return applyExifOrientation({ width, height, rgba }, orientation);
}

interface DecodeScanOpts {
	progressive: boolean;
	mcusPerLine: number;
	mcusPerColumn: number;
	ss: number;
	se: number;
	ah: number;
	al: number;
	restartInterval: number;
	huffDc: Array<HuffmanTable | undefined>;
	huffAc: Array<HuffmanTable | undefined>;
}

function decodeScan(
	reader: JpegBitReader,
	scanSpecs: readonly { comp: JpegComponent; dcId: number; acId: number }[],
	opts: DecodeScanOpts,
): void {
	for (const spec of scanSpecs) spec.comp.dcPred = 0;

	let eobrun = 0;
	let resetCounter = opts.restartInterval;
	let nextRst = 0;

	const decodeOneBlock = (spec: { comp: JpegComponent; dcId: number; acId: number }, zz: Int32Array): void => {
		if (!opts.progressive) {
			const dcTable = opts.huffDc[spec.dcId];
			const acTable = opts.huffAc[spec.acId];
			if (dcTable === undefined || acTable === undefined) {
				throw new Error("Missing JPEG Huffman table");
			}
			const t = reader.decodeHuffman(dcTable);
			const diff = t === 0 ? 0 : reader.receiveExtend(t);
			spec.comp.dcPred += diff;
			zz[0] = spec.comp.dcPred;
			let k = 1;
			while (k < 64) {
				const rs = reader.decodeHuffman(acTable);
				const r = rs >>> 4;
				const s = rs & 0x0f;
				if (s === 0) {
					if (r === 15) k += 16;
					else break;
				} else {
					k += r;
					if (k >= 64) break;
					zz[k] = reader.receiveExtend(s);
					k += 1;
				}
			}
			return;
		}

		// Progressive DC scan
		if (opts.ss === 0) {
			if (opts.ah === 0) {
				const dcTable = opts.huffDc[spec.dcId];
				if (dcTable === undefined) throw new Error("Missing progressive DC Huffman table");
				const t = reader.decodeHuffman(dcTable);
				const diff = t === 0 ? 0 : reader.receiveExtend(t);
				spec.comp.dcPred += diff;
				zz[0] = spec.comp.dcPred << opts.al;
			} else {
				zz[0] = zz[0]! | (reader.readBit() << opts.al);
			}
			return;
		}

		// Progressive AC scan
		const acTable = opts.huffAc[spec.acId];
		if (acTable === undefined) throw new Error("Missing progressive AC Huffman table");

		if (opts.ah === 0) {
			// AC first scan
			if (eobrun > 0) {
				eobrun -= 1;
				return;
			}
			let k = opts.ss;
			while (k <= opts.se) {
				const rs = reader.decodeHuffman(acTable);
				const r = rs >>> 4;
				const s = rs & 0x0f;
				if (s === 0) {
					if (r === 15) {
						k += 16;
					} else {
						eobrun = (1 << r) + reader.readBits(r) - 1;
						break;
					}
				} else {
					k += r;
					if (k > opts.se) break;
					zz[k] = reader.receiveExtend(s) << opts.al;
					k += 1;
				}
			}
			return;
		}

		// Progressive AC refinement scan (Ah > 0)
		const p1 = 1 << opts.al;
		const m1 = -p1;
		let k = opts.ss;

		const refineCoef = (idx: number): void => {
			if (zz[idx]! !== 0 && reader.readBit() === 1) {
				if ((zz[idx]! & p1) === 0) {
					zz[idx] = zz[idx]! > 0 ? zz[idx]! + p1 : zz[idx]! + m1;
				}
			}
		};

		if (eobrun === 0) {
			while (k <= opts.se) {
				const rs = reader.decodeHuffman(acTable);
				let r = rs >>> 4;
				const s = rs & 0x0f;
				let newSign = 0;

				if (s === 0) {
					if (r !== 15) {
						eobrun = (1 << r) + reader.readBits(r);
						break;
					}
				} else if (s === 1) {
					newSign = reader.readBit() === 1 ? p1 : m1;
				} else {
					throw new Error("Invalid AC refinement symbol");
				}

				while (k <= opts.se) {
					const val = zz[k]!;
					if (val !== 0) {
						refineCoef(k);
					} else {
						if (r === 0) {
							if (s === 1) zz[k] = newSign;
							break;
						}
						r -= 1;
					}
					k += 1;
				}
				k += 1;
			}
		}

		if (eobrun > 0) {
			while (k <= opts.se) {
				refineCoef(k);
				k += 1;
			}
			eobrun -= 1;
		}
	};

	const maybeRestart = (): void => {
		if (opts.restartInterval <= 0) return;
		resetCounter -= 1;
		if (resetCounter === 0) {
			reader.alignToByteAndConsumeRestart(nextRst);
			nextRst = (nextRst + 1) & 7;
			for (const spec of scanSpecs) spec.comp.dcPred = 0;
			eobrun = 0;
			resetCounter = opts.restartInterval;
		}
	};

	if (scanSpecs.length === 1) {
		const spec = scanSpecs[0]!;
		const comp = spec.comp;
		const total = comp.blocksPerColumn * comp.blocksPerLine;
		let done = 0;
		for (let by = 0; by < comp.blocksPerColumn; by += 1) {
			for (let bx = 0; bx < comp.blocksPerLine; bx += 1) {
				decodeOneBlock(spec, comp.blocks[by * comp.stride + bx]!);
				done += 1;
				if (done < total) maybeRestart();
			}
		}
		return;
	}

	// Interleaved scan: iterate MCU grid (mcusPerColumn x mcusPerLine)
	const totalMcus = opts.mcusPerColumn * opts.mcusPerLine;
	let doneMcus = 0;
	for (let mcuY = 0; mcuY < opts.mcusPerColumn; mcuY += 1) {
		for (let mcuX = 0; mcuX < opts.mcusPerLine; mcuX += 1) {
			for (const spec of scanSpecs) {
				const comp = spec.comp;
				for (let v = 0; v < comp.v; v += 1) {
					const by = mcuY * comp.v + v;
					for (let h = 0; h < comp.h; h += 1) {
						const bx = mcuX * comp.h + h;
						decodeOneBlock(spec, comp.blocks[by * comp.stride + bx]!);
					}
				}
			}
			doneMcus += 1;
			if (doneMcus < totalMcus) maybeRestart();
		}
	}
}

/* -------------------------------------------------------------------------- */
/*  Public Decode & Resampler Helpers                                         */
/* -------------------------------------------------------------------------- */

export function decodeImageBytes(bytes: Uint8Array): DecodedImage {
	if (bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b)) {
		return decodePng(bytes);
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return decodeJpeg(bytes);
	}
	throw new Error("Unsupported image format (expected PNG or JPEG)");
}

/** Safely read and decode an image file on disk; returns `undefined` on any I/O, size, or parse error. */
export function decodeImageFile(imagePath: string, maxBytes = DEFAULT_MAX_FILE_BYTES): DecodedImage | undefined {
	try {
		const st = statSync(imagePath);
		if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return undefined;
		const bytes = readFileSync(imagePath);
		return decodeImageBytes(bytes);
	} catch {
		return undefined;
	}
}

export function parseHexRgb(hex: string): [number, number, number] {
	const cleaned = hex.trim().replace(/^#/u, "");
	if (!/^[0-9a-f]{6}$/iu.test(cleaned)) return [26, 26, 26];
	return [
		Number.parseInt(cleaned.slice(0, 2), 16),
		Number.parseInt(cleaned.slice(2, 4), 16),
		Number.parseInt(cleaned.slice(4, 6), 16),
	];
}

function sampleBilinear(image: DecodedImage, u: number, v: number): [number, number, number, number] {
	const x = Math.min(image.width - 1, Math.max(0, u));
	const y = Math.min(image.height - 1, Math.max(0, v));
	const x0 = Math.floor(x);
	const y0 = Math.floor(y);
	const x1 = Math.min(image.width - 1, x0 + 1);
	const y1 = Math.min(image.height - 1, y0 + 1);
	const fx = x - x0;
	const fy = y - y0;

	const w00 = (1 - fx) * (1 - fy);
	const w10 = fx * (1 - fy);
	const w01 = (1 - fx) * fy;
	const w11 = fx * fy;

	const rgba = image.rgba;
	const i00 = (y0 * image.width + x0) * 4;
	const i10 = (y0 * image.width + x1) * 4;
	const i01 = (y1 * image.width + x0) * 4;
	const i11 = (y1 * image.width + x1) * 4;

	return [
		rgba[i00]! * w00 + rgba[i10]! * w10 + rgba[i01]! * w01 + rgba[i11]! * w11,
		rgba[i00 + 1]! * w00 + rgba[i10 + 1]! * w10 + rgba[i01 + 1]! * w01 + rgba[i11 + 1]! * w11,
		rgba[i00 + 2]! * w00 + rgba[i10 + 2]! * w10 + rgba[i01 + 2]! * w01 + rgba[i11 + 2]! * w11,
		rgba[i00 + 3]! * w00 + rgba[i10 + 3]! * w10 + rgba[i01 + 3]! * w01 + rgba[i11 + 3]! * w11,
	];
}

function sampleBox(
	image: DecodedImage,
	srcX0: number,
	srcY0: number,
	srcW: number,
	srcH: number,
): [number, number, number, number] {
	const stepsX = Math.min(4, Math.max(1, Math.ceil(srcW)));
	const stepsY = Math.min(4, Math.max(1, Math.ceil(srcH)));
	if (stepsX === 1 && stepsY === 1) {
		return sampleBilinear(image, srcX0 + srcW * 0.5 - 0.5, srcY0 + srcH * 0.5 - 0.5);
	}
	let sr = 0;
	let sg = 0;
	let sb = 0;
	let sa = 0;
	const count = stepsX * stepsY;
	for (let sy = 0; sy < stepsY; sy += 1) {
		const v = srcY0 + ((sy + 0.5) / stepsY) * srcH - 0.5;
		for (let sx = 0; sx < stepsX; sx += 1) {
			const u = srcX0 + ((sx + 0.5) / stepsX) * srcW - 0.5;
			const [r, g, b, a] = sampleBilinear(image, u, v);
			sr += r;
			sg += g;
			sb += b;
			sa += a;
		}
	}
	return [sr / count, sg / count, sb / count, sa / count];
}

/**
 * Resample `image` into a `(cols, rows * 2)` half-block pixel grid pre-composited onto `baseBg` at `opacity`.
 */
export function sampleWallpaperGrid(
	image: DecodedImage,
	opts: {
		cols: number;
		rows: number;
		fit: WallpaperFit;
		opacity: number;
		baseBg: [number, number, number];
	},
): WallpaperGrid {
	const cols = Math.max(1, Math.floor(opts.cols));
	const rows = Math.max(1, Math.floor(opts.rows));
	const subRows = rows * 2;
	const opacity = Math.min(1, Math.max(0.05, Number.isFinite(opts.opacity) ? opts.opacity : 0.42));
	const [baseR, baseG, baseB] = opts.baseBg;

	const subPixels = new Uint8Array(cols * subRows * 3);
	const cellBg = new Uint8Array(cols * rows * 3);

	const imgW = image.width;
	const imgH = image.height;
	const aspectScale = imgW / imgH;

	let drawW: number;
	let drawH: number;
	if (opts.fit === "contain") {
		const scale = Math.min(cols / imgW, subRows / imgH);
		drawW = imgW * scale;
		drawH = imgH * scale;
	} else if (opts.fit === "center") {
		if (imgW <= cols && imgH <= subRows) {
			drawW = imgW;
			drawH = imgH;
		} else {
			const scale = Math.min(cols / imgW, subRows / imgH) * 0.8;
			drawW = imgW * scale;
			drawH = imgH * scale;
		}
	} else if (opts.fit === "tile") {
		drawW = Math.min(imgW, Math.max(16, Math.round(cols / 2)));
		drawH = Math.max(8, Math.round(drawW / aspectScale));
	} else {
		// cover (default)
		const scale = Math.max(cols / imgW, subRows / imgH);
		drawW = imgW * scale;
		drawH = imgH * scale;
	}

	const offX = (cols - drawW) * 0.5;
	const offY = (subRows - drawH) * 0.5;
	const invScaleX = imgW / drawW;
	const invScaleY = imgH / drawH;

	for (let sy = 0; sy < subRows; sy += 1) {
		for (let sx = 0; sx < cols; sx += 1) {
			let r = baseR;
			let g = baseG;
			let b = baseB;

			let ux: number | undefined;
			let uy: number | undefined;

			if (opts.fit === "tile") {
				const lx = ((sx % drawW) + drawW) % drawW;
				const ly = ((sy % drawH) + drawH) % drawH;
				ux = lx * invScaleX;
				uy = ly * invScaleY;
			} else {
				const lx = sx - offX;
				const ly = sy - offY;
				if (lx >= 0 && lx < drawW && ly >= 0 && ly < drawH) {
					ux = lx * invScaleX;
					uy = ly * invScaleY;
				}
			}

			if (ux !== undefined && uy !== undefined) {
				const [sr, sg, sb, sa] = sampleBox(image, ux, uy, invScaleX, invScaleY);
				const alpha = (sa / 255) * opacity;
				const invAlpha = 1 - alpha;
				r = clampByte(sr * alpha + baseR * invAlpha);
				g = clampByte(sg * alpha + baseG * invAlpha);
				b = clampByte(sb * alpha + baseB * invAlpha);
			}

			const outOff = (sy * cols + sx) * 3;
			subPixels[outOff] = r;
			subPixels[outOff + 1] = g;
			subPixels[outOff + 2] = b;
		}
	}

	for (let y = 0; y < rows; y += 1) {
		const topRowOff = y * 2 * cols * 3;
		const botRowOff = (y * 2 + 1) * cols * 3;
		const cellRowOff = y * cols * 3;
		for (let x = 0; x < cols; x += 1) {
			const px = x * 3;
			cellBg[cellRowOff + px] = Math.round((subPixels[topRowOff + px]! + subPixels[botRowOff + px]!) * 0.5);
			cellBg[cellRowOff + px + 1] = Math.round((subPixels[topRowOff + px + 1]! + subPixels[botRowOff + px + 1]!) * 0.5);
			cellBg[cellRowOff + px + 2] = Math.round((subPixels[topRowOff + px + 2]! + subPixels[botRowOff + px + 2]!) * 0.5);
		}
	}

	return { cols, rows, subPixels, cellBg };
}
