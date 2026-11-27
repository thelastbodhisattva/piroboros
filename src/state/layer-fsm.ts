// Explicit discriminated-union state machine for LayerFS Branch & Working-Tree Lifecycle.
// Formally specified in specs/LayerLifecycle.tla.
//
// Models the core safety guarantees enforced by src/ws/layers.ts:
//  1. MainAlwaysExists: "main" is always present in branches.
//  2. ActiveBranchValid: activeBranch is always an existing branch.
//  3. NoDataLossOnSwitchOrRewind: switching branches or rewinding while dirty ALWAYS records
//     a safety checkpoint before materializing the target commit.
//  4. NonDestructiveConflictMerge: a conflicting merge leaves workingTree & activeBranch intact.
//  5. ProtectedBranchesImmutable: deleting "main" or the active branch is always rejected.

export const LAYER_DEFAULT_BRANCH = "main";

export type WorkingTreeStatus = "unborn" | "clean" | "dirty";

export interface LayerModelState {
	branches: Record<string, number | null>; // branchName -> head commit id (null if unborn)
	activeBranch: string;
	workingTree: WorkingTreeStatus;
	nextCommitId: number;
	safetyCommits: number;
}

export type LayerModelEvent =
	| { type: "edit_file" }
	| { type: "checkpoint" }
	| { type: "create_branch"; name: string; switchTo?: boolean }
	| { type: "switch_branch"; name: string }
	| { type: "delete_branch"; name: string }
	| { type: "rewind"; targetCommitId: number }
	| { type: "merge"; sourceBranch: string; hasConflict: boolean };

export interface LayerModelResult {
	ok: boolean;
	state: LayerModelState;
	safetySaved: boolean;
	reason?: string;
}

export function initialLayerModelState(): LayerModelState {
	return {
		branches: { [LAYER_DEFAULT_BRANCH]: null },
		activeBranch: LAYER_DEFAULT_BRANCH,
		workingTree: "unborn",
		nextCommitId: 1,
		safetyCommits: 0,
	};
}

/** Pure deterministic transition function matching specs/LayerLifecycle.tla 1:1. */
export function transitionLayerModel(state: LayerModelState, event: LayerModelEvent): LayerModelResult {
	switch (event.type) {
		case "edit_file": {
			if (state.workingTree === "unborn") {
				return { ok: true, state, safetySaved: false };
			}
			return {
				ok: true,
				state: { ...state, workingTree: "dirty" },
				safetySaved: false,
			};
		}

		case "checkpoint": {
			if (state.workingTree === "clean") {
				return { ok: true, state, safetySaved: false };
			}
			const commitId = state.nextCommitId;
			return {
				ok: true,
				state: {
					...state,
					branches: { ...state.branches, [state.activeBranch]: commitId },
					workingTree: "clean",
					nextCommitId: commitId + 1,
				},
				safetySaved: false,
			};
		}

		case "create_branch": {
			if (event.name in state.branches) {
				return { ok: false, state, safetySaved: false, reason: "branch already exists" };
			}
			const branches = { ...state.branches };
			let nextCommitId = state.nextCommitId;
			let workingTree = state.workingTree;
			let safetyCommits = state.safetyCommits;
			let safetySaved = false;
			let head = branches[state.activeBranch] ?? null;
			const switchTo = event.switchTo !== false;
			if (head === null) {
				head = nextCommitId++;
				branches[state.activeBranch] = head;
				workingTree = "clean";
			} else if (switchTo && workingTree === "dirty") {
				head = nextCommitId++;
				branches[state.activeBranch] = head;
				workingTree = "clean";
				safetyCommits += 1;
				safetySaved = true;
			}
			branches[event.name] = head;
			return {
				ok: true,
				state: {
					...state,
					branches,
					activeBranch: switchTo ? event.name : state.activeBranch,
					workingTree,
					nextCommitId,
					safetyCommits,
				},
				safetySaved,
			};
		}

		case "switch_branch": {
			if (!(event.name in state.branches)) {
				return { ok: false, state, safetySaved: false, reason: "branch does not exist" };
			}
			if (event.name === state.activeBranch) {
				return { ok: true, state, safetySaved: false };
			}
			const branches = { ...state.branches };
			let nextCommitId = state.nextCommitId;
			let safetyCommits = state.safetyCommits;
			let safetySaved = false;
			// Safety guarantee: dirty edits on previous branch are ALWAYS auto-saved before switching.
			if (state.workingTree === "dirty") {
				branches[state.activeBranch] = nextCommitId++;
				safetyCommits += 1;
				safetySaved = true;
			}
			const targetHead = branches[event.name] ?? null;
			return {
				ok: true,
				state: {
					...state,
					branches,
					activeBranch: event.name,
					workingTree: targetHead === null ? "unborn" : "clean",
					nextCommitId,
					safetyCommits,
				},
				safetySaved,
			};
		}

		case "delete_branch": {
			if (event.name === LAYER_DEFAULT_BRANCH) {
				return { ok: false, state, safetySaved: false, reason: "cannot delete default branch" };
			}
			if (event.name === state.activeBranch) {
				return { ok: false, state, safetySaved: false, reason: "cannot delete active branch" };
			}
			if (!(event.name in state.branches)) {
				return { ok: false, state, safetySaved: false, reason: "branch does not exist" };
			}
			const branches = { ...state.branches };
			delete branches[event.name];
			return {
				ok: true,
				state: { ...state, branches },
				safetySaved: false,
			};
		}

		case "rewind": {
			if (event.targetCommitId < 1 || event.targetCommitId >= state.nextCommitId) {
				return { ok: false, state, safetySaved: false, reason: "commit not found" };
			}
			const branches = { ...state.branches };
			let nextCommitId = state.nextCommitId;
			let safetyCommits = state.safetyCommits;
			let safetySaved = false;
			if (state.workingTree === "dirty") {
				branches[state.activeBranch] = nextCommitId++;
				safetyCommits += 1;
				safetySaved = true;
			}
			// Rewind records a new commit so even rewind itself is reversible.
			branches[state.activeBranch] = nextCommitId++;
			return {
				ok: true,
				state: {
					...state,
					branches,
					workingTree: "clean",
					nextCommitId,
					safetyCommits,
				},
				safetySaved,
			};
		}

		case "merge": {
			if (event.sourceBranch === state.activeBranch) {
				return { ok: false, state, safetySaved: false, reason: "cannot merge active branch into itself" };
			}
			const sourceHead = state.branches[event.sourceBranch];
			if (sourceHead === undefined || sourceHead === null) {
				return { ok: false, state, safetySaved: false, reason: "source branch missing or unborn" };
			}
			const branches = { ...state.branches };
			let nextCommitId = state.nextCommitId;
			let safetyCommits = state.safetyCommits;
			let safetySaved = false;
			let workingTree = state.workingTree;
			if (workingTree === "dirty") {
				branches[state.activeBranch] = nextCommitId++;
				safetyCommits += 1;
				safetySaved = true;
				workingTree = "clean";
			}
			if (event.hasConflict) {
				// Non-destructive refusal: active branch head is NOT mutated by the failed merge.
				return {
					ok: false,
					state: { ...state, branches, workingTree, nextCommitId, safetyCommits },
					safetySaved,
					reason: "merge conflicts detected",
				};
			}
			if (branches[state.activeBranch] !== sourceHead) {
				branches[state.activeBranch] = nextCommitId++;
			}
			return {
				ok: true,
				state: {
					...state,
					branches,
					workingTree: "clean",
					nextCommitId,
					safetyCommits,
				},
				safetySaved,
			};
		}
	}
}

/** Runtime assertion of all specs/LayerLifecycle.tla safety invariants. */
export function checkLayerModelInvariants(state: LayerModelState): boolean {
	if (!(LAYER_DEFAULT_BRANCH in state.branches)) return false;
	if (!(state.activeBranch in state.branches)) return false;
	if (state.nextCommitId < 1 || state.safetyCommits < 0) return false;
	const activeHead = state.branches[state.activeBranch];
	if (activeHead === null && state.workingTree !== "unborn") return false;
	if (activeHead !== null && state.workingTree === "unborn") return false;
	for (const head of Object.values(state.branches)) {
		if (head !== null && (head < 1 || head >= state.nextCommitId)) return false;
	}
	return true;
}
