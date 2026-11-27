import { createHash } from "node:crypto";
import { GenerationTask, hook, ROOT, ToolTask } from "../durable.ts";
import { StuckDetectorController } from "../state/stuck-fsm.ts";

// Stuck detection (H3), per conversation via explicit StuckDetectorController (specs/StuckDetector.tla).

export const STUCK_REMIND_AT = 5;
export const STUCK_STOP_AT = 8;
export const STUCK_NON_ERROR_STOP_AT = 16;
/** Conversations whose streak is remembered at once; far more than ever run together. */
export const STUCK_MAX_CONVERSATIONS = 64;
/** Diagnostic code on the result that ended the turn. */
export const STUCK_STOP_CODE = "stuck";
export const STUCK_REMINDER_CODE = "stuck-reminder";

/** Tool rounds one root run may make; the 256th ends it. Seats are capped by their own maxTurns. */
export const ROOT_MAX_ROUNDS = 256;
export const roundLimitText = (rounds: number): string => `stopped (round limit): the run made ${rounds} tool rounds without finishing.`;

export const stuckReminder = (count: number): string => `The same call has been made ${count} times in a row. Change your approach: read the result, try different arguments or another tool, or tell the user what blocks you.`;
export const stuckStopText = (name: string, count: number, reason = "failed each time"): string => `stopped (stuck): ${name} repeated ${count} times (${reason}).`;

/** True when an entry is the result that stopped a turn for being stuck. */
export function isStuckStop(entry: { data?: unknown }): boolean {
	const list = (entry.data as { diagnostics?: unknown } | undefined)?.diagnostics;
	return Array.isArray(list) && list.some((d) => (d as { code?: unknown } | null)?.code === STUCK_STOP_CODE);
}

const activeNestedDepth = new Map<number, number>();

/** Track active nested codemode child tool calls per conversation so internal loops do not poison root streaks. */
export function beginNestedToolCall(conversationId: number): void {
	activeNestedDepth.set(conversationId, (activeNestedDepth.get(conversationId) ?? 0) + 1);
}

export function endNestedToolCall(conversationId: number): void {
	const next = (activeNestedDepth.get(conversationId) ?? 0) - 1;
	if (next <= 0) activeNestedDepth.delete(conversationId);
	else activeNestedDepth.set(conversationId, next);
}

/** `onStop(conversationId, message)` must end that conversation's run. Members report `FAILED (stuck)` from it. `endRun` resets the root's epoch/rounds/streak/stop. */
export function createStuckHooks(onStop: (conversationId: number, message: string) => void) {
	const controller = new StuckDetectorController(
		ROOT as number,
		{
			remindAt: STUCK_REMIND_AT,
			stopAt: STUCK_STOP_AT,
			nonErrorStopAt: STUCK_NON_ERROR_STOP_AT,
			maxConversations: STUCK_MAX_CONVERSATIONS,
			maxRounds: ROOT_MAX_ROUNDS,
		},
		stuckStopText,
		roundLimitText,
	);
	const endRun = (): void => {
		controller.endRun();
		activeNestedDepth.delete(ROOT as number);
	};
	const hooks = [
		hook(ToolTask, {
			afterTool(call, result, api) {
				const id = api.conversationId as number;
				const nestedDepth = activeNestedDepth.get(id) ?? 0;
				const isBlocked = result.diagnostics?.some((d) => d.code === "blocked") === true;
				const signature = createHash("sha256").update(`${call.name}\0${JSON.stringify(call.arguments ?? {})}`).digest("hex");
				const decision = controller.afterTool({
					conversationId: id,
					signature,
					toolName: call.name,
					isError: result.isError === true,
					isBlocked,
					nestedDepth,
				});
				if (decision.kind === "stop") {
					return {
						...result,
						isError: true,
						diagnostics: [...(result.diagnostics ?? []), { severity: "error" as const, code: STUCK_STOP_CODE, message: decision.message }],
					};
				}
				if (decision.kind === "remind") {
					return {
						...result,
						diagnostics: [...(result.diagnostics ?? []), { severity: "warn" as const, code: STUCK_REMINDER_CODE, message: stuckReminder(decision.count) }],
					};
				}
				return undefined;
			},
		}),
		hook(GenerationTask, {
			afterTools(_assistant, _results, api) {
				const id = api.conversationId as number;
				const message = controller.afterToolsRound(id);
				if (message === undefined) return;
				onStop(id, message);
			},
		}),
	];
	return { hooks, endRun };
}
