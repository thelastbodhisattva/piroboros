// Consolidated Mnemosia foundations setup + safe 90-day / 500-file trace rotation (MIT; see NOTICE).
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createMemoryApi } from "../akashic/api.ts";
import { redactSensitive, tokenizeSearch, validateMemorySafety, type AkashicStore } from "../akashic/store.ts";
import type { SearchTokenizer } from "./task.ts";

export interface AkashicMemoryReader {
	getMemories(query?: { query?: string; ids?: string[]; scope?: "global" | "project" | "all"; project?: string; includeAllStates?: boolean; limit?: number }): {
		schemaVersion: string;
		memories: Array<{
			id: string;
			kind: string;
			content: string;
			scope: "global" | "project";
			project: string | null;
			tags: string[];
			importance: number;
			state: string;
			version: number;
			provenance: unknown[];
			expiresAt: number | null;
			supersedes: string | null;
			createdAt: number;
			updatedAt: number;
			contentHash?: string;
			rank?: number;
		}>;
	};
}

export interface MnemosiaPaths {
	traceRoot: string;
	feedbackPath: string;
}

export const mnemosiaPaths = (home: string): MnemosiaPaths => ({
	traceRoot: join(home, "mnemosia", "traces"),
	feedbackPath: join(home, "mnemosia", "feedback.jsonl"),
});

export interface Foundations extends MnemosiaPaths {
	api: AkashicMemoryReader;
	scan: (value: unknown) => string;
	tokenize: SearchTokenizer;
	redact: (value: string) => string;
}

const TRACE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const TRACE_KEEP_NEWEST = 500;

function rotateTraces(root: string, warn: (message: string) => void): void {
	try {
		const entries = readdirSync(root, { withFileTypes: true });
		const files: Array<{ path: string; mtimeMs: number }> = [];
		for (const e of entries) {
			if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
			const p = join(root, e.name);
			files.push({ path: p, mtimeMs: lstatSync(p).mtimeMs });
		}
		if (files.length <= TRACE_KEEP_NEWEST) return;
		files.sort((a, b) => b.mtimeMs - a.mtimeMs);
		const cutoff = Date.now() - TRACE_MAX_AGE_MS;
		for (let i = TRACE_KEEP_NEWEST; i < files.length; i += 1) {
			if (files[i]!.mtimeMs < cutoff) {
				try { rmSync(files[i]!.path, { force: true }); } catch { /* ignore individual unlink error */ }
			}
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			warn(`trace rotation skipped: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}

export function openFoundations(store: AkashicStore, paths: MnemosiaPaths, warn: (message: string) => void = () => {}): Foundations {
	rotateTraces(paths.traceRoot, warn);
	return {
		...paths,
		api: createMemoryApi(store),
		scan: validateMemorySafety,
		tokenize: tokenizeSearch,
		redact: redactSensitive,
	};
}
