/**
 * Explicit FSM for HTTPS web fetch hops, peer verification, bounded streaming & settlement.
 * Matches `specs/WebFetchLifecycle.tla` 1:1.
 */

export type WebFetchPhase =
	| "idle"
	| "validating_url"
	| "connecting"
	| "peer_verified"
	| "streaming"
	| "settled_ok"
	| "settled_error"
	| "aborted";

export interface WebFetchLifecycleState {
	phase: WebFetchPhase;
	redirects: number;
	maxRedirects: number;
	bytesRead: number;
	maxBytes: number;
	peerVerified: boolean;
}

export type WebFetchLifecycleEvent =
	| { type: "begin_request" }
	| { type: "url_valid" }
	| { type: "peer_verified" }
	| { type: "redirect" }
	| { type: "stream_chunk"; bytes: number }
	| { type: "complete_ok" }
	| { type: "fail" }
	| { type: "abort" };

export interface WebFetchTransitionResult {
	ok: boolean;
	state: WebFetchLifecycleState;
	reason?: string;
}

export function initialWebFetchLifecycleState(maxRedirects = 5, maxBytes = 2 * 1024 * 1024): WebFetchLifecycleState {
	return {
		phase: "idle",
		redirects: 0,
		maxRedirects,
		bytesRead: 0,
		maxBytes,
		peerVerified: false,
	};
}

export function isWebFetchTerminal(phase: WebFetchPhase): boolean {
	return phase === "settled_ok" || phase === "settled_error" || phase === "aborted";
}

export function transitionWebFetchLifecycle(
	state: WebFetchLifecycleState,
	event: WebFetchLifecycleEvent,
): WebFetchTransitionResult {
	if (isWebFetchTerminal(state.phase)) {
		return { ok: false, state, reason: `SingleSettlement: request already terminated in ${state.phase}` };
	}

	switch (event.type) {
		case "begin_request": {
			if (state.phase !== "idle") return { ok: false, state, reason: "already active" };
			return {
				ok: true,
				state: { ...state, phase: "validating_url", peerVerified: false, bytesRead: 0 },
			};
		}

		case "url_valid": {
			if (state.phase !== "validating_url") return { ok: false, state, reason: "must validate URL first" };
			return { ok: true, state: { ...state, phase: "connecting", peerVerified: false } };
		}

		case "peer_verified": {
			if (state.phase !== "connecting") return { ok: false, state, reason: "must be connecting to verify peer" };
			return { ok: true, state: { ...state, phase: "peer_verified", peerVerified: true } };
		}

		case "redirect": {
			if (state.phase !== "peer_verified") return { ok: false, state, reason: "must verify peer before reading redirect" };
			if (state.redirects + 1 > state.maxRedirects) {
				return { ok: false, state: { ...state, phase: "settled_error" }, reason: "BoundedHopsAndBytes: too many redirects" };
			}
			return {
				ok: true,
				state: { ...state, phase: "validating_url", redirects: state.redirects + 1, peerVerified: false },
			};
		}

		case "stream_chunk": {
			if (state.phase !== "peer_verified" && state.phase !== "streaming") {
				return { ok: false, state, reason: "PeerVerifiedBeforeBody: cannot read response body before peer check" };
			}
			const nextBytes = state.bytesRead + Math.max(0, Math.floor(event.bytes));
			if (nextBytes > state.maxBytes) {
				return { ok: false, state: { ...state, phase: "settled_error" }, reason: "BoundedHopsAndBytes: response byte cap exceeded" };
			}
			return { ok: true, state: { ...state, phase: "streaming", bytesRead: nextBytes } };
		}

		case "complete_ok": {
			if (state.phase !== "peer_verified" && state.phase !== "streaming") {
				return { ok: false, state, reason: "cannot settle OK before response received" };
			}
			return { ok: true, state: { ...state, phase: "settled_ok" } };
		}

		case "fail": {
			return { ok: true, state: { ...state, phase: "settled_error" } };
		}

		case "abort": {
			return { ok: true, state: { ...state, phase: "aborted" } };
		}
	}
}
