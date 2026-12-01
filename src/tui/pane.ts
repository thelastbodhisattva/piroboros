import { createElement, useEffect, useState, type ReactElement } from "react";
import { Box } from "ink";
import { ctx } from "../durable.ts";
import type { Runtime } from "../runtime.ts";
import { rowsOf } from "./sanitize.ts";
import type { ThinkingView } from "./thinking/view.ts";
import {
	CHILD_ENTRIES,
	CHILD_LINES,
	formatDuration,
	paneLines,
	paneVisible,
	pill,
	readPane,
	rightPanelLines,
	seatsOf,
	SIDE_BY_SIDE_MIN_COLUMNS,
	textOf,
	toolCallParts,
	toolCallText,
	type PaneModel,
	type PillState,
	type RightPanelInput,
	type UsageInput,
} from "./pane-model.ts";

export {
	CHILD_ENTRIES,
	CHILD_LINES,
	formatDuration,
	paneLines,
	paneVisible,
	pill,
	readPane,
	rightPanelLines,
	seatsOf,
	SIDE_BY_SIDE_MIN_COLUMNS,
	textOf,
	toolCallParts,
	toolCallText,
	type PaneModel,
	type PillState,
	type RightPanelInput,
	type UsageInput,
};

const THROTTLE_MS = 250;

/** Follows the pipeline and refreshes live pane state while active. */
export function usePane(rt: Runtime): PaneModel | undefined {
	const [model, setModel] = useState<PaneModel | undefined>(undefined);
	useEffect(() => {
		let alive = true;
		let scheduled = false;
		let active = false;
		let last = "";
		const refresh = async (): Promise<void> => {
			scheduled = false;
			if (!alive) return;
			try {
				const next = await readPane(rt);
				if (!alive) return;
				active = next?.live === true;
				const key = JSON.stringify(next ?? null);
				if (key !== last) { last = key; setModel(next); }
			} catch {
				// the session closed while a refresh was in flight
			}
		};
		const schedule = (): void => { if (!scheduled) { scheduled = true; setTimeout(() => { void refresh(); }, THROTTLE_MS).unref(); } };
		const stopCommits = rt.harness.subscribeCommits(() => { if (active) schedule(); });
		let watch: Awaited<ReturnType<Runtime["harness"]["watchTaskGraph"]>> | undefined;
		void rt.harness.watchTaskGraph(ctx).then((handle) => {
			if (!alive) { void handle.stop(); return; }
			watch = handle;
			handle.start(async () => { schedule(); });
		}).catch(() => {});
		void refresh();
		return () => { alive = false; stopCommits(); void watch?.stop(); };
	}, [rt]);
	return model;
}

/** The Conclave pane component. */
export function ConclavePane({ model, width, maxRows, stacked, thinking, framed }: { model: PaneModel; width: number; maxRows: number; stacked: boolean; thinking?: ThinkingView; framed?: boolean }): ReactElement {
	return createElement(Box, { flexDirection: "column" }, ...rowsOf(paneLines(model, width, maxRows, thinking, stacked, framed), "p"));
}
