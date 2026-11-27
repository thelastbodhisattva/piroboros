import { ctx, GenerationTask, hook } from "../durable.ts";
import type { Message, TextContent } from "../models.ts";
import { PlanDoc, planBlock, type PlanItem } from "./plan.ts";
import { TurnStateDoc, ViewDoc, type TurnState } from "./tree.ts";
import { renderLines, viewBlocks, type Line } from "./view.ts";

// The beforeRequest hook (D1, D21): request = [tools][static system][view][per-turn state + new message(s)]
// [current-turn entries]. The view is inserted into the first user message as separate text blocks, so the
// stored transcript never holds it. The hook reads committed documents only, so a rerun gives the same bytes.

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/** `2026-10-11 14:03:22 UTC+02:00`, in the local zone, with the offset that applied at that moment. */
export function formatDate(ms: number): string {
	const d = new Date(ms);
	const offset = -d.getTimezoneOffset();
	const sign = offset < 0 ? "-" : "+";
	const abs = Math.abs(offset);
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export const turnBlock = (turn: Pick<TurnState, "at" | "cwd">): string =>
	`<turn>${formatDate(turn.at)}; cwd: ${turn.cwd.replace(/<(?=\s*\/?\s*(?:turn|chat|plan|input)\b)/giu, "&lt;")}</turn>`;

/**
 * Insert the view and the per-turn block into the first user message. Undefined when there is no user message.
 * To keep the prompt prefix byte-immutable across multi-step tool turns when `plan` changes mid-turn,
 * `<plan>` is appended after the immutable turn prefix (at the tail of `messages` during multi-step turns,
 * or after `own` on the initial message) rather than mutating `messages[0]` before prior tool rounds.
 */
export function insertView(messages: readonly Message[], lines: readonly Line[], turn: TurnState | undefined, plan: readonly PlanItem[] = []): readonly Message[] | undefined {
	const at = messages.findIndex((message) => message.role === "user");
	if (at < 0) return undefined;
	const first = messages[at] as Extract<Message, { role: "user" }>;
	const rendered = renderLines(lines, turn?.windowStart ?? 0, turn?.compactor ?? "configured");
	const text = (value: string): TextContent => ({ type: "text", text: value });
	const own = typeof first.content === "string" ? [text(first.content)] : first.content;
	const multiStep = messages.length > at + 1;
	const content = [
		...viewBlocks(rendered).map(text),
		...(turn === undefined ? [] : [text(turnBlock(turn))]),
		...own,
		...(!multiStep && plan.length > 0 ? [text(planBlock(plan))] : []),
	];
	const out = messages.slice();
	out[at] = { ...first, content };
	if (multiStep && plan.length > 0) {
		const planText = text(planBlock(plan));
		const last = out[out.length - 1];
		if (last !== undefined && last.role === "user") {
			const lastContent = typeof last.content === "string" ? [text(last.content)] : last.content;
			out[out.length - 1] = { ...last, content: [...lastContent, planText] } as Message;
		} else {
			out.push({ role: "user", content: [planText], timestamp: turn?.at ?? first.timestamp ?? 0 } as Message);
		}
	}
	return out;
}

export const viewHook = hook(GenerationTask, {
	async beforeRequest(request, api) {
		const view = await api.snapshot(ViewDoc, ctx);
		const turn = await api.snapshot(TurnStateDoc, ctx);
		const plan = await api.snapshot(PlanDoc, api.conversationId, ctx);
		const messages = insertView(request.messages, (view?.lines ?? []) as Line[], turn as TurnState | undefined, (plan?.items ?? []) as PlanItem[]);
		return messages === undefined ? undefined : { messages };
	},
});
