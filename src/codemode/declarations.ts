import { assignCodemodeIdentifiers } from "./source.ts";
import type { CodemodeJsonSchema, CodemodeToolSpec } from "./types.ts";

/**
 * Generates compact, readable TypeScript declarations from JSON Schema / TypeBox definitions
 * so models know the exact shape of `tools.*` and built-in codemode helpers.
 */

const DEFAULT_MAX_TYPE_CHARS = 3_000;

interface RenderContext {
	root: CodemodeJsonSchema;
	seenRefs: Set<string>;
	includeComments: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function quoteKey(key: string): string {
	return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key) ? key : JSON.stringify(key);
}

function formatDocComment(text: string | undefined, indent: string): string {
	if (!text || text.trim() === "") return "";
	const clean = text.trim().replace(/\*\//gu, "*\\/");
	const lines = clean.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
	if (lines.length === 1) return `${indent}/** ${lines[0]} */\n`;
	return `${indent}/**\n${lines.map((line) => `${indent} * ${line}`).join("\n")}\n${indent} */\n`;
}

function resolveLocalRef(root: CodemodeJsonSchema, ref: string): CodemodeJsonSchema | undefined {
	if (!ref.startsWith("#/")) return undefined;
	const parts = ref
		.slice(2)
		.split("/")
		.map((part) => part.replace(/~1/gu, "/").replace(/~0/gu, "~"));
	let current: unknown = root;
	for (const part of parts) {
		if (!isObject(current) || !Object.prototype.hasOwnProperty.call(current, part)) return undefined;
		current = current[part];
	}
	return isObject(current) ? current : undefined;
}

function constraintTags(schema: CodemodeJsonSchema): string[] {
	const tags: string[] = [];
	if (schema.type === "integer") tags.push("@integer");
	if (typeof schema.minimum === "number") tags.push(`@minimum ${schema.minimum}`);
	if (typeof schema.maximum === "number") tags.push(`@maximum ${schema.maximum}`);
	if (typeof schema.minLength === "number") tags.push(`@minLength ${schema.minLength}`);
	if (typeof schema.maxLength === "number") tags.push(`@maxLength ${schema.maxLength}`);
	if (typeof schema.pattern === "string") tags.push(`@pattern ${schema.pattern.replace(/[\r\n]+/gu, " ")}`);
	if (schema.default !== undefined) {
		try {
			tags.push(`@default ${JSON.stringify(schema.default)}`);
		} catch {
			// Ignore non-serializable defaults
		}
	}
	return tags;
}

function renderSchemaType(schema: unknown, indent: string, ctx: RenderContext, depth = 0): string {
	if (depth > 8 || !isObject(schema)) return "unknown";

	if (typeof schema.$ref === "string") {
		if (ctx.seenRefs.has(schema.$ref)) return "unknown";
		const resolved = resolveLocalRef(ctx.root, schema.$ref);
		if (!resolved) return "unknown";
		ctx.seenRefs.add(schema.$ref);
		try {
			return renderSchemaType(resolved, indent, ctx, depth + 1);
		} finally {
			ctx.seenRefs.delete(schema.$ref);
		}
	}

	if (schema.const !== undefined) {
		return JSON.stringify(schema.const);
	}

	if (Array.isArray(schema.enum) && schema.enum.length > 0) {
		return schema.enum.map((item) => JSON.stringify(item)).join(" | ");
	}

	for (const combinator of ["anyOf", "oneOf"] as const) {
		const list = schema[combinator];
		if (Array.isArray(list) && list.length > 0) {
			const parts = list.map((sub) => renderSchemaType(sub, indent, ctx, depth + 1));
			return [...new Set(parts)].join(" | ");
		}
	}

	if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
		const parts = schema.allOf.map((sub) => renderSchemaType(sub, indent, ctx, depth + 1));
		return parts.join(" & ");
	}

	const rawType = schema.type;
	if (Array.isArray(rawType)) {
		return rawType
			.map((single) => renderSchemaType({ ...schema, type: single }, indent, ctx, depth + 1))
			.join(" | ");
	}

	if (rawType === "string") return "string";
	if (rawType === "number" || rawType === "integer") return "number";
	if (rawType === "boolean") return "boolean";
	if (rawType === "null") return "null";

	if (rawType === "array" || schema.items !== undefined) {
		const itemType = renderSchemaType(schema.items, indent, ctx, depth + 1);
		const wrapped = itemType.includes(" | ") || itemType.includes(" & ") ? `(${itemType})` : itemType;
		return `${wrapped}[]`;
	}

	if (rawType === "object" || isObject(schema.properties)) {
		const props = isObject(schema.properties) ? schema.properties : undefined;
		const required = new Set(Array.isArray(schema.required) ? schema.required.filter((x): x is string => typeof x === "string") : []);
		if (!props || Object.keys(props).length === 0) {
			if (isObject(schema.additionalProperties)) {
				const valType = renderSchemaType(schema.additionalProperties, indent, ctx, depth + 1);
				return `Record<string, ${valType}>`;
			}
			return "Record<string, unknown>";
		}

		const nextIndent = `${indent}  `;
		const lines: string[] = ["{"];
		for (const [key, propSchema] of Object.entries(props)) {
			const opt = required.has(key) ? "" : "?";
			const propType = renderSchemaType(propSchema, nextIndent, ctx, depth + 1);
			let comment = "";
			if (ctx.includeComments && isObject(propSchema)) {
				const parts: string[] = [];
				if (typeof propSchema.description === "string" && propSchema.description.trim() !== "") {
					parts.push(propSchema.description.trim().replace(/\s+/gu, " "));
				}
				const tags = constraintTags(propSchema);
				if (tags.length > 0) parts.push(tags.join(" "));
				if (parts.length > 0) comment = ` // ${parts.join(" ")}`;
			}
			lines.push(`${nextIndent}${quoteKey(key)}${opt}: ${propType};${comment}`);
		}
		lines.push(`${indent}}`);
		return lines.join("\n");
	}

	return "unknown";
}

function renderTypeBounded(schema: CodemodeJsonSchema | undefined, indent: string, fallback: string, maxChars: number): string {
	if (!schema) return fallback;
	const full = renderSchemaType(schema, indent, { root: schema, seenRefs: new Set(), includeComments: true });
	if (full.length <= maxChars) return full;
	const compact = renderSchemaType(schema, indent, { root: schema, seenRefs: new Set(), includeComments: false });
	if (compact.length <= maxChars) return compact;
	return fallback;
}

/** Render a single tool's TypeScript signature inside `declare const tools: { ... }`. */
export function renderToolDeclaration(
	tool: CodemodeToolSpec & { jsName: string },
	maxTypeChars = DEFAULT_MAX_TYPE_CHARS,
): string {
	const hasProps =
		isObject(tool.inputSchema) &&
		isObject(tool.inputSchema.properties) &&
		Object.keys(tool.inputSchema.properties).length > 0;
	const required =
		isObject(tool.inputSchema) && Array.isArray(tool.inputSchema.required) ? tool.inputSchema.required : [];
	const argsOptional = !hasProps || required.length === 0 ? "?" : "";
	const argsType = renderTypeBounded(tool.inputSchema, "  ", "Record<string, unknown>", maxTypeChars);
	const returnType = renderTypeBounded(tool.outputSchema, "  ", "string", maxTypeChars);
	const doc = formatDocComment(tool.description, "  ");
	const aliasNote = tool.jsName !== tool.name ? ` // alias for ${JSON.stringify(tool.name)}` : "";
	return `${doc}  ${tool.jsName}(args${argsOptional}: ${argsType}): Promise<${returnType}>;${aliasNote}`;
}

export interface RenderDeclarationsOptions {
	tools: readonly CodemodeToolSpec[];
	maxTypeCharsPerTool?: number;
	includeBuiltins?: boolean;
	includeSystemOne?: boolean;
}

const SYSTEM_ONE_DECLARATION = [
	"/** System One decision model: batch multiple questions on the same state via s1.evaluate() (zero cross-call cache reuse) and branch on confidence/probability thresholds. */",
	"declare const s1: {",
	"  evaluate(",
	"    state: string | Record<string, unknown> | unknown[],",
	"    questions: Record<",
	"      string,",
	"      | { type: \"noul\"; instructions: string }",
	"      | { type: \"choice\"; instructions: string; criteria: Record<string, string> }",
	"      | { type: \"score\"; instructions: string; criteria: string[] }",
	"    >,",
	"  ): Promise<{",
	"    model: string;",
	"    answers: Record<string, unknown>;",
	"    usage: { inputTokens: number; outputTokens: number; cost: number; listCost?: number; allowance?: number; billingSource?: string };",
	"  }>;",
	"  noul(state: string | Record<string, unknown> | unknown[], instructions: string): Promise<{ prob: number }>;",
	"  choice(",
	"    state: string | Record<string, unknown> | unknown[],",
	"    instructions: string,",
	"    criteria: Record<string, string>,",
	"  ): Promise<{ choice: string; confidence: number; probabilities: Record<string, number> }>;",
	"  score(",
	"    state: string | Record<string, unknown> | unknown[],",
	"    instructions: string,",
	"    criteria: string[],",
	"  ): Promise<{ score: number; confidence: number; probabilities: Record<string, number>; legend: Record<string, string> }>;",
	"  triage<T = unknown>(",
	"    items: readonly T[],",
	"    instructions: string,",
	"    opts?: { high?: number; low?: number; concurrency?: number; toState?: (item: T) => string | Record<string, unknown> | unknown[] },",
	"  ): Promise<{",
	"    keep: Array<{ item: T; prob: number }>;",
	"    uncertain: Array<{ item: T; prob: number }>;",
	"    drop: Array<{ item: T; prob: number }>;",
	"  }>;",
	"};",
].join("\n");

/**
 * Render complete TypeScript declarations for all exposed tools and built-in codemode helpers.
 */
export function renderDeclarations(options: RenderDeclarationsOptions): string {
	const maxTypeChars = options.maxTypeCharsPerTool ?? DEFAULT_MAX_TYPE_CHARS;
	const assigned = assignCodemodeIdentifiers(options.tools);
	const toolEntries = assigned.map((tool) => renderToolDeclaration(tool, maxTypeChars));

	const blocks: string[] = [];
	blocks.push(
		toolEntries.length === 0
			? "declare const tools: Record<string, never>;"
			: `declare const tools: {\n${toolEntries.join("\n")}\n};`,
	);

	if (options.includeBuiltins !== false) {
		blocks.push(
			[
				"declare const ALL_TOOLS: ReadonlyArray<{ readonly name: string; readonly rawName: string; readonly description: string }>;",
				"declare function searchTools(query: string): Array<{ name: string; rawName: string; description: string }>;",
				"declare function describeTool(name: string): { name: string; rawName: string; description: string; inputSchema?: unknown; outputSchema?: unknown } | undefined;",
				"declare function describeNamespace(prefix: string): Array<{ name: string; rawName: string; description: string }>;",
				"declare function text(value: unknown): void;",
				"declare function image(input: string | { image_url: string } | { type: \"image\"; data: string; mimeType: string }): void;",
				"declare function store(key: string, value: unknown): void;",
				"declare function load<T = unknown>(key: string): T | undefined;",
				"declare function exit(): never;",
				"declare const console: { log(...a: unknown[]): void; info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void; debug(...a: unknown[]): void };",
			].join("\n"),
		);
	}

	if (options.includeSystemOne === true) {
		blocks.push(SYSTEM_ONE_DECLARATION);
	}

	return blocks.join("\n\n");
}
