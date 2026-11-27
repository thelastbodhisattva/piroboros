// Explicit state machine for serial lifecycle loops (TurnLoop & CompactLoop).
// Formally verified by specs/TurnLoop.tla (TLC 2.19).
//
// Invariants enforced by construction:
//  1. At most one pass executes at any instant (AtMostOnePass).
//  2. Subscription is active iff state is in {idle, running, running_dirty}.
//  3. Halt AbortSignal is aborted iff state is in {stopped, stopping, stopping_restart}.
//  4. Calling start() during stop() transitions stopping -> stopping_restart instead of
//     spawning a second concurrent pass or leaking subscriptions.

export type TurnLoopPhase =
	| "stopped"
	| "idle"
	| "running"
	| "running_dirty"
	| "stopping"
	| "stopping_restart"
	| "exclusive_stopped"
	| "exclusive_starting";

export type TurnLoopEvent = "start" | "stop" | "wake" | "pass_complete" | "exclusive_enter";

export type TurnLoopEffect =
	| "none"
	| "subscribe_and_run"
	| "unsubscribe_and_abort"
	| "run_pass"
	| "resubscribe_and_run";

export interface TurnLoopTransition {
	next: TurnLoopPhase;
	effect: TurnLoopEffect;
}

/** Pure transition table directly matching specs/TurnLoop.tla. */
export function transitionTurnLoop(state: TurnLoopPhase, event: TurnLoopEvent): TurnLoopTransition {
	switch (event) {
		case "start":
			if (state === "stopped") return { next: "running", effect: "subscribe_and_run" };
			if (state === "stopping") return { next: "stopping_restart", effect: "none" };
			if (state === "exclusive_stopped") return { next: "exclusive_starting", effect: "none" };
			return { next: state, effect: "none" };
		case "stop":
			if (state === "idle") return { next: "stopped", effect: "unsubscribe_and_abort" };
			if (state === "running" || state === "running_dirty") return { next: "stopping", effect: "unsubscribe_and_abort" };
			if (state === "stopping_restart") return { next: "stopping", effect: "none" };
			if (state === "exclusive_starting") return { next: "exclusive_stopped", effect: "none" };
			return { next: state, effect: "none" };
		case "wake":
			if (state === "idle") return { next: "running", effect: "run_pass" };
			if (state === "running" || state === "running_dirty") return { next: "running_dirty", effect: "none" };
			return { next: state, effect: "none" };
		case "exclusive_enter":
			if (state === "idle") return { next: "running", effect: "none" };
			if (state === "stopped") return { next: "exclusive_stopped", effect: "none" };
			return { next: state, effect: "none" };
		case "pass_complete":
			if (state === "running") return { next: "idle", effect: "none" };
			if (state === "running_dirty") return { next: "running", effect: "run_pass" };
			if (state === "stopping" || state === "exclusive_stopped") return { next: "stopped", effect: "none" };
			if (state === "stopping_restart") return { next: "running", effect: "resubscribe_and_run" };
			if (state === "exclusive_starting") return { next: "running", effect: "subscribe_and_run" };
			return { next: state, effect: "none" };
	}
}

export function isLoopStopped(state: TurnLoopPhase): boolean {
	return state === "stopped" || state === "stopping" || state === "stopping_restart" || state === "exclusive_stopped" || state === "exclusive_starting";
}

export function isLoopSubscribed(state: TurnLoopPhase): boolean {
	return state === "idle" || state === "running" || state === "running_dirty";
}

export function isLoopRunning(state: TurnLoopPhase): boolean {
	return (
		state === "running" ||
		state === "running_dirty" ||
		state === "stopping" ||
		state === "stopping_restart" ||
		state === "exclusive_stopped" ||
		state === "exclusive_starting"
	);
}

export interface SerialLoopHost {
	subscribe(onWake: () => void): () => void;
	runPass(signal: AbortSignal): Promise<void>;
	onError?(error: unknown): void;
}

/**
 * Runtime driver for the TurnLoop explicit state machine.
 * Used by both TurnLoop (src/chat/turn.ts) and CompactLoop (src/chat/compactloop.ts).
 */
export class SerialLoopController {
	private readonly host: SerialLoopHost;
	private phase: TurnLoopPhase = "stopped";
	private halt = new AbortController();
	private unsubscribe: (() => void) | undefined;
	private activePromise: Promise<void> | undefined;

	constructor(host: SerialLoopHost) {
		this.host = host;
		this.halt.abort();
	}

	state(): TurnLoopPhase {
		return this.phase;
	}

	signal(): AbortSignal {
		return this.halt.signal;
	}

	isStopped(): boolean {
		return isLoopStopped(this.phase);
	}

	start(): void {
		const { next, effect } = transitionTurnLoop(this.phase, "start");
		this.phase = next;
		this.applyEffect(effect);
	}

	async stop(): Promise<void> {
		const { next, effect } = transitionTurnLoop(this.phase, "stop");
		this.phase = next;
		this.applyEffect(effect);
		while (this.activePromise !== undefined && (this.phase === "stopping" || this.phase === "exclusive_stopped")) {
			await this.activePromise;
		}
	}

	wake(): void {
		const { next, effect } = transitionTurnLoop(this.phase, "wake");
		this.phase = next;
		this.applyEffect(effect);
	}

	/**
	 * Run a serialized imperative task after any active pass (used by CompactLoop.indexNow).
	 * Preserves the AtMostOnePass invariant even if start(), stop(), or wake() fires mid-call.
	 */
	async runExclusive(fn: () => Promise<void>): Promise<void> {
		while (this.activePromise !== undefined) {
			await this.activePromise.catch(() => undefined);
		}
		const entered = transitionTurnLoop(this.phase, "exclusive_enter");
		this.phase = entered.next;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.activePromise = gate;
		try {
			await fn();
		} finally {
			if (this.activePromise === gate) this.activePromise = undefined;
			release();
			const { next, effect } = transitionTurnLoop(this.phase, "pass_complete");
			this.phase = next;
			this.applyEffect(effect, true);
		}
	}

	private applyEffect(effect: TurnLoopEffect, fromComplete = false): void {
		if (effect === "none") return;
		if (effect === "unsubscribe_and_abort") {
			const unsub = this.unsubscribe;
			this.unsubscribe = undefined;
			unsub?.();
			this.halt.abort();
			return;
		}
		if (effect === "subscribe_and_run" || effect === "resubscribe_and_run") {
			this.halt = new AbortController();
			const unsub = this.unsubscribe;
			this.unsubscribe = undefined;
			unsub?.();
			try {
				this.unsubscribe = this.host.subscribe(() => this.wake());
			} catch (error) {
				this.phase = "stopped";
				this.halt.abort();
				if (fromComplete) {
					this.host.onError?.(error);
					return;
				}
				throw error;
			}
			this.launchPass();
			return;
		}
		if (effect === "run_pass") {
			this.launchPass();
		}
	}

	private launchPass(): void {
		const sig = this.halt.signal;
		const promise = Promise.resolve()
			.then(() => this.host.runPass(sig))
			.catch((error: unknown) => {
				this.host.onError?.(error);
			})
			.finally(() => {
				if (this.activePromise === promise) this.activePromise = undefined;
				const { next, effect } = transitionTurnLoop(this.phase, "pass_complete");
				this.phase = next;
				this.applyEffect(effect, true);
			});
		this.activePromise = promise;
	}
}
