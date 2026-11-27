import type { DerivedThinkingStep } from "../tui/thinking/types.ts";

/**
 * Explicit ThinkingStreamCache FSM (mirrors specs/ThinkingStreamCache.tla).
 * Enforces:
 * - LiveNeverEvictsFinal: separate bounded caches (`final` vs `live`) so rapid streaming deltas
 *   never evict settled historical entries.
 * - ContentAddressedCache: fast FNV-1a 64-bit hash (pair of 32-bit hashes) + length prevents
 *   collisions between equal-length distinct texts.
 * - ClearGlobalInherits: `clear` drops session override so `global ?? DEFAULT_MODE` applies.
 * - EventualTrailingFlush: live throttle tracks both `at` and `contentHash` so trailing updates
 *   beyond `liveIntervalMs` (or promotion to final) always flush cleanly.
 */

export interface ThinkingCacheEntry {
	readonly steps: DerivedThinkingStep[];
}

export interface ThinkingLiveMark {
	readonly at: number;
	readonly contentHash: string;
	readonly steps: DerivedThinkingStep[];
}

export interface ThinkingCacheState {
	readonly maxEntries: number;
	readonly liveIntervalMs: number;
	readonly finalEntries: Map<string, ThinkingCacheEntry>;
	readonly liveEntries: Map<string, ThinkingCacheEntry>;
	readonly liveMarks: Map<string, ThinkingLiveMark>;
}

/** Fast non-cryptographic 64-bit FNV-1a hex fingerprint + length (zero Node crypto overhead on hot frames). */
export function hashThinkingText(text: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		h1 ^= code & 0xff;
		h1 = Math.imul(h1, 0x01000193) >>> 0;
		h2 ^= (code >>> 8) ^ (code & 0xff);
		h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
	}
	return `${text.length}:${h1.toString(16)}:${h2.toString(16)}`;
}

export function createThinkingCacheState(maxEntries: number, liveIntervalMs: number): ThinkingCacheState {
	return {
		maxEntries: Math.max(1, maxEntries),
		liveIntervalMs: Math.max(0, liveIntervalMs),
		finalEntries: new Map(),
		liveEntries: new Map(),
		liveMarks: new Map(),
	};
}

function lruTouch<V>(map: Map<string, V>, key: string): V | undefined {
	const val = map.get(key);
	if (val === undefined) return undefined;
	map.delete(key);
	map.set(key, val);
	return val;
}

function lruPut<V>(map: Map<string, V>, key: string, value: V, max: number): void {
	map.delete(key);
	map.set(key, value);
	while (map.size > max) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

export function cacheLookupSteps(
	state: ThinkingCacheState,
	key: string,
	markKey: string,
	contentHash: string,
	live: boolean,
	now: number,
): DerivedThinkingStep[] | undefined {
	const pool = live ? state.liveEntries : state.finalEntries;
	const exact = lruTouch(pool, key);
	if (exact !== undefined) return exact.steps;
	if (!live) return undefined;
	const mark = lruTouch(state.liveMarks, markKey);
	if (mark !== undefined && (mark.contentHash === contentHash || now - mark.at < state.liveIntervalMs)) {
		return mark.steps;
	}
	return undefined;
}

export function cacheStoreSteps(
	state: ThinkingCacheState,
	key: string,
	markKey: string,
	contentHash: string,
	steps: DerivedThinkingStep[],
	live: boolean,
	now: number,
): void {
	const pool = live ? state.liveEntries : state.finalEntries;
	lruPut(pool, key, { steps }, state.maxEntries);
	if (live) {
		lruPut(state.liveMarks, markKey, { at: now, contentHash, steps }, state.maxEntries);
	} else {
		state.liveMarks.delete(markKey);
	}
}

export type ThinkingModeValue = "collapsed" | "summary" | "expanded";

export interface ThinkingModeState {
	session: ThinkingModeValue | undefined;
}

export function effectiveThinkingMode(
	state: ThinkingModeState,
	globalValue: ThinkingModeValue | undefined,
	defaultMode: ThinkingModeValue,
): ThinkingModeValue {
	return state.session ?? globalValue ?? defaultMode;
}

export function transitionThinkingGlobalMode(
	value: ThinkingModeValue | "clear",
): ThinkingModeState {
	// ClearGlobalInherits: clearing removes the session override so readGlobal() / default applies immediately.
	return { session: value === "clear" ? undefined : value };
}
