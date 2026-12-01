import {
	chmodSync,
	closeSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

export interface AtomicFsOps {
	mkdirSync: typeof mkdirSync;
	openSync: typeof openSync;
	writeFileSync: typeof writeFileSync;
	fsyncSync: typeof fsyncSync;
	closeSync: typeof closeSync;
	renameSync: typeof renameSync;
	lstatSync: typeof lstatSync;
	chmodSync: typeof chmodSync;
	unlinkSync: typeof unlinkSync;
}

const DEFAULT_OPS: AtomicFsOps = {
	mkdirSync,
	openSync,
	writeFileSync,
	fsyncSync,
	closeSync,
	renameSync,
	lstatSync,
	chmodSync,
	unlinkSync,
};

const RETRY_DELAYS_MS = [10, 20, 40, 80, 120, 160] as const;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));

/** Yield OS thread cleanly for `ms` milliseconds without burning CPU in a spin loop. */
export function sleepSyncMs(ms: number): void {
	if (ms <= 0) return;
	Atomics.wait(WAIT_CELL, 0, 0, ms);
}

function errorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

function fsyncParentDirBestEffort(dir: string, ops: AtomicFsOps): void {
	if (process.platform === "win32") return;
	let dirFd: number | undefined;
	try {
		dirFd = ops.openSync(dir, "r");
		ops.fsyncSync(dirFd);
	} catch {
		// Directory fsync is best-effort on filesystems that disallow opening directories with "r".
	} finally {
		if (dirFd !== undefined) {
			try {
				ops.closeSync(dirFd);
			} catch {
				/* ignore */
			}
		}
	}
}

/**
 * Atomically write `bytes` to `targetPath` via exclusive sibling temp file creation,
 * `fsync` of file contents, bounded transient-lock rename retries (`EPERM`/`EBUSY`/`EACCES`),
 * mode enforcement, and POSIX parent directory `fsync`.
 */
export function writeBytesAtomic(
	targetPath: string,
	bytes: Uint8Array,
	mode = 0o600,
	ops: Partial<AtomicFsOps> = {},
): void {
	const fsOps: AtomicFsOps = { ...DEFAULT_OPS, ...ops };
	const dir = dirname(targetPath);
	fsOps.mkdirSync(dir, { recursive: true });
	const tmp = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	let fd: number | undefined;
	try {
		fd = fsOps.openSync(tmp, "wx", mode);
		fsOps.writeFileSync(fd, bytes);
		fsOps.fsyncSync(fd);
		fsOps.closeSync(fd);
		fd = undefined;
		for (let attempt = 0; ; attempt += 1) {
			try {
				fsOps.renameSync(tmp, targetPath);
				break;
			} catch (error) {
				const code = errorCode(error);
				if (code === undefined || !RETRYABLE_RENAME_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) {
					throw error;
				}
				if (process.platform === "win32" && attempt === 0) {
					try {
						if (fsOps.lstatSync(targetPath).isFile()) fsOps.chmodSync(targetPath, 0o666);
					} catch {
						/* ignore */
					}
				}
				sleepSyncMs(RETRY_DELAYS_MS[attempt]!);
			}
		}
	} catch (error) {
		if (fd !== undefined) {
			try {
				fsOps.closeSync(fd);
			} catch {
				/* ignore */
			}
		}
		try {
			fsOps.unlinkSync(tmp);
		} catch {
			/* ignore */
		}
		throw error;
	}
	try {
		fsOps.chmodSync(targetPath, mode);
	} catch {
		/* Windows / restricted filesystems may ignore POSIX bits */
	}
	fsyncParentDirBestEffort(dir, fsOps);
}

/** Atomically write UTF-8 `text` to `targetPath` using {@link writeBytesAtomic}. */
export function writeTextAtomic(
	targetPath: string,
	text: string,
	mode = 0o600,
	ops: Partial<AtomicFsOps> = {},
): void {
	writeBytesAtomic(targetPath, Buffer.from(text, "utf8"), mode, ops);
}
