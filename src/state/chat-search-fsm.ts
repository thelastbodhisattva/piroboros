// Explicit discriminated-union state machine for Chat Search (src/tui/app.ts & src/web-ui.ts).
// Formally specified in specs/ChatSearch.tla.
//
// Invariants enforced by construction:
//  1. ClosedIsClean: when kind === "closed", there is no active query or stale match cursor.
//  2. ActiveIndexInBounds: when kind === "matched", 0 <= activeIndex < matchKeys.length.
//  3. QueryConsistency: when kind === "no_matches" | "matched", query.trim() !== "".
//  4. StableKeyTracking: when lines update mid-search, the active match key is preserved if still present.

export type ChatSearchState =
	| { kind: "closed"; filterOnly: boolean }
	| { kind: "empty"; filterOnly: boolean }
	| { kind: "no_matches"; query: string; filterOnly: boolean }
	| { kind: "matched"; query: string; filterOnly: boolean; matchKeys: readonly string[]; activeIndex: number };

export type ChatSearchEvent =
	| { type: "open" }
	| { type: "close" }
	| { type: "set-query"; query: string; matchKeys: readonly string[] }
	| { type: "sync-matches"; matchKeys: readonly string[] }
	| { type: "step"; dir: "next" | "prev" }
	| { type: "select-key"; key: string }
	| { type: "toggle-filter" }
	| { type: "set-filter"; filterOnly: boolean };

export function initialChatSearchState(filterOnly = true): ChatSearchState {
	return { kind: "closed", filterOnly };
}

export function isChatSearchOpen(state: ChatSearchState): boolean {
	return state.kind !== "closed";
}

export function chatSearchQuery(state: ChatSearchState): string {
	return state.kind === "no_matches" || state.kind === "matched" ? state.query : "";
}

export function chatSearchActiveKey(state: ChatSearchState): string | undefined {
	return state.kind === "matched" ? state.matchKeys[state.activeIndex] : undefined;
}

export function resolveWithMatches(
	query: string,
	filterOnly: boolean,
	matchKeys: readonly string[],
	preferredKey?: string,
	fallbackIndex = 0,
): ChatSearchState {
	if (query.trim() === "") {
		return { kind: "empty", filterOnly };
	}
	if (matchKeys.length === 0) {
		return { kind: "no_matches", query, filterOnly };
	}
	let activeIndex = fallbackIndex;
	if (preferredKey !== undefined) {
		const idx = matchKeys.indexOf(preferredKey);
		if (idx >= 0) activeIndex = idx;
	}
	if (activeIndex < 0 || activeIndex >= matchKeys.length) {
		activeIndex = 0;
	}
	return {
		kind: "matched",
		query,
		filterOnly,
		matchKeys: [...matchKeys],
		activeIndex,
	};
}

/** Pure deterministic transition function matching specs/ChatSearch.tla 1:1. */
export function transitionChatSearch(state: ChatSearchState, event: ChatSearchEvent): ChatSearchState {
	switch (event.type) {
		case "open": {
			if (state.kind !== "closed") return state;
			return { kind: "empty", filterOnly: state.filterOnly };
		}
		case "close": {
			if (state.kind === "closed") return state;
			return { kind: "closed", filterOnly: state.filterOnly };
		}
		case "set-query": {
			if (state.kind === "closed") return state;
			return resolveWithMatches(event.query, state.filterOnly, event.matchKeys, undefined, 0);
		}
		case "sync-matches": {
			if (state.kind === "closed" || state.kind === "empty") return state;
			const prevKey = state.kind === "matched" ? state.matchKeys[state.activeIndex] : undefined;
			const prevIdx = state.kind === "matched" ? state.activeIndex : 0;
			return resolveWithMatches(state.query, state.filterOnly, event.matchKeys, prevKey, prevIdx);
		}
		case "step": {
			if (state.kind !== "matched") return state;
			const total = state.matchKeys.length;
			const nextIndex =
				event.dir === "next"
					? (state.activeIndex + 1) % total
					: (state.activeIndex - 1 + total) % total;
			return { ...state, activeIndex: nextIndex };
		}
		case "select-key": {
			if (state.kind !== "matched") return state;
			const idx = state.matchKeys.indexOf(event.key);
			if (idx < 0 || idx === state.activeIndex) return state;
			return { ...state, activeIndex: idx };
		}
		case "toggle-filter": {
			if (state.kind === "closed") return state;
			return { ...state, filterOnly: !state.filterOnly };
		}
		case "set-filter": {
			if (state.kind === "closed") return { kind: "closed", filterOnly: event.filterOnly };
			return { ...state, filterOnly: event.filterOnly };
		}
	}
}

/** Runtime assertion of all specs/ChatSearch.tla safety invariants. */
export function checkChatSearchInvariants(state: ChatSearchState): boolean {
	if (state.kind === "closed" || state.kind === "empty") return true;
	if (state.query.trim() === "") return false;
	if (state.kind === "matched") {
		if (state.matchKeys.length === 0) return false;
		if (!Number.isInteger(state.activeIndex) || state.activeIndex < 0 || state.activeIndex >= state.matchKeys.length) {
			return false;
		}
	}
	return true;
}
