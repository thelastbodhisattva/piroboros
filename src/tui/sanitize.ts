import { createElement, type ReactElement } from "react";
import { Text, type TextProps } from "ink";
import { getActiveTuiSurface, getActiveTuiWallpaper, THEME } from "./theme.ts";
import type { FrameLine } from "./viewport.ts";
import { safeAuthUrl, sanitizeTerminal } from "./sanitize-text.ts";

export { safeAuthUrl, sanitizeTerminal };

export interface SafeTextProps extends Omit<TextProps, "children"> {
	children: string | number | readonly (string | number)[];
}

/** Renders text after sanitizing it. Pass strings only; nested elements are not accepted. */
export function SafeText({ children, ...props }: SafeTextProps): ReactElement {
	const text = Array.isArray(children) ? children.join("") : String(children);
	return createElement(Text, props, sanitizeTerminal(text));
}

/** One Text per frame row, each drawn on a single row: an empty row is a space (an empty Text may take no row), and a row that is too wide is cut. */
export function rowsOf(lines: readonly FrameLine[], prefix: string): ReactElement[] {
	const surface = getActiveTuiSurface();
	const defaultFg = getActiveTuiWallpaper() === undefined && surface.mode === "color" ? surface.fg : undefined;
	return lines.map((line, i) => {
		const key = `${prefix}${i}`;
		if (line.text === "") return safe(" ", { key, wrap: "truncate-end" });
		// One outer Text decides the truncation; the span Texts nest inside it and carry only a color and bold.
		if (line.spans !== undefined) {
			return createElement(
				Text,
				{ key, wrap: "truncate-end" },
				...line.spans.map((span, j) => {
					const spanColor = span.color ?? defaultFg;
					return createElement(
						Text,
						{ key: j, ...(spanColor === undefined ? {} : { color: spanColor }), ...(span.bg === undefined ? {} : { backgroundColor: span.bg }), ...(span.bold === true ? { bold: true } : {}), ...(span.italic === true ? { italic: true } : {}), ...(span.dim === true ? { dimColor: true } : {}) },
						sanitizeTerminal(span.text),
					);
				}),
			);
		}
		const color = line.color ?? (line.dim === true ? THEME.muted : defaultFg);
		return safe(line.text, { key, wrap: "truncate-end", ...(line.bold === true ? { bold: true } : {}), ...(color === undefined ? {} : { color }) });
	});
}

/** createElement helper: `safe(text, props)` is Text with sanitized content. */
export function safe(text: string, props: Omit<TextProps, "children"> & { key?: string } = {}): ReactElement {
	return createElement(Text, props, sanitizeTerminal(text));
}
