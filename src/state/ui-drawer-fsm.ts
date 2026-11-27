/**
 * Explicit UiDrawerSync FSM (mirrors specs/UiDrawerSync.tla).
 * Note: runtime function bodies MUST remain pure ES2022 JS (no TypeScript-only
 * syntax inside bodies) because `src/web-ui.ts` embeds them directly via `.toString()`.
 *
 * Enforces:
 * - DrawerMutualExclusion: at most one drawer (`none | appearance | layers`) is open.
 * - MonotonicDrawerSeq: stale async `/api/layers` or `/api/layers/diff` responses with older
 *   request sequence numbers are ignored instead of overwriting newer UI state.
 * - DiffCoherentWithMutation: completing any branch/checkpoint/switch/rewind/merge/delete mutation
 *   bumps `mutationSeq` and invalidates stale diffs.
 * - DragPreserved: server-pushed appearance snapshots never clobber active slider drag/dirty edits.
 * - ResyncEventuallyRecovers: error settlement always clears `busy` so drawers never wedge.
 */

export type UiDrawerName = "none" | "appearance" | "layers";
export type UiAsyncStatus = "idle" | "loading" | "ready" | "error";

export interface UiDrawerSyncState {
	activeDrawer: UiDrawerName;
	layersBusy: boolean;
	layersStatus: UiAsyncStatus;
	layersSeq: number;
	activeLayersReqSeq: number;
	diffSeq: number;
	activeDiffReqSeq: number;
	diffValid: boolean;
	mutationSeq: number;
	appearanceDragging: boolean;
	appearanceDirty: boolean;
	acceptServerAppearance: boolean;
}

export type UiDrawerEvent =
	| { type: "open-appearance" }
	| { type: "close-appearance" }
	| { type: "open-layers" }
	| { type: "close-layers" }
	| { type: "drag-start" }
	| { type: "drag-end" }
	| { type: "appearance-commit-start" }
	| { type: "appearance-commit-done" }
	| { type: "server-appearance" }
	| { type: "layers-fetch-start" }
	| { type: "layers-fetch-ok"; reqSeq: number }
	| { type: "layers-fetch-err"; reqSeq: number }
	| { type: "diff-fetch-start" }
	| { type: "diff-fetch-ok"; reqSeq: number; mutationSeq: number }
	| { type: "diff-fetch-err"; reqSeq: number }
	| { type: "layers-mutate-start" }
	| { type: "layers-mutate-done"; ok: boolean }
	| { type: "hide-diff" };

export function initialUiDrawerState(): UiDrawerSyncState {
	return {
		activeDrawer: "none",
		layersBusy: false,
		layersStatus: "idle",
		layersSeq: 0,
		activeLayersReqSeq: 0,
		diffSeq: 0,
		activeDiffReqSeq: 0,
		diffValid: false,
		mutationSeq: 0,
		appearanceDragging: false,
		appearanceDirty: false,
		acceptServerAppearance: true,
	};
}

export function transitionUiDrawer(state: UiDrawerSyncState, event: UiDrawerEvent): UiDrawerSyncState {
	switch (event.type) {
		case "open-appearance":
			return {
				...state,
				activeDrawer: "appearance",
				acceptServerAppearance: false,
			};
		case "close-appearance":
			return {
				...state,
				activeDrawer: state.activeDrawer === "appearance" ? "none" : state.activeDrawer,
				appearanceDragging: false,
				appearanceDirty: false,
				acceptServerAppearance: true,
			};
		case "open-layers":
			return {
				...state,
				activeDrawer: "layers",
				diffValid: false,
				appearanceDragging: false,
				appearanceDirty: false,
				acceptServerAppearance: true,
			};
		case "close-layers":
			return {
				...state,
				activeDrawer: state.activeDrawer === "layers" ? "none" : state.activeDrawer,
				diffValid: false,
			};
		case "drag-start":
			return {
				...state,
				appearanceDragging: true,
				appearanceDirty: true,
				acceptServerAppearance: false,
			};
		case "drag-end":
			return {
				...state,
				appearanceDragging: false,
				acceptServerAppearance: false,
			};
		case "appearance-commit-start":
			return {
				...state,
				appearanceDragging: false,
				appearanceDirty: false,
				acceptServerAppearance: false,
			};
		case "appearance-commit-done":
			return {
				...state,
				appearanceDragging: false,
				appearanceDirty: false,
				acceptServerAppearance: true,
			};
		case "server-appearance": {
			const accept = !state.appearanceDragging && !state.appearanceDirty;
			return {
				...state,
				acceptServerAppearance: accept,
			};
		}
		case "layers-fetch-start": {
			const nextSeq = state.layersSeq + 1;
			return {
				...state,
				layersSeq: nextSeq,
				activeLayersReqSeq: nextSeq,
				layersBusy: true,
				layersStatus: "loading",
			};
		}
		case "layers-fetch-ok":
			if (event.reqSeq !== state.activeLayersReqSeq) return state;
			return {
				...state,
				layersBusy: false,
				layersStatus: "ready",
			};
		case "layers-fetch-err":
			if (event.reqSeq !== state.activeLayersReqSeq) return state;
			return {
				...state,
				layersBusy: false,
				layersStatus: "error",
			};
		case "diff-fetch-start": {
			const nextSeq = state.diffSeq + 1;
			return {
				...state,
				diffSeq: nextSeq,
				activeDiffReqSeq: nextSeq,
				diffValid: false,
			};
		}
		case "diff-fetch-ok":
			if (event.reqSeq !== state.activeDiffReqSeq || event.mutationSeq !== state.mutationSeq) {
				return state;
			}
			return {
				...state,
				diffValid: true,
			};
		case "diff-fetch-err":
			if (event.reqSeq !== state.activeDiffReqSeq) return state;
			return {
				...state,
				diffValid: false,
			};
		case "hide-diff":
			return {
				...state,
				diffValid: false,
			};
		case "layers-mutate-start": {
			const nextSeq = state.layersSeq + 1;
			const nextDiffSeq = state.diffSeq + 1;
			return {
				...state,
				layersSeq: nextSeq,
				activeLayersReqSeq: nextSeq,
				diffSeq: nextDiffSeq,
				activeDiffReqSeq: nextDiffSeq,
				layersBusy: true,
				layersStatus: "loading",
				diffValid: false,
				mutationSeq: state.mutationSeq + 1,
			};
		}
		case "layers-mutate-done":
			return {
				...state,
				layersBusy: false,
				layersStatus: event.ok ? "ready" : "error",
				diffValid: false,
				mutationSeq: event.ok ? state.mutationSeq + 1 : state.mutationSeq,
			};
		default:
			return state;
	}
}
