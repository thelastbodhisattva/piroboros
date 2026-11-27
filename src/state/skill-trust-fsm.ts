/**
 * Explicit FSM for project skill integrity & trust enforcement.
 * Matches `specs/SkillTrust.tla` 1:1.
 */

import { canonicalize, isInside } from "../paths.ts";

export type SkillTrustPhase =
	| "unverified"
	| "integrity_blocked"
	| "pending_review"
	| "trusted"
	| "declined";

export interface SkillTrustEntry {
	cwd: string;
	file: string;
	sha256: string;
	trusted: boolean;
}

export interface SkillTrustState {
	phase: SkillTrustPhase;
	integrityValid: boolean;
	entries: Record<string, SkillTrustEntry>;
}

export type SkillTrustEvent =
	| { type: "load_store"; integrityValid: boolean; entries: Record<string, SkillTrustEntry> }
	| { type: "evaluate_skill"; cwd: string; file: string; sha256: string }
	| { type: "record_answer"; cwd: string; file: string; sha256: string; trusted: boolean };

export interface SkillTrustResult {
	ok: boolean;
	state: SkillTrustState;
	decision?: SkillTrustPhase;
	reason?: string;
}

const foldPath = (p: string): string => (process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p);

/** Scopes trust records strictly by `(canonicalCwd, canonicalFile)` so a project skill symlinked across repos cannot inherit trust. */
export function skillTrustKey(cwd: string, file: string): string {
	const canonCwd = canonicalize(cwd);
	return `${foldPath(canonCwd)}\0${foldPath(canonicalize(file, canonCwd))}`;
}

export function initialSkillTrustState(): SkillTrustState {
	return {
		phase: "unverified",
		integrityValid: false,
		entries: {},
	};
}

export function evaluateSkillDecision(
	state: SkillTrustState,
	cwd: string,
	file: string,
	sha256: string,
): { decision: SkillTrustPhase; reason?: string } {
	if (!state.integrityValid) {
		return { decision: "integrity_blocked", reason: "skills-trust integrity check failed" };
	}
	const canonCwd = canonicalize(cwd);
	const canonFile = canonicalize(file, canonCwd);
	if (!isInside(canonCwd, canonFile)) {
		return { decision: "integrity_blocked", reason: "project skill resolves outside working directory" };
	}
	const key = `${foldPath(canonCwd)}\0${foldPath(canonFile)}`;
	const entry = state.entries[key];
	if (!entry || entry.sha256 !== sha256) {
		return { decision: "pending_review" };
	}
	return { decision: entry.trusted ? "trusted" : "declined" };
}

/** Verifies at read-tool time that an approved skill file's live on-disk SHA-256 matches its approved hash. */
export function verifySkillReadHash(
	approvedFiles: ReadonlyArray<{ file: string; hash: string }>,
	targetCanonicalPath: string,
	currentDiskHash: string | undefined,
): { allowed: boolean; reason?: string } {
	const targetFold = foldPath(targetCanonicalPath);
	const match = approvedFiles.find((s) => foldPath(canonicalize(s.file)) === targetFold);
	if (!match) return { allowed: true };
	if (currentDiskHash === undefined || currentDiskHash !== match.hash) {
		return {
			allowed: false,
			reason: "this SKILL.md changed on disk after it was approved; run /reload before reading it",
		};
	}
	return { allowed: true };
}

export function transitionSkillTrust(
	state: SkillTrustState,
	event: SkillTrustEvent,
): SkillTrustResult {
	switch (event.type) {
		case "load_store": {
			if (!event.integrityValid) {
				return {
					ok: false,
					state: {
						phase: "integrity_blocked",
						integrityValid: false,
						entries: {},
					},
					decision: "integrity_blocked",
					reason: "skills-trust.json failed integrity verification (fail closed)",
				};
			}
			return {
				ok: true,
				state: {
					phase: "unverified",
					integrityValid: true,
					entries: { ...event.entries },
				},
			};
		}

		case "evaluate_skill": {
			const res = evaluateSkillDecision(state, event.cwd, event.file, event.sha256);
			return {
				ok: res.decision !== "integrity_blocked",
				state: { ...state, phase: res.decision },
				decision: res.decision,
				...(res.reason === undefined ? {} : { reason: res.reason }),
			};
		}

		case "record_answer": {
			if (!state.integrityValid) {
				return {
					ok: false,
					state,
					decision: "integrity_blocked",
					reason: "cannot record skill trust while integrity check is blocked",
				};
			}
			const canonCwd = canonicalize(event.cwd);
			const canonFile = canonicalize(event.file, canonCwd);
			if (!isInside(canonCwd, canonFile)) {
				return {
					ok: false,
					state,
					decision: "integrity_blocked",
					reason: "refusing to trust project skill outside working directory",
				};
			}
			const key = `${foldPath(canonCwd)}\0${foldPath(canonFile)}`;
			const entries = {
				...state.entries,
				[key]: { cwd: canonCwd, file: canonFile, sha256: event.sha256, trusted: event.trusted },
			};
			const phase: SkillTrustPhase = event.trusted ? "trusted" : "declined";
			return {
				ok: true,
				state: { phase, integrityValid: true, entries },
				decision: phase,
			};
		}
	}
}
