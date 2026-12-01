import { AgentDoc, ctx, GenerationTask, hook } from "../durable.ts";
import { estimateTokens, type Message, type ToolResultMessage } from "../models.ts";

// The budget hook (D8, H1), selected last in every conversation. It works on the request only: stored entries,
// the index, the view and zoom never see a stub. The room is what is left of the context after the system prompt,
// the tools and the first user message (which holds the view); the view is never shrunk for this.
//
//  - Stage 1 (trim): once total prompt tokens reach min(fixed + 60% of room, MAX_TRIM_TOKENS = 120K),
//    every bulky tool output older than the last two tool rounds of the current turn is replaced by a short stub.
//  - Stage 2 (elide): once total prompt tokens exceed min(fixed + 85% of room, MAX_ELIDE_TOKENS = 150K),
//    the oldest tool outputs are elided down to the Stage 1 ceiling, keeping the newest round intact.
//
// Capping by MAX_TRIM_TOKENS / MAX_ELIDE_TOKENS prevents huge 1,000,000-context models (e.g. glm-5.3-flash) from
// carrying 200K-500K tokens of stale bash/read dumps before compacting. Both stages are pure functions of the raw
// messages, which only grow within a turn, so a stubbed result stays stubbed across subsequent requests of the turn.

export const BULKY_CHARS = 1_000;
export const KEEP_ROUNDS = 2;
export const STAGE_TRIM = 0.6;
export const STAGE_ELIDE = 0.85;
/** Absolute total-prompt token ceiling for Stage 1 bulky trimming (caps 1M-window models). */
export const MAX_TRIM_TOKENS = 120_000;
/** Absolute total-prompt token ceiling for Stage 2 oldest-first elision (caps 1M-window models). */
export const MAX_ELIDE_TOKENS = 150_000;
/** Tokens kept free for the answer's framing, as in the context rule. */
export const RESERVE_TOKENS = 2_000;
/** Conservative character weight per image block (matching pi-ai's ESTIMATED_IMAGE_CHARS). */
export const IMAGE_WEIGHT_CHARS = 4_800;

export interface BudgetOptions {
	maxTrimTokens?: number;
	maxElideTokens?: number;
}

export const trimStub = (chars: number, images = 0): string =>
	images > 0
		? `[output trimmed: ${chars} chars, ${images} image${images === 1 ? "" : "s"}; re-run the tool if needed]`
		: `[output trimmed: ${chars} chars; re-run the tool if needed]`;
export const elideStub = (chars: number, images = 0): string =>
	images > 0
		? `[output elided to fit context: ${chars} chars, ${images} image${images === 1 ? "" : "s"}; re-run the tool or zoom the latest echo lines]`
		: `[output elided to fit context: ${chars} chars; re-run the tool or zoom the latest echo lines]`;

const imageCount = (message: ToolResultMessage): number => message.content.reduce((sum, block) => sum + (block.type === "image" ? 1 : 0), 0);
const textChars = (message: ToolResultMessage): number => message.content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : 0), 0);
const contentWeightChars = (message: ToolResultMessage): number =>
	message.content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : IMAGE_WEIGHT_CHARS), 0);
const withText = (message: ToolResultMessage, text: string): ToolResultMessage => ({ ...message, content: [{ type: "text", text }] });
const isStub = (message: ToolResultMessage): boolean =>
	message.content.length === 1 &&
	message.content[0]!.type === "text" &&
	(
		/^\[output trimmed: \d+ chars(?:, \d+ images?)?; re-run the tool if needed\]$/u.test(message.content[0]!.text) ||
		/^\[output elided to fit context: \d+ chars(?:, \d+ images?)?; re-run the tool or zoom the latest echo lines\]$/u.test(message.content[0]!.text)
	);

/** `limit` is the request's token limit: contextWindow - maxTokens - 2,000. */
export function applyBudget(messages: readonly Message[], limit: number, extraFixedTokens = 0, options?: BudgetOptions): readonly Message[] {
	const first = messages.findIndex((message) => message.role === "user");
	if (first < 0) return messages;
	let fixed = Math.max(0, extraFixedTokens);
	for (let k = 0; k <= first; k += 1) fixed += estimateTokens(messages[k]!);
	const room = Math.max(0, limit - fixed);
	const maxTrim = Math.max(0, options?.maxTrimTokens ?? MAX_TRIM_TOKENS);
	const maxElide = Math.max(maxTrim, options?.maxElideTokens ?? MAX_ELIDE_TOKENS);
	const trimAt = Math.min(fixed + STAGE_TRIM * room, maxTrim);
	const elideAt = Math.min(fixed + STAGE_ELIDE * room, maxElide);
	let used = 0;
	// round number of each tool result: the index of the assistant message with tool calls that it answers
	const roundOf = new Map<number, number>();
	let rounds = 0;
	for (let k = first + 1; k < messages.length; k += 1) {
		const message = messages[k]!;
		used += estimateTokens(message);
		if (message.role === "assistant" && message.content.some((block) => block.type === "toolCall")) rounds += 1;
		else if (message.role === "toolResult" && rounds > 0) roundOf.set(k, rounds);
	}
	if (fixed + used < trimAt) return messages;

	const out = messages.slice();
	const replace = (k: number, text: string): void => {
		const before = out[k] as ToolResultMessage;
		const after = withText(before, text);
		used += estimateTokens(after) - estimateTokens(before);
		out[k] = after;
	};
	const results = [...roundOf.keys()];
	for (const k of results) {
		const message = out[k] as ToolResultMessage;
		if (roundOf.get(k)! > rounds - KEEP_ROUNDS || isStub(message)) continue;
		const weight = contentWeightChars(message);
		if (weight >= BULKY_CHARS) replace(k, trimStub(textChars(message), imageCount(message)));
	}
	if (fixed + used > elideAt) {
		for (const k of results) {
			if (fixed + used <= trimAt) break;
			const message = out[k] as ToolResultMessage;
			if (roundOf.get(k) === rounds) continue;
			const weight = contentWeightChars(message);
			const imgs = imageCount(message);
			const stub = elideStub(textChars(message), imgs);
			if (isStub(message) || (imgs === 0 && weight <= stub.length)) continue;
			replace(k, stub);
		}
	}
	return out;
}

export const budgetHook = hook(GenerationTask, {
	async beforeRequest(request, api) {
		const ref = (await api.snapshot(AgentDoc, api.conversationId, ctx))?.model;
		const model = ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
		if (model === undefined) return undefined;
		const sysChars = (request as { systemPrompt?: unknown }).systemPrompt;
		const sysLen = typeof sysChars === "string" ? sysChars.length : 0;
		const toolsRaw = (request as { tools?: unknown }).tools;
		const toolsLen = Array.isArray(toolsRaw) && toolsRaw.length > 0 ? JSON.stringify(toolsRaw).length : 0;
		const extraFixed = Math.ceil((sysLen + toolsLen) / 4);
		const messages = applyBudget(request.messages, model.contextWindow - model.maxTokens - RESERVE_TOKENS, extraFixed);
		return messages === request.messages ? undefined : { messages };
	},
});
