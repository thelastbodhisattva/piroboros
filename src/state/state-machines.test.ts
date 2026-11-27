import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BroadcastCoordinator, maxDirty, scheduleBroadcastPhase, type PatchMessage } from "./broadcast.ts";
import { SerialLoopController, transitionTurnLoop, isLoopStopped, isLoopSubscribed, isLoopRunning } from "./turn-loop.ts";
import { OverlayMachine } from "./overlay.ts";
import { applyNodeSettlement, breakerReason, effectiveConcurrencyCap, evaluateBreaker, selectDispatchKeys, type CompactorQueueView } from "./compactor-fsm.ts";
import { activeUiOwner, resolveEscapeAction, transitionHistory, type HistoryModeState } from "./input-fsm.ts";
import { computeSnapshotPatch, indexSnapshot, type IndexedSnapshot } from "../web-perf.ts";
import { SetupCancelled } from "../setup.ts";
import { applyOverlay, buildFrame, createSetupDriver, overlayKey } from "../tui/setup.ts";
import { sanitizeTerminal } from "../tui/sanitize.ts";
import stringWidth from "string-width";

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("1. BroadcastCoordinator (specs/BroadcastCoordinator.tla)", () => {
	it("enforces DirtyLevel lattice ordering: clean < meta < durable", () => {
		assert.equal(maxDirty("clean", "clean"), "clean");
		assert.equal(maxDirty("clean", "meta"), "meta");
		assert.equal(maxDirty("meta", "clean"), "meta");
		assert.equal(maxDirty("meta", "durable"), "durable");
		assert.equal(maxDirty("durable", "meta"), "durable");
	});

	it("enforces single-flight scheduleBroadcastPhase transitions", () => {
		assert.equal(scheduleBroadcastPhase("idle", false), "timer");
		assert.equal(scheduleBroadcastPhase("idle", true), "microtask");
		assert.equal(scheduleBroadcastPhase("timer", true), "microtask");
		assert.equal(scheduleBroadcastPhase("timer", false), "timer");
		assert.equal(scheduleBroadcastPhase("microtask", false), "microtask");
		assert.equal(scheduleBroadcastPhase("flushing", true), "flushing_pending");
		assert.equal(scheduleBroadcastPhase("flushing_pending", false), "flushing_pending");
	});

	it("regression: joining 2nd SSE client mid-mutation NEVER drops updates for 1st client", async () => {
		let rev = 0;
		let counter = 1;
		const frames = new Map<string, Array<{ t: string; rev: number; b?: number; p?: Record<string, unknown>; s?: Record<string, unknown> }>>();
		const push = (id: string, frame: string): boolean => {
			if (!frame.startsWith("data: ")) return true;
			const msg = JSON.parse(frame.slice(6).trim());
			const list = frames.get(id) ?? [];
			list.push(msg);
			frames.set(id, list);
			return true;
		};

		const coord = new BroadcastCoordinator<IndexedSnapshot, string>({
			minIntervalMs: 50,
			build: async () => indexSnapshot(++rev, { counter }),
			diff: (prev: Parameters<typeof computeSnapshotPatch>[0], next: Parameters<typeof computeSnapshotPatch>[1]) => computeSnapshotPatch(prev, next),
			send: push,
		});

		// Client 1 connects at rev 1 (counter = 1)
		await coord.connect("c1", -1);
		assert.equal(frames.get("c1")?.length, 1);
		assert.equal(frames.get("c1")![0]!.t, "f");
		assert.equal(frames.get("c1")![0]!.rev, 1);

		// Mutation arrives (non-immediate, so scheduled on timer)
		counter = 2;
		coord.markDirty("durable", false);

		// BEFORE timer fires, Client 2 connects!
		// Buggy code previously did `lastBroadcastSnapshot = current`, clobbering Client 1's baseline!
		await coord.connect("c2", -1);
		await tick(25);

		// Client 2 got full rev 2 immediately; Client 1 MUST also receive rev 2 with baseRev b === 1!
		const c1Msgs = frames.get("c1") ?? [];
		const c2Msgs = frames.get("c2") ?? [];
		assert.equal(c2Msgs.at(-1)?.rev, 2);
		assert.equal(c1Msgs.at(-1)?.rev, 2, "Client 1 must never lose the counter=2 update");
		assert.equal(c1Msgs.at(-1)?.t, "p");
		assert.equal(c1Msgs.at(-1)?.b, 1, "Patch baseRev must match Client 1's previous rev");
		assert.deepEqual(c1Msgs.at(-1)?.p, { counter: 2 });

		coord.close();
	});

	it("regression: mid-flight invalidation during async build NEVER marks state clean or overlaps flushes", async () => {
		let rev = 0;
		let val = "v1";
		let activeBuilds = 0;
		let maxConcurrentFlushes = 0;
		let releaseBuild!: () => void;
		let buildCount = 0;
		const received: Array<{ t: string; rev: number; b?: number; p?: Record<string, unknown>; s?: Record<string, unknown> }> = [];

		const coord = new BroadcastCoordinator<IndexedSnapshot, string>({
			minIntervalMs: 1,
			build: async () => {
				buildCount += 1;
				activeBuilds += 1;
				maxConcurrentFlushes = Math.max(maxConcurrentFlushes, coord.state().activeFlushes);
				if (buildCount === 2) {
					await new Promise<void>((r) => {
						releaseBuild = r;
					});
				}
				const snap = indexSnapshot(++rev, { val });
				activeBuilds -= 1;
				return snap;
			},
			diff: (prev: Parameters<typeof computeSnapshotPatch>[0], next: Parameters<typeof computeSnapshotPatch>[1]) => computeSnapshotPatch(prev, next),
			send: (_c, frame) => {
				if (frame.startsWith("data: ")) received.push(JSON.parse(frame.slice(6).trim()));
				return true;
			},
		});

		await coord.connect("c1", -1);
		assert.equal(received.at(-1)?.rev, 1);

		// Start build #2 with val = "v2"
		val = "v2";
		coord.markDirty("meta", true);
		await tick(5);
		assert.equal(coord.state().phase, "flushing");
		assert.equal(coord.state().activeFlushes, 1);

		// While build #2 is paused mid-flight, mutate to "v3"!
		val = "v3";
		coord.markDirty("durable", true);
		assert.equal(coord.state().phase, "flushing_pending");
		assert.equal(coord.state().dirty, "durable");

		// Release build #2: must NOT mark dirty="clean" and must automatically trigger build #3!
		releaseBuild();
		await tick(25);

		assert.equal(activeBuilds, 0);
		assert.ok(maxConcurrentFlushes <= 1, "SingleFlightFlush invariant violated");
		assert.equal(coord.state().dirty, "clean");
		assert.equal(coord.state().phase, "idle");

		// Client must have received monotonic patches ending with val = "v3"
		const lastPatch = received.at(-1) as PatchMessage;
		assert.equal(lastPatch.t, "p");
		assert.equal(lastPatch.p.val, "v3");
		assert.equal(lastPatch.b, received.at(-2)!.rev);

		coord.close();
	});

	it("close(onClient) invokes teardown callback for all connected clients", async () => {
		let rev = 0;
		const closed: string[] = [];
		const coord = new BroadcastCoordinator<IndexedSnapshot, string>({
			minIntervalMs: 10,
			build: async () => indexSnapshot(++rev, { ok: true }),
			diff: (prev: Parameters<typeof computeSnapshotPatch>[0], next: Parameters<typeof computeSnapshotPatch>[1]) => computeSnapshotPatch(prev, next),
			send: () => true,
		});
		await coord.connect("a", -1);
		await coord.connect("b", -1);
		assert.equal(coord.state().clientCount, 2);
		coord.close((c) => closed.push(c));
		assert.deepEqual(closed.sort(), ["a", "b"]);
		assert.equal(coord.state().clientCount, 0);
	});

	it("F-08.1: persistent build() rejection backs off via setTimeout (zero microtask livelock) and halts at maxConsecutiveErrors", async () => {
		let rev = 0;
		let attempts = 0;
		let shouldFail = false;
		const errorCalls: Array<{ n: number; halted: boolean }> = [];
		const coord = new BroadcastCoordinator<IndexedSnapshot, string>({
			minIntervalMs: 1,
			retryBaseMs: 25,
			retryMaxMs: 80,
			maxConsecutiveErrors: 3,
			onError: (_err: unknown, n: number, halted: boolean) => {
				errorCalls.push({ n, halted });
			},
			build: async () => {
				attempts += 1;
				if (shouldFail) throw new Error("db read failed");
				return indexSnapshot(++rev, { ok: true });
			},
			diff: (prev: Parameters<typeof computeSnapshotPatch>[0], next: Parameters<typeof computeSnapshotPatch>[1]) => computeSnapshotPatch(prev, next),
			send: () => true,
		} as never);

		await coord.connect("c1", -1);
		attempts = 0;
		shouldFail = true;
		coord.markDirty("meta", true);
		await tick(20);
		assert.ok(attempts <= 2, `Expected timer backoff instead of microtask livelock, got ${attempts} attempts in 20ms`);
		await tick(280);
		assert.equal(attempts, 3, `Expected retries to halt at maxConsecutiveErrors=3, got ${attempts}`);
		assert.equal(errorCalls.length, 3);
		assert.equal(errorCalls.at(-1)?.halted, true);
		assert.equal(coord.state().phase, "idle");
		coord.close();
	});

	it("F-08.2: out-of-order getSnapshot() across markDirty() never overwrites cachedSnapshot with stale v1", async () => {
		let rev = 0;
		let val = "v1";
		let call = 0;
		const coord = new BroadcastCoordinator<IndexedSnapshot, string>({
			minIntervalMs: 10,
			build: async () => {
				const myCall = ++call;
				const myVal = val;
				await tick(myCall === 1 ? 45 : 5);
				return indexSnapshot(++rev, { val: myVal });
			},
			diff: (prev: Parameters<typeof computeSnapshotPatch>[0], next: Parameters<typeof computeSnapshotPatch>[1]) => computeSnapshotPatch(prev, next),
			send: () => true,
		});

		const p1 = coord.getSnapshot();
		await tick(5);
		val = "v2";
		coord.markDirty("meta");
		const p2 = coord.getSnapshot();
		await Promise.all([p1, p2]);

		const latest = await coord.getSnapshot();
		assert.equal(latest.snapshot.val, "v2", "Out-of-order stale build v1 must never overwrite newer v2");
		assert.equal(coord.state().dirty, "clean");
		coord.close();
	});

	it("F-08.3: no-op diff preserves broadcastRev and client baseRev continuity without forcing resync", async () => {
		let rev = 0;
		let counter = 1;
		const received: Array<{ t: string; rev: number; b?: number; p?: Record<string, unknown> }> = [];
		const coord = new BroadcastCoordinator<IndexedSnapshot, string>({
			minIntervalMs: 1,
			build: async () => indexSnapshot(++rev, { counter }),
			diff: (prev: Parameters<typeof computeSnapshotPatch>[0], next: Parameters<typeof computeSnapshotPatch>[1]) => computeSnapshotPatch(prev, next),
			send: (_c, frame) => {
				if (frame.startsWith("data: ")) received.push(JSON.parse(frame.slice(6).trim()));
				return true;
			},
		});

		await coord.connect("c1", -1);
		assert.equal(received.length, 1);
		assert.equal(received[0]!.rev, 1);

		// No-op flush (counter unchanged -> diff returns null)
		coord.markDirty("meta", true);
		await tick(20);
		assert.equal(received.length, 1, "No-op diff must emit zero frames");
		assert.equal(coord.state().broadcastRev, 1, "No-op diff must not advance broadcastRev");

		// Real mutation follows -> patch baseRev MUST equal client's actual rev (1)
		counter = 2;
		coord.markDirty("meta", true);
		await tick(20);
		assert.equal(received.length, 2);
		assert.equal(received[1]!.t, "p");
		assert.equal(received[1]!.b, 1, "Patch baseRev must match client rev 1 after preceding no-op flush");
		coord.close();
	});

	it("F-08.4: markDirty during first connect() flushes update after initial snapshot completes", async () => {
		let rev = 0;
		let val = "v1";
		let releaseFirst!: () => void;
		let builds = 0;
		const received: Array<{ t: string; rev: number; b?: number; p?: Record<string, unknown>; s?: Record<string, unknown> }> = [];
		const coord = new BroadcastCoordinator<IndexedSnapshot, string>({
			minIntervalMs: 1,
			build: async () => {
				builds += 1;
				if (builds === 1) {
					await new Promise<void>((r) => {
						releaseFirst = r;
					});
				}
				return indexSnapshot(++rev, { val });
			},
			diff: (prev: Parameters<typeof computeSnapshotPatch>[0], next: Parameters<typeof computeSnapshotPatch>[1]) => computeSnapshotPatch(prev, next),
			send: (_c, frame) => {
				if (frame.startsWith("data: ")) received.push(JSON.parse(frame.slice(6).trim()));
				return true;
			},
		});

		const connecting = coord.connect("c1", -1);
		await tick(5);
		val = "v2";
		coord.markDirty("durable", true);
		releaseFirst();
		await connecting;
		await tick(30);

		assert.equal(coord.state().dirty, "clean");
		assert.equal(received.at(-1)?.p?.val ?? received.at(-1)?.s?.val, "v2", "First client must receive v2 update triggered while connect() was in flight");
		coord.close();
	});
});

describe("2. TurnLoop / CompactLoop SerialLoopController (specs/TurnLoop.tla)", () => {
	it("enforces complete pure transition table matching TurnLoop.tla", () => {
		assert.deepEqual(transitionTurnLoop("stopped", "start"), { next: "running", effect: "subscribe_and_run" });
		assert.deepEqual(transitionTurnLoop("running", "wake"), { next: "running_dirty", effect: "none" });
		assert.deepEqual(transitionTurnLoop("running_dirty", "pass_complete"), { next: "running", effect: "run_pass" });
		assert.deepEqual(transitionTurnLoop("running", "pass_complete"), { next: "idle", effect: "none" });
		assert.deepEqual(transitionTurnLoop("idle", "wake"), { next: "running", effect: "run_pass" });
		assert.deepEqual(transitionTurnLoop("running", "stop"), { next: "stopping", effect: "unsubscribe_and_abort" });
		assert.deepEqual(transitionTurnLoop("stopping", "start"), { next: "stopping_restart", effect: "none" });
		assert.deepEqual(transitionTurnLoop("stopping_restart", "stop"), { next: "stopping", effect: "none" });
		assert.deepEqual(transitionTurnLoop("stopping_restart", "pass_complete"), { next: "running", effect: "resubscribe_and_run" });
		assert.deepEqual(transitionTurnLoop("stopping", "pass_complete"), { next: "stopped", effect: "none" });

		assert.equal(isLoopStopped("stopping_restart"), true);
		assert.equal(isLoopSubscribed("idle"), true);
		assert.equal(isLoopSubscribed("stopping"), false);
		assert.equal(isLoopRunning("stopping"), true);
		assert.equal(isLoopRunning("idle"), false);
	});

	it("regression: start() called while stop() is awaiting in-flight pass never overlaps passes or double-unsubscribes", async () => {
		let subscriptions = 0;
		let unsubCalls = 0;
		let activePasses = 0;
		let maxConcurrent = 0;
		let passCount = 0;
		let releaseFirst!: () => void;
		const signalsAbortedAtEntry: boolean[] = [];

		const ctrl = new SerialLoopController({
			subscribe: () => {
				subscriptions += 1;
				return () => {
					unsubCalls += 1;
				};
			},
			runPass: async (signal) => {
				passCount += 1;
				signalsAbortedAtEntry.push(signal.aborted);
				activePasses += 1;
				maxConcurrent = Math.max(maxConcurrent, activePasses);
				if (passCount === 1) {
					await new Promise<void>((r) => {
						releaseFirst = r;
					});
				}
				activePasses -= 1;
			},
		});

		ctrl.start();
		await tick(5);
		assert.equal(ctrl.state(), "running");
		assert.equal(subscriptions, 1);

		// Initiate stop while pass #1 is blocked
		const stopPromise = ctrl.stop();
		assert.equal(ctrl.state(), "stopping");
		assert.equal(unsubCalls, 1);
		assert.equal(ctrl.signal().aborted, true);

		// Calling stop() again must NOT double-unsubscribe
		const stopPromise2 = ctrl.stop();
		assert.equal(unsubCalls, 1);

		// Now call start() BEFORE pass #1 completes!
		ctrl.start();
		assert.equal(ctrl.state(), "stopping_restart");
		assert.equal(activePasses, 1, "Must NOT spawn pass #2 until pass #1 finishes");

		// Release pass #1: should seamlessly resubscribe with a FRESH non-aborted signal and run pass #2
		releaseFirst();
		await Promise.all([stopPromise, stopPromise2]);
		await tick(15);

		assert.equal(maxConcurrent, 1, "AtMostOnePass invariant violated");
		assert.equal(passCount, 2);
		assert.deepEqual(signalsAbortedAtEntry, [false, false], "Restarted pass must receive a fresh AbortSignal");
		assert.equal(subscriptions, 2);
		assert.equal(unsubCalls, 1);
		assert.equal(ctrl.state(), "idle");

		await ctrl.stop();
		assert.equal(ctrl.state(), "stopped");
		assert.equal(unsubCalls, 2);
	});

	it("serializes runExclusive() with wake() so CompactLoop.indexNow never races a pass", async () => {
		const order: string[] = [];
		let releaseExclusive!: () => void;
		const ctrl = new SerialLoopController({
			subscribe: () => () => {},
			runPass: async () => {
				order.push("pass");
			},
		});
		ctrl.start();
		await tick(10);
		assert.deepEqual(order, ["pass"]);

		const ex = ctrl.runExclusive(async () => {
			order.push("exclusive-start");
			await new Promise<void>((r) => {
				releaseExclusive = r;
			});
			order.push("exclusive-end");
		});
		await tick(5);
		// Wake while exclusive is running — must coalesce to running_dirty and wait!
		ctrl.wake();
		assert.equal(ctrl.state(), "running_dirty");
		assert.deepEqual(order, ["pass", "exclusive-start"]);

		releaseExclusive();
		await ex;
		await tick(10);
		assert.deepEqual(order, ["pass", "exclusive-start", "exclusive-end", "pass"]);
		await ctrl.stop();
	});

	it("F-20.1: runExclusive() from stopped + concurrent start() never overlaps runPass()", async () => {
		const order: string[] = [];
		let active = 0;
		let maxActive = 0;
		let releaseExclusive!: () => void;
		const ctrl = new SerialLoopController({
			subscribe: () => () => {},
			runPass: async () => {
				active += 1;
				maxActive = Math.max(maxActive, active);
				order.push("pass");
				active -= 1;
			},
		});

		const ex = ctrl.runExclusive(async () => {
			active += 1;
			maxActive = Math.max(maxActive, active);
			order.push("exclusive-start");
			await new Promise<void>((r) => {
				releaseExclusive = r;
			});
			order.push("exclusive-end");
			active -= 1;
		});
		await tick(5);
		ctrl.start();
		await tick(10);
		assert.equal(maxActive, 1, "start() must NOT launch runPass() while runExclusive() from stopped is active");

		releaseExclusive();
		await ex;
		await tick(15);
		assert.equal(maxActive, 1);
		assert.deepEqual(order, ["exclusive-start", "exclusive-end", "pass"]);
		await ctrl.stop();
	});

	it("F-20.2: stop() from stopped while runExclusive() is running awaits gate completion", async () => {
		let releaseExclusive!: () => void;
		let gateSettled = false;
		const ctrl = new SerialLoopController({
			subscribe: () => () => {},
			runPass: async () => {},
		});

		const ex = ctrl.runExclusive(async () => {
			await new Promise<void>((r) => {
				releaseExclusive = r;
			});
			gateSettled = true;
		});
		await tick(5);
		let stopResolved = false;
		const stopP = ctrl.stop().then(() => {
			stopResolved = true;
		});
		await tick(15);
		assert.equal(stopResolved, false, "stop() must await active runExclusive() gate");
		assert.equal(gateSettled, false);

		releaseExclusive();
		await Promise.all([ex, stopP]);
		assert.equal(gateSettled, true);
		assert.equal(ctrl.state(), "stopped");
	});

	it("F-20.3: synchronous subscribe() throw inside start() rolls state back to stopped cleanly", async () => {
		let attempts = 0;
		let passes = 0;
		const ctrl = new SerialLoopController({
			subscribe: () => {
				attempts += 1;
				if (attempts === 1) throw new Error("boom subscribe");
				return () => {};
			},
			runPass: async () => {
				passes += 1;
			},
		});

		assert.throws(() => ctrl.start(), /boom subscribe/);
		assert.equal(ctrl.state(), "stopped", "state must roll back to stopped on subscribe() throw");
		assert.equal(ctrl.signal().aborted, true, "halt signal must abort on failed start()");

		ctrl.start();
		await tick(15);
		assert.equal(passes, 1, "subsequent start() must succeed after rolled-back subscribe()");
		await ctrl.stop();
	});
});

describe("3. SetupOverlay OverlayMachine & SetupDriver (specs/SetupOverlay.tla)", () => {
	it("regression: opening a new request while one is active rejects superseded request (no orphaned hanging Promise)", async () => {
		const m = new OverlayMachine(() => {});
		const first = m.open<string>({ kind: "text", message: "First?" });
		const second = m.open<boolean>({ kind: "confirm", message: "Second?", defaultValue: true });

		await assert.rejects(first, SetupCancelled);
		assert.equal(m.request()?.kind, "confirm");
		m.submit();
		assert.equal(await second, true);
		assert.equal(m.state().tag, "idle");
	});

	it("regression: pre-aborted AbortSignal rejects immediately without disturbing active request", async () => {
		const m = new OverlayMachine(() => {});
		const active = m.open<string>({ kind: "text", message: "Keep me open", initial: "hello" });

		const aborted = new AbortController();
		aborted.abort();
		const rejected = m.open<string>({ kind: "secret", message: "Already aborted", signal: aborted.signal });

		await assert.rejects(rejected, SetupCancelled);
		// Original request must still be intact!
		assert.equal(m.request()?.kind, "text");
		m.submit();
		assert.equal(await active, "hello");
	});

	it("enforces two-step Escape on filtered choose and persists scrollUp via applyOverlay", async () => {
		const driver = createSetupDriver(() => {});
		driver.io.notify("info", "line 1\nline 2\nline 3\nline 4\nline 5");
		const pick = driver.io.choose("Pick one", [
			{ id: "a", label: "Alpha" },
			{ id: "b", label: "Beta" },
		]);

		// Filter to "Bet"
		applyOverlay(driver, { t: "type", text: "Bet" }, 5);
		const req = driver.state().request;
		assert.equal(req?.kind, "choose");
		assert.equal(req.filter, "Bet");

		// First Escape clears filter only — does NOT cancel!
		applyOverlay(driver, { t: "escape" }, 5);
		assert.equal(driver.state().request?.kind, "choose");
		assert.equal((driver.state().request as { filter: string }).filter, "");

		// Second Escape cancels the choose request
		applyOverlay(driver, { t: "escape" }, 5);
		await assert.rejects(pick, SetupCancelled);
		assert.equal(driver.state().request, undefined);

		// Verify scrollUp mutation via applyOverlay persists across driver.state() calls
		const textReq = driver.io.text("Enter note", new AbortController().signal);
		assert.equal(driver.state().scrollUp, 0);
		applyOverlay(driver, { t: "move", to: "up" }, 5);
		assert.equal(driver.state().scrollUp, 1);
		applyOverlay(driver, { t: "move", to: "pageUp" }, 4);
		assert.equal(driver.state().scrollUp, 5);
		driver.submit();
		assert.equal(await textReq, "");
	});
});

describe("4. CompactorQueue & Circuit Breaker FSM (specs/CompactorQueue.tla)", () => {
	const mkQueue = (): CompactorQueueView => ({
		leaves: [1, 2, 3],
		merges: [],
		running: [],
		completed: [],
		failed: [],
		built: 0,
		streak: 0,
		lastError: null,
	});

	it("regression: stale error for non-live/already-completed node NEVER marks failed or trips breaker", () => {
		const q = mkQueue();
		q.running.push("0:1");
		const ok = applyNodeSettlement(q, "0:1", 0, 1, {});
		assert.deepEqual(ok, { applied: true, status: "completed" });
		assert.deepEqual(q.completed, ["0:1"]);
		assert.equal(q.streak, 0);

		// Now a stale/late error arrives for "0:1" (no longer in q.running!)
		const stale = applyNodeSettlement(q, "0:1", 0, 1, { error: "late timeout" });
		assert.deepEqual(stale, { applied: false, reason: "not_live" });
		assert.deepEqual(q.failed, [], "Completed node must NEVER be added to failed");
		assert.equal(q.streak, 0, "Stale error must NEVER increment streak");
		assert.equal(q.lastError, null);
	});

	it("regression: selectDispatchKeys skips duplicate merge keys already running, failed, or completed", () => {
		const q = mkQueue();
		q.leaves = [];
		q.running = ["1:0"];
		q.completed = ["1:1"];
		q.failed = ["1:2"];
		q.merges = ["1:0", "1:1", "1:2", "1:3", "1:3"];

		const keys = selectDispatchKeys(q, 4, 4, (l, i) => `${l}:${i}`);
		assert.deepEqual(keys, ["1:3"]);
		assert.deepEqual(q.merges, []);
	});

	it("transitions 3-state circuit breaker cleanly and caps concurrency to 1 when open", () => {
		const closed = evaluateBreaker(2, undefined, 3);
		assert.equal(closed.kind, "closed");
		assert.equal(breakerReason(closed), undefined);
		assert.equal(effectiveConcurrencyCap(4, closed), 4);

		const openStreak = evaluateBreaker(3, undefined, 3);
		assert.equal(openStreak.kind, "open_streak");
		assert.equal(breakerReason(openStreak), "3 builds failed in a row");
		assert.equal(effectiveConcurrencyCap(4, openStreak), 1);

		const openTimeout = evaluateBreaker(0, "timed out after 20s", 3);
		assert.equal(openTimeout.kind, "open_timeout");
		assert.equal(breakerReason(openTimeout), "timed out after 20s");
		assert.equal(effectiveConcurrencyCap(4, openTimeout), 1);
	});

	it("tombstones poison-pill nodes after MAX_NODE_FAILURES, clears streak, and ignores late stale errors", () => {
		const q = mkQueue();
		q.leaves = [1, 2];

		// Attempt 1 -> failed (streak=1, failCounts["0:1"]=1)
		q.running.push("0:1");
		const r1 = applyNodeSettlement(q, "0:1", 0, 1, { error: "content_policy" });
		assert.deepEqual(r1, { applied: true, status: "failed", attempts: 1 });
		assert.deepEqual(q.failed, ["0:1"]);
		assert.equal(q.streak, 1);
		assert.equal(q.failCounts?.["0:1"], 1);

		// Retry wave clears q.failed and re-dispatches "0:1"
		q.failed = [];
		q.running.push("0:1");
		const r2 = applyNodeSettlement(q, "0:1", 0, 1, { error: "content_policy" });
		assert.deepEqual(r2, { applied: true, status: "failed", attempts: 2 });
		assert.equal(q.streak, 2);
		assert.equal(q.failCounts?.["0:1"], 2);

		// Attempt 3 (MAX_NODE_FAILURES = 3) -> terminal tombstone!
		q.failed = [];
		q.running.push("0:1");
		const r3 = applyNodeSettlement(q, "0:1", 0, 1, { error: "content_policy" });
		assert.deepEqual(r3, { applied: true, status: "tombstoned", attempts: 3 });
		assert.equal(q.tombstoned, 1);
		assert.equal(q.built, 1);
		assert.equal(q.streak, 0, "Tombstone clears failure streak so healthy nodes are not wedged");
		assert.deepEqual(q.leaves, [2], "Tombstoned leaf is removed from pending leaves");
		assert.deepEqual(q.failed, [], "Tombstoned node is never left in failed");
		assert.deepEqual(q.completed, ["0:1"]);
		assert.equal(q.failCounts?.["0:1"], undefined);

		// Late stale error for tombstoned node must be ignored (TerminalNodesNeverRetry)
		const stale = applyNodeSettlement(q, "0:1", 0, 1, { error: "late error" });
		assert.deepEqual(stale, { applied: false, reason: "not_live" });
		assert.equal(q.streak, 0);
		assert.deepEqual(q.failed, []);
	});
});

describe("5. InputOwner Escape Priority & History FSM (specs/InputOwner.tla)", () => {
	it("regression: Escape respects strict priority drawer > overlay > picker > running > idle and NEVER aborts while picker is open", () => {
		// All open -> drawer wins
		assert.equal(
			activeUiOwner({ drawerOpen: true, overlayOpen: true, pickerOpen: true, turnRunning: true }),
			"drawer",
		);
		assert.equal(
			resolveEscapeAction({ drawerOpen: true, overlayOpen: true, pickerOpen: true, turnRunning: true }),
			"close-drawer",
		);
		// Overlay + picker + running -> overlay wins
		assert.equal(
			resolveEscapeAction({ drawerOpen: false, overlayOpen: true, pickerOpen: true, turnRunning: true }),
			"cancel-overlay",
		);
		// Picker + running -> MUST dismiss picker only, NEVER abort turn!
		assert.equal(
			resolveEscapeAction({ drawerOpen: false, overlayOpen: false, pickerOpen: true, turnRunning: true }),
			"dismiss-picker",
		);
		// Only running -> abort turn
		assert.equal(
			resolveEscapeAction({ drawerOpen: false, overlayOpen: false, pickerOpen: false, turnRunning: true }),
			"abort-turn",
		);
		// Nothing active -> none
		assert.equal(
			resolveEscapeAction({ drawerOpen: false, overlayOpen: false, pickerOpen: false, turnRunning: false }),
			"none",
		);
	});

	it("enforces HistoryInvariants across drafting -> browsing -> drafting round-trip", () => {
		let entries: string[] = [];
		let state: HistoryModeState = { mode: "drafting" };

		// Prev on empty history stays drafting
		let step = transitionHistory(entries, state, { type: "prev", currentInput: "wip" }, 50);
		assert.deepEqual(step.state, { mode: "drafting" });
		assert.equal(step.output, undefined);

		// Record two commands
		step = transitionHistory(entries, state, { type: "record", text: "/status" }, 50);
		entries = step.entries;
		state = step.state;
		step = transitionHistory(entries, state, { type: "record", text: "/model" }, 50);
		entries = step.entries;
		state = step.state;
		assert.deepEqual(entries, ["/status", "/model"]);

		// Up -> saves draft "my draft" and selects "/model"
		step = transitionHistory(entries, state, { type: "prev", currentInput: "my draft" }, 50);
		state = step.state;
		assert.deepEqual(state, { mode: "browsing", cursor: 1, draft: "my draft" });
		assert.equal(step.output, "/model");

		// Up again -> selects "/status"
		step = transitionHistory(entries, state, { type: "prev", currentInput: "/model" }, 50);
		state = step.state;
		assert.deepEqual(state, { mode: "browsing", cursor: 0, draft: "my draft" });
		assert.equal(step.output, "/status");

		// Down -> "/model"
		step = transitionHistory(entries, state, { type: "next" }, 50);
		state = step.state;
		assert.equal(step.output, "/model");

		// Down past newest -> restores "my draft" and returns to drafting!
		step = transitionHistory(entries, state, { type: "next" }, 50);
		state = step.state;
		assert.deepEqual(state, { mode: "drafting" });
		assert.equal(step.output, "my draft");
	});
});

describe("F-24: setup overlay narrow column width & surrogate-safe backspace", () => {
	it("buildFrame respects cols < 11 and CJK wide characters without overflowing cols - 1", () => {
		const driver = createSetupDriver();
		void driver.io.text("Input prompt:", new AbortController().signal, undefined, "你好世界测试ABC").catch(() => {});
		const rows = buildFrame(driver.state(), 8, 8);
		for (const row of rows) {
			const w = stringWidth(sanitizeTerminal(row.text));
			assert.ok(w <= 7, `Setup frame row exceeded cols-1 (7): ${JSON.stringify(row.text)} (w=${w})`);
		}
		driver.cancelAll();
	});

	it("applyOverlay backspace removes whole surrogate/grapheme clusters cleanly in text and choose modes", () => {
		const driver = createSetupDriver();
		void driver.io.choose("Pick", [{ id: "a", label: "Alpha" }]).catch(() => {});
		const rC = driver.state().request;
		if (rC?.kind === "choose") rC.filter = "hi😀";
		applyOverlay(driver, { t: "backspace" }, 5);
		const rChoose = driver.state().request;
		assert.equal(rChoose?.kind, "choose");
		if (rChoose?.kind === "choose") {
			assert.equal(rChoose.filter, "hi");
			assert.equal(/[\uD800-\uDFFF]/u.test(rChoose.filter), false);
		}
		driver.cancelAll();

		void driver.io.text("Name", new AbortController().signal, undefined, "ok😀").catch(() => {});
		applyOverlay(driver, { t: "backspace" }, 5);
		const rText = driver.state().request;
		assert.equal(rText?.kind, "text");
		if (rText?.kind === "text") {
			assert.equal(rText.value, "ok");
			assert.equal(/[\uD800-\uDFFF]/u.test(rText.value), false);
		}
		driver.cancelAll();
	});
});

describe("F-21: no-question OAuth wait Escape cancellation via overlayKey/applyOverlay", () => {
	it("invokes onCancel when Escape is pressed with no active request (e.g. OAuth wait)", () => {
		let cancelled = false;
		const driver = createSetupDriver(undefined, () => {
			cancelled = true;
		});
		const empty = {
			upArrow: false, downArrow: false, pageUp: false, pageDown: false, home: false, end: false,
			return: false, escape: false, backspace: false, delete: false, tab: false, ctrl: false, meta: false,
		};
		const act = overlayKey(undefined, "", { ...empty, escape: true });
		assert.deepEqual(act, { t: "escape" }, "overlayKey MUST return { t: 'escape' } even when kind === undefined");
		applyOverlay(driver, act, 10);
		assert.equal(cancelled, true, "applyOverlay MUST invoke onCancel on Escape during no-question wait");
	});
});
