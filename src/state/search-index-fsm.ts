/**
 * Explicit discriminated-union FSM for SearchIndexLifecycle (FFF index holders + ripgrep processes).
 * Formally specified in specs/SearchIndexLifecycle.tla.
 */

export const MAX_SEARCH_SLOTS = 2;

export type SearchSlotPhase = "building" | "ready";

export interface SearchSlotState {
	phase: SearchSlotPhase;
	activeReaders: number;
	destroyed: boolean;
}

export interface SearchIndexState {
	phase: "active" | "closing" | "closed";
	slots: Record<string, SearchSlotState>;
	lruOrder: string[]; // oldest first
	activeRg: number;
}

export type SearchIndexEvent =
	| { type: "begin_build"; cwd: string }
	| { type: "build_ok"; cwd: string }
	| { type: "build_fail"; cwd: string }
	| { type: "acquire_reader"; cwd: string }
	| { type: "release_reader"; cwd: string }
	| { type: "spawn_rg" }
	| { type: "finish_rg" }
	| { type: "begin_close" }
	| { type: "finish_close" };

export function initialSearchIndexState(): SearchIndexState {
	return {
		phase: "active",
		slots: {},
		lruOrder: [],
		activeRg: 0,
	};
}

export function transitionSearchIndex(
	state: SearchIndexState,
	event: SearchIndexEvent,
): { ok: true; state: SearchIndexState; evicted?: string } | { ok: false; state: SearchIndexState; reason: string } {
	switch (event.type) {
		case "begin_build": {
			if (state.phase !== "active") return { ok: false, state, reason: "search index closed" };
			const existing = state.slots[event.cwd];
			if (existing !== undefined) {
				return { ok: false, state, reason: `slot ${event.cwd} already exists (${existing.phase})` };
			}
			return {
				ok: true,
				state: {
					...state,
					slots: {
						...state.slots,
						[event.cwd]: { phase: "building", activeReaders: 0, destroyed: false },
					},
				},
			};
		}
		case "build_ok": {
			const slot = state.slots[event.cwd];
			if (!slot || slot.phase !== "building") return { ok: false, state, reason: "no building slot" };
			if (state.phase !== "active") {
				const restSlots = { ...state.slots };
				delete restSlots[event.cwd];
				return { ok: true, state: { ...state, slots: restSlots } };
			}
			// Evict oldest idle ready slot ONLY AFTER new slot succeeded!
			const nextSlots: Record<string, SearchSlotState> = {
				...state.slots,
				[event.cwd]: { phase: "ready", activeReaders: 0, destroyed: false },
			};
			let nextOrder = [...state.lruOrder.filter((k) => k !== event.cwd), event.cwd];
			let evicted: string | undefined;
			const readyCount = (): number => Object.values(nextSlots).filter((s) => s.phase === "ready").length;
			if (readyCount() > MAX_SEARCH_SLOTS) {
				const candidateIdx = nextOrder.findIndex((k) => k !== event.cwd && nextSlots[k]?.phase === "ready" && nextSlots[k]!.activeReaders === 0);
				if (candidateIdx >= 0) {
					const vic = nextOrder[candidateIdx]!;
					delete nextSlots[vic];
					nextOrder = nextOrder.filter((k) => k !== vic);
					evicted = vic;
				}
			}
			return { ok: true, state: { ...state, slots: nextSlots, lruOrder: nextOrder }, evicted };
		}
		case "build_fail": {
			const slot = state.slots[event.cwd];
			if (!slot || slot.phase !== "building") return { ok: false, state, reason: "no building slot" };
			const restSlots = { ...state.slots };
			delete restSlots[event.cwd];
			return { ok: true, state: { ...state, slots: restSlots } };
		}
		case "acquire_reader": {
			if (state.phase !== "active") return { ok: false, state, reason: "search index closed" };
			const slot = state.slots[event.cwd];
			if (!slot || slot.phase !== "ready" || slot.destroyed) return { ok: false, state, reason: "slot not ready" };
			return {
				ok: true,
				state: {
					...state,
					slots: {
						...state.slots,
						[event.cwd]: { ...slot, activeReaders: slot.activeReaders + 1 },
					},
					lruOrder: [...state.lruOrder.filter((k) => k !== event.cwd), event.cwd],
				},
			};
		}
		case "release_reader": {
			const slot = state.slots[event.cwd];
			if (!slot || slot.activeReaders <= 0) return { ok: false, state, reason: "no active reader" };
			return {
				ok: true,
				state: {
					...state,
					slots: {
						...state.slots,
						[event.cwd]: { ...slot, activeReaders: slot.activeReaders - 1 },
					},
				},
			};
		}
		case "spawn_rg":
			if (state.phase !== "active") return { ok: false, state, reason: "search index closed" };
			return { ok: true, state: { ...state, activeRg: state.activeRg + 1 } };
		case "finish_rg":
			if (state.activeRg <= 0) return { ok: false, state, reason: "no active rg" };
			return { ok: true, state: { ...state, activeRg: state.activeRg - 1 } };
		case "begin_close":
			if (state.phase === "closed") return { ok: true, state };
			return { ok: true, state: { ...state, phase: "closing" } };
		case "finish_close": {
			if (state.phase !== "closing") return { ok: false, state, reason: "finish_close requires closing" };
			if (state.activeRg > 0 || Object.values(state.slots).some((s) => s.activeReaders > 0)) {
				return { ok: false, state, reason: "readers or rg still active" };
			}
			return { ok: true, state: { phase: "closed", slots: {}, lruOrder: [], activeRg: 0 } };
		}
	}
}
