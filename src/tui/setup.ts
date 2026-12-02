import { createElement, useEffect, useState, type ReactElement } from "react";
import { Box, render, useInput, useStdout } from "ink";
import { runSetup, type SetupEnv, type SetupResult } from "../setup.ts";
import { rowsOf } from "./sanitize.ts";
import { getActiveTuiSurface } from "./theme.ts";
import {
	applyOverlay,
	buildFrame,
	createSetupDriver,
	launchBrowser,
	openBrowserArgv,
	overlayKey,
	visibleOptions,
	type OverlayAction,
	type OverlayViewRequest,
	type SetupDriver,
	type SetupOverlayState,
} from "./setup-driver.ts";

export {
	applyOverlay,
	buildFrame,
	createSetupDriver,
	launchBrowser,
	openBrowserArgv,
	overlayKey,
	visibleOptions,
	type OverlayAction,
	type OverlayViewRequest,
	type SetupDriver,
	type SetupOverlayState,
};

export function SetupView({ driver }: { driver: SetupDriver }): ReactElement {
	const [, force] = useState(0);
	const { stdout: rawStdout } = useStdout();
	const stdout = rawStdout as unknown as NodeJS.WriteStream;
	const [size, setSize] = useState({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 });
	useEffect(() => driver.subscribe(() => force((n) => n + 1)), [driver]);
	useEffect(() => {
		const onResize = (): void => setSize({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 });
		stdout.on("resize", onResize);
		return () => { stdout.off("resize", onResize); };
	}, [stdout]);

	useInput((input, key) => {
		if (key.ctrl && input === "c") { driver.cancelAll(); return; }
		applyOverlay(driver, overlayKey(driver.state().request?.kind, input, key), Math.max(1, size.rows - 8));
	});

	const lines = buildFrame(driver.state(), size.cols, size.rows);
	const surface = getActiveTuiSurface();
	const surfaceProps = surface.mode === "color" ? { backgroundColor: surface.bg, width: Math.max(1, size.cols - 1) } : {};
	return createElement(Box, { flexDirection: "column", ...surfaceProps }, ...rowsOf(lines, "l"));
}

export interface SetupTuiOptions {
	stdout?: NodeJS.WriteStream;
	stdin?: NodeJS.ReadStream;
	launch?: (href: string) => void;
}

/** Run the wizard in the terminal. Resolves when setup finishes or is cancelled. */
export async function runSetupTui(env: SetupEnv, options: SetupTuiOptions = {}): Promise<SetupResult> {
	const controller = new AbortController();
	const driver = createSetupDriver(options.launch, () => controller.abort());
	const app = render(createElement(SetupView, { driver }), { exitOnCtrlC: false, stdout: options.stdout, stdin: options.stdin, patchConsole: false });
	// A sign-in that waits for a callback has no question open, so a cancel there ends the wait through the signal.
	const cancelled = new Promise<SetupResult>((resolve) => controller.signal.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true }));
	try {
		const run = runSetup(env, driver.io, controller.signal);
		run.catch(() => {});
		return await Promise.race([run, cancelled]);
	} finally {
		controller.abort();
		app.unmount();
	}
}
