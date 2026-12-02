import { createElement, useEffect, useRef, useState, type ReactElement } from "react";
import { Box, render, useApp, useCursor, useInput, usePaste, useStdout } from "ink";
import stringWidth from "string-width";
import { ctx, LiveDoc, recentEntries, ROOT, SessionFailed } from "../durable.ts";
import type { Runtime } from "../runtime.ts";
import type { MemoryStatus } from "../memory/host.ts";
import { PendingDoc, type TurnStatus } from "../chat/turn.ts";
import { ViewDoc } from "../chat/tree.ts";
import { viewBanner } from "../chat/view.ts";
import { suggest, unknownCommand, type LoginOption, type ModelOption, type PickEntry } from "./commands.ts";
import { createHistory } from "./history.ts";
import { highlightFrameLine, scrollOffsetForRow, searchChatLines } from "./chat-search.ts";
import {
	chatSearchActiveKey,
	chatSearchQuery,
	initialChatSearchState,
	isChatSearchOpen,
	transitionChatSearch,
	type ChatSearchState,
} from "../state/chat-search-fsm.ts";
import { activeUiOwner } from "../state/input-fsm.ts";
import { backspaceAt, clampCursor, deleteForwardAt, deleteWordBefore, graphemeLength, insertAt, moveCursor, renderInputWindow } from "./editor.ts";
import { messageFrameRows } from "./highlight.ts";
import { route, type Keys, type Owner } from "./keys.ts";
import { ConclavePane, formatDuration, paneLines, paneVisible, pill, rightPanelLines, seatsOf, SIDE_BY_SIDE_MIN_COLUMNS, textOf, usePane, type PillState } from "./pane.ts";
import { panelLines, SessionPanel, type PanelData } from "./panel.ts";
import { buildPicker, PICKER_MAX_ROWS } from "./picker.ts";
import { rowsOf } from "./sanitize.ts";
import { applyOverlay, buildFrame, createSetupDriver, type SetupDriver } from "./setup.ts";
import { getActiveThemeVersion, getActiveTuiSurface, getActiveTuiWallpaper, onThemeChange, setActiveTuiCursorRow, THEME } from "./theme.ts";
import { createWallpaperStdout } from "./wallpaper-compositor.ts";
import { allocate, chatIndicator, chatWindow, clip, dropLast, spanLine, tail, wrap, type FrameLine, type Span } from "./viewport.ts";
import { SetupCancelled, type SetupIO } from "../setup.ts";
import { scheduleUpdateCheck } from "../update.ts";
import { modelChoices, providerChoices, resolveModel } from "../models.ts";
import { redactSensitive } from "../redact.ts";
import { THINKING_LEVELS, withDefaults } from "../config.ts";
import { thinkingBlocksOf } from "./thinking/state.ts";
import type { ThinkingSourceBlock } from "./thinking/types.ts";
import { thinkingLines, type ThinkingView } from "./thinking/view.ts";
import {
	ASSISTANT_LABEL,
	capRows,
	clock,
	createSessionUsageTracker,
	createStatusBus,
	ERROR_HINT,
	errorHint,
	formatCacheDisplay,
	formatCachePct,
	formatStatus,
	framedRows,
	friendlyError,
	groupOf,
	headerRow,
	headerWords,
	helpText,
	IDLE_KEYS,
	indented,
	inputRowIndex,
	labelPlan,
	lastResponseOf,
	linesOf,
	missingKeyCheck,
	moreText,
	objectId,
	ruleLine,
	runCommand,
	RUNNING_KEYS,
	sessionUsageOf,
	statsOf,
	statusParts,
	statusSpans,
	type Flow,
	type LastResponse,
	type Line,
	type SessionUsage,
	type StatusBus,
	type StatusInput,
} from "./session-core.ts";

export {
	createSessionUsageTracker,
	createStatusBus,
	ERROR_HINT,
	errorHint,
	formatCacheDisplay,
	formatCachePct,
	formatStatus,
	framedRows,
	friendlyError,
	groupOf,
	headerRow,
	headerWords,
	helpText,
	inputRowIndex,
	labelPlan,
	lastResponseOf,
	linesOf,
	missingKeyCheck,
	runCommand,
	sessionUsageOf,
	statsOf,
	statusParts,
	unknownCommand,
	type Flow,
	type LastResponse,
	type Line,
	type SessionUsage,
	type StatusBus,
	type StatusInput,
};

type Entry = Awaited<ReturnType<typeof recentEntries>>[number];
/** `overlay` is the question overlay the app owns; tests (and later flows) may pass their own to drive it. */
export function App({ rt, banners, bus, overlay }: { rt: Runtime; banners: string[]; bus: StatusBus; overlay?: SetupDriver }): ReactElement {
	const app = useApp();
	const [entries, setEntries] = useState<Entry[]>([]);
	const [pending, setPending] = useState<Array<{ text: string; source: string; member: string | null }>>([]);
	const [running, setRunning] = useState(false);
	const [viewBytes, setViewBytes] = useState(0);
	const [compactorNote, setCompactorNote] = useState<string | undefined>(undefined);
	const [memoryStatus, setMemoryStatus] = useState<MemoryStatus | undefined>(undefined);
	const [status, setStatus] = useState<TurnStatus>(bus.get());
	// The response being written: its attempt and the committed partial message (D23 reads thinking from it).
	const [live, setLive] = useState<{ attempt: number; message: unknown } | undefined>(undefined);
	const [, setModeTick] = useState(0);
	const busy = useRef(false);
	const [notes, setNotes] = useState<string[]>([]);
	const [webKeyMissing, setWebKeyMissing] = useState(false);
	const note = (reply: string): void => setNotes((list) => [...list, reply].slice(-5));
	const { stdout } = useStdout();
	// Every render sets the real terminal cursor (a position, or undefined to hide it): Ink keeps only a position set since the last render.
	const { setCursorPosition } = useCursor();
	const sizeOf = (): { columns: number; rows: number } => ({ columns: (stdout as { columns?: number }).columns ?? 80, rows: (stdout as { rows?: number }).rows ?? 24 });
	const [size, setSize] = useState(sizeOf());
	const { columns, rows: screenRows } = size;
	useEffect(() => {
		const onResize = (): void => { setSize(sizeOf()); syncRef.current(); };
		stdout.on("resize", onResize);
		return () => { stdout.off("resize", onResize); };
	}, [stdout]);

	// One input handler for the whole app. ownerRef is set synchronously (when the overlay opens or closes and when the
	// text changes), never through isActive, which switches one render late: a secret typed or pasted in that gap would reach the chat.
	const flows = useRef(new Set<AbortController>());
	const [driver] = useState(() => overlay ?? createSetupDriver(undefined, () => { for (const c of flows.current) c.abort(); }));
	const ownerRef = useRef<Owner>("chat");
	const valueRef = useRef("");
	const cursorRef = useRef(0);
	const restoredRef = useRef<string | undefined>(undefined);
	const dismissedRef = useRef(false);
	const indexRef = useRef(0);
	const offsetRef = useRef(0);
	const lastCtrlC = useRef(0);
	// Chat scroll: rows above the bottom, the chat height of the last render (a page is two rows less), and the width and
	// row count of the render before, so a view that was scrolled keeps its place while new rows arrive.
	const scrollRef = useRef(0);
	const heightRef = useRef(3);
	const seenRef = useRef({ width: 0, total: 0 });
	const historyLimitRef = useRef(60);
	const sessionUsageRef = useRef(createSessionUsageTracker());
	const [updateBanner, setUpdateBanner] = useState<string | undefined>(undefined);
	const historyRef = useRef(createHistory());
	const searchStateRef = useRef<ChatSearchState>(initialChatSearchState(true));
	const searchMetaRef = useRef<{ total: number; rowStarts: number[]; totalRows: number }>({ total: 0, rowStarts: [], totalRows: 0 });
	const pendingSearchScrollRef = useRef(false);
	/** The text in the input was typed or pasted since the last Ctrl+C or send; restored text is not a draft. */
	const typedRef = useRef(false);
	const rowCache = useRef(new Map<string, FrameLine[]>());
	const syncRef = useRef<() => void>(() => {});
	const [, repaint] = useState(0);
	const modelOptions = (): ModelOption[] => rt.models.getProviders().flatMap((provider) => modelChoices(rt.models, provider.id, "main").map((choice) => ({ ref: choice.ref, ...(choice.check.ok ? {} : { disabled: choice.check.reason ?? "rejected" }) })));
	const loginOptions = (): LoginOption[] => providerChoices(rt.models).map((provider) => ({ id: provider.id, name: provider.name }));
	// Under 7 rows the frame has no room for the list (see allocate), so the chat keeps the keys.
	const listNow = (): PickEntry[] => (dismissedRef.current || sizeOf().rows < 7 ? [] : suggest(valueRef.current, valueRef.current.startsWith("/model ") ? modelOptions() : [], valueRef.current.startsWith("/login ") ? loginOptions() : [], rt.skills.state().skills));
	const sync = (): void => {
		const uiOwner = activeUiOwner({
			drawerOpen: false,
			overlayOpen: driver.state().request !== undefined || flows.current.size > 0,
			searchOpen: isChatSearchOpen(searchStateRef.current),
			pickerOpen: listNow().length > 0,
			turnRunning: false,
		});
		ownerRef.current = uiOwner === "overlay" || uiOwner === "search" || uiOwner === "picker" ? uiOwner : "chat";
	};
	syncRef.current = sync;
	/** Any change of the text reopens a dismissed list and selects its first entry. Pass keepDismissed when recalling history so Up/Down keeps browsing. */
	const setValue = (text: string, keepDismissed = false, nextCursor?: number): void => {
		valueRef.current = text;
		cursorRef.current = nextCursor === undefined ? graphemeLength(text) : clampCursor(text, nextCursor);
		dismissedRef.current = keepDismissed;
		indexRef.current = 0;
		offsetRef.current = 0;
		sync();
		repaint((n) => n + 1);
	};
	const applyEditor = (next: { text: string; cursor: number }, keepDismissed = false): void => {
		setValue(next.text, keepDismissed, next.cursor);
	};
	const editInput = (next: { text: string; cursor: number }): void => {
		historyRef.current.reset();
		typedRef.current = true;
		applyEditor(next);
	};
	const setSearchQuery = (nextQ: string, resetScroll: boolean): void => {
		const matched = nextQ.trim() === "" ? [] : searchChatLines(linesOf(entries), nextQ).matches.map((m) => m.key);
		searchStateRef.current = transitionChatSearch(searchStateRef.current, { type: "set-query", query: nextQ, matchKeys: matched });
		if (resetScroll) scrollRef.current = 0;
		repaint((n) => n + 1);
	};
	/** A flow is a sequence of overlay questions. It gets an AbortController that is aborted when it ends, is cancelled, or the app exits. */
	const refreshRef = useRef<() => void>(() => {});
	// Every notice a flow shows goes through redactSensitive. The sign-in address is not text: it was checked by safeAuthUrl and is shown whole.
	const flowIo: SetupIO = { ...driver.io, notify: (kind, message) => driver.io.notify(kind, redactSensitive(message)) };
	const runFlow: Flow = async (flow) => {
		const controller = new AbortController();
		flows.current.add(controller);
		sync();
		repaint((n) => n + 1);
		try {
			return await flow(flowIo, controller.signal);
		} finally {
			flows.current.delete(controller);
			controller.abort();
			if (flows.current.size === 0) driver.reset();
			sync();
			refreshRef.current();
		}
	};
	const cancelFlows = (): void => {
		for (const controller of flows.current) controller.abort();
		driver.cancelAll();
	};
	// The /reload question: the changed files are notices (full text, scrollable), the last line is the confirm.
	const ask = (question: string): Promise<boolean> => runFlow(async (io) => {
		const lines = question.split("\n");
		if (lines.length > 1) io.notify("info", lines.slice(0, -1).join("\n"));
		return io.confirm(lines[lines.length - 1]!, false);
	}).catch((error: unknown) => {
		if (error instanceof SetupCancelled) return false;
		throw error;
	});
	// A failed session is reported by runApp through rt.fatal; any other rejection becomes a notice instead of a crash.
	const failure = (error: unknown): void => { if (!(error instanceof SessionFailed)) note(error instanceof Error ? error.message : String(error)); };
	const onSubmit = (text: string): void => {
		const reply = runCommand(rt, text, ask, runFlow);
		if (reply === undefined) {
			setNotes([]);
			void rt.send(text).catch(failure);
		} else {
			if (typeof reply === "string") note(reply);
			else void reply.then(note, failure);
			if (unknownCommand(text, rt.skills.state().skills, rt.skills.state().declined.map((skill) => skill.name)) !== undefined) setValue(text);
		}
	};
	const submit = (override?: string): void => {
		const text = (override ?? valueRef.current).trim();
		if (text.length === 0) return;
		historyRef.current.record(text);
		scrollRef.current = 0;
		typedRef.current = false;
		setValue("");
		onSubmit(text);
	};
	useInput((input, key) => {
		const list = listNow();
		const state = { busy: busy.current, now: Date.now(), lastCtrlC: lastCtrlC.current, draft: ownerRef.current !== "overlay" && valueRef.current !== "" && typedRef.current };
		const routed = route(ownerRef.current, input, key as Keys, state, driver.state().request?.kind, valueRef.current, list[Math.min(indexRef.current, list.length - 1)]);
		if (key.ctrl && input === "c") { lastCtrlC.current = state.now; typedRef.current = false; }
		if (routed.to === "overlay") { applyOverlay(driver, routed.action, Math.max(1, sizeOf().rows - 8)); return; }
		if (routed.to === "search") {
			const action = routed.action;
			const cur = searchStateRef.current;
			if (action.t === "close") {
				searchStateRef.current = transitionChatSearch(cur, { type: "close" });
				scrollRef.current = 0;
				sync();
				repaint((n) => n + 1);
			} else if (action.t === "insert") {
				setSearchQuery(chatSearchQuery(cur) + action.text, true);
			} else if (action.t === "backspace") {
				setSearchQuery(dropLast(chatSearchQuery(cur)), true);
			} else if (action.t === "toggleFilter") {
				const next = transitionChatSearch(cur, { type: "toggle-filter" });
				searchStateRef.current = next;
				pendingSearchScrollRef.current = true;
				repaint((n) => n + 1);
			} else if (action.t === "next" || action.t === "prev") {
				const next = transitionChatSearch(cur, { type: "step", dir: action.t });
				searchStateRef.current = next;
				const meta = searchMetaRef.current;
				if (next.kind === "matched" && meta.rowStarts[next.activeIndex] !== undefined) {
					scrollRef.current = scrollOffsetForRow(meta.totalRows, heightRef.current, meta.rowStarts[next.activeIndex]!);
				}
				repaint((n) => n + 1);
			}
			return;
		}
		if (routed.to === "picker") {
			const action = routed.action;
			if (action.t === "move") { indexRef.current = Math.min(Math.max(0, indexRef.current + action.delta), Math.max(0, list.length - 1)); repaint((n) => n + 1); }
			else if (action.t === "complete") { historyRef.current.reset(); setValue(action.value); }
			else if (action.t === "dismiss") { dismissedRef.current = true; sync(); repaint((n) => n + 1); }
			else if (action.t === "submit") submit(action.text);
			return;
		}
		const action = routed.action;
		if (action.t === "exit") { cancelFlows(); app.exit(); }
		else if (action.t === "abort") { rt.agentTree.abortInteractiveRoot("user aborted"); void rt.root.abort(ctx).catch(failure); }
		else if (action.t === "cycle") note(`thinking steps: ${rt.thinking.cycle()}`);
		else if (action.t === "level") {
			const next = THINKING_LEVELS[(THINKING_LEVELS.indexOf((rt.settings().thinking ?? "medium") as never) + 1) % THINKING_LEVELS.length]!;
			const result = rt.updateSettings({ set: { thinking: next } });
			note(result.ok ? `thinking: ${next}; it applies at the next turn` : `thinking not changed: ${result.error}`);
		}
		else if (action.t === "search") {
			dismissedRef.current = true;
			searchStateRef.current = transitionChatSearch(searchStateRef.current, { type: "open" });
			sync();
			repaint((n) => n + 1);
		}
		else if (action.t === "submit") submit();
		else if (action.t === "clear") { historyRef.current.reset(); setValue(""); }
		else if (action.t === "history") {
			const recalled = action.dir === "prev" ? historyRef.current.prev(valueRef.current) : historyRef.current.next();
			if (recalled !== undefined) {
				typedRef.current = recalled !== "";
				setValue(recalled, true);
			}
		}
		else if (action.t === "cursor") {
			cursorRef.current = moveCursor({ text: valueRef.current, cursor: cursorRef.current }, action.to).cursor;
			repaint((n) => n + 1);
		} else if (action.t === "scroll") {
			const step = (action.to === "up" ? 1 : -1) * Math.max(1, heightRef.current - 2);
			const nextScroll = action.to === "end" ? 0 : Math.max(0, scrollRef.current + step);
			scrollRef.current = nextScroll;
			if (
				action.to === "up" &&
				entries.length >= historyLimitRef.current &&
				historyLimitRef.current < 600 &&
				nextScroll >= Math.max(0, seenRef.current.total - heightRef.current)
			) {
				historyLimitRef.current = Math.min(600, historyLimitRef.current + 60);
				refreshRef.current();
			}
			repaint((n) => n + 1);
		} else if (action.t === "deleteForward") {
			editInput(deleteForwardAt({ text: valueRef.current, cursor: cursorRef.current }));
		} else if (action.t === "deleteWord") {
			editInput(deleteWordBefore({ text: valueRef.current, cursor: cursorRef.current }));
		} else if (action.t === "backspace") {
			editInput(backspaceAt({ text: valueRef.current, cursor: cursorRef.current }));
		} else if (action.t === "insert") {
			editInput(insertAt({ text: valueRef.current, cursor: cursorRef.current }, action.text));
		}
	});
	usePaste((text) => {
		if (ownerRef.current === "overlay") applyOverlay(driver, { t: "type", text: text.replace(/[\r\n]+/gu, "") }, 1);
		else if (ownerRef.current === "search") setSearchQuery(chatSearchQuery(searchStateRef.current) + text.replace(/[\r\n]+/gu, ""), false);
		else editInput(insertAt({ text: valueRef.current, cursor: cursorRef.current }, text));
	});
	useEffect(() => driver.subscribe(() => { sync(); repaint((n) => n + 1); }), [driver]);
	useEffect(() => onThemeChange(() => { rowCache.current.clear(); repaint((n) => n + 1); }), []);
	useEffect(() => () => cancelFlows(), []);
	useEffect(() => {
		const home = (rt as { guard?: { config(): { home: string } } }).guard?.config().home;
		if (home !== undefined) scheduleUpdateCheck(home, (hint) => setUpdateBanner(hint.summary));
	}, [rt]);
	useEffect(() => rt.thinking.subscribe(() => setModeTick((n) => n + 1)), [rt]);
	// Project skills seen for the first time (or changed): one question once the screen is up. Until it is answered the index holds user skills only.
	useEffect(() => { void rt.skills.review(ask).then((reply) => { if (reply !== undefined) note(reply); }, failure); }, [rt]);

	useEffect(() => bus.subscribe(() => {
		setStatus(bus.get());
		const text = bus.takeRestore();
		if (text === undefined) return;
		// A steer and its turn are restored one after the other, the later message first: put each new text before the one restored a moment ago, unless the user has typed since.
		setValue(restoredRef.current !== undefined && valueRef.current === restoredRef.current ? `${text}\n${valueRef.current}` : text);
		restoredRef.current = valueRef.current;
	}), [bus]);
	useEffect(() => {
		let alive = true;
		let scheduled = false;
		const keyMissing = missingKeyCheck(rt.paths.auth);
		const refresh = async (): Promise<void> => {
			scheduled = false;
			if (!alive) return;
			try {
				const list = await recentEntries(rt.root, historyLimitRef.current);
				const live = await rt.harness.snapshot(LiveDoc, ROOT, ctx);
				const doc = await rt.harness.snapshot(PendingDoc, ctx);
				const view = await rt.harness.snapshot(ViewDoc, ctx);
				if (!alive) return;
				setViewBytes(view?.bytes ?? 0);
				setCompactorNote(await rt.compactor.note());
				setMemoryStatus(rt.memoryStatus());
				const web = withDefaults(rt.settings()).web;
				setWebKeyMissing(web.provider !== undefined && keyMissing(web.provider));
				busy.current = live?.run !== undefined;
				setRunning(busy.current);
				setLive(live?.generation === undefined ? undefined : { attempt: live.generation.attempt, message: live.generation.message });
				setEntries([...list]);
				setPending((doc?.items ?? []).map((item) => ({ text: item.text, source: item.source, member: item.member })));
			} catch {
				// the session closed while a refresh was in flight
			}
		};
		const stop = rt.harness.subscribeCommits(() => { if (!scheduled) { scheduled = true; setTimeout(() => { void refresh(); }, 100); } });
		refreshRef.current = () => { void refresh(); };
		void refresh();
		return () => { alive = false; refreshRef.current = () => {}; stop(); };
	}, [rt]);

	const pane = usePane(rt);
	const settings = rt.settings();
	const label = rt.compactor.state().label;
	const growing = viewBanner(label, viewBytes);
	const frameWidth = Math.max(1, columns - 1);
	const surface = getActiveTuiSurface();
	const hasWallpaper = getActiveTuiWallpaper() !== undefined;
	const rootSurfaceProps = !hasWallpaper && surface.mode === "color" ? { backgroundColor: surface.bg, width: frameWidth } : {};
	const borderBgProps = !hasWallpaper && surface.mode === "color" ? { borderBackgroundColor: surface.bg } : {};
	// The framed layout (P18): a header row, a chat box, a right box and an input box. Under 60 columns or 16 rows the P17 layout is drawn.
	const framed = screenRows >= 16 && columns >= 60;
	// Tall: a rule under the header and the title row of the chat box (2 more rows of chrome).
	const tall = framed && screenRows >= 24;
	// Standing rows: one row each. Alerts: the row for the status kind, then what to do next (2 rows at most).
	const standing: FrameLine[] = [...(growing === undefined ? [] : [growing]), ...(compactorNote === undefined ? [] : [compactorNote]), ...(updateBanner === undefined ? [] : [updateBanner]), ...banners].map((text) => ({ text: clip(text, frameWidth), color: THEME.warn }));
	const alerts: FrameLine[] = [];
	const alert = (text: string, color?: string): void => { alerts.push({ text: clip(text, frameWidth), ...(color === undefined ? { dim: true } : { color }) }); };
	if (status.kind === "login_required") alert(`login required for ${status.provider}: use /login`, THEME.error);
	if (status.kind === "unconfigured") alert("no main model is set: use /model or /login", THEME.error);
	if (status.kind === "stopped" && !running) { alert(status.message, THEME.error); alert("Send a new message to continue."); }
	if (status.kind === "compactor_degraded") alert(status.message, THEME.warn);
	if (status.kind === "notice") alert(status.message, THEME.warn);
	if (status.kind === "error") alert(`error: ${status.message}`, THEME.error);
	if (status.kind === "turn_failed" && !running && restoredRef.current !== undefined && valueRef.current === restoredRef.current) alert("Your message is back in the input. Press Enter to send it again.");
	// The thinking panel (D23): a level of off, or a model without reasoning, hides it. Only the visible lines are derived.
	const mainModel = settings.main === undefined ? undefined : resolveModel(rt.models, settings.main);
	const suppressed = (settings.thinking ?? "medium") === "off" || mainModel?.reasoning === false;
	const mode = rt.thinking.mode();
	const lastReply = lastResponseOf(entries);
	const sessionUsage = sessionUsageRef.current.update(entries);
	const statusInput: StatusInput = { main: settings.main, last: lastReply, compactor: label, thinking: settings.thinking ?? "medium", busy: running, ...(memoryStatus === undefined ? {} : { memory: memoryStatus }), ...(status.kind === "turn_failed" ? { failed: status.message } : {}) };
	const statusText = formatStatus(statusInput, frameWidth);
	const overlayOpen = driver.state().request !== undefined || flows.current.size > 0;
	const allLines = overlayOpen ? [] : linesOf(entries);
	const currentSearchQuery = chatSearchQuery(searchStateRef.current);
	const searchResult = !overlayOpen && isChatSearchOpen(searchStateRef.current) ? searchChatLines(allLines, currentSearchQuery) : undefined;
	const searchState = searchResult?.active
		? transitionChatSearch(searchStateRef.current, {
				type: "sync-matches",
				matchKeys: searchResult.matches.map((m) => m.key),
			})
		: searchStateRef.current;
	useEffect(() => {
		if (searchState !== searchStateRef.current) {
			searchStateRef.current = searchState;
		}
	}, [searchState]);
	// An open overlay replaces the chat and the pane, and the input line is hidden. State keeps updating underneath.
	// The frame plus the one-line status stays under the terminal height, and no line is wider than the terminal.
	if (overlayOpen) {
		setCursorPosition(undefined);
		setActiveTuiCursorRow(undefined);
		const frame = buildFrame(driver.state(), columns, screenRows - 1);
		return createElement(Box, { flexDirection: "column", ...rootSurfaceProps }, ...rowsOf(frame, "o"), ...rowsOf([{ text: clip(statusText, frameWidth), dim: true }], "status"));
	}
	// Wide terminal: the right column is always there, with fixed widths, and shows the Conclave pane while a run is on
	// screen and the session panel otherwise. Narrow terminal: the chat alone, and the pane under it while a pipeline exists.
	// Framed, every outer width adds up to columns - 1; a box takes 4 columns for its borders and padding.
	const sideBySide = columns >= SIDE_BY_SIDE_MIN_COLUMNS;
	const leftWidth = Math.floor(columns * 0.7) - 1;
	const rightWidth = columns - leftWidth;
	const showPane = pane !== undefined && (!sideBySide || paneVisible(pane));
	const innerWidth = frameWidth - 4;
	const chatWidth = framed ? (sideBySide ? leftWidth - 4 : innerWidth) : sideBySide ? leftWidth : frameWidth;
	const sideWidth = framed ? frameWidth - leftWidth - 4 : rightWidth - 2;
	const paneThinking: ThinkingView | undefined = pane?.thinking === undefined || pane.active === undefined ? undefined : { blocks: pane.thinking.blocks, steps: rt.thinking.memo.steps(pane.active.conv, pane.thinking.id, pane.thinking.blocks, pane.thinking.live), streaming: pane.thinking.live, mode };

	// Chat rows: each entry wrapped to the chat width, cached by what decides its rows. The live partial is never cached.
	const cache = new Map<string, FrameLine[]>();
	const thinkingOf = (id: string, blocks: ThinkingSourceBlock[], streaming: boolean): FrameLine[] => {
		const rows = thinkingLines({ blocks, steps: rt.thinking.memo.steps(ROOT, id, blocks, streaming), streaming, mode, suppressed }, framed ? chatWidth - 2 : chatWidth);
		return framed ? rows.map(indented) : rows;
	};
	const rowsOfLine = (line: Line, label: boolean, blank: boolean, badge?: { state?: PillState; duration?: string }): FrameLine[] => {
		if (framed) return framedRows(line, { label, blank, width: chatWidth, ...(badge === undefined ? {} : { badge }), ...(line.thinking === undefined || suppressed ? {} : { thinking: thinkingOf(line.key, line.thinking, false) }) });
		if (line.role === "error" && line.bounded !== true) return wrap(line.text, chatWidth).map((text) => ({ text, color: THEME.error }));
		if (line.role === "hint") return wrap(line.text, chatWidth).map((text) => ({ text, dim: true }));
		const prefix = line.role === "user" ? "you" : line.role === "assistant" ? "piroboros" : line.role === "report" ? `${line.member ?? "member"} report` : line.role;
		const source = line.role === "error" ? line.text : `${prefix}: ${line.text}`;
		const style = line.role === "error" ? { color: THEME.error } : line.role === "user" ? { color: THEME.accentText } : {};
		let body: FrameLine[];
		if (line.bounded === true) {
			const capped = capRows(source, chatWidth);
			body = capped.rows.map((row) => ({ text: row, ...style }));
			if (capped.more > 0) body.push({ text: moreText(capped.more), dim: true });
		} else {
			body = messageFrameRows(source, chatWidth, style.color === undefined ? {} : { defaultColor: style.color });
		}
		return line.thinking === undefined || suppressed ? body : [...thinkingOf(line.key, line.thinking, false), ...body];
	};
	const chatRows: FrameLine[] =
		entries.length >= historyLimitRef.current && historyLimitRef.current < 600
			? [{ text: "(older history not shown — PgUp at top loads more)", dim: true }]
			: [];
	const activeMatchIdx = searchState.kind === "matched" ? searchState.activeIndex : -1;
	const activeMatchKey = chatSearchActiveKey(searchState);
	const lines = searchResult?.active && searchState.filterOnly ? allLines.filter((line) => searchResult.matchedKeys.has(line.key)) : allLines;
	const { marks, group } = framed ? labelPlan(lines) : { marks: lines.map(() => ({ label: false, blank: false })), group: undefined };
	// Report labels end with a pill and, for the newest report of a member whose run has ended, its duration. Render only: no line or document stores them.
	const newestReport = new Map<string, number>();
	lines.forEach((line, i) => { if (line.role === "report") newestReport.set(line.member ?? "member", i); });
	const paneSeats = pane === undefined ? [] : seatsOf(pane.rows);
	const badgeOf = (line: Line, i: number): { state?: PillState; duration?: string } | undefined => {
		if (!framed || line.role !== "report" || newestReport.get(line.member ?? "member") !== i) return undefined;
		const k = pane?.rows.findIndex((row) => row.name === line.member) ?? -1;
		const row = k < 0 ? undefined : pane!.rows[k];
		if (row?.end === undefined) return undefined;
		const waiting = pending.some((item) => item.source === "conclave" && item.member === line.member);
		const ended = paneSeats[k] === "vesperia" && (row.state === "done" || row.state === "partial" || row.state === "blocked" || row.state === "failed");
		return { ...(ended ? { state: row.state } : {}), ...(waiting || row.start === undefined ? {} : { duration: formatDuration(row.end - row.start) }) };
	};
	const themeVersion = getActiveThemeVersion();
	const matchStartByKey = new Map<string, number>();
	for (const [i, line] of lines.entries()) {
		const { label: labeled } = marks[i]!;
		// The first line of the chat has no rule above it, so what the cache holds never depends on the scroll.
		const blank = marks[i]!.blank && i > 0;
		const badge = badgeOf(line, i);
		const key = `${themeVersion}|${objectId(line)}|${line.key}|${chatWidth}|${mode}|${suppressed}|${framed}|${labeled}|${blank}|${badge?.state ?? ""}|${badge?.duration ?? ""}`;
		const baseRows = rowCache.current.get(key) ?? rowsOfLine(line, labeled, blank, badge);
		cache.set(key, baseRows);
		if (searchResult?.active && searchResult.matchedKeys.has(line.key)) {
			matchStartByKey.set(line.key, chatRows.length);
			const isActive = line.key === activeMatchKey;
			chatRows.push(...baseRows.map((row) => highlightFrameLine(row, searchResult.query, isActive)));
		} else {
			chatRows.push(...baseRows);
		}
	}
	if (searchResult?.active && searchResult.totalMatches === 0) {
		chatRows.push({ text: clip(`  No messages match "${searchResult.query}"`, chatWidth), color: THEME.muted });
	}
	searchMetaRef.current = {
		total: searchResult?.totalMatches ?? 0,
		rowStarts: searchResult?.active ? searchResult.matches.map((m) => matchStartByKey.get(m.key) ?? 0) : [],
		totalRows: chatRows.length,
	};
	rowCache.current = cache;
	if (live !== undefined) {
		const liveRows: FrameLine[] = [];
		if (!suppressed) liveRows.push(...thinkingOf(`live:${live.attempt}`, thinkingBlocksOf(live.message), true));
		const writing = textOf((live.message as { content?: unknown } | undefined)?.content).replace(/\s+/gu, " ").trim();
		if (framed) {
			if (writing !== "") liveRows.push(...wrap(`${writing} (writing)`, chatWidth - 2).map((text) => ({ text: `  ${text}`, color: THEME.muted })));
			// No live rows, no live label; the label follows the last committed group, so committing the message adds none.
			if (liveRows.length > 0 && group !== "assistant") liveRows.unshift(spanLine([{ text: ASSISTANT_LABEL, color: THEME.accentText, bold: true }], chatWidth));
		} else if (writing !== "") liveRows.push(...wrap(`piroboros: ${writing} (writing)`, chatWidth).map((text) => ({ text, dim: true })));
		chatRows.push(...liveRows);
	}

	// Everything else the frame can show, then the split of the rows.
	const list = listNow();
	const queuedItems = pending.map((item) => ({ text: item.source === "conclave" ? `(queued) report from ${item.member ?? "member"}` : `(queued) ${item.text.split(/\r\n?|\n/u)[0] ?? ""}`, dim: true }));
	const noteRows = notes.map((text) => wrap(text, framed ? frameWidth - 2 : frameWidth));
	const paneStacked = !sideBySide && showPane;
	const alloc = allocate(screenRows, {
		picker: Math.min(list.length, PICKER_MAX_ROWS + 1),
		alerts: alerts.length,
		notes: noteRows.map((lines) => lines.length),
		standing: standing.map(() => 1),
		queued: queuedItems.length,
		// Framed, the keys sit in the input box.
		hint: !framed && valueRef.current === "" && ownerRef.current === "chat" ? 1 : 0,
		pane: paneStacked ? paneLines(pane!, framed ? innerWidth : frameWidth, 99, paneThinking, true, framed).length : 0,
		stacked: paneStacked,
		chrome: framed ? (tall ? 7 : 5) : 0,
		live: framed && (running || pane?.live === true) ? 2 : 0,
	});

	// Recompute post-layout search scroll after toggleFilter so rowStarts/totalRows match current mode.
	if (pendingSearchScrollRef.current) {
		pendingSearchScrollRef.current = false;
		const targetRow = searchState.kind === "matched" ? searchMetaRef.current.rowStarts[searchState.activeIndex] : undefined;
		scrollRef.current = targetRow !== undefined ? scrollOffsetForRow(searchMetaRef.current.totalRows, alloc.chat, targetRow) : 0;
		seenRef.current = { width: chatWidth, total: chatRows.length };
	}

	// The chat view: which rows show, where the view sits (see chatWindow), and the indicator row.
	let offset = scrollRef.current;
	if (offset > 0 && seenRef.current.width === chatWidth) offset += chatRows.length - seenRef.current.total;
	const win = chatWindow(chatRows.length, alloc.chat, scrollRef.current > 0 ? Math.max(1, offset) : 0);
	scrollRef.current = win.offset;
	heightRef.current = alloc.chat;
	seenRef.current = { width: chatWidth, total: chatRows.length };
	const shown: FrameLine[] = [...(win.indicator ? [{ text: chatIndicator(win.earlier, win.newer), dim: true }] : []), ...chatRows.slice(win.start, win.end)];
	const queued: FrameLine[] = alloc.queued < queuedItems.length && alloc.queued > 0 ? [...queuedItems.slice(0, alloc.queued - 1), { text: `(+${queuedItems.length - alloc.queued + 1} more queued)`, dim: true }] : queuedItems.slice(0, alloc.queued);

	const web = withDefaults(settings).web;
	const panelData: PanelData = { main: settings.main, thinking: settings.thinking ?? "medium", viewBytes, compactor: label, memory: memoryStatus, web: { enabled: web.enabled, provider: web.provider, keyMissing: webKeyMissing }, outcome: pane !== undefined && !paneVisible(pane) ? pane.outcome : undefined };
	// Framed, the chat box holds the title row (tall), the chat, the queued items, padding, and the live rows at its bottom.
	const runningRow = pane?.live === true ? pane.rows.find((row) => row.state === "running") : undefined;
	const waitingFor = runningRow === undefined ? "Waiting for the Conclave" : `Waiting for ${runningRow.name}${pane!.active?.turns === undefined || pane!.active.maxTurns === undefined ? "" : ` (turn ${Math.min(pane!.active.turns + 1, pane!.active.maxTurns)} of ${pane!.active.maxTurns})`}`;
	const liveRows: FrameLine[] = alloc.live === 0 ? [] : [ruleLine(chatWidth), spanLine([{ text: running ? "piroboros is working" : waitingFor, color: THEME.muted }], chatWidth)];
	const titleRows: FrameLine[] = tall ? [spanLine([{ text: ASSISTANT_LABEL, color: THEME.accentText, bold: true }, { text: `  (${settings.main ?? "no model set"})`, color: THEME.muted }], chatWidth)] : [];
	const padRows: FrameLine[] = liveRows.length === 0 ? [] : Array.from({ length: Math.max(0, alloc.chat + alloc.queued - shown.length - queued.length) }, () => ({ text: "" }));
	const leftRows = [...rowsOf(titleRows, "T"), ...rowsOf(shown, "c"), ...rowsOf(queued, "q"), ...rowsOf(padRows, "g"), ...rowsOf(liveRows, "v")];
	const box = { borderStyle: "round", paddingX: 1, overflow: "hidden", flexShrink: 0, flexDirection: "column" } as const;
	const boxHeight = alloc.chat + alloc.queued + (alloc.pane > 0 ? alloc.pane + 1 : 0) + alloc.live + (tall ? 1 : 0) + 2;
	// The right box of the framed side-by-side layout: the same height as the chat box.
	const contextWindow = lastReply === undefined ? undefined : resolveModel(rt.models, `${lastReply.provider}/${lastReply.model}`)?.contextWindow;
	const panel = framed && sideBySide ? rightPanelLines({ ...(pane === undefined ? {} : { model: pane }), session: panelData, ...(lastReply === undefined ? {} : { usage: { ...lastReply, ...(contextWindow === undefined ? {} : { contextWindow }), ...(sessionUsage === undefined ? {} : { session: sessionUsage }) } }), describe: pane?.descriptions ?? {}, ...(paneThinking === undefined ? {} : { thinking: paneThinking }), formatTime: clock }, sideWidth, boxHeight - 2) : undefined;
	const body = framed
		? sideBySide
			? createElement(
				Box,
				{ key: "panes", flexDirection: "row" },
				createElement(Box, { key: "left", ...box, ...borderBgProps, borderColor: THEME.border, width: leftWidth, height: boxHeight }, ...leftRows),
				createElement(Box, { key: "right", ...box, ...borderBgProps, borderColor: THEME.border, width: frameWidth - leftWidth, height: boxHeight }, ...rowsOf(panel!.lines, "r")),
			)
			: createElement(Box, { key: "panes", ...box, ...borderBgProps, borderColor: THEME.border, width: frameWidth, height: boxHeight }, ...leftRows, ...(alloc.pane === 0 ? [] : [...rowsOf([{ text: "─".repeat(innerWidth), dim: true }], "m"), createElement(ConclavePane, { key: "pane", model: pane!, width: innerWidth, maxRows: alloc.pane, stacked: true, framed: true, ...(paneThinking === undefined ? {} : { thinking: paneThinking }) })]))
		: sideBySide
		? createElement(
			Box,
			{ key: "panes", flexDirection: "row" },
			createElement(Box, { key: "left", flexDirection: "column", width: leftWidth, flexShrink: 0 }, ...leftRows),
			createElement(Box, { key: "right", flexDirection: "column", width: rightWidth, flexShrink: 0, paddingLeft: 1 }, showPane ? createElement(ConclavePane, { model: pane!, width: rightWidth - 2, maxRows: alloc.chat + alloc.queued, stacked: false, ...(paneThinking === undefined ? {} : { thinking: paneThinking }) }) : createElement(SessionPanel, { data: panelData, width: rightWidth - 2, maxRows: alloc.chat + alloc.queued })),
		)
		: createElement(Box, { key: "panes", flexDirection: "column" }, ...leftRows, ...(alloc.pane === 0 ? [] : [...rowsOf([{ text: "" }], "m"), createElement(ConclavePane, { key: "pane", model: pane!, width: frameWidth, maxRows: alloc.pane, stacked: true, ...(paneThinking === undefined ? {} : { thinking: paneThinking }) })]));

	// Replies, newest last. A reply that does not fit ends with the count of the rows left out.
	// A reply is green in the P17 layout; framed it sits behind an accent gutter in the default color.
	const noteLine = (text: string): FrameLine => (framed ? { text: `│ ${text}`, spans: [{ text: "│ ", color: THEME.accent }, { text }] } : { text, color: THEME.ok });
	const noteFrame: FrameLine[] = noteRows.flatMap((lines, i) => {
		const given = alloc.notes[i] ?? 0;
		if (given >= lines.length) return lines.map(noteLine);
		if (given === 0) return [];
		const more = lines.length - (given - 1);
		return [...lines.slice(0, given - 1).map(noteLine), { text: moreText(more), dim: true }];
	});
	const selected = Math.min(indexRef.current, Math.max(0, list.length - 1));
	const picker = alloc.picker === 0 ? { lines: [], offset: 0 } : buildPicker(list, selected, offsetRef.current, columns, alloc.picker);
	offsetRef.current = picker.offset;
	const hint: FrameLine[] = alloc.hint === 0 ? [] : [{ text: clip(`keys: ${running ? RUNNING_KEYS : IDLE_KEYS}`, frameWidth), dim: true }];
	const common = [
		...rowsOf(standing.slice(0, alloc.standing.filter((n) => n > 0).length), "s"),
		...rowsOf(noteFrame, "n"),
		...rowsOf(alerts.slice(0, alloc.alerts), "a"),
	];
	const standingShown = alloc.standing.filter((n) => n > 0).length;
	const alertsShown = alerts.slice(0, alloc.alerts).length;
	const value = valueRef.current;
	const searchActive = isChatSearchOpen(searchState);
	const searchQuery = chatSearchQuery(searchState);
	const searchCountText = !searchActive || !searchResult?.active
		? ""
		: searchResult.totalMatches === 0
			? "0 matches"
			: `${activeMatchIdx + 1}/${searchResult.totalMatches}`;
	const searchRightSpans: Span[] = !searchActive
		? []
		: [
			...(searchCountText === "" ? [] : [{ text: searchCountText, color: searchResult!.totalMatches > 0 ? THEME.accentText : THEME.warn }]),
			{ text: ` [${searchState.filterOnly ? "filter" : "all"}]`, color: THEME.muted },
			{ text: " ↑↓ Tab Esc", color: THEME.muted },
		];
	if (!framed) {
		// The cursor row: every row built above the input. The body is as tall as its taller column, or the chat and the pane under it.
		const maxRows = alloc.chat + alloc.queued;
		const bodyRows = sideBySide
			? Math.max(leftRows.length, showPane ? paneLines(pane!, rightWidth - 2, maxRows, paneThinking, false).length : panelLines(panelData, rightWidth - 2).slice(0, Math.max(0, maxRows)).length)
			: leftRows.length + (alloc.pane === 0 ? 0 : 1 + paneLines(pane!, frameWidth, alloc.pane, paneThinking, true).length);
		const inputPrefix = clip(searchActive ? "search: " : "> ", frameWidth);
		const inputPrefixWidth = stringWidth(inputPrefix);
		const unframedRoom = Math.max(0, frameWidth - inputPrefixWidth);
		const inputWin = searchActive
			? undefined
			: renderInputWindow(value, cursorRef.current, unframedRoom);
		const shownTail = searchActive
			? (frameWidth > inputPrefixWidth ? tail(searchQuery, unframedRoom) : "")
			: inputWin!.visible;
		const cursorOffset = searchActive ? stringWidth(shownTail) : inputWin!.cursorCol;
		const y = inputRowIndex([bodyRows, Math.min(standingShown, standing.length), noteFrame.length, alertsShown, alloc.status === 0 ? 0 : 1, picker.lines.length, hint.length], false);
		setCursorPosition(alloc.input === 0 ? undefined : { x: Math.min(frameWidth, inputPrefixWidth + cursorOffset), y });
		setActiveTuiCursorRow(alloc.input === 0 ? undefined : y);
		return createElement(
			Box,
			{ flexDirection: "column", ...rootSurfaceProps },
			body,
			...common,
			...(alloc.status === 0 ? [] : rowsOf([{ text: statusText, dim: true }], "t")),
			...rowsOf(picker.lines, "k"),
			...rowsOf(hint, "h"),
			...(alloc.input === 0 ? [] : rowsOf([{ text: `${inputPrefix}${shownTail}` }], "i")),
		);
	}
	// The stat strip sits at the right of the input row. An empty input keeps its whole placeholder, so the strip needs room for both;
	// typed text keeps 22 columns. The cache counts show in the status row exactly when the strip is hidden.
	const stripSpans = searchActive ? searchRightSpans : statsOf(lastReply, contextWindow, sessionUsage);
	const stripWidth = stripSpans === undefined ? 0 : stringWidth(stripSpans.map((span) => span.text).join(""));
	const placeholder = searchActive ? "Type to search session messages…" : running ? RUNNING_KEYS : IDLE_KEYS;
	const prefixText = searchActive ? "Search: " : "> ";
	const prefixWidth = stringWidth(prefixText);
	const activeValue = searchActive ? searchQuery : value;
	// The strip gives way to the Input row of the right panel, when that row is on screen.
	const showStrip = stripSpans !== undefined && (searchActive || panel?.usage.input !== true) && (activeValue === "" ? prefixWidth + stringWidth(placeholder) + 2 + stripWidth <= innerWidth : innerWidth - prefixWidth - stripWidth - 2 >= 16);
	const room = Math.max(1, innerWidth - prefixWidth - (showStrip ? stripWidth + 2 : 0));
	const framedWin = !searchActive && activeValue !== "" ? renderInputWindow(activeValue, cursorRef.current, room) : undefined;
	const left: Span[] = [
		{ text: prefixText, color: THEME.accent, ...(searchActive ? { bold: true } : {}) },
		activeValue === ""
			? { text: clip(placeholder, room), color: THEME.muted }
			: { text: searchActive ? tail(activeValue, room) : framedWin!.visible },
	];
	const used = prefixWidth + stringWidth(left[1]!.text);
	const inputRow = spanLine([...left, ...(showStrip ? [{ text: " ".repeat(Math.max(1, innerWidth - used - stripWidth)) }, ...stripSpans!] : [])], innerWidth);
	// The cache counts show in the status row unless the strip or the Read and Cache rows of the right panel show them.
	const statusRow = spanLine(statusSpans({ ...statusInput, busy: false, failed: undefined }, frameWidth, !showStrip && panel?.usage.cache !== true), frameWidth);
	// The cursor sits at cursorCol when editing text, or at the start of the placeholder when empty.
	const y = inputRowIndex([1, tall ? 1 : 0, boxHeight, Math.min(standingShown, standing.length), noteFrame.length, alertsShown, alloc.status === 0 ? 0 : 1, picker.lines.length], true);
	const cursorCol = activeValue === "" ? 0 : (searchActive ? stringWidth(left[1]!.text) : framedWin!.cursorCol);
	setCursorPosition({ x: 2 + prefixWidth + cursorCol, y });
	setActiveTuiCursorRow(y);
	return createElement(
		Box,
		{ flexDirection: "column", ...rootSurfaceProps },
		...rowsOf([headerRow(running, status, pane?.live === true ? { done: pane.rows.filter((row) => row.state === "done").length, total: pane.rows.length } : undefined, frameWidth)], "H"),
		...(tall ? rowsOf([ruleLine(frameWidth)], "R") : []),
		body,
		...common,
		...(alloc.status === 0 ? [] : rowsOf([statusRow], "t")),
		...rowsOf(picker.lines, "k"),
		createElement(Box, { key: "input", borderStyle: "round", ...borderBgProps, borderColor: THEME.accent, paddingX: 1, width: frameWidth, height: 3, overflow: "hidden", flexShrink: 0 }, ...rowsOf([inputRow], "i")),
	);
}

export async function runApp(rt: Runtime, banners: string[], bus: StatusBus, io: { stdout?: NodeJS.WriteStream; stdin?: NodeJS.ReadStream; interactive?: boolean } = {}): Promise<{ failed: unknown } | undefined> {
	const wrappedStdout = createWallpaperStdout(io.stdout ?? process.stdout);
	const app = render(createElement(App, { rt, banners, bus }), { exitOnCtrlC: false, stdout: wrappedStdout, stdin: io.stdin, patchConsole: false, ...(io.interactive === undefined ? {} : { interactive: io.interactive }) });
	let lastWallpaperKey = getActiveTuiWallpaper()?.key;
	const stopWallpaperWatch = onThemeChange(() => {
		const nextKey = getActiveTuiWallpaper()?.key;
		if (nextKey !== lastWallpaperKey) {
			lastWallpaperKey = nextKey;
			app.clear();
		}
	});
	try {
		// A failed durable session leaves nothing to type into: unmount and hand the storage error to the caller.
		const outcome = await Promise.race([app.waitUntilExit().then(() => undefined), rt.fatal.then((failed) => ({ failed }))]);
		if (outcome !== undefined) {
			app.unmount();
			await app.waitUntilExit().catch(() => {});
		}
		return outcome;
	} finally {
		stopWallpaperWatch();
		setActiveTuiCursorRow(undefined);
	}
}
