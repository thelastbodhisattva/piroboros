// Explicit state machine for Compactor Node Queue & Circuit Breaker.
// Formally verified by specs/CompactorQueue.tla (TLC 2.19).
//
// Invariants enforced by construction:
//  1. Explicit 3-state circuit breaker: closed | open_streak | open_timeout.
//  2. ConcurrencyBounded: effective cap is 1 (half-open probe) when open, else maxConcurrent.
//  3. NoDuplicateDispatch: neither leaf nor merge nodes already in `running` or `failed`
//     are ever dispatched a second time.
//  4. LiveGuardedSettlement: BOTH success AND error settlement verify `live = running.includes(key)`
//     so a stale/late failure for an already-settled node NEVER corrupts `failed` or bumps `streak`!

export type BreakerState =
	| { kind: "closed" }
	| { kind: "open_streak"; streak: number; reason: string }
	| { kind: "open_timeout"; reason: string };

export function evaluateBreaker(streak: number, timeoutReason: string | undefined, threshold: number): BreakerState {
	if (timeoutReason !== undefined) {
		return { kind: "open_timeout", reason: timeoutReason };
	}
	if (streak >= threshold) {
		return { kind: "open_streak", streak, reason: `${streak} builds failed in a row` };
	}
	return { kind: "closed" };
}

export function breakerReason(state: BreakerState): string | undefined {
	return state.kind === "closed" ? undefined : state.reason;
}

export function effectiveConcurrencyCap(maxConcurrent: number, breaker: BreakerState): number {
	const bounded = Math.max(1, Math.min(8, maxConcurrent));
	return breaker.kind === "closed" ? bounded : 1;
}

export const MAX_NODE_FAILURES = 3;

export interface CompactorQueueView {
	leaves: number[];
	merges: string[];
	running: string[];
	completed: string[];
	failed: string[];
	built: number;
	streak: number;
	lastError: string | null;
	failCounts?: Record<string, number>;
	tombstoned?: number;
}

const removeFirst = <T>(list: T[], item: T): void => {
	const at = list.indexOf(item);
	if (at >= 0) list.splice(at, 1);
};

/**
 * Select up to `slots` keys to dispatch from `leaves` (within `leafWindow`) and `merges`.
 * Enforces DisjointNodeSets: skips any merge key that is already running, failed, or completed.
 */
export function selectDispatchKeys(
	q: Pick<CompactorQueueView, "leaves" | "merges" | "running" | "failed" | "completed">,
	leafWindow: number,
	slots: number,
	nodeKey: (level: number, index: number) => string,
): string[] {
	if (slots <= 0) return [];
	const keys: string[] = [];
	const selected = new Set<string>(q.running);
	const blocked = new Set<string>([...q.failed, ...q.completed]);

	for (const id of q.leaves.slice(0, leafWindow)) {
		if (keys.length >= slots) break;
		const key = nodeKey(0, id);
		if (!selected.has(key) && !blocked.has(key)) {
			keys.push(key);
			selected.add(key);
		}
	}

	while (keys.length < slots && q.merges.length > 0) {
		const key = q.merges.shift()!;
		if (selected.has(key) || blocked.has(key)) continue;
		keys.push(key);
		selected.add(key);
	}

	return keys;
}

export type SettleTransitionResult =
	| { applied: false; reason: "not_live" }
	| { applied: true; status: "completed" }
	| { applied: true; status: "aborted" }
	| { applied: true; status: "failed"; attempts: number }
	| { applied: true; status: "tombstoned"; attempts: number };

/**
 * Apply a BuildNode settlement to `QueueDoc` under the TLA+ live-check and bounded-failure invariants.
 * - Returns `{ applied: false, reason: "not_live" }` when the key is no longer in `q.running`,
 *   preventing stale/duplicate errors from marking built nodes failed or tripping the breaker.
 * - On explicit cancellation (`outcome.aborted`): leaves `q.failCounts`, `q.streak`, and `q.tombstoned`
 *   untouched so healthy nodes are never tombstoned across cancelled turns.
 * - On live error: increments `q.failCounts[key]`. Once a poison-pill node reaches `maxNodeFailures`,
 *   transitions it to `tombstoned` (terminal fallback summary) and clears `streak` so a single
 *   unrecoverable/refused message can never wedge the compactor queue or loop infinitely.
 */
export function applyNodeSettlement(
	q: CompactorQueueView,
	key: string,
	level: number,
	index: number,
	outcome: { error?: string; aborted?: boolean },
	maxNodeFailures = MAX_NODE_FAILURES,
): SettleTransitionResult {
	const live = q.running.includes(key);
	if (!live) {
		return { applied: false, reason: "not_live" };
	}
	removeFirst(q.running, key);
	if (outcome.aborted === true) {
		if (level > 0 && !q.merges.includes(key)) q.merges.push(key);
		return { applied: true, status: "aborted" };
	}
	const failCounts = (q.failCounts ??= {});
	if (outcome.error !== undefined) {
		const attempts = (failCounts[key] ?? 0) + 1;
		q.lastError = outcome.error;
		if (attempts >= Math.max(1, maxNodeFailures)) {
			// Poison-pill reached bounded retry limit -> terminal tombstone fallback!
			delete failCounts[key];
			if (level === 0) removeFirst(q.leaves, index);
			removeFirst(q.failed, key);
			if (!q.completed.includes(key)) q.completed.push(key);
			q.built += 1;
			q.tombstoned = (q.tombstoned ?? 0) + 1;
			q.streak = 0;
			return { applied: true, status: "tombstoned", attempts };
		}
		failCounts[key] = attempts;
		if (!q.failed.includes(key)) q.failed.push(key);
		q.streak += 1;
		return { applied: true, status: "failed", attempts };
	}
	delete failCounts[key];
	if (level === 0) removeFirst(q.leaves, index);
	removeFirst(q.failed, key);
	if (!q.completed.includes(key)) q.completed.push(key);
	q.built += 1;
	q.streak = 0;
	return { applied: true, status: "completed" };
}
