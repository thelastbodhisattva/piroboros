/**
 * Explicit PrefixGate FSM (mirrors specs/PrefixGate.tla).
 * Enforces:
 * - DisjointStates: every key is strictly in one state: "cold" | "warming" | "warm".
 * - SingleLeaderPerColdKey: at most one warming flight exists per cold key.
 * - ClearEpochFence: an in-flight warmer belonging to an older epoch cannot promote
 *   its key into `warm` after `clear()` increments the epoch.
 * - BoundedWarmSize: `warm.size <= maxKeys` is invariant across touch/promote.
 */

export type PrefixKeyState = "cold" | "warming" | "warm";

export interface WarmPrefixRecord {
	readonly warmedAt: number;
}

export interface PrefixGateState<F = Promise<void>> {
	epoch: number;
	readonly maxKeys: number;
	readonly ttlMs: number;
	readonly warm: Map<string, WarmPrefixRecord>;
	readonly inFlight: Map<string, { epoch: number; flight: F }>;
	evictions: number;
}

export function createPrefixGateState<F = Promise<void>>(ttlMs: number, maxKeys: number): PrefixGateState<F> {
	return {
		epoch: 0,
		maxKeys: Math.max(4, maxKeys),
		ttlMs,
		warm: new Map(),
		inFlight: new Map(),
		evictions: 0,
	};
}

export function keyPhaseOf<F>(state: PrefixGateState<F>, key: string, now: number): PrefixKeyState {
	if (isWarmKey(state, key, now)) return "warm";
	if (state.inFlight.has(key)) return "warming";
	return "cold";
}

export function isWarmKey<F>(state: PrefixGateState<F>, key: string, now: number): boolean {
	const entry = state.warm.get(key);
	if (entry === undefined) return false;
	if (now - entry.warmedAt >= state.ttlMs) {
		state.warm.delete(key);
		return false;
	}
	return true;
}

export function promoteWarmKey<F>(state: PrefixGateState<F>, key: string, now: number, atEpoch = state.epoch): boolean {
	// ClearEpochFence: never warm keys for an invalidated epoch.
	if (atEpoch !== state.epoch) return false;
	state.inFlight.delete(key);
	if (state.warm.has(key)) {
		state.warm.delete(key);
	} else {
		while (state.warm.size >= state.maxKeys) {
			const oldest = state.warm.keys().next().value;
			if (oldest === undefined) break;
			state.warm.delete(oldest);
			state.evictions += 1;
		}
	}
	state.warm.set(key, { warmedAt: now });
	return true;
}

export function beginWarmingFlight<F>(
	state: PrefixGateState<F>,
	key: string,
	flight: F,
): { started: true; epoch: number } | { started: false; existing: F } {
	const cur = state.inFlight.get(key);
	if (cur !== undefined) return { started: false, existing: cur.flight };
	// DisjointStates: a warming key cannot simultaneously reside in warm.
	state.warm.delete(key);
	const epoch = state.epoch;
	state.inFlight.set(key, { epoch, flight });
	return { started: true, epoch };
}

export function finishWarmingFlight<F>(
	state: PrefixGateState<F>,
	key: string,
	flight: F,
	flightEpoch: number,
	succeededAndWarmable: boolean,
	now: number,
): boolean {
	const active = state.inFlight.get(key);
	if (active !== undefined && active.flight === flight) {
		state.inFlight.delete(key);
	}
	if (!succeededAndWarmable) return false;
	return promoteWarmKey(state, key, now, flightEpoch);
}

export function clearPrefixGateState<F>(state: PrefixGateState<F>): void {
	state.epoch += 1;
	state.warm.clear();
}
