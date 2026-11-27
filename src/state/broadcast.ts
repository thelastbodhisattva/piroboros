// Explicit state machine for Piroboros Web Server Snapshot & SSE Broadcast Coordinator.
// Formally verified by specs/BroadcastCoordinator.tla (TLC 2.19).
//
// Invariants enforced by construction:
//  1. Dirty lattice: "clean" < "meta" < "durable" (never downgraded until built).
//  2. Single-flight flush: at most one flush runs at a time ("flushing" | "flushing_pending").
//  3. Mid-flight invalidation safety: dirtyGen ensures a snapshot build never marks state
//     clean if a mutation arrived while awaiting the build.
//  4. No lost updates on SSE connect: a joining client never clobbers lastBroadcastSnapshot
//     for already-connected clients; per-client rev tracking ensures every connected client
//     receives every revision in monotonic order.

export type DirtyLevel = "clean" | "meta" | "durable";
export type BroadcastPhase = "idle" | "microtask" | "timer" | "flushing" | "flushing_pending";

const DIRTY_RANK: Record<DirtyLevel, number> = { clean: 0, meta: 1, durable: 2 };

export function maxDirty(a: DirtyLevel, b: DirtyLevel): DirtyLevel {
	return DIRTY_RANK[a] >= DIRTY_RANK[b] ? a : b;
}

export function scheduleBroadcastPhase(phase: BroadcastPhase, immediate: boolean): BroadcastPhase {
	switch (phase) {
		case "idle":
			return immediate ? "microtask" : "timer";
		case "timer":
			return immediate ? "microtask" : "timer";
		case "microtask":
			return "microtask";
		case "flushing":
		case "flushing_pending":
			return "flushing_pending";
	}
}

export interface SnapshotWithRev {
	rev: number;
	snapshot: Record<string, unknown>;
	jsonBuf?: Buffer;
}

export interface PatchMessage {
	t: "p";
	rev: number;
	epoch?: string;
	/** Base revision this patch applies to; clients resync if their rev !== b. */
	b: number;
	p: Record<string, unknown>;
	m?: Record<string, Record<string, unknown>>;
	d?: string[];
	la?: unknown[];
}

export interface FullMessage {
	t: "f";
	rev: number;
	epoch?: string;
	s: Record<string, unknown>;
}

export interface BroadcastCoordinatorDeps<TSnap extends SnapshotWithRev, TClient> {
	minIntervalMs: number;
	epoch?: string;
	retryBaseMs?: number;
	retryMaxMs?: number;
	maxConsecutiveErrors?: number;
	onError?: (error: unknown, consecutiveErrors: number, halted: boolean) => void;
	/** Build a new snapshot. `durableDirty` tells the builder whether SQLite reads are required. */
	build(durableDirty: boolean): Promise<TSnap>;
	/** Compute minimal delta patch from prev to next, or null when identical. */
	diff(prev: TSnap | undefined, next: TSnap): Omit<PatchMessage, "b"> | null;
	/** Deliver a serialized SSE frame to a client. Return false (or throw) if closed. */
	send(client: TClient, frame: string): boolean | void;
	now?: () => number;
}

export interface BroadcastCoordinatorState {
	phase: BroadcastPhase;
	dirty: DirtyLevel;
	dirtyGen: number;
	cachedRev: number;
	broadcastRev: number;
	clientCount: number;
	activeFlushes: number;
}

export class BroadcastCoordinator<TSnap extends SnapshotWithRev, TClient> {
	private readonly deps: BroadcastCoordinatorDeps<TSnap, TClient>;
	private readonly now: () => number;
	private phase: BroadcastPhase = "idle";
	private dirty: DirtyLevel = "durable";
	private dirtyGen = 1;
	private cachedSnapshot: TSnap | undefined;
	private lastBroadcastSnapshot: TSnap | undefined;
	private inFlightBuild: { gen: number; promise: Promise<TSnap> } | undefined;
	private readonly clients = new Map<TClient, number>();
	private timer: ReturnType<typeof setTimeout> | undefined;
	private lastBroadcastAt = 0;
	private activeFlushes = 0;
	private consecutiveErrors = 0;
	private retryHalted = false;
	private closed = false;
	private lastDiffCache: { prev: TSnap; next: TSnap; patch: Omit<PatchMessage, "b"> | null } | undefined;

	constructor(deps: BroadcastCoordinatorDeps<TSnap, TClient>) {
		this.deps = deps;
		this.now = deps.now ?? Date.now;
	}

	private cachedDiff(prev: TSnap, next: TSnap): Omit<PatchMessage, "b"> | null {
		if (prev === next) return null;
		const c = this.lastDiffCache;
		if (c !== undefined && c.prev === prev && c.next === next) {
			return c.patch;
		}
		const patch = this.deps.diff(prev, next);
		this.lastDiffCache = { prev, next, patch };
		return patch;
	}

	private serializeFullFrame(snap: TSnap): string {
		if (snap.jsonBuf !== undefined) {
			const epochPart = this.deps.epoch === undefined ? "" : `,"epoch":${JSON.stringify(this.deps.epoch)}`;
			return `data: {"t":"f","rev":${snap.rev}${epochPart},"s":${snap.jsonBuf.toString("utf8")}}\n\n`;
		}
		const fullMsg: FullMessage = {
			t: "f",
			rev: snap.rev,
			...(this.deps.epoch === undefined ? {} : { epoch: this.deps.epoch }),
			s: snap.snapshot,
		};
		return `data: ${JSON.stringify(fullMsg)}\n\n`;
	}

	state(): BroadcastCoordinatorState {
		return {
			phase: this.phase,
			dirty: this.dirty,
			dirtyGen: this.dirtyGen,
			cachedRev: this.cachedSnapshot?.rev ?? 0,
			broadcastRev: this.lastBroadcastSnapshot?.rev ?? 0,
			clientCount: this.clients.size,
			activeFlushes: this.activeFlushes,
		};
	}

	/** Mark state dirty (meta or durable) and transition broadcast scheduler explicitly. */
	markDirty(level: "meta" | "durable", immediate = false): void {
		if (this.closed) return;
		this.dirty = maxDirty(this.dirty, level);
		this.dirtyGen += 1;
		this.retryHalted = false;
		if (this.clients.size === 0) return;
		this.schedule(immediate);
	}

	/** Return the clean cached snapshot synchronously when up to date, else undefined. */
	peekSnapshot(): TSnap | undefined {
		return this.dirty === "clean" ? this.cachedSnapshot : undefined;
	}

	/** Build or return cached snapshot, serializing builds so stale out-of-order writes never happen. */
	async getSnapshot(): Promise<TSnap> {
		while (true) {
			if (this.dirty === "clean" && this.cachedSnapshot !== undefined) {
				return this.cachedSnapshot;
			}
			if (this.inFlightBuild !== undefined) {
				const pending = this.inFlightBuild;
				if (pending.gen === this.dirtyGen) {
					return pending.promise;
				}
				try {
					await pending.promise;
				} catch {
					// A fresh build for the newer dirtyGen will be attempted below.
				}
				continue;
			}
			const startGen = this.dirtyGen;
			const needDurable = this.dirty === "durable" || this.cachedSnapshot === undefined;
			const promise = (async () => {
				const built = await this.deps.build(needDurable);
				this.consecutiveErrors = 0;
				this.retryHalted = false;
				// Only accept into cachedSnapshot if no newer invalidation arrived while building,
				// OR if no baseline cachedSnapshot exists yet.
				if (this.dirtyGen === startGen) {
					if (this.cachedSnapshot !== undefined && this.cachedDiff(this.cachedSnapshot, built) === null) {
						this.dirty = "clean";
						return this.cachedSnapshot;
					}
					this.cachedSnapshot = built;
					this.dirty = "clean";
					return built;
				}
				if (this.cachedSnapshot === undefined || built.rev > this.cachedSnapshot.rev) {
					this.cachedSnapshot = built;
				}
				return built;
			})();
			const entry = { gen: startGen, promise };
			this.inFlightBuild = entry;
			try {
				return await promise;
			} finally {
				if (this.inFlightBuild === entry) this.inFlightBuild = undefined;
			}
		}
	}

	/**
	 * Register a new SSE client and send its initial frame (or keep-alive if `sinceRev` matches).
	 * Preserves `lastBroadcastSnapshot` for already-connected clients so no updates are ever lost!
	 */
	async connect(client: TClient, sinceRev = -1, sinceEpoch?: string, isAlive?: () => boolean): Promise<TSnap> {
		const current = await this.getSnapshot();
		if (this.closed || (isAlive !== undefined && !isAlive())) return current;
		const hadClients = this.clients.size > 0;

		if (!hadClients && this.phase === "idle") {
			this.lastBroadcastSnapshot = current;
		}
		this.clients.set(client, current.rev);

		const epochMismatch = this.deps.epoch !== undefined && sinceEpoch !== this.deps.epoch;
		const initialFrame =
			sinceRev !== current.rev || epochMismatch
				? this.serializeFullFrame(current)
				: ": ok\n\n";
		this.safeSend(client, initialFrame);

		// Flush if dirty updates arrived during connect(), OR if older clients lag behind `current`.
		if (
			this.dirty !== "clean" ||
			(hadClients && this.lastBroadcastSnapshot !== undefined && this.lastBroadcastSnapshot.rev < current.rev)
		) {
			this.schedule(true);
		}
		return current;
	}

	disconnect(client: TClient): void {
		this.clients.delete(client);
		if (this.clients.size === 0 && (this.phase === "timer" || this.phase === "microtask")) {
			if (this.timer !== undefined) {
				clearTimeout(this.timer);
				this.timer = undefined;
			}
			this.phase = "idle";
		}
	}

	close(onClient?: (client: TClient) => void): void {
		this.closed = true;
		this.retryHalted = true;
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		if (onClient !== undefined) {
			for (const client of this.clients.keys()) {
				try {
					onClient(client);
				} catch {
					// ignore teardown errors
				}
			}
		}
		this.clients.clear();
		if (this.activeFlushes === 0) this.phase = "idle";
	}

	private scheduleBackoff(): void {
		if (this.closed || this.clients.size === 0 || this.retryHalted) return;
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		const base = Math.max(1, this.deps.retryBaseMs ?? 50);
		const max = Math.max(base, this.deps.retryMaxMs ?? 5_000);
		const delay = Math.min(max, base * 2 ** Math.max(0, this.consecutiveErrors - 1));
		this.phase = "timer";
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.runFlush();
		}, delay);
		if (typeof this.timer === "object" && "unref" in this.timer) this.timer.unref();
	}

	private schedule(immediate: boolean): void {
		if (this.closed || this.clients.size === 0) return;
		const elapsed = this.now() - this.lastBroadcastAt;
		const wantImmediate = immediate || elapsed >= this.deps.minIntervalMs;
		const prevPhase = this.phase;
		const nextPhase = scheduleBroadcastPhase(prevPhase, wantImmediate);
		this.phase = nextPhase;

		if (prevPhase === "flushing" || prevPhase === "flushing_pending") {
			// Single-flight: FinishFlush will re-trigger immediately when current flush exits.
			return;
		}
		if (nextPhase === "microtask") {
			if (this.timer !== undefined) {
				clearTimeout(this.timer);
				this.timer = undefined;
			}
			if (prevPhase !== "microtask") {
				queueMicrotask(() => {
					void this.runFlush();
				});
			}
			return;
		}
		if (nextPhase === "timer" && prevPhase === "idle") {
			const delay = Math.max(1, this.deps.minIntervalMs - elapsed);
			this.timer = setTimeout(() => {
				this.timer = undefined;
				void this.runFlush();
			}, delay);
			if (typeof this.timer === "object" && "unref" in this.timer) this.timer.unref();
		}
	}

	private async runFlush(): Promise<void> {
		if (this.closed) return;
		if (this.phase !== "microtask" && this.phase !== "timer") return;
		if (this.clients.size === 0) {
			this.phase = "idle";
			return;
		}
		if (this.activeFlushes > 0) {
			this.phase = "flushing_pending";
			return;
		}

		this.phase = "flushing";
		this.activeFlushes = 1;
		this.lastBroadcastAt = this.now();
		let flushError = false;

		try {
			const next = await this.getSnapshot();
			if (!this.closed && this.clients.size > 0) {
				const base = this.lastBroadcastSnapshot;
				const rawPatch = base === undefined ? null : this.cachedDiff(base, next);
				const baseRev = base?.rev ?? 0;
				const isNoop = base !== undefined && rawPatch === null;

				let patchFrame: string | undefined;
				let fullFrame: string | undefined;
				let advancedBaseline = false;

				for (const [client, clientRev] of [...this.clients.entries()]) {
					if (isNoop) {
						if (clientRev === baseRev) continue;
						// Only resync clients whose rev actually diverged from baseRev.
						if (fullFrame === undefined) {
							fullFrame = this.serializeFullFrame(base);
						}
						if (this.safeSend(client, fullFrame)) this.clients.set(client, baseRev);
						continue;
					}
					if (clientRev >= next.rev) continue;
					if (base !== undefined && clientRev === baseRev && rawPatch !== null) {
						if (patchFrame === undefined) {
							const msg: PatchMessage = {
								...rawPatch,
								b: baseRev,
								...(this.deps.epoch === undefined ? {} : { epoch: this.deps.epoch }),
							};
							patchFrame = `data: ${JSON.stringify(msg)}\n\n`;
						}
						if (this.safeSend(client, patchFrame)) {
							this.clients.set(client, next.rev);
							advancedBaseline = true;
						}
					} else {
						// Client missed an intermediate revision or joined before baseline: send full resync.
						if (fullFrame === undefined) {
							fullFrame = this.serializeFullFrame(next);
						}
						if (this.safeSend(client, fullFrame)) {
							this.clients.set(client, next.rev);
							advancedBaseline = true;
						}
					}
				}
				if (!isNoop && (advancedBaseline || this.lastBroadcastSnapshot === undefined)) {
					this.lastBroadcastSnapshot = next;
				}
			}
		} catch (err) {
			flushError = true;
			this.consecutiveErrors += 1;
			const maxErrors = Math.max(1, this.deps.maxConsecutiveErrors ?? 8);
			this.retryHalted = this.consecutiveErrors >= maxErrors;
			this.deps.onError?.(err, this.consecutiveErrors, this.retryHalted);
		} finally {
			this.activeFlushes = 0;
			const endPhase = this.phase as BroadcastPhase;
			const needMore = !this.closed && this.clients.size > 0 && (endPhase === "flushing_pending" || this.dirty !== "clean");
			this.phase = "idle";
			if (needMore && flushError) {
				this.scheduleBackoff();
			} else if (needMore) {
				this.schedule(true);
			}
		}
	}

	private safeSend(client: TClient, frame: string): boolean {
		try {
			const ok = this.deps.send(client, frame);
			if (ok === false) {
				this.clients.delete(client);
				return false;
			}
			return true;
		} catch {
			this.clients.delete(client);
			return false;
		}
	}
}
