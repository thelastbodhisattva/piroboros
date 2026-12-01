import { createElement, type ReactElement } from "react";
import { Box } from "ink";
import { safe } from "./sanitize.ts";
import { THEME } from "./theme.ts";
import { PANEL_HINT, PANEL_ROWS, memoryText, panelFrame, panelLines, webText, type PanelData } from "./panel-model.ts";

export { PANEL_HINT, PANEL_ROWS, memoryText, panelFrame, panelLines, webText, type PanelData };

/** The panel in at most `maxRows` rows: the first rows stay, the rest are cut. */
export function SessionPanel({ data, width, maxRows = PANEL_ROWS }: { data: PanelData; width: number; maxRows?: number }): ReactElement {
	const lines = panelLines(data, width).slice(0, Math.max(0, maxRows));
	return createElement(Box, { flexDirection: "column" }, ...lines.map((line, i) => safe(line, { key: `r${i}`, wrap: "truncate-end", ...(i === 0 ? { bold: true } : {}), ...(i === PANEL_ROWS - 1 && line === PANEL_HINT ? { color: THEME.muted } : {}) })));
}
