/**
 * Explicit StuckDetector FSM (mirrors specs/StuckDetector.tla).
 * Enforces:
 * - EpochIsolation: endRun() advances ROOT's epoch & clears only ROOT's streak/stop state
 *   so concurrent Conclave child stops remain isolated.
 * - NoSteerStopTheft: only aborted/unanswered settlements may consume a recorded stop reason.
 * - BoundedLoops: caps active tracked conversations for both streaks & stops, stops on failing
 *   streaks, repeated identical "blocked" calls, A-B-A-B alternating cycles, non-error identical
 *   loops, and ignores nested codemode child tool calls while inside an outer tool wrapper.
 * - NoPostStopStreakMutation: once stop_pending is entered for a conversation in its current epoch,
 *   trailing tool results in the same round never overwrite the stop reason or mutate streaks.
 */

export type StuckConversationPhase = "running" | "stop_pending";

export interface StuckStreakEntry {
	readonly signature: string;
	count: number;
	fails: number;
	blockedFails: number;
	prevSignature?: string;
	cycleFails: number;
	cycleCount: number;
}

export interface StuckControllerConfig {
	remindAt: number;
	stopAt: number;
	nonErrorStopAt: number;
	maxConversations: number;
	maxRounds: number;
}

export interface StuckToolOutcome {
	conversationId: number;
	signature: string;
	toolName: string;
	isError: boolean;
	isBlocked: boolean;
	nestedDepth: number;
}

export type StuckToolDecision =
	| { kind: "noop" }
	| { kind: "remind"; count: number }
	| { kind: "stop"; count: number; message: string };

export class StuckDetectorController {
	readonly config: StuckControllerConfig;
	readonly rootId: number;
	private readonly epochs = new Map<number, number>();
	private rounds = 0;
	private readonly streaks = new Map<number, StuckStreakEntry>();
	private readonly stops = new Map<number, { epoch: number; message: string }>();
	private readonly nestedDepth = new Map<number, number>();
	private readonly formatStop: (name: string, count: number, reason?: string) => string;
	private readonly formatRoundLimit: (rounds: number) => string;

	constructor(
		rootId: number,
		config: StuckControllerConfig,
		formatStop: (name: string, count: number, reason?: string) => string,
		formatRoundLimit: (rounds: number) => string,
	) {
		this.rootId = rootId;
		this.config = config;
		this.formatStop = formatStop;
		this.formatRoundLimit = formatRoundLimit;
	}

	currentEpoch(conversationId = this.rootId): number {
		return this.epochs.get(conversationId) ?? 0;
	}

	phaseOf(conversationId: number): StuckConversationPhase {
		const pending = this.stops.get(conversationId);
		return pending !== undefined && pending.epoch === this.currentEpoch(conversationId) ? "stop_pending" : "running";
	}

	enterNested(conversationId: number): void {
		this.nestedDepth.set(conversationId, (this.nestedDepth.get(conversationId) ?? 0) + 1);
	}

	exitNested(conversationId: number): void {
		const next = (this.nestedDepth.get(conversationId) ?? 0) - 1;
		if (next <= 0) this.nestedDepth.delete(conversationId);
		else this.nestedDepth.set(conversationId, next);
	}

	/** EpochIsolation: clears ONLY the given conversation's streak/stop and advances its epoch. */
	endConversation(conversationId: number): void {
		if (conversationId === this.rootId) this.rounds = 0;
		const nextEpoch = this.currentEpoch(conversationId) + 1;
		this.epochs.set(conversationId, nextEpoch);
		if (this.epochs.size > this.config.maxConversations * 2) {
			const oldest = this.epochs.keys().next().value as number;
			if (oldest !== this.rootId) this.epochs.delete(oldest);
		}
		this.streaks.delete(conversationId);
		this.stops.delete(conversationId);
		this.nestedDepth.delete(conversationId);
	}

	/** EpochIsolation: clears root rounds, streaks, stops, and advances ROOT's epoch without disturbing children. */
	endRun(): void {
		this.endConversation(this.rootId);
	}

	private recordStop(conversationId: number, message: string): void {
		const epoch = this.currentEpoch(conversationId);
		if (this.stops.has(conversationId)) this.stops.delete(conversationId);
		this.stops.set(conversationId, { epoch, message });
		while (this.stops.size > this.config.maxConversations) {
			const oldest = this.stops.keys().next().value as number;
			this.stops.delete(oldest);
		}
	}

	afterTool(input: StuckToolOutcome): StuckToolDecision {
		const depth = Math.max(input.nestedDepth, this.nestedDepth.get(input.conversationId) ?? 0);
		if (depth > 0) return { kind: "noop" };

		const id = input.conversationId;
		// NoPostStopStreakMutation: never mutate streaks or overwrite stop while stop is pending.
		if (this.phaseOf(id) === "stop_pending") return { kind: "noop" };

		const before = this.streaks.get(id);
		const same = before?.signature === input.signature;
		const alternating = !same && before !== undefined && before.prevSignature === input.signature;

		let cycleCount = 1;
		let cycleFails = input.isError ? 1 : 0;
		if (alternating) {
			cycleCount = before.cycleCount === 1 ? 3 : before.cycleCount + 1;
			cycleFails = input.isError
				? before.cycleCount === 1 && before.fails > 0
					? before.cycleFails + 2
					: before.cycleFails + 1
				: 0;
		} else if (!same && before !== undefined) {
			// Second distinct tool in potential A -> B pair: carry whether prior A failed
			cycleFails = input.isError && before.fails > 0 ? 2 : input.isError ? 1 : 0;
		}

		const next: StuckStreakEntry = {
			signature: input.signature,
			prevSignature: same ? before.prevSignature : before?.signature,
			count: same ? before.count + 1 : 1,
			fails: same ? (input.isError ? before.fails + 1 : 0) : input.isError ? 1 : 0,
			blockedFails: same && input.isBlocked ? before.blockedFails + 1 : input.isBlocked ? 1 : 0,
			cycleFails,
			cycleCount,
		};

		this.streaks.delete(id);
		this.streaks.set(id, next);
		while (this.streaks.size > this.config.maxConversations) {
			const oldest = this.streaks.keys().next().value as number;
			this.streaks.delete(oldest);
		}

		if (next.fails >= this.config.stopAt) {
			this.streaks.delete(id);
			const message = this.formatStop(input.toolName, next.fails);
			this.recordStop(id, message);
			return { kind: "stop", count: next.fails, message };
		}
		if (next.blockedFails >= this.config.stopAt) {
			this.streaks.delete(id);
			const message = this.formatStop(input.toolName, next.blockedFails, "blocked repeatedly");
			this.recordStop(id, message);
			return { kind: "stop", count: next.blockedFails, message };
		}
		if (next.cycleFails >= this.config.stopAt * 2 || next.cycleCount >= this.config.nonErrorStopAt * 2) {
			this.streaks.delete(id);
			const count = Math.max(next.cycleFails, next.cycleCount);
			const message = this.formatStop(input.toolName, count, "alternating loop");
			this.recordStop(id, message);
			return { kind: "stop", count, message };
		}
		if (next.count >= this.config.nonErrorStopAt) {
			this.streaks.delete(id);
			const message = this.formatStop(input.toolName, next.count, "no progress");
			this.recordStop(id, message);
			return { kind: "stop", count: next.count, message };
		}
		if (next.count === this.config.remindAt) {
			return { kind: "remind", count: next.count };
		}
		return { kind: "noop" };
	}

	afterToolsRound(conversationId: number): string | undefined {
		if (conversationId === this.rootId) {
			this.rounds += 1;
			if (this.rounds >= this.config.maxRounds && this.phaseOf(conversationId) === "running") {
				this.recordStop(conversationId, this.formatRoundLimit(this.rounds));
			}
		}
		const pending = this.stops.get(conversationId);
		if (pending === undefined || pending.epoch !== this.currentEpoch(conversationId)) {
			this.stops.delete(conversationId);
			return undefined;
		}
		this.stops.delete(conversationId);
		if (conversationId === this.rootId) this.endRun();
		return pending.message;
	}
}

/** NoSteerStopTheft: only aborted & unanswered root turn settlements may consume takeStop(). */
export function shouldConsumeStop(record: { status?: string; reason?: string }): boolean {
	return record.status === "unanswered" && record.reason === "aborted";
}
