import { type HarnessType, type Conversation } from "../durable.ts";
import { SerialLoopController, type TurnLoopPhase } from "../state/turn-loop.ts";
import type { Compactor } from "./compactor.ts";
import { indexPass } from "./log.ts";

// compactLoop (D6): it indexes new root entries and builds the inline nodes (at most 512 bytes); the compactor, when
// there is one, then joins the nodes that BuildNode tasks finished, advances the compaction view and starts the next
// tasks. Passes are serial via the TLA+-verified SerialLoopController.

export interface CompactLoopDeps {
	harness: HarnessType;
	root: Conversation;
	compactor?: Pick<Compactor, "pass">;
	onAlarm?(text: string): void;
	onReport?(error: unknown): void;
}

export class CompactLoop {
	private readonly deps: CompactLoopDeps;
	private readonly loop: SerialLoopController;

	constructor(deps: CompactLoopDeps) {
		this.deps = deps;
		this.loop = new SerialLoopController({
			subscribe: (onWake) => this.deps.harness.subscribeCommits(onWake),
			runPass: async (signal) => {
				await this.catchUp(signal);
			},
			onError: (error) => {
				this.deps.onReport?.(error);
			},
		});
	}

	state(): TurnLoopPhase {
		return this.loop.state();
	}

	start(): void {
		this.loop.start();
	}

	async stop(): Promise<void> {
		await this.loop.stop();
	}

	/** Schedule a catch-up pass; several wakes while one is running collapse into one. */
	wake(): void {
		this.loop.wake();
	}

	/** Resolves once every entry committed before the call is indexed. Errors reach the caller. */
	indexNow(): Promise<void> {
		return this.loop.runExclusive(() => this.catchUp());
	}

	private async catchUp(signal?: AbortSignal): Promise<void> {
		for (;;) {
			if (signal?.aborted) return;
			while (!signal?.aborted && (await indexPass(this.deps)));
			if (signal?.aborted) return;
			// A compactor failure never blocks indexing, so a turn can always start.
			try {
				if (!(await this.deps.compactor?.pass())) return;
			} catch (error) {
				this.deps.onReport?.(error);
				return;
			}
		}
	}
}
