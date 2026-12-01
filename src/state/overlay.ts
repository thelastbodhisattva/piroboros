// Explicit state machine for SetupOverlay request driver.
// Formally verified by specs/SetupOverlay.tla (TLC 2.19).
//
// Invariants enforced by construction:
//  1. AtMostOneActive: at most one overlay request is active at any instant.
//  2. NoOrphanedRequests: opening a new request while one is active explicitly rejects
//     the superseded request before activating the new one (never leaks hanging Promises).
//  3. PreAbortedNeverOpens: opening with an already-aborted AbortSignal rejects immediately
//     without disturbing the active request.
//  4. NoDoubleSettlement: monotonic reqId + settled guard ensures every request settles once.
//  5. Two-step Escape on filtered Choose: first Escape clears filter, second cancels.

import { SetupCancelled, type Option } from "../setup.ts";
import { filterByLabel } from "../tui/viewport.ts";

export type OverlayRequest =
	| {
			kind: "choose";
			reqId: number;
			title: string;
			options: readonly Option[];
			filter: string;
			index: number;
			offset: number;
			resolve(id: string): void;
			reject(error: Error): void;
	  }
	| {
			kind: "secret" | "text";
			reqId: number;
			message: string;
			value: string;
			placeholder?: string;
			resolve(value: string): void;
			reject(error: Error): void;
	  }
	| {
			kind: "confirm";
			reqId: number;
			message: string;
			value: boolean;
			resolve(value: boolean): void;
			reject(error: Error): void;
	  };

export type OverlayOpenSpec =
	| { kind: "choose"; title: string; options: readonly Option[]; defaultId?: string }
	| { kind: "secret"; message: string; placeholder?: string; signal?: AbortSignal }
	| { kind: "text"; message: string; initial?: string; placeholder?: string; signal?: AbortSignal }
	| { kind: "confirm"; message: string; defaultValue: boolean };

export type OverlayState =
	| { tag: "idle"; request: undefined }
	| { tag: "active"; request: OverlayRequest };

export class OverlayMachine {
	private nextId = 1;
	private current: OverlayRequest | undefined;
	private readonly onChange: () => void;
	private readonly onCancel?: () => void;

	constructor(onChange: () => void, onCancel?: () => void) {
		this.onChange = onChange;
		this.onCancel = onCancel;
	}

	state(): OverlayState {
		return this.current === undefined
			? { tag: "idle", request: undefined }
			: { tag: "active", request: this.current };
	}

	request(): OverlayRequest | undefined {
		return this.current;
	}

	/** Open a new request, enforcing PreAbortedNeverOpens and NoOrphanedRequests. */
	open<T>(spec: OverlayOpenSpec): Promise<T> {
		const signal = spec.kind === "secret" || spec.kind === "text" ? spec.signal : undefined;
		// Invariant: PreAbortedNeverOpens — do not touch active request or leak a hanging promise.
		if (signal?.aborted === true) {
			return Promise.reject(new SetupCancelled());
		}

		const reqId = this.nextId++;

		// Invariant: NoOrphanedRequests — explicitly reject any superseded active request.
		if (this.current !== undefined) {
			const previous = this.current;
			this.current = undefined;
			previous.reject(new SetupCancelled());
		}

		return new Promise<T>((rawResolve, rawReject) => {
			let settled = false;
			let onAbort: (() => void) | undefined;

			const cleanup = (): void => {
				if (signal !== undefined && onAbort !== undefined) {
					signal.removeEventListener("abort", onAbort);
				}
			};

			const settleResolve = (value: T): void => {
				if (settled) return;
				settled = true;
				cleanup();
				if (this.current?.reqId === reqId) {
					this.current = undefined;
					this.onChange();
				}
				rawResolve(value);
			};

			const settleReject = (error: Error): void => {
				if (settled) return;
				settled = true;
				cleanup();
				if (this.current?.reqId === reqId) {
					this.current = undefined;
					this.onChange();
				}
				rawReject(error);
			};

			let req: OverlayRequest;
			if (spec.kind === "choose") {
				const index = Math.max(0, spec.options.findIndex((o) => o.id === spec.defaultId));
				req = {
					kind: "choose",
					reqId,
					title: spec.title,
					options: spec.options,
					filter: "",
					index,
					offset: 0,
					resolve: settleResolve as (id: string) => void,
					reject: settleReject,
				};
			} else if (spec.kind === "confirm") {
				req = {
					kind: "confirm",
					reqId,
					message: spec.message,
					value: spec.defaultValue,
					resolve: settleResolve as (value: boolean) => void,
					reject: settleReject,
				};
			} else {
				req = {
					kind: spec.kind,
					reqId,
					message: spec.message,
					value: spec.kind === "text" ? (spec.initial ?? "") : "",
					...(spec.placeholder === undefined ? {} : { placeholder: spec.placeholder }),
					resolve: settleResolve as (value: string) => void,
					reject: settleReject,
				};
			}

			this.current = req;
			if (signal !== undefined) {
				onAbort = () => {
					if (this.current?.reqId === reqId) {
						settleReject(new SetupCancelled());
					}
				};
				signal.addEventListener("abort", onAbort, { once: true });
			}
			this.onChange();
		});
	}

	submit(): void {
		const r = this.current;
		if (r === undefined) return;
		if (r.kind === "choose") {
			const visible = filterByLabel(r.options, r.filter);
			const option = visible[r.index];
			if (option !== undefined && option.disabled === undefined) {
				r.resolve(option.id);
			}
		} else {
			r.resolve(r.value as never);
		}
	}

	escape(): void {
		const r = this.current;
		if (r?.kind === "choose" && r.filter !== "") {
			r.filter = "";
			r.index = 0;
			r.offset = 0;
			this.onChange();
			return;
		}
		if (r === undefined) {
			this.onCancel?.();
		} else {
			r.reject(new SetupCancelled());
		}
	}

	cancelAll(): void {
		this.onCancel?.();
		this.current?.reject(new SetupCancelled());
	}
}
