/**
 * Pure cache hit percentage and session usage formatting helpers (zero Ink/React/external imports).
 */

export interface SessionUsage {
	turns: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/**
 * Format cache read ratio cleanly without ever claiming "100%" when uncached input
 * (or cache creation) > 0, or when `cacheRead < prompt`. Uses one decimal (`99.7%`, capped at `99.9%`).
 */
export function formatCachePct(cacheRead: number, prompt: number, uncachedInput = 0): string {
	if (!Number.isFinite(prompt) || prompt <= 0 || !Number.isFinite(cacheRead) || cacheRead <= 0) {
		return "0%";
	}
	if (cacheRead >= prompt && !(uncachedInput > 0)) {
		return "100%";
	}
	const pct = Math.min(99.9, Math.max(0, Math.round((cacheRead / prompt) * 1000) / 10));
	return `${pct.toFixed(1)}%`;
}

/**
 * Render last-turn cache % alongside cumulative session cache % (`99.7% (ses 91.2%)`)
 * so a mid-run cache bust cannot hide behind a warm final turn.
 */
export function formatCacheDisplay(
	last: { input?: number; cacheRead: number; cacheWrite: number },
	session?: SessionUsage,
): string | undefined {
	const lastInput = last.input ?? 0;
	const lastPrompt = lastInput + last.cacheRead + last.cacheWrite;
	if (lastPrompt <= 0) return undefined;
	const turnPct = formatCachePct(last.cacheRead, lastPrompt, lastInput);
	if (session !== undefined) {
		const sessPrompt = session.input + session.cacheRead + session.cacheWrite;
		if (sessPrompt > 0) {
			return `${turnPct} (ses ${formatCachePct(session.cacheRead, sessPrompt, session.input)})`;
		}
	}
	return turnPct;
}
