/**
 * Core types and limits for Piroboros's standalone Codemode sandbox and tool.
 */

export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 300_000;
export const DEFAULT_MEMORY_LIMIT_MB = 64;
export const MAX_MEMORY_LIMIT_MB = 256;
export const DEFAULT_MAX_TOOL_CALLS = 128;
export const DEFAULT_MAX_S1_CALLS = 16;
export const HARD_MAX_S1_CALLS = 64;
export const MAX_OUTPUT_CHARS = 256 * 1024;
export const MAX_OUTPUT_ITEMS = 10_000;
export const MAX_STORE_VALUE_CHARS = 256 * 1024;
export const MAX_STORE_TOTAL_CHARS = 1024 * 1024;
export const MAX_STORE_KEYS = 256;

export const ALLOWED_IMAGE_MIMES = new Set([
	"image/png",
	"image/jpeg",
	"image/jpg",
	"image/webp",
	"image/gif",
]);

export type CodemodeJsonSchema = Record<string, unknown>;

export interface CodemodeToolContext {
	signal: AbortSignal;
	callId: string;
}

export interface CodemodeToolSpec {
	name: string;
	jsName?: string;
	description?: string;
	inputSchema?: CodemodeJsonSchema;
	outputSchema?: CodemodeJsonSchema;
}

export interface CodemodeTool extends CodemodeToolSpec {
	execute: (args: Record<string, unknown>, context: CodemodeToolContext) => Promise<unknown> | unknown;
}

export interface CodemodeTextOutput {
	type: "text";
	text: string;
	console?: boolean;
}

export interface CodemodeImageOutput {
	type: "image";
	data: string;
	mimeType: string;
}

export type CodemodeOutputItem = CodemodeTextOutput | CodemodeImageOutput;

export interface CodemodeCallRecord {
	id: number;
	name: string;
	jsName: string;
	status: "ok" | "error" | "cancelled";
	durationMs: number;
	error?: string;
}

export interface CodemodeStoreWrites {
	set: Record<string, unknown>;
	delete: string[];
}

export type CodemodeErrorKind = "script" | "timeout" | "aborted" | "sandbox";

export interface CodemodeErrorInfo {
	kind: CodemodeErrorKind;
	message: string;
	stack?: string;
}

export interface CodemodeSystemOneUsage {
	calls: number;
	inputTokens: number;
	outputTokens: number;
	cost: number;
	listCost?: number;
	allowance?: number;
	billingSource?: string;
}

export interface CodemodeSystemOneBridge {
	maxCalls: number;
	evaluate: (args: { state: unknown; questions: unknown }, context: CodemodeToolContext) => Promise<unknown>;
}

export type CodemodeResult =
	| {
			ok: true;
			value: unknown;
			output: CodemodeOutputItem[];
			calls: CodemodeCallRecord[];
			storeWrites: CodemodeStoreWrites;
			durationMs: number;
			unsettledCalls?: number;
			s1Usage?: CodemodeSystemOneUsage;
	  }
	| {
			ok: false;
			error: CodemodeErrorInfo;
			output: CodemodeOutputItem[];
			calls: CodemodeCallRecord[];
			storeWrites: CodemodeStoreWrites;
			durationMs: number;
			unsettledCalls?: number;
			s1Usage?: CodemodeSystemOneUsage;
	  };

export interface CodemodeSandboxOptions {
	tools?: readonly CodemodeTool[];
	timeoutMs?: number;
	memoryLimitMb?: number;
	maxToolCalls?: number;
	maxOutputChars?: number;
	maxOutputItems?: number;
	systemOne?: CodemodeSystemOneBridge;
}

export interface CodemodeExecuteOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	store?: Readonly<Record<string, unknown>>;
	maxOutputChars?: number;
}
