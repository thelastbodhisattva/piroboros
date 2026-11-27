import { THEME_IDS, THEMES } from "./tui/appearance.ts";
import { COMMANDS } from "./tui/commands.ts";
import { VERSION } from "./web.ts";
import { initialSseClientState, transitionSseClient } from "./state/sse-client-fsm.ts";
import { activeUiOwner, resolveEscapeAction, transitionDrawer, transitionHistory } from "./state/input-fsm.ts";
import {
	chatSearchActiveKey,
	chatSearchQuery,
	initialChatSearchState,
	isChatSearchOpen,
	resolveWithMatches,
	transitionChatSearch,
} from "./state/chat-search-fsm.ts";
import { initialUiDrawerState, transitionUiDrawer } from "./state/ui-drawer-fsm.ts";
import { PATCH_DELETE_KEY } from "./web-perf.ts";

const THEME_CSS_VARS = [
	"--bg", "--bg-rgb", "--bg-elev", "--bg-hover", "--fg", "--accent", "--accent-text", "--accent-fg",
	"--muted", "--border", "--ok", "--warn", "--error", "--pill-dark-fg", "--code-bg", "--code-header",
	"--code-lineno", "--inline-bg", "--inline-fg", "--syn-keyword", "--syn-string", "--syn-number",
	"--syn-type", "--syn-function", "--syn-comment", "--syn-operator", "--syn-punctuation",
	"--syn-diff-add", "--syn-diff-del", "--syn-diff-hunk", "--syn-plain",
] as const;

/**
 * Self-contained HTML interface for piroboros, faithfully mirroring the framed Ink TUI palette
 * with customizable theme presets (dark & light) and .jpg/.jpeg/.png background support.
 */
export function renderWebHtml(): string {
	const rawVals = (t: (typeof THEMES)[number]) => [
		t.colors.bg, t.colors.bgElev, t.colors.bgHover, t.colors.fg, t.colors.accent,
		t.colors.accentText, t.colors.accentFg, t.colors.muted, t.colors.border, t.colors.ok, t.colors.warn,
		t.colors.error, t.colors.pillDarkFg, t.colors.codeBg, t.colors.codeHeader, t.colors.codeLineno,
		t.colors.inlineBg, t.colors.inlineFg, t.syntax.keyword, t.syntax.string, t.syntax.number,
		t.syntax.type, t.syntax.function, t.syntax.comment, t.syntax.operator, t.syntax.punctuation,
		t.syntax.diffAdd, t.syntax.diffDel, t.syntax.diffHunk, t.syntax.plain,
	].map((c) => (c.startsWith("#") ? c.slice(1).toLowerCase() : c));
	const baseVals = rawVals(THEMES[0]!);
	const packedThemes = THEMES.map((t, idx) => {
		const v = rawVals(t);
		return [
			t.id,
			t.name,
			t.mode === "light" ? 1 : 0,
			idx === 0 ? v : v.map((x, k) => (x === baseVals[k] ? "" : x)),
		];
	});
	const themesJson = JSON.stringify(packedThemes).replace(/</gu, "\\u003c");
	const cssVarsPacked = JSON.stringify(THEME_CSS_VARS.map((v) => v.slice(2)).join(" "));
	const cmdsJson = JSON.stringify(COMMANDS.map((c) => (c.args ? [c.name, c.description, c.args] : [c.name, c.description]))).replace(/</gu, "\\u003c");
	const themeIdsJson = JSON.stringify(THEME_IDS).replace(/</gu, "\\u003c");
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<script>
(() => {
  const isExt = (v) => typeof v === "string" && (v.startsWith("chrome-extension://") || v.startsWith("moz-extension://") || v.includes("chrome-extension://"));
  window.addEventListener("error", (ev) => {
    if (isExt(ev.filename) || (ev.error && isExt(ev.error.stack))) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  }, true);
})();
</script>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>piroboros</title>
<meta name="description" content="A durable agent harness built around one long-lived chat with background compaction and the Conclave review pipeline." />
<meta property="og:title" content="piroboros" />
<meta property="og:description" content="A durable agent harness built around one long-lived chat with background compaction and the Conclave review pipeline." />
<style>
  :root {
    --bg: #1A1A1A;
    --bg-rgb: 26, 26, 26;
    --bg-elev: #202020;
    --bg-hover: #282828;
    --fg: #FFFFFF;
    --accent: #A4133C;
    --accent-text: #EC4D73;
    --accent-fg: #FFFFFF;
    --muted: #8C8C8C;
    --border: #3A3A3A;
    --ok: #3DDC97;
    --warn: #E5B84B;
    --error: #FF5C7A;
    --pill-dark-fg: #1A1A1A;
    --code-bg: #141414;
    --code-header: #1D1D1D;
    --code-lineno: #5C5C5C;
    --inline-bg: #252525;
    --inline-fg: #67D4F1;
    --syn-keyword: #EC4D73;
    --syn-string: #3DDC97;
    --syn-number: #E5B84B;
    --syn-type: #67D4F1;
    --syn-function: #8AB4F8;
    --syn-comment: #8C8C8C;
    --syn-operator: #D4D4D4;
    --syn-punctuation: #A6A6A6;
    --syn-diff-add: #3DDC97;
    --syn-diff-del: #FF5C7A;
    --syn-diff-hunk: #67D4F1;
    --syn-plain: #F0F0F0;
    --pane-alpha: 0.88;
    --font-mono: ui-monospace, "Cascadia Code", "JetBrains Mono", "Fira Code", Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font-mono);
    font-size: 13px;
    line-height: 1.45;
    overflow: hidden;
  }
  .bg-layer {
    position: fixed;
    inset: 0;
    z-index: 0;
    pointer-events: none;
    contain: strict;
    overflow: hidden;
    transform: translateZ(0);
    opacity: 0;
  }
  .bg-canvas {
    display: block;
    width: 100%;
    height: 100%;
  }
  .shell {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    height: 100vh;
    padding: 8px 12px 10px;
    gap: 6px;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 4px 8px 6px;
    border-bottom: 1px solid var(--border);
    border-radius: 6px;
    flex-shrink: 0;
    white-space: nowrap;
    overflow: hidden;
  }
  body.has-custom-bg .header {
    background: rgba(var(--bg-rgb), var(--pane-alpha));
    border: 1px solid var(--border);
    padding: 6px 10px;
  }
  .header-left, .header-right {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .brand-diamond { color: var(--accent); }
  .brand-name { color: var(--accent-text); font-weight: 700; }
  .muted { color: var(--muted); }
  .accent { color: var(--accent); }
  .accent-text { color: var(--accent-text); }
  .ok { color: var(--ok); }
  .warn { color: var(--warn); }
  .error { color: var(--error); }
  .sep { color: var(--accent); }
  .appearance-btn {
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: 4px;
    color: var(--fg);
    font: inherit;
    font-size: 12px;
    padding: 3px 10px;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
    transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
  }
  .appearance-btn:hover,
  .appearance-btn:focus-visible {
    border-color: var(--accent);
    background: var(--bg-hover);
    color: var(--accent-text);
    outline: none;
  }

  .main {
    display: flex;
    flex: 1;
    min-height: 0;
    gap: 10px;
  }
  .pane {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 8px 12px;
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--bg);
  }
  body.has-custom-bg .pane,
  body.has-custom-bg .input-box,
  body.has-custom-bg .picker,
  body.has-custom-bg .overlay-pane {
    background: rgba(var(--bg-rgb), var(--pane-alpha));
  }
  body.has-custom-bg .notices,
  body.has-custom-bg .status-line {
    background: rgba(var(--bg-rgb), var(--pane-alpha));
    border-radius: 5px;
    padding: 4px 8px;
  }
  .chat-pane {
    flex: 7;
    min-width: 0;
  }
  .side-pane {
    flex: 3;
    min-width: 280px;
    max-width: 420px;
    overflow-y: auto;
  }
  .side-pane > * {
    flex-shrink: 0;
  }
  @media (max-width: 900px) {
    .main { flex-direction: column; }
    .side-pane { max-width: none; min-width: 0; flex: 0 0 34%; }
  }

  .pane-title {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 6px;
    flex-shrink: 0;
  }
  .pane-title-left {
    font-weight: 700;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pane-title-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  .search-trigger-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    font: inherit;
    font-size: 11px;
    color: var(--muted);
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: 4px;
    cursor: pointer;
    transition: border-color 120ms ease, color 120ms ease, background 120ms ease;
  }
  .search-trigger-btn:hover,
  .search-trigger-btn[aria-expanded="true"] {
    color: var(--fg);
    border-color: var(--accent-text);
    background: var(--bg-hover);
  }
  .search-kbd {
    font-size: 10px;
    padding: 0 4px;
    border-radius: 3px;
    border: 1px solid var(--border);
    color: var(--muted);
    background: var(--bg);
  }
  .chat-search-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    margin-bottom: 6px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: 5px;
    flex-shrink: 0;
    flex-wrap: wrap;
  }
  .chat-search-bar:focus-within {
    border-color: var(--accent-text);
  }
  .chat-search-input {
    flex: 1;
    min-width: 140px;
    background: transparent;
    border: none;
    outline: none;
    color: var(--fg);
    font: inherit;
    font-size: 12px;
  }
  .chat-search-input::placeholder {
    color: var(--muted);
  }
  .chat-search-count {
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    padding: 0 2px;
  }
  .chat-search-count.no-hits {
    color: var(--error);
  }
  .search-nav-btn {
    padding: 2px 7px;
    font: inherit;
    font-size: 11px;
    line-height: 1.3;
    color: var(--fg);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 4px;
    cursor: pointer;
    transition: border-color 120ms ease, background 120ms ease, color 120ms ease;
  }
  .search-nav-btn:hover:not(:disabled) {
    border-color: var(--accent-text);
    background: var(--bg-hover);
  }
  .search-nav-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .search-nav-btn[aria-pressed="true"] {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-fg);
    font-weight: 600;
  }
  .chat-search-empty {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    margin-bottom: 6px;
    background: var(--bg-elev);
    border: 1px dashed var(--border);
    border-radius: 5px;
    color: var(--muted);
    font-size: 12px;
    flex-shrink: 0;
  }
  .chat-entry {
    contain: layout style;
  }
  .chat-entry.search-hidden {
    display: none;
  }
  .chat-entry.search-match {
    border-left: 2px solid var(--warn);
    padding: 4px 8px 6px 8px;
    border-radius: 3px;
  }
  .chat-entry.search-active {
    border-left: 3px solid var(--accent-text);
    padding: 4px 8px 6px 7px;
    background: rgba(var(--bg-rgb), 0.35);
    box-shadow: inset 0 0 0 1px var(--border);
    border-radius: 4px;
  }
  mark.search-hit {
    background: var(--warn);
    color: var(--pill-dark-fg);
    border-radius: 2px;
    padding: 0 1px;
    font-weight: 600;
  }
  mark.search-hit.search-hit-active {
    background: var(--accent);
    color: var(--accent-fg);
    box-shadow: 0 0 0 1px var(--accent-text);
  }
  .search-ctx-btn {
    margin-left: auto;
    padding: 1px 6px;
    font: inherit;
    font-size: 10px;
    font-weight: 500;
    color: var(--accent-text);
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: 3px;
    cursor: pointer;
  }
  .search-ctx-btn:hover {
    border-color: var(--accent-text);
    background: var(--bg-hover);
  }

  .chat-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding-right: 4px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .chat-scroll::-webkit-scrollbar,
  .side-pane::-webkit-scrollbar,
  .picker-list::-webkit-scrollbar,
  .overlay-scroll::-webkit-scrollbar { width: 6px; }
  .chat-scroll::-webkit-scrollbar-thumb,
  .side-pane::-webkit-scrollbar-thumb,
  .picker-list::-webkit-scrollbar-thumb,
  .overlay-scroll::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }

  .rule {
    border: none;
    border-top: 1px solid var(--border);
    margin: 6px 0;
  }
  .entry-label {
    font-weight: 700;
    margin-top: 4px;
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .entry-time {
    color: var(--muted);
    font-size: 11px;
    font-weight: 400;
    font-variant-numeric: tabular-nums;
    margin-left: 2px;
  }
  .entry-time-row {
    color: var(--muted);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    padding-left: 14px;
    margin-top: 4px;
  }
  .entry-body {
    padding-left: 14px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .entry-rich {
    padding-left: 14px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
  }
  .entry-text {
    white-space: pre-wrap;
    word-break: break-word;
  }
  .inline-code {
    background: var(--inline-bg);
    border: 1px solid var(--border);
    border-radius: 3px;
    padding: 0 4px;
    color: var(--inline-fg);
    font-size: 12.5px;
  }
  .code-block {
    background: var(--code-bg);
    border: 1px solid var(--border);
    border-radius: 5px;
    overflow: hidden;
    margin: 2px 0;
    min-width: 0;
    contain: layout style;
  }
  .code-block-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 10px;
    background: var(--code-header);
    border-bottom: 1px solid var(--border);
    font-size: 11.5px;
  }
  .code-block-lang {
    color: var(--accent-text);
    font-weight: 700;
    text-transform: lowercase;
    letter-spacing: 0.02em;
  }
  .code-copy-btn {
    background: transparent;
    border: 1px solid var(--border);
    border-radius: 3px;
    color: var(--muted);
    font: inherit;
    font-size: 11px;
    padding: 1px 7px;
    cursor: pointer;
    transition: border-color 0.15s ease, color 0.15s ease;
  }
  .code-copy-btn:hover {
    border-color: var(--accent);
    color: var(--fg);
  }
  .code-copy-btn.copied {
    border-color: var(--ok);
    color: var(--ok);
  }
  .code-block-pre {
    margin: 0;
    padding: 8px 10px;
    overflow-x: auto;
    font-family: var(--font-mono);
    font-size: 12.5px;
    line-height: 1.5;
    tab-size: 4;
    color: var(--syn-plain);
  }
  .code-block-pre::-webkit-scrollbar { height: 6px; }
  .code-block-pre::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
  .code-line {
    display: flex;
    min-height: 1.5em;
  }
  .code-lineno {
    width: 32px;
    flex-shrink: 0;
    text-align: right;
    padding-right: 10px;
    color: var(--code-lineno);
    user-select: none;
  }
  .code-line-content {
    white-space: pre;
    flex: 1;
    min-width: 0;
  }
  .chat-entry {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .tk { color: var(--syn-keyword); font-weight: 700; }
  .ts { color: var(--syn-string); }
  .tn { color: var(--syn-number); }
  .tt { color: var(--syn-type); }
  .tf { color: var(--syn-function); }
  .tc { color: var(--syn-comment); font-style: italic; }
  .to { color: var(--syn-operator); }
  .tp { color: var(--syn-punctuation); }
  .ta { color: var(--syn-diff-add); }
  .td { color: var(--syn-diff-del); }
  .th { color: var(--syn-diff-hunk); font-weight: 700; }
  .tb { font-weight: 700; }
  .ti { font-style: italic; }
  .entry-tool-call {
    padding-left: 14px;
    display: flex;
    gap: 6px;
    align-items: baseline;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .entry-tool-out {
    padding-left: 14px;
    color: var(--muted);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .entry-error {
    color: var(--error);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .entry-tool-error {
    padding-left: 14px;
    color: var(--error);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .entry-hint {
    padding-left: 14px;
    color: var(--muted);
    white-space: pre-wrap;
  }
  .thinking-box {
    padding-left: 14px;
    margin: 2px 0 4px;
    color: var(--muted);
  }
  .thinking-line {
    white-space: pre-wrap;
    word-break: break-word;
  }
  .queued-item {
    color: var(--muted);
    font-style: italic;
    margin-top: 4px;
  }
  .live-bar {
    border-top: 1px solid var(--border);
    margin-top: 6px;
    padding-top: 5px;
    color: var(--muted);
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-shrink: 0;
  }
  .empty-chat {
    margin: auto 0;
    padding: 12px 4px;
    color: var(--muted);
  }
  .empty-chat-title {
    color: var(--fg);
    font-weight: 700;
    margin-bottom: 6px;
  }
  .cmd-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 6px 14px;
    margin-top: 10px;
  }
  .cmd-chip {
    background: transparent;
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 5px 8px;
    color: var(--fg);
    font: inherit;
    text-align: left;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .cmd-chip:hover {
    border-color: var(--accent);
    background: var(--bg-hover);
  }
  .cmd-chip-name { color: var(--accent-text); font-weight: 700; }
  .cmd-chip-desc { color: var(--muted); font-size: 12px; }

  .pill {
    display: inline-block;
    padding: 0 6px;
    border-radius: 2px;
    font-weight: 600;
    font-size: 12px;
    line-height: 1.4;
    white-space: nowrap;
  }
  .pill-running, .pill-awaiting-approve { background: var(--accent); color: var(--accent-fg); }
  .pill-done { background: var(--ok); color: var(--pill-dark-fg); }
  .pill-failed, .pill-blocked { background: var(--error); color: var(--pill-dark-fg); }
  .pill-partial { background: var(--warn); color: var(--pill-dark-fg); }
  .pill-waiting, .pill-not-run, .pill-idle { background: var(--border); color: var(--fg); }

  .side-section-title {
    font-weight: 700;
    margin-bottom: 4px;
  }
  .kv-row {
    display: flex;
    gap: 8px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kv-key {
    color: var(--muted);
    width: 82px;
    flex-shrink: 0;
  }
  .kv-val {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .member-block {
    margin-bottom: 5px;
    contain: layout style;
  }
  .member-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .member-name {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .member-meta {
    padding-left: 14px;
    color: var(--muted);
    font-size: 12px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .progress-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 4px 0 6px;
  }
  .progress-track {
    flex: 1;
    height: 4px;
    background: var(--border);
    border-radius: 2px;
    overflow: hidden;
  }
  .progress-fill {
    height: 100%;
    background: var(--accent);
    transition: width 0.2s ease;
  }
  .activity-row {
    font-size: 12px;
    margin-bottom: 3px;
  }
  .activity-detail {
    padding-left: 46px;
    color: var(--muted);
    font-size: 12px;
  }

  .notices {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex-shrink: 0;
    max-height: 28vh;
    overflow-y: auto;
  }
  .standing-row { color: var(--warn); white-space: pre-wrap; }
  .note-row {
    border-left: 2px solid var(--accent);
    padding-left: 8px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .alert-row { white-space: pre-wrap; }

  .status-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    color: var(--muted);
    font-size: 12px;
    flex-shrink: 0;
  }

  .picker {
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg-elev);
    padding: 4px 6px;
    flex-shrink: 0;
  }
  .picker-list {
    max-height: 180px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .picker-item {
    display: flex;
    align-items: baseline;
    gap: 12px;
    padding: 3px 6px;
    border-radius: 3px;
    cursor: pointer;
    border: none;
    background: transparent;
    color: var(--fg);
    font: inherit;
    text-align: left;
    width: 100%;
  }
  .picker-item:hover { background: var(--bg-hover); }
  .picker-item.selected {
    background: var(--bg-hover);
    color: var(--accent-text);
    font-weight: 700;
  }
  .picker-item.disabled { color: var(--muted); cursor: not-allowed; }
  .picker-detail { color: var(--muted); font-weight: 400; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .picker-more { color: var(--muted); font-size: 11.5px; padding: 3px 6px; }

  .input-box {
    border: 1px solid var(--accent);
    border-radius: 6px;
    padding: 6px 10px;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    background: var(--bg);
  }
  .prompt-chevron { color: var(--accent); font-weight: 700; user-select: none; }
  .cmd-input {
    flex: 1;
    min-width: 0;
    background: transparent;
    border: none;
    outline: none;
    color: var(--fg);
    font: inherit;
    caret-color: var(--accent-text);
  }
  .cmd-input::placeholder { color: var(--muted); }
  .stat-strip {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .stop-btn {
    background: transparent;
    border: 1px solid var(--error);
    color: var(--error);
    border-radius: 4px;
    padding: 2px 8px;
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }
  .stop-btn:hover { background: rgba(255, 92, 122, 0.12); }

  .overlay-pane {
    flex: 1;
    min-height: 0;
    border: 1px solid var(--accent);
    border-radius: 6px;
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    background: var(--bg-elev);
  }
  .overlay-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .overlay-log {
    border-left: 2px solid var(--border);
    padding-left: 10px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .overlay-option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 5px 8px;
    border-radius: 4px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--fg);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .overlay-option:hover, .overlay-option.selected {
    background: var(--bg-hover);
    border-color: var(--accent);
    color: var(--accent-text);
  }
  .overlay-option.disabled {
    color: var(--muted);
    cursor: not-allowed;
    border-color: transparent;
  }
  .overlay-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .btn {
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--fg);
    padding: 5px 12px;
    border-radius: 4px;
    font: inherit;
    cursor: pointer;
  }
  .btn:hover { border-color: var(--accent); }
  .btn-primary {
    border-color: var(--accent);
    background: var(--accent);
    color: var(--accent-fg);
    font-weight: 700;
  }
  .btn-primary:hover { filter: brightness(1.12); }

  /* Appearance Drawer */
  .drawer-backdrop {
    position: fixed;
    inset: 0;
    z-index: 40;
    background: rgba(0, 0, 0, 0.45);
    display: flex;
    justify-content: flex-end;
  }
  .drawer {
    width: min(390px, 100vw);
    height: 100%;
    background: var(--bg-elev);
    border-left: 1px solid var(--border);
    color: var(--fg);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .drawer-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 14px 16px;
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .drawer-title {
    margin: 0;
    font-size: 14px;
    font-weight: 700;
    color: var(--fg);
  }
  .drawer-body {
    flex: 1;
    overflow-y: auto;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }
  .drawer-body::-webkit-scrollbar { width: 6px; }
  .drawer-body::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
  .drawer-section {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .drawer-section-title {
    margin: 0;
    font-size: 13px;
    font-weight: 700;
    color: var(--fg);
  }
  .drawer-hint {
    margin: 0;
    font-size: 12px;
    color: var(--muted);
  }
  .drawer-hint.ok { color: var(--ok); }
  .drawer-hint.warn { color: var(--warn); }
  .theme-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .theme-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 9px 10px;
    border-radius: 5px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }
  .theme-card:hover {
    border-color: var(--accent);
    background: var(--bg-hover);
  }
  .theme-card[aria-pressed="true"] {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 1px var(--accent);
  }
  .theme-swatches {
    display: flex;
    height: 14px;
    border-radius: 3px;
    overflow: hidden;
    border: 1px solid var(--border);
  }
  .theme-swatch { flex: 1; }
  .theme-card-name {
    font-size: 12px;
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .theme-card-meta {
    font-size: 11px;
    color: var(--muted);
  }
  .drop-zone {
    border: 1px dashed var(--border);
    border-radius: 5px;
    padding: 14px 12px;
    background: var(--bg);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
    text-align: center;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }
  .drop-zone.drag-over {
    border-color: var(--accent);
    background: var(--bg-hover);
  }
  .bg-error {
    color: var(--error);
    font-size: 12px;
    padding: 6px 8px;
    border: 1px solid var(--error);
    border-radius: 4px;
  }
  .bg-preview-wrap {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--border);
    border-radius: 5px;
    background: var(--bg);
  }
  .bg-preview-img {
    width: 100%;
    height: 112px;
    object-fit: cover;
    border-radius: 3px;
    border: 1px solid var(--border);
    display: block;
    background: var(--bg-elev);
  }
  .bg-preview-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .bg-filename {
    font-size: 12px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .fit-group {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 6px;
  }
  .fit-btn {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 4px;
    color: var(--muted);
    font: inherit;
    font-size: 12px;
    padding: 5px 6px;
    cursor: pointer;
    white-space: nowrap;
    transition: border-color 0.15s ease, color 0.15s ease, background-color 0.15s ease;
  }
  .fit-btn:hover {
    border-color: var(--accent);
    color: var(--fg);
  }
  .fit-btn[aria-pressed="true"] {
    border-color: var(--accent);
    background: var(--accent);
    color: var(--accent-fg);
    font-weight: 700;
  }
  .slider-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .slider-label {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 12px;
    color: var(--fg);
  }
  .slider-val {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .range-input {
    width: 100%;
    accent-color: var(--accent);
    cursor: pointer;
  }
  .drawer-footer {
    padding: 12px 16px;
    border-top: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-shrink: 0;
  }

  /* Layers Drawer */
  .drawer-wide {
    width: min(470px, 100vw);
  }
  .drawer-header-stack {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .drawer-subtitle {
    font-size: 11.5px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .drawer-header-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .btn-sm {
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--fg);
    padding: 2px 8px;
    border-radius: 4px;
    font: inherit;
    font-size: 11.5px;
    cursor: pointer;
    white-space: nowrap;
    transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
  }
  .btn-sm:hover:not(:disabled) {
    border-color: var(--accent);
    background: var(--bg-hover);
    color: var(--accent-text);
  }
  .btn-sm:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .btn-sm-danger:hover:not(:disabled) {
    border-color: var(--error);
    color: var(--error);
  }
  .kv-row-btn {
    display: flex;
    gap: 8px;
    width: 100%;
    padding: 1px 4px;
    margin: 0 -4px;
    border: none;
    border-radius: 3px;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    transition: background-color 0.12s ease;
  }
  .kv-row-btn:hover {
    background: var(--bg-hover);
  }
  .kv-row-btn:hover .kv-val {
    color: var(--accent-text);
  }
  .layer-inline-form {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .layer-input {
    flex: 1;
    min-width: 0;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 4px;
    color: var(--fg);
    font: inherit;
    font-size: 12px;
    padding: 5px 8px;
    outline: none;
  }
  .layer-input:focus {
    border-color: var(--accent);
  }
  .layer-input::placeholder {
    color: var(--muted);
  }
  .layer-feedback {
    font-size: 12px;
    padding: 7px 10px;
    border-radius: 4px;
    border: 1px solid var(--border);
    background: var(--bg);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .layer-feedback.ok { border-color: var(--ok); color: var(--ok); }
  .layer-feedback.warn { border-color: var(--warn); color: var(--warn); }
  .layer-feedback.error { border-color: var(--error); color: var(--error); }
  .layer-ws-card {
    padding: 9px 10px;
    border: 1px solid var(--warn);
    border-radius: 5px;
    background: var(--bg);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .layer-ws-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .layer-list {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .layer-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px;
    border: 1px solid var(--border);
    border-radius: 5px;
    background: var(--bg);
  }
  .layer-row.active {
    border-color: var(--accent);
  }
  .layer-row-main {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1;
  }
  .layer-row-top {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .layer-name {
    font-weight: 700;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .layer-tag {
    font-size: 10.5px;
    padding: 0 5px;
    border-radius: 3px;
    border: 1px solid var(--border);
    color: var(--muted);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .layer-tag-accent {
    border-color: var(--accent);
    color: var(--accent-text);
  }
  .layer-meta {
    font-size: 11.5px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .layer-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }
  .dirty-list {
    display: flex;
    flex-direction: column;
    gap: 3px;
    max-height: 140px;
    overflow-y: auto;
    padding: 6px 8px;
    border: 1px solid var(--border);
    border-radius: 5px;
    background: var(--bg);
  }
  .dirty-item {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    min-width: 0;
  }
  .dirty-badge {
    width: 12px;
    font-weight: 700;
    text-align: center;
    flex-shrink: 0;
  }
  .dirty-badge.added { color: var(--ok); }
  .dirty-badge.modified { color: var(--warn); }
  .dirty-badge.deleted { color: var(--error); }
  .dirty-path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .diff-panel {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--border);
    border-radius: 5px;
    background: var(--code-bg);
  }
  .diff-file {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border);
    border-radius: 4px;
    overflow: hidden;
  }
  .diff-file-hdr {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 8px;
    background: var(--code-header);
    border-bottom: 1px solid var(--border);
    font-size: 11.5px;
  }
  .diff-file-path {
    font-weight: 700;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .diff-file-stats {
    display: flex;
    gap: 6px;
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }
  .diff-pre {
    margin: 0;
    padding: 6px 8px;
    overflow-x: auto;
    max-height: 220px;
    overflow-y: auto;
    font-family: var(--font-mono);
    font-size: 11.5px;
    line-height: 1.45;
  }
  .diff-line {
    white-space: pre;
    display: block;
  }
  .diff-line.add { color: var(--syn-diff-add); }
  .diff-line.del { color: var(--syn-diff-del); }
  .diff-line.hunk { color: var(--syn-diff-hunk); font-weight: 700; }
  .diff-line.ctx { color: var(--muted); }
  .hidden { display: none !important; }
</style>
</head>
<body>
<div class="bg-layer" id="bg-layer" aria-hidden="true"><canvas class="bg-canvas" id="bg-canvas"></canvas></div>
<div class="shell">
  <header class="header">
    <div class="header-left">
      <span class="brand-diamond">◆</span>
      <span class="brand-name">piroboros</span>
      <span class="muted" id="hdr-version">v${VERSION}</span>
    </div>
    <div class="header-right">
      <span id="hdr-dot" class="ok">●</span>
      <span id="hdr-words">ready</span>
      <span class="sep">│</span>
      <span class="muted" id="hdr-members">8 members</span>
      <span class="muted hidden" id="hdr-conclave"></span>
      <span class="sep">│</span>
      <button type="button" class="appearance-btn" id="layers-btn" aria-haspopup="dialog" aria-controls="layers-drawer">Layers</button>
      <button type="button" class="appearance-btn" id="appearance-btn" aria-haspopup="dialog" aria-controls="appearance-drawer">Theme &amp; Background</button>
    </div>
  </header>

  <div class="overlay-pane hidden" id="overlay-pane">
    <div class="pane-title">
      <div class="pane-title-left"><span class="brand-diamond">◆</span> <span class="accent-text" id="overlay-title">Prompt</span></div>
      <button type="button" class="btn" id="overlay-cancel">Esc cancel</button>
    </div>
    <div class="overlay-scroll" id="overlay-log"></div>
    <div id="overlay-body"></div>
  </div>

  <div class="main" id="main-panes">
    <section class="pane chat-pane">
      <div class="pane-title">
        <div class="pane-title-left">
          <span class="accent-text">◆ piroboros</span>
          <span class="muted" id="chat-model-label"> (no model set)</span>
        </div>
        <div class="pane-title-right">
          <span class="muted" id="chat-cwd" style="font-size:12px;"></span>
          <button type="button" class="search-trigger-btn" id="chat-search-btn" aria-expanded="false" aria-controls="chat-search-bar" title="Search session messages (Ctrl+F)">
            <span>Search</span>
            <span class="search-kbd">Ctrl+F</span>
          </button>
        </div>
      </div>
      <div class="chat-search-bar hidden" id="chat-search-bar" role="search" aria-label="Search chat messages">
        <input
          id="chat-search-input"
          class="chat-search-input"
          type="text"
          placeholder="Search session messages…"
          autocomplete="off"
          aria-label="Search session messages"
        />
        <span class="chat-search-count" id="chat-search-count" aria-live="polite"></span>
        <button type="button" class="search-nav-btn" id="chat-search-prev" title="Previous match (Shift+Enter)" aria-label="Previous match" disabled>↑</button>
        <button type="button" class="search-nav-btn" id="chat-search-next" title="Next match (Enter)" aria-label="Next match" disabled>↓</button>
        <button type="button" class="search-nav-btn" id="chat-search-filter" aria-pressed="true" title="Toggle filtering to matching messages only">Filter</button>
        <button type="button" class="search-nav-btn" id="chat-search-close" title="Close search (Esc)" aria-label="Close search">×</button>
      </div>
      <div class="chat-search-empty hidden" id="chat-search-empty" role="status">
        <span id="chat-search-empty-text"></span>
        <button type="button" class="search-nav-btn" id="chat-search-clear-btn">Clear search</button>
      </div>
      <div class="chat-scroll" id="chat-scroll"></div>
      <div class="live-bar hidden" id="live-bar">
        <span id="live-bar-text">piroboros is working</span>
        <button type="button" class="stop-btn" id="stop-btn">Esc stop</button>
      </div>
    </section>

    <aside class="pane side-pane" id="side-pane"></aside>
  </div>

  <div class="notices hidden" id="notices"></div>

  <div class="status-line" id="status-line"></div>

  <div class="picker hidden" id="picker">
    <div class="picker-list" id="picker-list"></div>
  </div>

  <form class="input-box" id="input-form" autocomplete="off">
    <span class="prompt-chevron">&gt;</span>
    <input
      id="cmd-input"
      class="cmd-input"
      type="text"
      placeholder="Enter sends, / commands, ↑/↓ history, Esc stops, Ctrl+T thinking, Alt+T steps"
      autofocus
    />
    <div class="stat-strip hidden" id="stat-strip"></div>
  </form>
</div>

<div class="drawer-backdrop hidden" id="appearance-backdrop">
  <aside class="drawer" id="appearance-drawer" role="dialog" aria-modal="true" aria-labelledby="appearance-title">
    <div class="drawer-header">
      <h2 class="drawer-title" id="appearance-title">Theme &amp; Background</h2>
      <button type="button" class="btn" id="appearance-close" aria-label="Close appearance panel">Close</button>
    </div>
    <div class="drawer-body">
      <section class="drawer-section">
        <h3 class="drawer-section-title">Theme Preset</h3>
        <p class="drawer-hint">Applies across the chat panes, side panel, and syntax highlighting.</p>
        <div class="theme-grid" id="theme-grid"></div>
      </section>

      <hr class="rule" />

      <section class="drawer-section">
        <h3 class="drawer-section-title">Custom Background</h3>
        <p class="drawer-hint">Supports .jpg, .jpeg, and .png images up to 8 MB.</p>

        <div class="drop-zone" id="bg-drop-zone">
          <input type="file" id="bg-file-input" class="hidden" accept=".jpg,.jpeg,.png,image/jpeg,image/png" aria-label="Upload background image" />
          <button type="button" class="btn btn-primary" id="bg-upload-btn">Choose Image (.jpg, .jpeg, .png)</button>
          <span class="drawer-hint">or drag and drop an image file here</span>
        </div>

        <div class="bg-error hidden" id="bg-error" role="alert"></div>

        <div class="bg-preview-wrap hidden" id="bg-preview-wrap">
          <img class="bg-preview-img" id="bg-preview-img" alt="Active background image preview" referrerpolicy="no-referrer" />
          <div class="bg-preview-row">
            <span class="bg-filename" id="bg-filename"></span>
            <button type="button" class="btn" id="bg-remove-btn">Remove</button>
          </div>
        </div>

        <div class="slider-row">
          <span class="slider-label"><span>Image Fit</span></span>
          <div class="fit-group" id="bg-fit-group">
            <button type="button" class="fit-btn" data-fit="cover" aria-pressed="true">Cover</button>
            <button type="button" class="fit-btn" data-fit="contain" aria-pressed="false">Contain</button>
            <button type="button" class="fit-btn" data-fit="center" aria-pressed="false">Center</button>
            <button type="button" class="fit-btn" data-fit="tile" aria-pressed="false">Tile</button>
          </div>
        </div>

        <label class="slider-row" for="bg-opacity-slider">
          <span class="slider-label"><span>Image Opacity</span><span class="slider-val" id="bg-opacity-val">42%</span></span>
          <input type="range" id="bg-opacity-slider" class="range-input" min="5" max="100" step="1" value="42" />
        </label>

        <label class="slider-row" for="bg-blur-slider">
          <span class="slider-label"><span>Image Blur</span><span class="slider-val" id="bg-blur-val">0px</span></span>
          <input type="range" id="bg-blur-slider" class="range-input" min="0" max="24" step="1" value="0" />
        </label>

        <label class="slider-row" for="bg-pane-slider">
          <span class="slider-label"><span>Panel Opacity</span><span class="slider-val" id="bg-pane-val">88%</span></span>
          <input type="range" id="bg-pane-slider" class="range-input" min="55" max="100" step="1" value="88" />
        </label>
      </section>
    </div>
    <div class="drawer-footer">
      <button type="button" class="btn" id="appearance-reset-btn">Reset to Default</button>
      <button type="button" class="btn btn-primary" id="appearance-done-btn">Done</button>
    </div>
  </aside>
</div>

<div class="drawer-backdrop hidden" id="layers-backdrop">
  <aside class="drawer drawer-wide" id="layers-drawer" role="dialog" aria-modal="true" aria-labelledby="layers-title">
    <div class="drawer-header">
      <div class="drawer-header-stack">
        <h2 class="drawer-title" id="layers-title">Layers</h2>
        <span class="drawer-subtitle" id="layers-subtitle">Zero-copy snapshots &amp; branches</span>
      </div>
      <div class="drawer-header-actions">
        <button type="button" class="btn-sm" id="layers-refresh-btn" title="Refresh working tree status">Refresh</button>
        <button type="button" class="btn" id="layers-close" aria-label="Close layers panel">Close</button>
      </div>
    </div>
    <div class="drawer-body">
      <div class="layer-feedback hidden" id="layers-feedback" role="status"></div>
      <div class="layer-ws-card hidden" id="layers-ws-card"></div>

      <section class="drawer-section">
        <div class="layer-ws-row">
          <h3 class="drawer-section-title">Checkpoint</h3>
          <button type="button" class="btn-sm hidden" id="layers-diff-head-btn">Diff HEAD</button>
        </div>
        <form class="layer-inline-form" id="layers-save-form" autocomplete="off">
          <input type="text" class="layer-input" id="layers-note-input" placeholder="Checkpoint note (optional)..." />
          <button type="submit" class="btn btn-primary" id="layers-save-btn">Save</button>
        </form>
        <div class="drawer-hint" id="layers-dirty-summary"></div>
        <div class="dirty-list hidden" id="layers-dirty-list"></div>
      </section>

      <div class="diff-panel hidden" id="layers-diff-panel">
        <div class="layer-ws-row">
          <span class="drawer-section-title" id="layers-diff-title">Diff</span>
          <button type="button" class="btn-sm" id="layers-diff-close-btn">Hide diff</button>
        </div>
        <div class="layer-list" id="layers-diff-files"></div>
      </div>

      <hr class="rule" />

      <section class="drawer-section">
        <h3 class="drawer-section-title">Branches</h3>
        <div class="layer-list" id="layers-branch-list"></div>
        <form class="layer-inline-form" id="layers-branch-form" autocomplete="off">
          <input type="text" class="layer-input" id="layers-branch-input" placeholder="New branch name (e.g. exp-refactor)" />
          <button type="submit" class="btn" id="layers-branch-btn">+ Branch</button>
        </form>
      </section>

      <hr class="rule" />

      <section class="drawer-section">
        <h3 class="drawer-section-title">Timeline</h3>
        <div class="layer-list" id="layers-commit-list"></div>
      </section>
    </div>
    <div class="drawer-footer">
      <span class="drawer-hint">Shared SQLite CAS · /layer</span>
      <button type="button" class="btn btn-primary" id="layers-done-btn">Done</button>
    </div>
  </aside>
</div>

<script>
(() => {
  const THEMES = ${themesJson};
  const CSS_VARS = ${cssVarsPacked}.split(" ").map((v) => "--" + v);
  const BUILTINS = ${cmdsJson};
  const THEME_IDS = ${themeIdsJson};
  const baseTh = THEMES[0][3];
  for (let ti = 0; ti < THEMES.length; ti++) {
    const src = THEMES[ti][3];
    const full = [];
    for (let j = 0; j < src.length; j++) {
      const hex = src[j] || baseTh[j];
      const v = "#" + hex;
      full.push(v);
      if (j === 0) {
        const n = parseInt(hex, 16);
        full.push(((n >> 16) & 255) + ", " + ((n >> 8) & 255) + ", " + (n & 255));
      }
    }
    THEMES[ti][3] = full;
  }
  const els = {};
  const EL_ALIAS = { "appearance-done-btn": "appearanceDone", "appearance-reset-btn": "appearanceReset", "layers-done-btn": "layersDone" };
  for (const id of "bg-layer bg-canvas hdr-dot hdr-words hdr-members hdr-conclave appearance-btn appearance-backdrop appearance-drawer appearance-close appearance-done-btn appearance-reset-btn layers-btn layers-backdrop layers-drawer layers-close layers-done-btn layers-refresh-btn layers-subtitle layers-feedback layers-ws-card layers-diff-head-btn layers-save-form layers-note-input layers-save-btn layers-dirty-summary layers-dirty-list layers-diff-panel layers-diff-title layers-diff-close-btn layers-diff-files layers-branch-list layers-branch-form layers-branch-input layers-branch-btn layers-commit-list theme-grid bg-drop-zone bg-file-input bg-upload-btn bg-error bg-preview-wrap bg-preview-img bg-filename bg-remove-btn bg-fit-group bg-opacity-slider bg-opacity-val bg-blur-slider bg-blur-val bg-pane-slider bg-pane-val chat-model-label chat-cwd chat-scroll live-bar live-bar-text chat-search-btn chat-search-bar chat-search-input chat-search-count chat-search-prev chat-search-next chat-search-filter chat-search-close chat-search-empty chat-search-empty-text chat-search-clear-btn stop-btn side-pane notices status-line picker picker-list input-form cmd-input stat-strip main-panes overlay-pane overlay-title overlay-log overlay-body overlay-cancel".split(" ")) {
    const k = EL_ALIAS[id] || id.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    els[k] = document.getElementById(id);
  }

  const DELETE_SENTINEL = ${JSON.stringify(PATCH_DELETE_KEY)};
  ${initialSseClientState.toString()}
  ${transitionSseClient.toString()}
  ${activeUiOwner.toString()}
  ${resolveEscapeAction.toString()}
  ${transitionDrawer.toString()}
  ${transitionHistory.toString()}
  ${initialChatSearchState.toString()}
  ${isChatSearchOpen.toString()}
  ${chatSearchQuery.toString()}
  ${chatSearchActiveKey.toString()}
  ${resolveWithMatches.toString()}
  ${transitionChatSearch.toString()}
  ${initialUiDrawerState.toString()}
  ${transitionUiDrawer.toString()}

  let state = null;
  let sseState = initialSseClientState();
  let uiDrawerState = initialUiDrawerState();
  let lastSuggestRev = 0;
  let lastRestoredSeq = 0;
  let searchState = initialChatSearchState(true);
  let suggestions = [];
  let suggestTotal = 0;
  let pickerIndex = 0;
  let pickerDismissed = false;
  let suggestSeq = 0;
  let suggestAbort = null;
  const suggestMemCache = new Map();
  let lastOverlayKey = "";
  let activeChooseFilterInput = null;
  let activeOverlayReqId = null;
  let wasOverlayOpen = false;

  const HISTORY_KEY = "piroboros.cmdHistory";
  const MAX_HISTORY = 200;
  let cmdHistory = [];
  let historyState = { mode: "drafting" };

  function loadHistory() {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        cmdHistory = parsed.filter((v) => typeof v === "string" && v.trim() !== "").slice(-MAX_HISTORY);
      }
    } catch {}
  }

  function saveHistory() {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(cmdHistory)); } catch {}
  }

  function recordHistory(raw) {
    const res = transitionHistory(cmdHistory, historyState, { type: "record", text: raw }, MAX_HISTORY);
    const changed = res.entries.length !== cmdHistory.length || res.entries[res.entries.length - 1] !== cmdHistory[cmdHistory.length - 1];
    cmdHistory = res.entries;
    historyState = res.state;
    if (changed) saveHistory();
  }

  function resetHistoryCursor() {
    historyState = transitionHistory(cmdHistory, historyState, { type: "reset" }, MAX_HISTORY).state;
  }

  function navigateHistory(dir) {
    const res = transitionHistory(
      cmdHistory,
      historyState,
      dir === "prev" ? { type: "prev", currentInput: els.cmdInput.value } : { type: "next" },
      MAX_HISTORY,
    );
    historyState = res.state;
    if (res.output === undefined) return false;
    els.cmdInput.value = res.output;
    els.cmdInput.setSelectionRange(res.output.length, res.output.length);
    pickerDismissed = true;
    suggestions = [];
    renderPicker();
    return true;
  }

  loadHistory();

  const QUICK_COMMANDS = [
    ["/model ", "show or set the main model"],
    ["/status", "show chat view & compactor status"],
    ["/conclave ", "run the 8-agent review pipeline"],
    ["/layer ", "checkpoints, branches, diff & rewind"],
    ["/settings", "inspect or change settings.json"],
    ["/skills", "list loaded SKILL.md skills"],
    ["/akashic status", "inspect memory & vault status"],
    ["/telemetry", "last 24h requests, latency & cost"],
  ];

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  async function copyCodeText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      return true;
    } catch {
      return false;
    }
  }

  function appendInlineText(parent, text) {
    const str = String(text || "");
    const re = /\`([^\`\\n]+)\`/g;
    let last = 0;
    let match;
    while ((match = re.exec(str)) !== null) {
      if (match.index > last) {
        parent.appendChild(document.createTextNode(str.slice(last, match.index)));
      }
      parent.appendChild(el("code", "inline-code", match[1]));
      last = re.lastIndex;
    }
    if (last < str.length) {
      parent.appendChild(document.createTextNode(str.slice(last)));
    }
  }

  function decodeCompactCode(lines) {
    return lines.map((row) => row.map((sp) => (typeof sp === "string" ? sp : sp[0])).join("")).join("\\n");
  }

  function buildCodeBlock(seg) {
    const isTuple = Array.isArray(seg);
    const langLabel = (isTuple ? seg[0] : seg.displayLang) || "code";
    const lines = isTuple ? (Array.isArray(seg[1]) ? seg[1] : []) : (Array.isArray(seg.lines) ? seg.lines : []);

    const wrap = el("div", "code-block");
    wrap.dataset.lang = langLabel;

    const hdr = el("div", "code-block-header");
    hdr.appendChild(el("span", "code-block-lang", langLabel));

    const copyBtn = el("button", "code-copy-btn", "Copy");
    copyBtn.type = "button";
    copyBtn.setAttribute("aria-label", "Copy " + langLabel + " code");
    copyBtn.addEventListener("click", async () => {
      const raw = isTuple ? decodeCompactCode(lines) : (seg.code || "");
      const ok = await copyCodeText(raw);
      copyBtn.textContent = ok ? "Copied" : "Copy failed";
      copyBtn.classList.toggle("copied", ok);
      setTimeout(() => {
        copyBtn.textContent = "Copy";
        copyBtn.classList.remove("copied");
      }, 1600);
    });
    hdr.appendChild(copyBtn);
    wrap.appendChild(hdr);

    const pre = el("pre", "code-block-pre");
    const codeEl = document.createElement("code");
    const frag = document.createDocumentFragment();
    const digits = String(Math.max(1, lines.length)).length;
    const gutterWidth = Math.max(26, digits * 8 + 14) + "px";

    for (let idx = 0; idx < lines.length; idx++) {
      const spans = lines[idx];
      const row = el("div", "code-line");
      const ln = el("span", "code-lineno", String(idx + 1));
      ln.setAttribute("aria-hidden", "true");
      ln.style.width = gutterWidth;
      row.appendChild(ln);

      const content = el("span", "code-line-content");
      if (!spans || spans.length === 0) {
        content.appendChild(document.createTextNode(" "));
      } else if (isTuple) {
        for (let j = 0; j < spans.length; j++) {
          const sp = spans[j];
          if (typeof sp === "string") {
            content.appendChild(document.createTextNode(sp));
          } else {
            const spanNode = document.createElement("span");
            spanNode.textContent = sp[0];
            let cls = sp[1] ? ("t" + sp[1]) : "";
            const flags = sp[2] || 0;
            if (flags & 1) cls += (cls ? " " : "") + "tb";
            if (flags & 2) cls += (cls ? " " : "") + "ti";
            if (cls) spanNode.className = cls;
            content.appendChild(spanNode);
          }
        }
      } else {
        for (let j = 0; j < spans.length; j++) {
          const sp = spans[j];
          if (!sp.token && !sp.color && !sp.bold && !sp.italic && !sp.dim) {
            content.appendChild(document.createTextNode(sp.text));
          } else {
            const spanNode = document.createElement("span");
            spanNode.textContent = sp.text;
            if (sp.token) spanNode.style.color = "var(--syn-" + sp.token + ")";
            else if (sp.color) spanNode.style.color = sp.color;
            if (sp.bold) spanNode.style.fontWeight = "700";
            if (sp.italic) spanNode.style.fontStyle = "italic";
            if (sp.dim && !sp.color && !sp.token) spanNode.style.color = "var(--muted)";
            content.appendChild(spanNode);
          }
        }
      }
      row.appendChild(content);
      frag.appendChild(row);
    }

    codeEl.appendChild(frag);
    pre.appendChild(codeEl);
    wrap.appendChild(pre);
    return wrap;
  }

  function renderRichBody(parent, text, segments) {
    if (!Array.isArray(segments) || segments.length === 0) {
      const div = el("div", "entry-body");
      appendInlineText(div, text);
      parent.appendChild(div);
      return;
    }
    const container = el("div", "entry-rich");
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (typeof seg === "string") {
        if (seg.trim() !== "") {
          const p = el("div", "entry-text");
          appendInlineText(p, seg.replace(/^\\n+|\\n+$/g, ""));
          container.appendChild(p);
        }
      } else if (Array.isArray(seg) || seg.kind === "code") {
        container.appendChild(buildCodeBlock(seg));
      } else if (seg.text && seg.text.trim() !== "") {
        const p = el("div", "entry-text");
        appendInlineText(p, seg.text.replace(/^\\n+|\\n+$/g, ""));
        container.appendChild(p);
      }
    }
    parent.appendChild(container);
  }

  function pillClass(st) {
    return "pill pill-" + String(st || "idle").replace(/\\s+/g, "-");
  }

  function stateDotColor(st) {
    if (st === "done") return "var(--ok)";
    if (st === "partial") return "var(--warn)";
    if (st === "failed" || st === "blocked") return "var(--error)";
    if (st === "running" || st === "awaiting approve") return "var(--accent-text)";
    return "var(--muted)";
  }

  function formatCount(n) {
    return n < 1000 ? String(n) : (Math.round(n / 100) / 10).toFixed(1) + "k";
  }

  function formatNumber(n) {
    return new Intl.NumberFormat("en-US").format(n);
  }

  function csrfToken() {
    const m = /(?:^|;\s*)piroboros_csrf=([^;]+)/.exec(document.cookie || "");
    return m ? m[1] : "";
  }

  async function postJson(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Piroboros-Token": csrfToken() },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    return res.json();
  }

  const renderSigs = {};
  const sameSig = (k, v) => (renderSigs[k] === v ? true : ((renderSigs[k] = v), false));
  const swap = (t, fn) => { const f = document.createDocumentFragment(); fn(f); t.replaceChildren(f); };
  function renderHeader(s) {
    const lb = s.session && s.session.layers;
    const conclaveSig = s.conclaveCount ? (s.conclaveCount.done + "/" + s.conclaveCount.total) : "";
    const layerText = lb && lb.branch ? ("Layers · " + lb.branch + (lb.headId !== null && lb.dirtyCount > 0 ? " *" + lb.dirtyCount : "")) : "Layers";
    if (sameSig("h", [
      String(s.header.color || ""),
      s.header.words,
      s.membersCount,
      conclaveSig,
      s.settings.main || "",
      s.cwd || "",
      layerText,
    ].join("\\x00"))) return;

    const rawColor = String(s.header.color || "");
    if (rawColor === "#3DDC97") els.hdrDot.style.color = "var(--ok)";
    else if (rawColor === "#FF5C7A") els.hdrDot.style.color = "var(--error)";
    else if (rawColor === "#E5B84B") els.hdrDot.style.color = "var(--warn)";
    else if (rawColor === "#A4133C") els.hdrDot.style.color = "var(--accent)";
    else els.hdrDot.style.color = rawColor;
    els.hdrWords.textContent = s.header.words;
    els.hdrMembers.textContent = s.membersCount + " members";
    if (s.conclaveCount) {
      els.hdrConclave.textContent = "conclave " + s.conclaveCount.done + "/" + s.conclaveCount.total;
      els.hdrConclave.classList.remove("hidden");
    } else {
      els.hdrConclave.classList.add("hidden");
    }
    els.chatModelLabel.textContent = " (" + (s.settings.main || "no model set") + ")";
    els.chatCwd.textContent = s.cwd || "";
    els.layersBtn.textContent = layerText;
  }

  const chatLineNodes = new Map();
  let chatEmptyNode = null;
  let chatTruncNode = null;
  let chatLiveSlot = null;
  let chatPendingSlot = null;
  let lastLiveSig = "";
  let lastPendingSig = "";

  function formatClock(ms) {
    const at = new Date(ms);
    return String(at.getHours()).padStart(2, "0") + ":" + String(at.getMinutes()).padStart(2, "0");
  }

  function buildChatEntryNode(line, showLabel, showHr) {
    const wrap = el("div", "chat-entry");
    wrap.dataset.key = line.key;
    if (showHr) wrap.appendChild(el("hr", "rule"));
    const timeText = (line.role === "user" || line.role === "assistant") && typeof line.ts === "number" && Number.isFinite(line.ts) ? formatClock(line.ts) : "";
    if (showLabel) {
      const lbl = el("div", "entry-label");
      if (line.role === "user") {
        lbl.appendChild(el("span", "accent", "●"));
        lbl.appendChild(el("span", null, "You"));
        if (timeText) lbl.appendChild(el("span", "entry-time", timeText));
      } else if (line.role === "report") {
        lbl.appendChild(el("span", "accent-text", "◆ " + (line.member || "member") + " report"));
        const st = (line.badge && line.badge.state) || (line.failed ? "failed" : "done");
        lbl.appendChild(el("span", pillClass(st), st));
        if (line.badge && line.badge.duration) {
          lbl.appendChild(el("span", "muted", "(" + line.badge.duration + ")"));
        }
      } else {
        lbl.appendChild(el("span", "accent-text", "◆ piroboros"));
        if (timeText) lbl.appendChild(el("span", "entry-time", timeText));
      }
      wrap.appendChild(lbl);
    } else if (timeText) {
      wrap.appendChild(el("div", "entry-time-row", timeText));
    }

    const tLines = line.tl || line.thinkingLines;
    if (tLines && tLines.length > 0) {
      const tb = el("div", "thinking-box");
      for (const t of tLines) tb.appendChild(el("div", "thinking-line", t));
      wrap.appendChild(tb);
    }

    const segs = line.cs || line.segments;
    if (line.role === "error" && !line.bounded) {
      wrap.appendChild(el("div", "entry-error", "✗ " + line.text));
    } else if (line.role === "error" && line.bounded) {
      const d = el("div", "entry-tool-error");
      d.appendChild(el("strong", null, "✗ " + (line.toolName || "tool") + "  "));
      d.appendChild(document.createTextNode(line.detail || line.text));
      wrap.appendChild(d);
    } else if (line.role === "system") {
      wrap.appendChild(el("div", "entry-body", "system: " + line.text));
    } else if (line.role === "hint") {
      wrap.appendChild(el("div", "entry-hint", line.text));
    } else if (line.role === "tool") {
      const rawLines = String(line.text || "").replace(/\\s+$/, "").split("\\n");
      const shown = rawLines.slice(0, 3).join("\\n");
      const more = rawLines.length > 3 ? "\\n(" + (rawLines.length - 3) + " more lines)" : "";
      wrap.appendChild(el("div", "entry-tool-out", shown + more));
    } else if (line.role === "assistant") {
      if (segs || line.body) renderRichBody(wrap, line.body || "", segs);
      if (line.calls) {
        for (const c of line.calls) {
          const row = el("div", "entry-tool-call");
          row.appendChild(el("span", "accent", "▸"));
          row.appendChild(el("strong", null, c.name));
          if (c.arg) row.appendChild(el("span", "muted", c.arg));
          wrap.appendChild(row);
        }
      }
    } else {
      renderRichBody(wrap, line.text || "", segs);
    }
    return wrap;
  }

  function renderChat(s) {
    const box = els.chatScroll;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
    const lines = s.lines || [];
    const hasContent = lines.length > 0 || Boolean(s.live) || (s.pending && s.pending.length > 0);

    if (!hasContent) {
      if (!chatEmptyNode) {
        box.innerHTML = "";
        chatLineNodes.clear();
        chatTruncNode = null;
        chatLiveSlot = null;
        chatPendingSlot = null;
        lastLiveSig = "";
        lastPendingSig = "";
        const empty = el("div", "empty-chat");
        empty.appendChild(el("div", "empty-chat-title", "◆ piroboros durable chat ready"));
        empty.appendChild(el("div", null, "Send a message to start a turn, or type / to open commands."));
        const grid = el("div", "cmd-grid");
        for (const [cmd, desc] of QUICK_COMMANDS) {
          const btn = el("button", "cmd-chip");
          btn.type = "button";
          btn.appendChild(el("span", "cmd-chip-name", cmd.trim()));
          btn.appendChild(el("span", "cmd-chip-desc", desc));
          btn.addEventListener("click", () => {
            if (cmd.endsWith(" ")) {
              els.cmdInput.value = cmd;
              els.cmdInput.focus();
              void refreshSuggestions();
            } else {
              void submitText(cmd);
            }
          });
          grid.appendChild(btn);
        }
        empty.appendChild(grid);
        chatEmptyNode = empty;
        box.appendChild(empty);
      }
    } else {
      if (chatEmptyNode) {
        chatEmptyNode.remove();
        chatEmptyNode = null;
      }
      if (s.truncatedHistory) {
        if (!chatTruncNode) {
          chatTruncNode = el("div", "muted", "(older history not shown)");
          box.insertBefore(chatTruncNode, box.firstChild);
        }
      } else if (chatTruncNode) {
        chatTruncNode.remove();
        chatTruncNode = null;
      }
      if (!chatLiveSlot) {
        chatLiveSlot = el("div", "chat-entry");
        box.appendChild(chatLiveSlot);
      }
      if (!chatPendingSlot) {
        chatPendingSlot = el("div", "chat-entry");
        box.appendChild(chatPendingSlot);
      }

      const activeKeys = new Set();
      let currentGroup = null;
      let cursor = chatTruncNode ? chatTruncNode.nextSibling : box.firstChild;

      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        activeKeys.add(line.key);
        const group = line.role === "user"
          ? "user"
          : (line.role === "assistant" || line.role === "tool" || (line.role === "error" && line.bounded))
            ? "assistant"
            : line.role === "report"
              ? "report:" + line.key
              : null;
        const showLabel = group !== null && group !== currentGroup;
        if (group !== null) currentGroup = group;
        const showHr = showLabel && line.role === "user" && idx > 0;
        const ctxKey = (showLabel ? "1" : "0") + (showHr ? "1" : "0");

        let rec = chatLineNodes.get(line.key);
        let node;
        if (rec && rec.ref === line && rec.ctx === ctxKey) {
          node = rec.el;
        } else {
          const lineSig = ctxKey + JSON.stringify(line);
          if (rec && rec.sig === lineSig) {
            rec.ref = line;
            rec.ctx = ctxKey;
            node = rec.el;
          } else {
            node = buildChatEntryNode(line, showLabel, showHr);
            if (rec) {
              const oldEl = rec.el;
              if (oldEl.parentNode === box) {
                oldEl.replaceWith(node);
                if (cursor === oldEl) cursor = node;
              }
            }
            chatLineNodes.set(line.key, { ref: line, ctx: ctxKey, sig: lineSig, el: node });
          }
        }

        if (node !== cursor) {
          const refNode = cursor && cursor.parentNode === box ? cursor : chatLiveSlot;
          box.insertBefore(node, refNode);
        } else {
          cursor = cursor.nextSibling;
        }
      }

      for (const [k, rec] of chatLineNodes.entries()) {
        if (!activeKeys.has(k)) {
          rec.el.remove();
          chatLineNodes.delete(k);
        }
      }

      const liveSig = s.live ? (currentGroup + JSON.stringify(s.live)) : "";
      if (liveSig !== lastLiveSig) {
        lastLiveSig = liveSig;
        chatLiveSlot.innerHTML = "";
        const lv = s.live;
        const lvTl = lv && (lv.tl || lv.thinkingLines);
        const lvSegs = lv && (lv.cs || lv.segments);
        if (lv && (lv.writing || lvSegs || (lvTl && lvTl.length > 0))) {
          if (currentGroup !== "assistant") {
            const lbl = el("div", "entry-label");
            lbl.appendChild(el("span", "accent-text", "◆ piroboros"));
            chatLiveSlot.appendChild(lbl);
          }
          if (lvTl && lvTl.length > 0) {
            const tb = el("div", "thinking-box");
            for (const t of lvTl) tb.appendChild(el("div", "thinking-line", t));
            chatLiveSlot.appendChild(tb);
          }
          if (lvSegs) {
            renderRichBody(chatLiveSlot, lv.writing || "", lvSegs);
            chatLiveSlot.appendChild(el("div", "entry-hint", "(writing)"));
          } else if (lv.writing) {
            chatLiveSlot.appendChild(el("div", "entry-body muted", lv.writing + " (writing)"));
          }
        }
      }

      const pendingSig = s.pending && s.pending.length > 0 ? JSON.stringify(s.pending) : "";
      if (pendingSig !== lastPendingSig) {
        lastPendingSig = pendingSig;
        chatPendingSlot.innerHTML = "";
        if (s.pending && s.pending.length > 0) {
          for (const item of s.pending) {
            const label = item.source === "conclave"
              ? "(queued) report from " + (item.member || "member")
              : "(queued) " + String(item.text || "").split(/\\r\\n?|\\n/)[0];
            chatPendingSlot.appendChild(el("div", "queued-item", label));
          }
        }
      }
    }

    if (s.running || (s.pane && s.pane.live)) {
      els.liveBar.classList.remove("hidden");
      els.liveBarText.textContent = s.liveLabel || "piroboros is working";
      els.stopBtn.classList.toggle("hidden", !s.running);
    } else {
      els.liveBar.classList.add("hidden");
    }

    const activeSearch = isChatSearchOpen(searchState) && chatSearchQuery(searchState).trim() !== "";
    if (activeSearch) {
      applySearchState(false);
    }
    if (atBottom && !activeSearch) box.scrollTop = box.scrollHeight;
  }

  function searchableLineText(line) {
    const parts = [];
    if (line.member) parts.push(line.member);
    if (line.toolName) parts.push(line.toolName);
    if (line.body) parts.push(line.body);
    else if (line.text) parts.push(line.text);
    if (line.detail && line.detail !== line.text) parts.push(line.detail);
    if (Array.isArray(line.cs)) {
      for (const seg of line.cs) {
        if (typeof seg === "string") parts.push(seg);
        else if (Array.isArray(seg)) parts.push(decodeCompactCode(seg[1] || []));
      }
    }
    if (Array.isArray(line.calls)) {
      for (const c of line.calls) {
        parts.push(c.name || "");
        if (c.arg) parts.push(c.arg);
      }
    }
    return parts.join("\\n");
  }

  function unwrapSearchMarks(root) {
    const marks = root.querySelectorAll("mark.search-hit");
    for (let i = 0; i < marks.length; i++) {
      const m = marks[i];
      const parent = m.parentNode;
      if (!parent) continue;
      parent.replaceChild(document.createTextNode(m.textContent || ""), m);
      parent.normalize();
    }
    const ctxBtns = root.querySelectorAll(".search-ctx-btn");
    for (let i = 0; i < ctxBtns.length; i++) ctxBtns[i].remove();
  }

  function highlightContainerText(container, lowerNeedle, isActive) {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        if (p.closest(".code-copy-btn, .code-lineno, .entry-time, .entry-time-row, .search-ctx-btn")) {
          return NodeFilter.FILTER_REJECT;
        }
        return node.nodeValue && node.nodeValue.length > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    const nodes = [];
    let cur = walker.nextNode();
    while (cur) {
      nodes.push(cur);
      cur = walker.nextNode();
    }
    if (nodes.length === 0) return 0;

    let full = "";
    const spans = [];
    for (let i = 0; i < nodes.length; i++) {
      const start = full.length;
      const val = nodes[i].nodeValue || "";
      full += val;
      spans.push({ node: nodes[i], start, end: full.length });
    }
    const lowerFull = full.toLowerCase();
    const ranges = [];
    let pos = 0;
    while (true) {
      const idx = lowerFull.indexOf(lowerNeedle, pos);
      if (idx < 0) break;
      ranges.push([idx, idx + lowerNeedle.length]);
      pos = idx + lowerNeedle.length;
    }
    if (ranges.length === 0) return 0;

    for (let i = 0; i < spans.length; i++) {
      const s = spans[i];
      const overlaps = [];
      for (let r = 0; r < ranges.length; r++) {
        const a = Math.max(s.start, ranges[r][0]);
        const b = Math.min(s.end, ranges[r][1]);
        if (a < b) overlaps.push([a - s.start, b - s.start]);
      }
      if (overlaps.length === 0) continue;
      const text = s.node.nodeValue || "";
      const frag = document.createDocumentFragment();
      let cursor = 0;
      for (let o = 0; o < overlaps.length; o++) {
        const [a, b] = overlaps[o];
        if (a > cursor) frag.appendChild(document.createTextNode(text.slice(cursor, a)));
        const mk = document.createElement("mark");
        mk.className = isActive ? "search-hit search-hit-active" : "search-hit";
        mk.textContent = text.slice(a, b);
        frag.appendChild(mk);
        cursor = b;
      }
      if (cursor < text.length) frag.appendChild(document.createTextNode(text.slice(cursor)));
      if (s.node.parentNode) s.node.parentNode.replaceChild(frag, s.node);
    }
    return ranges.length;
  }

  function highlightEntryNode(entryEl, lowerNeedle, isActive) {
    unwrapSearchMarks(entryEl);
    if (!lowerNeedle) return;
    const blocks = entryEl.querySelectorAll(".entry-label, .entry-text, .entry-body, .entry-error, .entry-tool-out, .entry-tool-error, .entry-tool-call, .entry-hint, .thinking-line, .code-line-content");
    for (let i = 0; i < blocks.length; i++) {
      highlightContainerText(blocks[i], lowerNeedle, isActive);
    }
  }

  function scrollToActiveMatch(smooth) {
    const key = chatSearchActiveKey(searchState);
    if (!key) return;
    const rec = chatLineNodes.get(key);
    if (!rec || !rec.el) return;
    const mark = rec.el.querySelector("mark.search-hit-active") || rec.el;
    try {
      mark.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "center" });
    } catch {
      rec.el.scrollIntoView();
    }
  }

  function applySearchState(shouldScroll, nextQueryOverride) {
    const rawQuery = nextQueryOverride !== undefined ? nextQueryOverride : chatSearchQuery(searchState);
    const q = isChatSearchOpen(searchState) ? rawQuery.trim() : "";
    const lower = q.toLowerCase();
    const lines = (state && Array.isArray(state.lines)) ? state.lines : [];
    const matchedKeys = new Set();
    const nextMatches = [];

    if (lower !== "") {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (searchableLineText(line).toLowerCase().includes(lower)) {
          matchedKeys.add(line.key);
          nextMatches.push(line.key);
        }
      }
    }

    if (isChatSearchOpen(searchState)) {
      if (nextQueryOverride !== undefined) {
        searchState = transitionChatSearch(searchState, { type: "set-query", query: rawQuery, matchKeys: nextMatches });
      } else {
        searchState = transitionChatSearch(searchState, { type: "sync-matches", matchKeys: nextMatches });
      }
    }

    const activeKey = chatSearchActiveKey(searchState) || null;
    const activeMatches = searchState.kind === "matched" ? searchState.matchKeys : [];
    const activeIdx = searchState.kind === "matched" ? searchState.activeIndex : -1;
    const filterOnly = Boolean(searchState.filterOnly);
    for (const [k, rec] of chatLineNodes.entries()) {
      const node = rec.el;
      if (lower === "") {
        node.classList.remove("search-hidden", "search-match", "search-active");
        unwrapSearchMarks(node);
        continue;
      }
      const isMatch = matchedKeys.has(k);
      const isActive = k === activeKey;
      node.classList.toggle("search-hidden", filterOnly && !isMatch);
      node.classList.toggle("search-match", isMatch);
      node.classList.toggle("search-active", isActive);
      if (isMatch) {
        highlightEntryNode(node, lower, isActive);
        if (isActive && filterOnly) {
          const lbl = node.querySelector(".entry-label");
          if (lbl) {
            const ctxBtn = el("button", "search-ctx-btn", "Show in context");
            ctxBtn.type = "button";
            ctxBtn.addEventListener("click", (ev) => {
              ev.stopPropagation();
              searchState = transitionChatSearch(searchState, { type: "set-filter", filterOnly: false });
              els.chatSearchFilter.setAttribute("aria-pressed", "false");
              applySearchState(true);
            });
            lbl.appendChild(ctxBtn);
          }
        }
      } else {
        unwrapSearchMarks(node);
      }
    }

    const hasMatches = activeMatches.length > 0;
    els.chatSearchPrev.disabled = !hasMatches;
    els.chatSearchNext.disabled = !hasMatches;
    els.chatSearchFilter.setAttribute("aria-pressed", String(filterOnly));

    if (lower === "") {
      els.chatSearchCount.textContent = "";
      els.chatSearchCount.classList.remove("no-hits");
      els.chatSearchEmpty.classList.add("hidden");
    } else if (!hasMatches) {
      els.chatSearchCount.textContent = "0 matches";
      els.chatSearchCount.classList.add("no-hits");
      els.chatSearchEmptyText.textContent = 'No messages match "' + q + '" in this session.';
      els.chatSearchEmpty.classList.remove("hidden");
    } else {
      els.chatSearchCount.textContent = (activeIdx + 1) + " / " + activeMatches.length;
      els.chatSearchCount.classList.remove("no-hits");
      els.chatSearchEmpty.classList.add("hidden");
    }

    if (shouldScroll && hasMatches) {
      scrollToActiveMatch(true);
    }
  }

  function openChatSearch() {
    searchState = transitionChatSearch(searchState, { type: "open" });
    els.chatSearchBar.classList.remove("hidden");
    els.chatSearchBtn.setAttribute("aria-expanded", "true");
    els.chatSearchInput.focus();
    els.chatSearchInput.select();
    applySearchState(true);
  }

  function closeChatSearch() {
    if (!isChatSearchOpen(searchState)) return;
    searchState = transitionChatSearch(searchState, { type: "close" });
    els.chatSearchInput.value = "";
    els.chatSearchBar.classList.add("hidden");
    els.chatSearchEmpty.classList.add("hidden");
    els.chatSearchBtn.setAttribute("aria-expanded", "false");
    applySearchState(false);
    els.cmdInput.focus();
  }

  function stepChatSearch(dir) {
    if (searchState.kind !== "matched") return;
    searchState = transitionChatSearch(searchState, { type: "step", dir });
    applySearchState(true);
  }

  function renderSidePane(s) {
    if (sameSig("s", JSON.stringify([s.pane, s.session, s.members, s.activity, s.lastReply]))) return;

    swap(els.sidePane, (pane) => {
    const kvRow = (k, v, cls) => {
      const r = el("div", "kv-row");
      r.appendChild(el("span", "kv-key", k));
      r.appendChild(el("span", "kv-val" + (cls ? " " + cls : ""), v));
      pane.appendChild(r);
    };
    const p = s.pane;
    const visible = Boolean(p && p.visible);

    pane.appendChild(el("div", "side-section-title", visible ? ("◆ Conclave " + (p.mode === "review" ? "review" : "execution")) : "◆ Session"));

    if (visible) {
      const done = p.rows.filter((r) => r.state === "done").length;
      const pct = p.rows.length ? Math.round((done / p.rows.length) * 100) : 0;
      const bar = el("div", "progress-bar");
      const track = el("div", "progress-track");
      const fill = el("div", "progress-fill");
      fill.style.width = pct + "%";
      track.appendChild(fill);
      bar.appendChild(track);
      bar.appendChild(el("span", "muted", done + "/" + p.rows.length));
      pane.appendChild(bar);
    } else {
      const sess = s.session;
      for (const [k, v, cls] of [
        ["MAIN", sess.main || "not set", null],
        ["THINKING", sess.thinking, null],
        ["VIEW", Math.round(sess.viewBytes / 1000) + " KB / " + Math.round(sess.viewMax / 1000) + " KB", null],
        ["COMPACTOR", sess.compactor, null],
        ["MEMORY", sess.memoryText, sess.memoryText !== "ok" && sess.memoryText !== "not read yet" ? "warn" : null],
        ["WEB", sess.webText, sess.webKeyMissing ? "warn" : null],
        ["CODEMODE", sess.codemode ? (sess.codemode.enabled ? ("on (" + sess.codemode.toolCount + " tools)") : "off") : "on", sess.codemode && !sess.codemode.enabled ? "muted" : null],
      ]) kvRow(k, v, cls);
      if (sess.layers) {
        const lb = sess.layers;
        const savesText = lb.commitsCount === 1 ? "1 save" : lb.commitsCount + " saves";
        const deltaText = lb.headId === null
          ? "no baseline"
          : lb.dirtyCount === 0
            ? "clean"
            : lb.dirtyCount + " changed";
        const wsSuffix = lb.workspace ? (" · ws:" + lb.workspace.state) : "";
        const layerVal = lb.branch + " · " + savesText + " · " + deltaText + wsSuffix;
        const layerCls = (lb.workspace && (lb.workspace.state === "held" || lb.workspace.state === "conflicted")) || (lb.headId !== null && lb.dirtyCount > 0) ? "warn" : null;
        const layerRow = el("button", "kv-row-btn");
        layerRow.type = "button";
        layerRow.id = "side-layers-row";
        layerRow.title = "Open Layers drawer (checkpoints, branches, diff & rewind)";
        layerRow.appendChild(el("span", "kv-key", "LAYERS"));
        layerRow.appendChild(el("span", "kv-val" + (layerCls ? " " + layerCls : ""), layerVal));
        layerRow.addEventListener("click", () => { openLayersDrawer(); });
        pane.appendChild(layerRow);
      }
      pane.appendChild(el("div", "muted", sess.outcome ? ("last run: " + sess.outcome) : "/conclave <task>"));
    }

    pane.appendChild(el("hr", "rule"));

    for (const m of s.members || []) {
      const block = el("div", "member-block");
      const row = el("div", "member-row");
      const nameWrap = el("span", "member-name");
      const dot = el("span", null, "●");
      dot.style.color = stateDotColor(m.state);
      nameWrap.appendChild(dot);
      nameWrap.appendChild(el("span", null, m.name));
      row.appendChild(nameWrap);
      row.appendChild(el("span", pillClass(m.state), m.state));
      block.appendChild(row);
      if (m.meta) block.appendChild(el("div", "member-meta", m.meta));
      if (m.description) block.appendChild(el("div", "member-meta", m.description));
      pane.appendChild(block);
    }

    if (visible && p.active && ((p.child && p.child.length) || (p.thinkingLines && p.thinkingLines.length))) {
      pane.appendChild(el("hr", "rule"));
      pane.appendChild(el("div", "accent-text", "▸ " + p.active.name));
      for (const t of p.thinkingLines || []) pane.appendChild(el("div", "muted", t));
      for (const line of (p.child || []).slice(-6)) pane.appendChild(el("div", "muted", line));
    }

    if (visible && p.hint) {
      pane.appendChild(el("div", "muted", p.hint));
    }

    pane.appendChild(el("hr", "rule"));
    pane.appendChild(el("div", "side-section-title", "◆ Recent Activity"));
    if (!s.activity || s.activity.length === 0) {
      pane.appendChild(el("div", "muted", "no conclave run yet"));
    } else {
      for (const ev of s.activity) {
        const row = el("div", "activity-row");
        row.appendChild(el("span", "muted", ev.time + "  "));
        row.appendChild(el("span", null, ev.name));
        row.appendChild(el("span", "muted", " → "));
        const stEl = el("span", null, ev.state);
        stEl.style.color = stateDotColor(ev.state);
        row.appendChild(stEl);
        pane.appendChild(row);
        if (ev.detail) pane.appendChild(el("div", "activity-detail", ev.detail));
      }
    }

    if (s.lastReply) {
      const u = s.lastReply;
      const prompt = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
      pane.appendChild(el("hr", "rule"));
      pane.appendChild(el("div", "side-section-title", "◆ Resource Usage"));
      kvRow("Input", formatNumber(u.input || 0) + " tokens");
      kvRow("Output", formatNumber(u.output || 0) + " tokens");
      kvRow("Read", formatNumber(u.cacheRead || 0) + " tokens");
      if (prompt > 0) kvRow("Cache", Math.round(((u.cacheRead || 0) / prompt) * 100) + "%");
      if (u.contextWindow && u.contextWindow > 0) {
        const pct = Math.min(100, Math.round(((prompt + (u.output || 0)) / u.contextWindow) * 100));
        const r = el("div", "progress-bar");
        r.appendChild(el("span", "muted", "Context " + pct + "%"));
        const track = el("div", "progress-track");
        const fill = el("div", "progress-fill");
        fill.style.width = pct + "%";
        track.appendChild(fill);
        r.appendChild(track);
        pane.appendChild(r);
      }
    }
    });
  }

  function renderNoticesAndStatus(s) {
    if (!sameSig("n", JSON.stringify([s.standing, s.notes, s.alerts]))) {
      swap(els.notices, (nFrag) => {
        for (const st of s.standing || []) nFrag.appendChild(el("div", "standing-row", st));
        for (const note of s.notes || []) nFrag.appendChild(el("div", "note-row", note));
        for (const a of s.alerts || []) {
          const row = el("div", "alert-row", a.text);
          if (a.color) row.style.color = a.color;
          nFrag.appendChild(row);
        }
      });
      els.notices.classList.toggle("hidden", els.notices.children.length === 0);
    }

    if (!sameSig("st", (s.statusParts || []).join("\\x00"))) {
      swap(els.statusLine, (sFrag) => {
        (s.statusParts || []).forEach((part, i) => {
          if (i > 0) sFrag.appendChild(el("span", "sep", "│"));
          sFrag.appendChild(el("span", null, part));
        });
      });
    }

    if (!sameSig("ss", JSON.stringify(s.lastReply || null))) {
      if (s.lastReply) {
        const u = s.lastReply;
        const prompt = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
        const stats = [
          ["IN", formatCount(u.input || 0)],
          ["OUT", formatCount(u.output || 0)],
        ];
        if (prompt > 0) stats.push(["CACHE", Math.round(((u.cacheRead || 0) / prompt) * 100) + "%"]);
        if (u.contextWindow && u.contextWindow > 0) stats.push(["CTX", Math.round(((prompt + (u.output || 0)) / u.contextWindow) * 100) + "%"]);
        swap(els.statStrip, (ssFrag) => {
          stats.forEach(([k, v], i) => {
            if (i > 0) ssFrag.appendChild(el("span", "sep", "│"));
            ssFrag.appendChild(el("span", "muted", k));
            ssFrag.appendChild(el("span", null, v));
          });
        });
        els.statStrip.classList.remove("hidden");
      } else {
        els.statStrip.classList.add("hidden");
      }
    }

    const isRunning = Boolean(s.running);
    if (!sameSig("r", isRunning)) {
      els.cmdInput.placeholder = isRunning
        ? "Esc stops the turn, or type to steer..."
        : "Enter sends, / commands, ↑/↓ history, Esc stops, Ctrl+T thinking, Alt+T steps";
    }
  }

  function renderOverlay(s) {
    const ov = s.overlay;
    const nowOpen = Boolean(ov && (ov.request || ov.waiting));
    if (wasOverlayOpen && !nowOpen) suggestMemCache.clear();
    wasOverlayOpen = nowOpen;
    if (!nowOpen) {
      els.overlayPane.classList.add("hidden");
      els.mainPanes.classList.remove("hidden");
      els.inputForm.classList.remove("hidden");
      lastOverlayKey = "";
      activeChooseFilterInput = null;
      activeOverlayReqId = null;
      return;
    }
    els.overlayPane.classList.remove("hidden");
    els.mainPanes.classList.add("hidden");
    els.inputForm.classList.add("hidden");
    els.picker.classList.add("hidden");

    const req = ov.request || null;
    const reqId = req && typeof req.reqId === "number" ? req.reqId : null;
    activeOverlayReqId = reqId;
    const key = JSON.stringify({
      waiting: Boolean(ov.waiting),
      reqId,
      kind: req ? req.kind : "waiting",
      title: req ? req.title : "",
      message: req ? req.message : "",
      count: req && req.options ? req.options.length : 0,
      logLen: (ov.log || []).length,
    });
    if (key === lastOverlayKey) return;
    lastOverlayKey = key;

    els.overlayTitle.textContent = req ? (req.title || req.message || "Prompt") : "Waiting (Esc cancel)";
    els.overlayLog.innerHTML = "";
    for (const item of ov.log || []) {
      const row = el("div", "overlay-log " + (item.kind === "error" ? "error" : item.kind === "warn" ? "warn" : "muted"), item.text);
      els.overlayLog.appendChild(row);
    }

    const body = els.overlayBody;
    body.innerHTML = "";
    activeChooseFilterInput = null;
    if (!req) return;
    const reqPatch = typeof reqId === "number" ? { reqId } : {};
    if (req.kind === "choose") {
      const filterInput = el("input", "cmd-input");
      filterInput.type = "text";
      filterInput.placeholder = "Type to filter options...";
      filterInput.style.border = "1px solid var(--border)";
      filterInput.style.borderRadius = "4px";
      filterInput.style.padding = "5px 8px";
      filterInput.style.marginBottom = "8px";
      filterInput.style.width = "100%";
      activeChooseFilterInput = filterInput;

      const list = el("div", "overlay-scroll");
      list.style.maxHeight = "44vh";

      const renderOptions = () => {
        const needle = filterInput.value.toLowerCase();
        list.innerHTML = "";
        for (const opt of req.options || []) {
          if (needle && !opt.label.toLowerCase().includes(needle)) continue;
          const btn = el("button", "overlay-option" + (opt.disabled ? " disabled" : ""));
          btn.type = "button";
          btn.appendChild(el("span", null, opt.label));
          if (opt.disabled) btn.appendChild(el("span", "muted", opt.disabled));
          if (!opt.disabled) {
            btn.addEventListener("click", () => { void postJson("/api/overlay", { action: "choose", id: opt.id, ...reqPatch }); });
          }
          list.appendChild(btn);
        }
      };
      filterInput.addEventListener("input", renderOptions);
      body.appendChild(filterInput);
      body.appendChild(list);
      renderOptions();
      setTimeout(() => filterInput.focus(), 0);
    } else if (req.kind === "confirm") {
      const actions = el("div", "overlay-actions");
      const yes = el("button", "btn btn-primary", "Yes");
      yes.type = "button";
      yes.addEventListener("click", () => { void postJson("/api/overlay", { action: "confirm", value: true, ...reqPatch }); });
      const no = el("button", "btn", "No");
      no.type = "button";
      no.addEventListener("click", () => { void postJson("/api/overlay", { action: "confirm", value: false, ...reqPatch }); });
      actions.appendChild(yes);
      actions.appendChild(no);
      body.appendChild(actions);
    } else if (req.kind === "text" || req.kind === "secret") {
      const form = el("form", "overlay-actions");
      const inp = el("input", "cmd-input");
      inp.type = req.kind === "secret" ? "password" : "text";
      inp.value = req.value || "";
      inp.style.border = "1px solid var(--accent)";
      inp.style.borderRadius = "4px";
      inp.style.padding = "6px 8px";
      inp.style.flex = "1";
      const submit = el("button", "btn btn-primary", "Submit");
      submit.type = "submit";
      form.appendChild(inp);
      form.appendChild(submit);
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        void postJson("/api/overlay", { action: "text", value: inp.value, ...reqPatch });
      });
      body.appendChild(form);
      setTimeout(() => inp.focus(), 0);
    }
  }

  const STATIC_SUBS = {
    conclave: ["approve", "cancel", "status", "undo", "merge", "discard", "retry"],
    codemode: ["on", "off", "status", "tools", "eval"],
    layer: ["status", "save", "log", "diff", "branch", "switch", "rewind", "merge", "delete"],
    theme: THEME_IDS,
    learn: ["now", "accept", "reject", "undo", "retry", "skip"],
    "thinking-steps": ["collapsed", "summary", "expanded", "global"],
    akashic: ["status", "accept", "vault"],
  };
  const VAULT_SUBS = ["status", "init", "sync", "commit", "push", "import", "accept"];
  const STEP_GLOBAL_SUBS = ["collapsed", "summary", "expanded", "clear"];

  let loadedSkills = [];
  let loadedSkillsRev = -1;
  let skillsFetching = false;

  async function ensureSkillsLoaded() {
    if (skillsFetching || loadedSkillsRev === lastSuggestRev) return;
    skillsFetching = true;
    const targetRev = lastSuggestRev;
    try {
      const res = await fetch("/api/skills");
      if (!res.ok) return;
      const data = await res.json();
      loadedSkills = Array.isArray(data.skills) ? data.skills : [];
      loadedSkillsRev = typeof data.suggestRev === "number" ? data.suggestRev : targetRev;
      if (els.cmdInput.value.startsWith("/") && !/\\s/.test(els.cmdInput.value)) {
        void refreshSuggestions();
      }
    } catch {} finally {
      skillsFetching = false;
    }
  }

  function localSuggest(val) {
    if (!val.startsWith("/")) return [];
    if (!/\\s/.test(val)) {
      const prefix = val.slice(1);
      if (!/^[a-z0-9-]*$/.test(prefix)) return [];
      const out = [];
      for (const b of BUILTINS) {
        if (b[0].startsWith(prefix)) {
          out.push({ complete: "/" + b[0] + " ", label: "/" + b[0], detail: b[1] + (b[2] ? "  " + b[2] : "") });
        }
      }
      if (loadedSkillsRev !== lastSuggestRev) void ensureSkillsLoaded();
      const skills = (state && state.skills) || loadedSkills || [];
      for (const sk of skills) {
        if (/^[a-z]/.test(sk.name) && sk.name.startsWith(prefix) && !BUILTINS.some((b) => b[0] === sk.name)) {
          out.push({ complete: "/" + sk.name + " ", label: "/" + sk.name, detail: sk.description + "  [request]", args: true });
        }
      }
      return out;
    }
    const m = /^\\/([a-z-]+)\\s+([\\s\\S]*)$/.exec(val);
    if (!m) return [];
    const name = m[1];
    if (name === "model" || name === "login" || name === "settings") return null;
    const arg = m[2];
    const tokens = arg.split(/\\s+/);
    const lead = "/" + name + " " + tokens.slice(0, -1).join(" ") + (tokens.length > 1 ? " " : "");
    const last = tokens[tokens.length - 1].toLowerCase();
    const matchWords = (choices, more) =>
      choices.filter((c) => c.startsWith(last)).map((c) => ({ complete: lead + c + (more && more.includes(c) ? " " : ""), label: c }));
    if (name === "thinking-steps") {
      if (tokens.length === 1) return matchWords(STATIC_SUBS[name], ["global"]);
      return tokens.length === 2 && tokens[0] === "global" ? matchWords(STEP_GLOBAL_SUBS) : [];
    }
    if (name === "akashic") {
      if (tokens.length === 1) return matchWords(STATIC_SUBS[name], ["vault"]);
      return tokens.length === 2 && tokens[0] === "vault" ? matchWords(VAULT_SUBS) : [];
    }
    if (name === "codemode") {
      return tokens.length > 1 ? [] : matchWords(STATIC_SUBS[name], ["eval"]);
    }
    if (name === "layer") {
      return tokens.length > 1 ? [] : matchWords(STATIC_SUBS[name], ["save", "diff", "branch", "switch", "rewind", "merge", "delete"]);
    }
    if (STATIC_SUBS[name]) return tokens.length > 1 ? [] : matchWords(STATIC_SUBS[name]);
    return [];
  }

  function renderPicker() {
    if (!isPickerOpen()) {
      els.picker.classList.add("hidden");
      return;
    }
    els.picker.classList.remove("hidden");
    const shown = suggestions.slice(0, 12);
    pickerIndex = Math.min(Math.max(0, pickerIndex), shown.length - 1);
    swap(els.pickerList, (frag) => {
      shown.forEach((entry, i) => {
        const btn = el("button", "picker-item" + (i === pickerIndex ? " selected" : "") + (entry.disabled ? " disabled" : ""));
        btn.type = "button";
        btn.appendChild(el("span", null, entry.label));
        if (entry.disabled) btn.appendChild(el("span", "picker-detail", entry.disabled));
        else if (entry.detail) btn.appendChild(el("span", "picker-detail", entry.detail));
        if (!entry.disabled) {
          btn.addEventListener("mousedown", (e) => {
            e.preventDefault();
            chooseSuggestion(entry);
          });
        }
        frag.appendChild(btn);
      });
      if (suggestTotal > shown.length) {
        frag.appendChild(el("div", "picker-more", "+" + (suggestTotal - shown.length) + " more — type to filter"));
      }
    });
  }

  function chooseSuggestion(entry) {
    if (!entry || entry.disabled) return;
    const text = entry.complete;
    if (text.endsWith(" ") || entry.args) {
      els.cmdInput.value = text;
      pickerDismissed = false;
      els.cmdInput.focus();
      void refreshSuggestions();
    } else {
      els.cmdInput.value = "";
      suggestions = [];
      suggestTotal = 0;
      renderPicker();
      void submitText(text);
    }
  }

  async function refreshSuggestions() {
    const val = els.cmdInput.value;
    if (!val.startsWith("/")) {
      if (suggestAbort) { suggestAbort.abort(); suggestAbort = null; }
      suggestions = [];
      suggestTotal = 0;
      renderPicker();
      return;
    }
    const local = localSuggest(val);
    if (local !== null) {
      if (suggestAbort) { suggestAbort.abort(); suggestAbort = null; }
      suggestions = local;
      suggestTotal = local.length;
      pickerIndex = 0;
      renderPicker();
      return;
    }
    const cached = suggestMemCache.get(val);
    if (cached) {
      suggestions = cached.items;
      suggestTotal = cached.total;
      pickerIndex = 0;
      renderPicker();
      return;
    }
    if (suggestAbort) suggestAbort.abort();
    const ctrl = new AbortController();
    suggestAbort = ctrl;
    const seq = ++suggestSeq;
    try {
      const res = await fetch("/api/suggest?q=" + encodeURIComponent(val), { signal: ctrl.signal });
      if (!res.ok || seq !== suggestSeq) return;
      const data = await res.json();
      const items = data.items || [];
      const total = data.total || items.length;
      if (suggestMemCache.size >= 40) suggestMemCache.delete(suggestMemCache.keys().next().value);
      suggestMemCache.set(val, { items, total });
      suggestions = items;
      suggestTotal = total;
      pickerIndex = 0;
      renderPicker();
    } catch {}
  }

  const APPEARANCE_KEY = "piroboros.appearance";
  const MAX_BG_BYTES = 8 * 1024 * 1024;
  let appearance = {
    theme: "crimson",
    background: { opacity: 0.42, blur: 0, paneOpacity: 0.88, fit: "cover" },
  };
  let lastAppearanceSig = "";
  let appliedThemeId = "";
  let pendingPreviewUrl = "";
  let bgImgUrl = "";
  let bgImgEl = null;
  let bgBaseCanvas = null;
  let bgBaseKey = "";
  let bgCanvasKey = "";
  let bgPreviewRaf = 0;
  let bgPreviewDirtyBlur = false;
  let appliedBgOpacity = "";
  let appliedPaneAlpha = "";
  let bgResizeTimer = null;

  function themeById(id) {
    return THEMES.find((t) => t[0] === id) || THEMES[0];
  }

  function setBgError(msg) {
    if (!msg) {
      els.bgError.textContent = "";
      els.bgError.classList.add("hidden");
    } else {
      els.bgError.textContent = msg;
      els.bgError.classList.remove("hidden");
    }
  }

  function setBgOpacity(val) {
    const s = String(val);
    if (s !== appliedBgOpacity) {
      appliedBgOpacity = s;
      els.bgLayer.style.opacity = s;
    }
  }

  function setPaneAlpha(val) {
    const s = String(val);
    if (s !== appliedPaneAlpha) {
      appliedPaneAlpha = s;
      document.documentElement.style.setProperty("--pane-alpha", s);
    }
  }

  function drawFitted(ctx, img, fit, cw, ch, vw, vh) {
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    const ratio = cw / vw;
    if (fit === "tile") {
      const pat = ctx.createPattern(img, "repeat");
      if (pat) {
        ctx.save();
        ctx.scale(ratio, ratio);
        ctx.fillStyle = pat;
        ctx.fillRect(0, 0, vw, vh);
        ctx.restore();
      }
      return;
    }
    const s = fit === "center" ? ratio : fit === "contain" ? Math.min(cw / iw, ch / ih) : Math.max(cw / iw, ch / ih);
    const dw = iw * s;
    const dh = ih * s;
    ctx.drawImage(img, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
  }

  function ensureBgBase(fit, cw, ch, vw, vh) {
    const key = bgImgUrl + "|" + fit + "|" + cw + "x" + ch;
    if (bgBaseCanvas && bgBaseKey === key) return bgBaseCanvas;
    if (!bgBaseCanvas) bgBaseCanvas = document.createElement("canvas");
    if (bgBaseCanvas.width !== cw) bgBaseCanvas.width = cw;
    if (bgBaseCanvas.height !== ch) bgBaseCanvas.height = ch;
    const bctx = bgBaseCanvas.getContext("2d");
    if (bctx) {
      bctx.clearRect(0, 0, cw, ch);
      drawFitted(bctx, bgImgEl, fit, cw, ch, vw, vh);
    }
    bgBaseKey = key;
    return bgBaseCanvas;
  }

  function renderBgCanvas(force) {
    const bg = appearance.background;
    const canvas = els.bgCanvas;
    if (!bg.ext || !bgImgEl || !bgImgEl.naturalWidth) {
      if (canvas.width || canvas.height) {
        canvas.width = 0;
        canvas.height = 0;
      }
      bgBaseKey = "";
      bgCanvasKey = "";
      return;
    }
    const vw = Math.max(1, window.innerWidth || 1280);
    const vh = Math.max(1, window.innerHeight || 720);
    const blur = bg.blur || 0;
    const blurScale = uiDrawerState.appearanceDragging ? 0.25 : blur >= 4 ? 0.25 : blur > 0 ? 0.5 : 0;
    let cw;
    let ch;
    if (blurScale > 0) {
      cw = Math.max(64, Math.round(vw * blurScale));
      ch = Math.max(64, Math.round(vh * blurScale));
    } else {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const rawW = vw * dpr;
      const rawH = vh * dpr;
      const cap = Math.min(1, 1920 / Math.max(rawW, rawH));
      cw = Math.max(1, Math.round(rawW * cap));
      ch = Math.max(1, Math.round(rawH * cap));
    }
    const key = bgImgUrl + "|" + bg.fit + "|" + blur + "|" + cw + "x" + ch;
    if (!force && key === bgCanvasKey) return;
    bgCanvasKey = key;
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, cw, ch);
    if (blurScale > 0) {
      const base = ensureBgBase(bg.fit, cw, ch, vw, vh);
      const blurPx = blur * (cw / vw);
      const pad = blurPx > 0 && (bg.fit === "cover" || bg.fit === "tile") ? Math.ceil(blurPx * 2) : 0;
      ctx.save();
      if (blurPx > 0) ctx.filter = "blur(" + blurPx.toFixed(2) + "px)";
      ctx.drawImage(base, -pad, -pad, cw + pad * 2, ch + pad * 2);
      ctx.restore();
    } else {
      drawFitted(ctx, bgImgEl, bg.fit, cw, ch, vw, vh);
    }
  }

  function loadBgImage(bgUrl) {
    if (bgImgUrl === bgUrl && bgImgEl) {
      if (bgImgEl.complete && bgImgEl.naturalWidth) renderBgCanvas(false);
      return;
    }
    bgImgUrl = bgUrl;
    bgImgEl = null;
    bgBaseKey = "";
    bgCanvasKey = "";
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      if (bgImgUrl !== bgUrl) return;
      bgImgEl = img;
      renderBgCanvas(true);
    };
    img.src = bgUrl;
  }

  function flushBgPreview() {
    bgPreviewRaf = 0;
    const bg = appearance.background;
    setPaneAlpha(bg.paneOpacity);
    if (bg.ext) {
      setBgOpacity(bg.opacity);
      if (bgPreviewDirtyBlur) {
        bgPreviewDirtyBlur = false;
        renderBgCanvas(false);
      }
    }
  }

  function scheduleBgPreview(needsBlur) {
    if (needsBlur) bgPreviewDirtyBlur = true;
    if (!bgPreviewRaf) bgPreviewRaf = requestAnimationFrame(flushBgPreview);
  }

  function applyAppearance(next, cacheLocal = true, fromServer = false) {
    if (!next || typeof next !== "object") return;
    if (fromServer) {
      uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "server-appearance" });
      if (!uiDrawerState.acceptServerAppearance) return;
    }
    const normalized = {
      theme: next.theme || "crimson",
      background: {
        opacity: 0.42,
        blur: 0,
        paneOpacity: 0.88,
        fit: "cover",
        ...(next.background || {}),
      },
    };
    const sig = JSON.stringify(normalized);
    if (sig === lastAppearanceSig) return;
    lastAppearanceSig = sig;
    appearance = normalized;
    if (cacheLocal) {
      try { localStorage.setItem(APPEARANCE_KEY, sig); } catch {}
    }

    const preset = themeById(appearance.theme);
    const root = document.documentElement;
    if (appliedThemeId !== preset[0]) {
      appliedThemeId = preset[0];
      root.dataset.theme = preset[0];
      root.dataset.mode = preset[2] ? "light" : "dark";
      const vals = preset[3];
      for (let i = 0; i < CSS_VARS.length; i++) {
        root.style.setProperty(CSS_VARS[i], vals[i]);
      }
    }

    const bg = appearance.background;
    setPaneAlpha(bg.paneOpacity);

    const hasBg = Boolean(bg.ext);
    document.body.classList.toggle("has-custom-bg", hasBg);
    if (hasBg) {
      const bgUrl = "/api/background?v=" + encodeURIComponent(String(bg.updatedAt || 1));
      setBgOpacity(bg.opacity);
      loadBgImage(bgUrl);
      pendingPreviewUrl = bgUrl;
      if (isAppearanceOpen() && els.bgPreviewImg.getAttribute("src") !== bgUrl) els.bgPreviewImg.src = bgUrl;
      els.bgFilename.textContent = bg.filename || ("background" + bg.ext);
      els.bgPreviewWrap.classList.remove("hidden");
    } else {
      pendingPreviewUrl = "";
      bgImgUrl = "";
      bgImgEl = null;
      setBgOpacity(0);
      renderBgCanvas(true);
      els.bgPreviewWrap.classList.add("hidden");
      els.bgPreviewImg.removeAttribute("src");
      els.bgFilename.textContent = "";
    }

    renderAppearanceControls();
  }

  function renderThemeGrid() {
    els.themeGrid.innerHTML = "";
    for (const preset of THEMES) {
      const btn = el("button", "theme-card");
      btn.type = "button";
      btn.dataset.themeId = preset[0];
      btn.setAttribute("aria-pressed", String(appearance.theme === preset[0]));

      const swatches = el("div", "theme-swatches");
      const vals = preset[3];
      for (const idx of [0, 5, 10]) {
        const sw = el("span", "theme-swatch");
        sw.style.background = vals[idx];
        swatches.appendChild(sw);
      }

      btn.appendChild(swatches);
      btn.appendChild(el("span", "theme-card-name", preset[1]));
      btn.appendChild(el("span", "theme-card-meta", preset[2] ? "Light" : "Dark"));
      btn.addEventListener("click", () => {
        applyAppearance({ ...appearance, theme: preset[0] });
        void persistAppearanceNow();
      });
      els.themeGrid.appendChild(btn);
    }
  }

  function renderAppearanceControls() {
    for (const btn of els.themeGrid.querySelectorAll(".theme-card")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.themeId === appearance.theme));
    }
    const bg = appearance.background;
    for (const btn of els.bgFitGroup.querySelectorAll(".fit-btn")) {
      btn.setAttribute("aria-pressed", String(btn.dataset.fit === bg.fit));
    }
    const opPct = Math.round(bg.opacity * 100);
    const panePct = Math.round(bg.paneOpacity * 100);
    els.bgOpacitySlider.value = String(opPct);
    els.bgOpacityVal.textContent = opPct + "%";
    els.bgBlurSlider.value = String(bg.blur);
    els.bgBlurVal.textContent = bg.blur + "px";
    els.bgPaneSlider.value = String(panePct);
    els.bgPaneVal.textContent = panePct + "%";
  }

  async function persistAppearanceNow() {
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "appearance-commit-start" });
    try {
      const res = await postJson("/api/appearance", appearance);
      if (res && res.appearance) applyAppearance(res.appearance);
    } finally {
      uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "appearance-commit-done" });
    }
  }

  function commitSliderAppearance() {
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "drag-end" });
    if (bgPreviewRaf) {
      cancelAnimationFrame(bgPreviewRaf);
      flushBgPreview();
    }
    if (appearance.background.ext) renderBgCanvas(false);
    if (!uiDrawerState.appearanceDirty) return;
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "appearance-commit-start" });
    const sig = JSON.stringify(appearance);
    lastAppearanceSig = sig;
    try { localStorage.setItem(APPEARANCE_KEY, sig); } catch {}
    void persistAppearanceNow();
  }

  function syncDrawerDom() {
    const mode = uiDrawerState.activeDrawer;
    els.appearanceBackdrop.classList.toggle("hidden", mode !== "appearance");
    els.layersBackdrop.classList.toggle("hidden", mode !== "layers");
  }

  function openAppearanceDrawer() {
    transitionDrawer(uiDrawerState.activeDrawer, "open-appearance");
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "open-appearance" });
    syncDrawerDom();
    setBgError("");
    if (pendingPreviewUrl && els.bgPreviewImg.getAttribute("src") !== pendingPreviewUrl) {
      els.bgPreviewImg.src = pendingPreviewUrl;
    }
    els.appearanceClose.focus();
  }

  function closeAppearanceDrawer() {
    if (uiDrawerState.appearanceDirty) commitSliderAppearance();
    transitionDrawer(uiDrawerState.activeDrawer, "close");
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "close-appearance" });
    syncDrawerDom();
    els.cmdInput.focus();
  }

  function isAppearanceOpen() {
    return uiDrawerState.activeDrawer === "appearance";
  }

  let layersState = null;

  function isLayersOpen() {
    return uiDrawerState.activeDrawer === "layers";
  }

  function setLayersFeedback(msg, tone) {
    if (!msg) {
      els.layersFeedback.textContent = "";
      els.layersFeedback.className = "layer-feedback hidden";
      return;
    }
    els.layersFeedback.textContent = msg;
    els.layersFeedback.className = "layer-feedback" + (tone ? " " + tone : "");
  }

  function syncLayersButtons() {
    const busy = uiDrawerState.layersBusy;
    els.layersSaveBtn.disabled = busy;
    els.layersBranchBtn.disabled = busy;
    els.layersRefreshBtn.disabled = busy;
  }

  function hideLayerDiff() {
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "hide-diff" });
    els.layersDiffPanel.classList.add("hidden");
    els.layersDiffFiles.innerHTML = "";
  }

  async function apiLayerPost(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Piroboros-Token": csrfToken() },
      body: JSON.stringify(body || {}),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(payload.error || "Layer action failed (" + res.status + ").");
    }
    return payload;
  }

  function renderLayersDrawer(st) {
    if (!st) return;
    layersState = st;
    const objLabel = st.casObjects === 1 ? "1 object" : st.casObjects + " objects";
    els.layersSubtitle.textContent = st.branch + " · " + st.trackedFiles + " files · " + objLabel;

    if (st.workspace) {
      const ws = st.workspace;
      els.layersWsCard.innerHTML = "";
      const top = el("div", "layer-ws-row");
      top.appendChild(el("strong", "warn", "Conclave Workspace #" + ws.id + " (" + ws.state + ")"));
      top.appendChild(el("span", "layer-tag", ws.changedCount + " files · " + ws.checkpoints + " saves"));
      els.layersWsCard.appendChild(top);
      if (ws.holdLabel) els.layersWsCard.appendChild(el("div", "drawer-hint", ws.holdLabel));
      const actions = el("div", "layer-actions");
      if (ws.state === "held" || ws.state === "conflicted") {
        const mergeBtn = el("button", "btn-sm", "Merge");
        mergeBtn.type = "button";
        mergeBtn.addEventListener("click", () => { closeLayersDrawer(); void submitText("/conclave merge"); });
        const discardBtn = el("button", "btn-sm btn-sm-danger", "Discard");
        discardBtn.type = "button";
        discardBtn.addEventListener("click", () => { closeLayersDrawer(); void submitText("/conclave discard"); });
        actions.appendChild(mergeBtn);
        actions.appendChild(discardBtn);
      } else {
        const stBtn = el("button", "btn-sm", "Inspect status");
        stBtn.type = "button";
        stBtn.addEventListener("click", () => { closeLayersDrawer(); void submitText("/conclave status"); });
        actions.appendChild(stBtn);
      }
      els.layersWsCard.appendChild(actions);
      els.layersWsCard.classList.remove("hidden");
    } else {
      els.layersWsCard.classList.add("hidden");
    }

    const dirty = st.dirty || [];
    if (st.headId === null) {
      els.layersDirtySummary.textContent = "No baseline yet — save a checkpoint or create a branch to start tracking.";
      els.layersDirtySummary.className = "drawer-hint";
      els.layersDirtyList.classList.add("hidden");
      els.layersDiffHeadBtn.classList.add("hidden");
    } else if (dirty.length === 0) {
      els.layersDirtySummary.textContent = "Working tree clean at #" + st.headId + ".";
      els.layersDirtySummary.className = "drawer-hint ok";
      els.layersDirtyList.classList.add("hidden");
      els.layersDiffHeadBtn.classList.add("hidden");
    } else {
      els.layersDirtySummary.textContent = dirty.length + (dirty.length === 1 ? " file changed" : " files changed") + " since #" + st.headId + ".";
      els.layersDirtySummary.className = "drawer-hint warn";
      els.layersDiffHeadBtn.classList.remove("hidden");
      els.layersDirtyList.innerHTML = "";
      const shown = dirty.slice(0, 14);
      for (const ch of shown) {
        const row = el("div", "dirty-item");
        const sym = ch.kind === "added" ? "+" : ch.kind === "deleted" ? "-" : "~";
        row.appendChild(el("span", "dirty-badge " + ch.kind, sym));
        row.appendChild(el("span", "dirty-path", ch.path));
        els.layersDirtyList.appendChild(row);
      }
      if (dirty.length > shown.length) {
        els.layersDirtyList.appendChild(el("div", "drawer-hint", "+" + (dirty.length - shown.length) + " more files"));
      }
      els.layersDirtyList.classList.remove("hidden");
    }

    els.layersBranchList.innerHTML = "";
    for (const br of st.branches || []) {
      const row = el("div", "layer-row" + (br.active ? " active" : ""));
      const main = el("div", "layer-row-main");
      const top = el("div", "layer-row-top");
      top.appendChild(el("span", br.active ? "ok" : "muted", br.active ? "●" : "○"));
      top.appendChild(el("span", "layer-name", br.name));
      top.appendChild(el("span", "layer-tag" + (br.active ? " layer-tag-accent" : ""), br.head !== null ? ("#" + br.head) : "empty"));
      main.appendChild(top);
      row.appendChild(main);

      const actions = el("div", "layer-actions");
      if (!br.active) {
        const swBtn = el("button", "btn-sm", "Switch");
        swBtn.type = "button";
        swBtn.addEventListener("click", () => { void runLayerSwitch(br.name); });
        actions.appendChild(swBtn);

        if (br.head !== null) {
          const mgBtn = el("button", "btn-sm", "Merge");
          mgBtn.type = "button";
          mgBtn.title = "3-way merge " + br.name + " into " + st.branch;
          mgBtn.addEventListener("click", () => { void runLayerMerge(br.name); });
          actions.appendChild(mgBtn);
        }

        if (br.name !== "main") {
          const delBtn = el("button", "btn-sm btn-sm-danger", "×");
          delBtn.type = "button";
          delBtn.title = "Delete branch " + br.name;
          delBtn.setAttribute("aria-label", "Delete branch " + br.name);
          delBtn.addEventListener("click", () => { void runLayerDeleteBranch(br.name); });
          actions.appendChild(delBtn);
        }
      } else {
        actions.appendChild(el("span", "layer-tag layer-tag-accent", "active"));
      }
      row.appendChild(actions);
      els.layersBranchList.appendChild(row);
    }

    els.layersCommitList.innerHTML = "";
    const commits = st.commits || [];
    if (commits.length === 0) {
      els.layersCommitList.appendChild(el("div", "drawer-hint", "No checkpoints on " + st.branch + " yet."));
    } else {
      for (const c of commits) {
        const row = el("div", "layer-row" + (c.isHead ? " active" : ""));
        const main = el("div", "layer-row-main");
        const top = el("div", "layer-row-top");
        top.appendChild(el("span", "layer-tag" + (c.isHead ? " layer-tag-accent" : ""), "#" + c.id));
        if (c.kind && c.kind !== "checkpoint") {
          top.appendChild(el("span", "layer-tag", c.kind));
        }
        top.appendChild(el("span", "layer-name", c.note || "(checkpoint)"));
        main.appendChild(top);
        const metaParts = [formatClock(c.at), c.changed + " chg"];
        if (c.mergeParent) metaParts.push("merge #" + c.mergeParent);
        main.appendChild(el("div", "layer-meta", metaParts.join(" · ")));
        row.appendChild(main);

        const actions = el("div", "layer-actions");
        const diffBtn = el("button", "btn-sm", "Diff");
        diffBtn.type = "button";
        diffBtn.addEventListener("click", () => { void loadLayerDiff("#" + c.id); });
        actions.appendChild(diffBtn);

        if (!c.isHead || dirty.length > 0) {
          const rwBtn = el("button", "btn-sm", "Rewind");
          rwBtn.type = "button";
          rwBtn.title = "Restore working tree to #" + c.id + " (auto-saves safety checkpoint)";
          rwBtn.addEventListener("click", () => { void runLayerRewind("#" + c.id); });
          actions.appendChild(rwBtn);
        }
        row.appendChild(actions);
        els.layersCommitList.appendChild(row);
      }
    }
  }

  async function refreshLayers(quiet) {
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "layers-fetch-start" });
    const reqSeq = uiDrawerState.activeLayersReqSeq;
    if (!quiet) syncLayersButtons();
    try {
      const res = await fetch("/api/layers", { cache: "no-store" });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(payload.error || "Could not load layers.");
      if (reqSeq !== uiDrawerState.activeLayersReqSeq) return;
      uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "layers-fetch-ok", reqSeq });
      renderLayersDrawer(payload);
    } catch (err) {
      if (reqSeq !== uiDrawerState.activeLayersReqSeq) return;
      uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "layers-fetch-err", reqSeq });
      if (!quiet) setLayersFeedback(err instanceof Error ? err.message : "Could not load layers.", "error");
    } finally {
      syncLayersButtons();
    }
  }

  async function loadLayerDiff(ref) {
    setLayersFeedback("", "");
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "diff-fetch-start" });
    const reqSeq = uiDrawerState.activeDiffReqSeq;
    const mutationSeq = uiDrawerState.mutationSeq;
    try {
      const res = await fetch("/api/layers/diff?ref=" + encodeURIComponent(ref), { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not compute diff.");
      uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "diff-fetch-ok", reqSeq, mutationSeq });
      if (!uiDrawerState.diffValid || reqSeq !== uiDrawerState.activeDiffReqSeq || mutationSeq !== uiDrawerState.mutationSeq) return;
      els.layersDiffTitle.textContent = "Diff vs " + data.refLabel + " (#" + data.commitId + ") · " + data.files.length + (data.files.length === 1 ? " file" : " files");
      els.layersDiffFiles.innerHTML = "";
      if (!data.files || data.files.length === 0) {
        els.layersDiffFiles.appendChild(el("div", "drawer-hint", "Working tree matches #" + data.commitId + " identically."));
      } else {
        for (const f of data.files.slice(0, 20)) {
          const card = el("div", "diff-file");
          const hdr = el("div", "diff-file-hdr");
          hdr.appendChild(el("span", "diff-file-path", f.path));
          const stats = el("div", "diff-file-stats");
          if (f.binary) {
            stats.appendChild(el("span", "muted", "binary"));
          } else {
            if (f.additions > 0) stats.appendChild(el("span", "ok", "+" + f.additions));
            if (f.deletions > 0) stats.appendChild(el("span", "error", "-" + f.deletions));
          }
          hdr.appendChild(stats);
          card.appendChild(hdr);
          const pre = el("pre", "diff-pre");
          const lines = String(f.patch || "").split("\\n").slice(0, 120);
          for (const line of lines) {
            const cls = line.startsWith("+ ") ? "add" : line.startsWith("- ") ? "del" : line.startsWith("@@") ? "hunk" : "ctx";
            pre.appendChild(el("span", "diff-line " + cls, line));
          }
          card.appendChild(pre);
          els.layersDiffFiles.appendChild(card);
        }
      }
      els.layersDiffPanel.classList.remove("hidden");
    } catch (err) {
      uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "diff-fetch-err", reqSeq });
      setLayersFeedback(err instanceof Error ? err.message : "Could not compute diff.", "error");
    }
  }

  async function runLayerAction(fallbackMsg, fn) {
    if (uiDrawerState.layersBusy) return;
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "layers-mutate-start" });
    syncLayersButtons();
    setLayersFeedback("", "");
    let ok = false;
    try {
      await fn();
      ok = true;
    } catch (err) {
      setLayersFeedback(err instanceof Error ? err.message : fallbackMsg, "error");
    } finally {
      uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "layers-mutate-done", ok });
      syncLayersButtons();
    }
  }

  function runLayerSave() {
    return runLayerAction("Checkpoint failed.", async () => {
      const note = els.layersNoteInput.value.trim();
      const data = await apiLayerPost("/api/layers/checkpoint", { note });
      els.layersNoteInput.value = "";
      hideLayerDiff();
      renderLayersDrawer(data.status);
      if (data.result && data.result.created && data.result.commit) {
        setLayersFeedback("Saved #" + data.result.commit.id + " on " + data.result.branch + " (" + data.result.changed + " changed).", "ok");
      } else {
        setLayersFeedback("Working tree is already clean on " + data.result.branch + ".", "warn");
      }
    });
  }

  function runLayerCreateBranch() {
    const name = els.layersBranchInput.value.trim();
    if (!name) return;
    return runLayerAction("Could not create branch.", async () => {
      const data = await apiLayerPost("/api/layers/branch", { name, switch: true });
      els.layersBranchInput.value = "";
      hideLayerDiff();
      renderLayersDrawer(data.status);
      const baseNote = data.result && data.result.baselineCommitId ? " (baseline #" + data.result.baselineCommitId + ")" : "";
      setLayersFeedback("Created and switched to branch " + name + baseNote + ".", "ok");
    });
  }

  function runLayerSwitch(name) {
    return runLayerAction("Could not switch branch.", async () => {
      const data = await apiLayerPost("/api/layers/switch", { name });
      hideLayerDiff();
      renderLayersDrawer(data.status);
      const r = data.result;
      const safety = r && r.safetyCommitId ? " · saved safety #" + r.safetyCommitId : "";
      setLayersFeedback("Switched to " + name + " (" + r.written + " written, " + r.deleted + " removed" + safety + ").", "ok");
    });
  }

  function runLayerRewind(ref) {
    return runLayerAction("Could not rewind.", async () => {
      const data = await apiLayerPost("/api/layers/rewind", { ref });
      hideLayerDiff();
      renderLayersDrawer(data.status);
      const r = data.result;
      const safety = r && r.safetyCommitId ? " · safety #" + r.safetyCommitId : "";
      setLayersFeedback("Rewound to #" + r.targetId + " as #" + r.commit.id + " (" + r.written + " written, " + r.deleted + " removed" + safety + ").", "ok");
    });
  }

  function runLayerMerge(branch) {
    return runLayerAction("Merge failed.", async () => {
      const data = await apiLayerPost("/api/layers/merge", { branch });
      hideLayerDiff();
      renderLayersDrawer(data.status);
      const r = data.result;
      if (r && r.merged) {
        setLayersFeedback(r.message, "ok");
      } else if (r && r.conflicts && r.conflicts.length > 0) {
        const list = r.conflicts.map((c) => c.path + " (" + c.kind + ")").join(", ");
        setLayersFeedback("Merge refused (non-destructive) — conflicts: " + list, "error");
      } else {
        setLayersFeedback((r && r.message) || "Merge did not complete.", "warn");
      }
    });
  }

  function runLayerDeleteBranch(name) {
    return runLayerAction("Could not delete branch.", async () => {
      const data = await apiLayerPost("/api/layers/delete-branch", { name });
      renderLayersDrawer(data.status);
      setLayersFeedback("Deleted branch " + name + ".", "ok");
    });
  }

  function openLayersDrawer() {
    if (isAppearanceOpen() && uiDrawerState.appearanceDirty) {
      commitSliderAppearance();
    }
    transitionDrawer(uiDrawerState.activeDrawer, "open-layers");
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "open-layers" });
    syncDrawerDom();
    setLayersFeedback("", "");
    hideLayerDiff();
    els.layersClose.focus();
    void refreshLayers(false);
  }

  function closeLayersDrawer() {
    transitionDrawer(uiDrawerState.activeDrawer, "close");
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "close-layers" });
    syncDrawerDom();
    els.cmdInput.focus();
  }

  els.layersBtn.addEventListener("click", openLayersDrawer);
  els.layersClose.addEventListener("click", closeLayersDrawer);
  els.layersDone.addEventListener("click", closeLayersDrawer);
  els.layersRefreshBtn.addEventListener("click", () => { void refreshLayers(false); });
  els.layersDiffHeadBtn.addEventListener("click", () => { void loadLayerDiff("HEAD"); });
  els.layersDiffCloseBtn.addEventListener("click", hideLayerDiff);
  els.layersBackdrop.addEventListener("click", (e) => {
    if (e.target === els.layersBackdrop) closeLayersDrawer();
  });
  els.layersSaveForm.addEventListener("submit", (e) => {
    e.preventDefault();
    void runLayerSave();
  });
  els.layersBranchForm.addEventListener("submit", (e) => {
    e.preventDefault();
    void runLayerCreateBranch();
  });

  async function handleBackgroundFile(file) {
    setBgError("");
    if (!file) return;
    const name = String(file.name || "");
    const lower = name.toLowerCase();
    if (!lower.endsWith(".jpg") && !lower.endsWith(".jpeg") && !lower.endsWith(".png")) {
      setBgError("Unsupported file type. Please choose a .jpg, .jpeg, or .png image.");
      return;
    }
    if (file.size === 0) {
      setBgError("Selected file is empty.");
      return;
    }
    if (file.size > MAX_BG_BYTES) {
      setBgError("Image exceeds the 8 MB limit.");
      return;
    }
    els.bgUploadBtn.disabled = true;
    els.bgUploadBtn.textContent = "Uploading...";
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("Could not read file."));
        reader.readAsDataURL(file);
      });
      const res = await fetch("/api/background", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Piroboros-Token": csrfToken() },
        body: JSON.stringify({ filename: name, dataBase64: dataUrl }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || !payload.ok) {
        setBgError(payload.error || "Could not upload background image.");
        return;
      }
      if (payload.appearance) applyAppearance(payload.appearance);
    } catch (err) {
      setBgError(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      els.bgUploadBtn.disabled = false;
      els.bgUploadBtn.textContent = "Choose Image (.jpg, .jpeg, .png)";
      els.bgFileInput.value = "";
    }
  }

  renderThemeGrid();
  try {
    const cached = localStorage.getItem(APPEARANCE_KEY);
    if (cached) applyAppearance(JSON.parse(cached), false);
    else applyAppearance(appearance, false);
  } catch {
    applyAppearance(appearance, false);
  }

  els.appearanceBtn.addEventListener("click", openAppearanceDrawer);
  els.appearanceClose.addEventListener("click", closeAppearanceDrawer);
  els.appearanceDone.addEventListener("click", closeAppearanceDrawer);
  els.appearanceBackdrop.addEventListener("click", (e) => {
    if (e.target === els.appearanceBackdrop) closeAppearanceDrawer();
  });

  els.bgUploadBtn.addEventListener("click", () => els.bgFileInput.click());
  els.bgFileInput.addEventListener("change", () => {
    const file = els.bgFileInput.files && els.bgFileInput.files[0];
    void handleBackgroundFile(file);
  });

  els.bgDropZone.addEventListener("dragover", (e) => {
    e.preventDefault();
    els.bgDropZone.classList.add("drag-over");
  });
  els.bgDropZone.addEventListener("dragleave", () => {
    els.bgDropZone.classList.remove("drag-over");
  });
  els.bgDropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    els.bgDropZone.classList.remove("drag-over");
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    void handleBackgroundFile(file);
  });

  els.bgRemoveBtn.addEventListener("click", async () => {
    setBgError("");
    const res = await fetch("/api/background", { method: "DELETE", headers: { "X-Piroboros-Token": csrfToken() } });
    const payload = await res.json().catch(() => ({}));
    if (res.ok && payload.appearance) applyAppearance(payload.appearance);
  });

  for (const btn of els.bgFitGroup.querySelectorAll(".fit-btn")) {
    btn.addEventListener("click", () => {
      const fit = btn.dataset.fit || "cover";
      applyAppearance({ ...appearance, background: { ...appearance.background, fit } });
      void persistAppearanceNow();
    });
  }

  els.bgOpacitySlider.addEventListener("input", () => {
    const opPct = Number(els.bgOpacitySlider.value);
    els.bgOpacityVal.textContent = opPct + "%";
    appearance = { ...appearance, background: { ...appearance.background, opacity: opPct / 100 } };
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "drag-start" });
    scheduleBgPreview(false);
  });
  els.bgOpacitySlider.addEventListener("change", commitSliderAppearance);

  els.bgBlurSlider.addEventListener("input", () => {
    const blur = Number(els.bgBlurSlider.value);
    els.bgBlurVal.textContent = blur + "px";
    appearance = { ...appearance, background: { ...appearance.background, blur } };
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "drag-start" });
    scheduleBgPreview(true);
  });
  els.bgBlurSlider.addEventListener("change", commitSliderAppearance);

  els.bgPaneSlider.addEventListener("input", () => {
    const panePct = Number(els.bgPaneSlider.value);
    els.bgPaneVal.textContent = panePct + "%";
    appearance = { ...appearance, background: { ...appearance.background, paneOpacity: panePct / 100 } };
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "drag-start" });
    scheduleBgPreview(false);
  });
  els.bgPaneSlider.addEventListener("change", commitSliderAppearance);

  window.addEventListener("resize", () => {
    if (!appearance.background.ext) return;
    if (bgResizeTimer) clearTimeout(bgResizeTimer);
    bgResizeTimer = setTimeout(() => {
      bgResizeTimer = null;
      renderBgCanvas(false);
    }, 150);
  });

  els.appearanceReset.addEventListener("click", async () => {
    setBgError("");
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "appearance-commit-start" });
    await fetch("/api/background", { method: "DELETE", headers: { "X-Piroboros-Token": csrfToken() } });
    const defaults = {
      theme: "crimson",
      background: { opacity: 0.42, blur: 0, paneOpacity: 0.88, fit: "cover" },
    };
    applyAppearance(defaults);
    await persistAppearanceNow();
  });

  async function submitText(raw) {
    const text = raw.trim();
    if (!text) return;
    recordHistory(text);
    els.cmdInput.value = "";
    suggestions = [];
    pickerDismissed = false;
    renderPicker();
    const res = await postJson("/api/input", { text });
    if (res && res.restore !== undefined) {
      els.cmdInput.value = res.restore;
    }
    if (res && res.openAppearance) {
      openAppearanceDrawer();
    }
  }

  function isPickerOpen() {
    return !pickerDismissed && suggestions.length > 0 && !(state && state.overlay && (state.overlay.request || state.overlay.waiting));
  }

  els.chatSearchBtn.addEventListener("click", () => {
    if (isChatSearchOpen(searchState)) closeChatSearch();
    else openChatSearch();
  });
  els.chatSearchInput.addEventListener("input", () => {
    applySearchState(true, els.chatSearchInput.value);
  });
  els.chatSearchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      stepChatSearch(e.shiftKey ? "prev" : "next");
    }
  });
  els.chatSearchPrev.addEventListener("click", () => stepChatSearch("prev"));
  els.chatSearchNext.addEventListener("click", () => stepChatSearch("next"));
  els.chatSearchFilter.addEventListener("click", () => {
    searchState = transitionChatSearch(searchState, { type: "toggle-filter" });
    els.chatSearchFilter.setAttribute("aria-pressed", String(Boolean(searchState.filterOnly)));
    applySearchState(true);
  });
  els.chatSearchClose.addEventListener("click", closeChatSearch);
  els.chatSearchClearBtn.addEventListener("click", () => {
    els.chatSearchInput.value = "";
    applySearchState(false, "");
    els.chatSearchInput.focus();
  });
  els.chatScroll.addEventListener("click", (e) => {
    if (!isChatSearchOpen(searchState) || searchState.kind !== "matched" || searchState.matchKeys.length === 0) return;
    if (e.target && e.target.closest && e.target.closest("button, a")) return;
    const sel = window.getSelection && window.getSelection();
    if (sel && String(sel).length > 0) return;
    const entry = e.target && e.target.closest ? e.target.closest(".chat-entry") : null;
    if (!entry || !entry.dataset.key) return;
    const prevKey = chatSearchActiveKey(searchState);
    searchState = transitionChatSearch(searchState, { type: "select-key", key: entry.dataset.key });
    if (chatSearchActiveKey(searchState) !== prevKey) {
      applySearchState(false);
    }
  });

  function applyRestoredIfNewer(text, seq) {
    if (text === undefined || text === null) return;
    const nextSeq = typeof seq === "number" ? seq : lastRestoredSeq + 1;
    if (nextSeq > lastRestoredSeq) {
      lastRestoredSeq = nextSeq;
      resetHistoryCursor();
      els.cmdInput.value = text;
    }
  }

  async function resyncFullState(requestId) {
    try {
      const res = await fetch("/api/state", { cache: "no-store" });
      if (!res.ok) {
        sseState = transitionSseClient(sseState, { type: "resync_err", requestId }).state;
        return;
      }
      const rawRevHdr = res.headers.get("x-piroboros-rev");
      const revHdr = rawRevHdr !== null && rawRevHdr.trim() !== "" ? Number(rawRevHdr) : NaN;
      const epochHdr = res.headers.get("x-piroboros-epoch");
      const full = await res.json();
      const nextRev = Number.isFinite(revHdr) && revHdr >= 0 ? revHdr : (full && typeof full.rev === "number" ? full.rev : -1);
      const tr = transitionSseClient(sseState, {
        type: "resync_ok",
        requestId,
        rev: nextRev,
        epoch: epochHdr || (full && typeof full.epoch === "string" ? full.epoch : null),
      });
      sseState = tr.state;
      if (tr.effect.kind === "apply_full") applyFullState(full);
    } catch {
      sseState = transitionSseClient(sseState, { type: "resync_err", requestId }).state;
    }
  }

  function applyFullState(next) {
    state = next;
    if (typeof next.suggestRev === "number" && next.suggestRev !== lastSuggestRev) {
      lastSuggestRev = next.suggestRev;
      suggestMemCache.clear();
    }
    applyRestoredIfNewer(next.restoredInput, next.restoredInputSeq);
    if (next.appearance) applyAppearance(next.appearance, true, true);
    renderHeader(next);
    renderOverlay(next);
    renderPicker();
    renderChat(next);
    renderSidePane(next);
    renderNoticesAndStatus(next);
  }

  function applyMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const msgEpoch = typeof msg.epoch === "string" ? msg.epoch : null;
    if (msg.t === "f" && msg.s) {
      const tr = transitionSseClient(sseState, { type: "sse_full", rev: typeof msg.rev === "number" ? msg.rev : -1, epoch: msgEpoch });
      sseState = tr.state;
      if (tr.effect.kind === "apply_full") applyFullState(msg.s);
      return;
    }
    if (msg.t === "p") {
      const baseRev = typeof msg.b === "number" ? msg.b : -1;
      const tr = transitionSseClient(sseState, {
        type: "sse_patch",
        rev: typeof msg.rev === "number" ? msg.rev : -1,
        baseRev,
        epoch: msgEpoch,
      });
      sseState = tr.state;
      if (tr.effect.kind === "start_resync") {
        void resyncFullState(tr.effect.requestId);
        return;
      }
      if (tr.effect.kind !== "apply_patch" || !state) return;
      const p = msg.p || {};
      let dHeader = false;
      let dOverlay = false;
      let dChat = false;
      let dSide = false;
      let dNotices = false;
      let dAppearance = false;

      const isSafePatchKey = (k) => k !== "__proto__" && k !== "constructor" && k !== "prototype";

      function applyMergePatch(target, delta) {
        const out = target && typeof target === "object" && !Array.isArray(target) ? target : {};
        if (!delta || typeof delta !== "object") return out;
        const delList = delta[DELETE_SENTINEL];
        if (Array.isArray(delList)) {
          for (let i = 0; i < delList.length; i++) {
            const dk = delList[i];
            if (typeof dk === "string" && isSafePatchKey(dk)) delete out[dk];
          }
        }
        for (const key of Object.keys(delta)) {
          if (key === DELETE_SENTINEL || !isSafePatchKey(key)) continue;
          const val = delta[key];
          if (val && typeof val === "object" && !Array.isArray(val)) {
            const existing = Object.prototype.hasOwnProperty.call(out, key) ? out[key] : undefined;
            out[key] = applyMergePatch(existing, val);
          } else {
            out[key] = val;
          }
        }
        return out;
      }

      const markDirty = (k) => {
        if (k === "header" || k === "membersCount" || k === "conclaveCount" || k === "settings" || k === "cwd" || k === "version") dHeader = true;
        if (k === "overlay") dOverlay = true;
        if (k === "lines" || k === "live" || k === "liveLabel" || k === "pending" || k === "running" || k === "truncatedHistory" || k === "pane") dChat = true;
        if (k === "pane" || k === "session" || k === "members" || k === "activity" || k === "lastReply") dSide = true;
        if (k === "standing" || k === "notes" || k === "alerts" || k === "statusParts" || k === "lastReply" || k === "running") dNotices = true;
        if (k === "appearance") dAppearance = true;
      };

      if (Array.isArray(msg.d)) {
        for (let i = 0; i < msg.d.length; i++) {
          const k = msg.d[i];
          if (typeof k === "string" && isSafePatchKey(k)) {
            delete state[k];
            markDirty(k);
          }
        }
      }
      for (const k of Object.keys(p)) {
        if (!isSafePatchKey(k)) continue;
        const v = p[k];
        if (k === DELETE_SENTINEL && Array.isArray(v)) {
          for (let i = 0; i < v.length; i++) {
            const dk = v[i];
            if (typeof dk === "string" && isSafePatchKey(dk)) {
              delete state[dk];
              markDirty(dk);
            }
          }
          continue;
        }
        state[k] = v;
        markDirty(k);
      }
      if (msg.m && typeof msg.m === "object") {
        for (const k of Object.keys(msg.m)) {
          if (!isSafePatchKey(k)) continue;
          const existing = Object.prototype.hasOwnProperty.call(state, k) ? state[k] : undefined;
          state[k] = applyMergePatch(existing, msg.m[k]);
          markDirty(k);
        }
      }
      if (typeof state.suggestRev === "number" && state.suggestRev !== lastSuggestRev) {
        lastSuggestRev = state.suggestRev;
        suggestMemCache.clear();
      }
      if (p.restoredInput !== undefined || p.restoredInputSeq !== undefined) {
        applyRestoredIfNewer(state.restoredInput, state.restoredInputSeq);
      }
      if (Array.isArray(msg.la) && msg.la.length > 0) {
        if (!Array.isArray(state.lines)) state.lines = [];
        for (let i = 0; i < msg.la.length; i++) state.lines.push(msg.la[i]);
        dChat = true;
      }

      if (dAppearance && state.appearance) applyAppearance(state.appearance, true, true);
      if (dHeader || dSide) renderHeader(state);
      if (dOverlay) { renderOverlay(state); renderPicker(); }
      if (dChat) renderChat(state);
      if (dSide) {
        renderSidePane(state);
        if (isLayersOpen() && !uiDrawerState.layersBusy) void refreshLayers(true);
      }
      if (dNotices) renderNoticesAndStatus(state);
      return;
    }
    applyFullState(msg);
  }

  els.cmdInput.addEventListener("input", () => {
    resetHistoryCursor();
    pickerDismissed = false;
    void refreshSuggestions();
  });

  els.cmdInput.addEventListener("keydown", (e) => {
    const open = isPickerOpen();
    if (open) {
      if (e.key === "ArrowDown") { e.preventDefault(); pickerIndex = (pickerIndex + 1) % Math.min(12, suggestions.length); renderPicker(); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); pickerIndex = (pickerIndex - 1 + Math.min(12, suggestions.length)) % Math.min(12, suggestions.length); renderPicker(); return; }
      if (e.key === "Tab") {
        e.preventDefault();
        const item = suggestions[pickerIndex];
        if (item && !item.disabled) {
          resetHistoryCursor();
          els.cmdInput.value = item.complete;
          void refreshSuggestions();
        }
        return;
      }
      if (e.key === "Enter") {
        const item = suggestions[pickerIndex];
        if (item && !item.disabled && els.cmdInput.value.trim() !== item.complete.trim()) {
          e.preventDefault();
          chooseSuggestion(item);
          return;
        }
      }
    }
    if (e.key === "ArrowUp" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      if (navigateHistory("prev")) e.preventDefault();
      return;
    }
    if (e.key === "ArrowDown" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      if (navigateHistory("next")) e.preventDefault();
      return;
    }
  });

  function overlayCancelBody() {
    return activeOverlayReqId !== null ? { action: "cancel", reqId: activeOverlayReqId } : { action: "cancel" };
  }

  function handleOverlayEscape() {
    if (activeChooseFilterInput && activeChooseFilterInput.value !== "") {
      activeChooseFilterInput.value = "";
      activeChooseFilterInput.dispatchEvent(new Event("input"));
      return;
    }
    void postJson("/api/overlay", overlayCancelBody());
  }

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "f" || e.key === "F")) {
      if (!isAppearanceOpen() && !isLayersOpen() && !(state && state.overlay && (state.overlay.request || state.overlay.waiting))) {
        e.preventDefault();
        openChatSearch();
        return;
      }
    }
    if (e.key === "Escape") {
      const action = resolveEscapeAction({
        layersDrawerOpen: isLayersOpen(),
        drawerOpen: isAppearanceOpen(),
        overlayOpen: Boolean(state && state.overlay && (state.overlay.request || state.overlay.waiting)),
        searchOpen: isChatSearchOpen(searchState),
        pickerOpen: isPickerOpen(),
        turnRunning: Boolean(state && state.running),
      });
      if (action === "close-layers-drawer") {
        e.preventDefault();
        closeLayersDrawer();
      } else if (action === "close-drawer") {
        e.preventDefault();
        closeAppearanceDrawer();
      } else if (action === "cancel-overlay") {
        e.preventDefault();
        handleOverlayEscape();
      } else if (action === "close-search") {
        e.preventDefault();
        closeChatSearch();
      } else if (action === "dismiss-picker") {
        e.preventDefault();
        pickerDismissed = true;
        renderPicker();
      } else if (action === "abort-turn") {
        e.preventDefault();
        void postJson("/api/action", { action: "abort" });
      }
    } else if (e.ctrlKey && !e.altKey && (e.key === "t" || e.key === "T")) {
      e.preventDefault();
      void postJson("/api/action", { action: "cycle-thinking-level" });
    } else if (e.altKey && !e.ctrlKey && (e.key === "t" || e.key === "T")) {
      e.preventDefault();
      void postJson("/api/action", { action: "cycle-thinking-steps" });
    }
  });

  els.inputForm.addEventListener("submit", (e) => {
    e.preventDefault();
    void submitText(els.cmdInput.value);
  });

  els.stopBtn.addEventListener("click", () => { void postJson("/api/action", { action: "abort" }); });
  els.overlayCancel.addEventListener("click", () => { void postJson("/api/overlay", overlayCancelBody()); });

  function boot() {
    const es = new EventSource("/api/events");
    es.onmessage = (evt) => {
      try { applyMessage(JSON.parse(evt.data)); } catch (err) { console.error("SSE message error", err); }
    };
  }

  boot();
})();
</script>
</body>
</html>`;
}
