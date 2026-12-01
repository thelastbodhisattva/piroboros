import { THINKING_LEVELS } from "./config.ts";
import { THEME_IDS, THEMES, TUI_BG_PRESET_IDS } from "./tui/appearance.ts";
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

/** Self-contained HTML interface for piroboros, mirroring the framed Ink TUI palette with themes and custom backgrounds. */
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
		return [t.id, t.name, t.mode === "light" ? 1 : 0, idx === 0 ? v : v.map((x, k) => (x === baseVals[k] ? "" : x))];
	});
	const escJson = (v: unknown): string => JSON.stringify(v).replace(/</gu, "\\u003c");
	const themesJson = escJson(packedThemes);
	const cssVarsPacked = JSON.stringify(THEME_CSS_VARS.map((v) => v.slice(2)).join(" "));
	const cmdsJson = escJson(COMMANDS.map((c) => (c.args ? [c.name, c.description, c.args] : [c.name, c.description])));
	const themeIdsJson = escJson(THEME_IDS);
	const tuiBgIdsJson = escJson(TUI_BG_PRESET_IDS);
	const thinkingLevelsJson = escJson(THINKING_LEVELS);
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
    --bg: #1A1A1A; --bg-rgb: 26, 26, 26; --bg-elev: #202020; --bg-hover: #282828; --fg: #FFFFFF;
    --accent: #A4133C; --accent-text: #EC4D73; --accent-fg: #FFFFFF; --muted: #8C8C8C; --border: #3A3A3A;
    --ok: #3DDC97; --warn: #E5B84B; --error: #FF5C7A; --pill-dark-fg: #1A1A1A; --code-bg: #141414;
    --code-header: #1D1D1D; --code-lineno: #5C5C5C; --inline-bg: #252525; --inline-fg: #67D4F1;
    --syn-keyword: #EC4D73; --syn-string: #3DDC97; --syn-number: #E5B84B; --syn-type: #67D4F1;
    --syn-function: #8AB4F8; --syn-comment: #8C8C8C; --syn-operator: #D4D4D4; --syn-punctuation: #A6A6A6;
    --syn-diff-add: #3DDC97; --syn-diff-del: #FF5C7A; --syn-diff-hunk: #67D4F1; --syn-plain: #F0F0F0;
    --pane-alpha: 0.88; --font-mono: ui-monospace, "Cascadia Code", "JetBrains Mono", "Fira Code", Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--fg);
    font-family: var(--font-mono); font-size: 13px; line-height: 1.45; overflow: hidden;
  }
  .bg-layer { position: fixed; inset: 0; z-index: 0; pointer-events: none; contain: strict; overflow: hidden; transform: translateZ(0); opacity: 0; }
  .bg-canvas { display: block; width: 100%; height: 100%; }
  .shell { position: relative; z-index: 1; display: flex; flex-direction: column; height: 100vh; padding: 8px 12px 10px; gap: 6px; }
  .header, .pane-title, .drawer-header, .drawer-footer, .member-row, .live-bar, .bg-preview-row, .layer-ws-row, .layer-row, .diff-file-hdr, .slider-label {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .header {
    gap: 12px; padding: 4px 8px 6px; border-bottom: 1px solid var(--border); border-radius: 6px;
    flex-shrink: 0; white-space: nowrap; overflow: hidden;
  }
  body.has-custom-bg .header { background: rgba(var(--bg-rgb), var(--pane-alpha)); border: 1px solid var(--border); padding: 6px 10px; }
  .header-left, .header-right, .pane-title-right { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .pane-title-right, .drawer-header-actions { flex-shrink: 0; }
  .brand-diamond, .accent, .sep, .prompt-chevron { color: var(--accent); }
  .brand-name, .accent-text { color: var(--accent-text); }
  .brand-name, .prompt-chevron, .entry-label, .side-section-title, .empty-chat-title, .cmd-chip-name, .tk, .th, .tb, .drawer-title, .drawer-section-title, .theme-card-name, .layer-name, .dirty-badge, .diff-file-path, .diff-line.hunk { font-weight: 700; }
  .muted { color: var(--muted); }
  .ok { color: var(--ok); }
  .warn { color: var(--warn); }
  .error { color: var(--error); }
  .tc, .ti, .queued-item { font-style: italic; }

  .appearance-btn, .search-trigger-btn, .search-nav-btn, .fit-btn, .btn, .btn-sm {
    background: var(--bg); border: 1px solid var(--border); border-radius: 4px; color: var(--fg);
    font: inherit; cursor: pointer; white-space: nowrap; transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
  }
  .appearance-btn { background: var(--bg-elev); font-size: 12px; padding: 3px 10px; flex-shrink: 0; }
  .appearance-btn:hover, .appearance-btn:focus-visible, .btn-sm:hover:not(:disabled) {
    border-color: var(--accent); background: var(--bg-hover); color: var(--accent-text); outline: none;
  }
  .btn { padding: 5px 12px; }
  .btn:hover, .theme-card:hover { border-color: var(--accent); }
  .btn-primary { border-color: var(--accent); background: var(--accent); color: var(--accent-fg); font-weight: 700; }
  .btn-primary:hover { filter: brightness(1.12); }
  .btn-sm { padding: 2px 8px; font-size: 11.5px; }
  .btn-sm:disabled { opacity: 0.45; cursor: default; }
  .btn-sm-danger:hover:not(:disabled) { border-color: var(--error); color: var(--error); }

  .main { display: flex; flex: 1; min-height: 0; gap: 10px; }
  .pane { border: 1px solid var(--border); border-radius: 6px; padding: 8px 12px; display: flex; flex-direction: column; min-height: 0; background: var(--bg); }
  body.has-custom-bg .pane, body.has-custom-bg .input-box, body.has-custom-bg .picker, body.has-custom-bg .overlay-pane { background: rgba(var(--bg-rgb), var(--pane-alpha)); }
  body.has-custom-bg .notices, body.has-custom-bg .status-line { background: rgba(var(--bg-rgb), var(--pane-alpha)); border-radius: 5px; padding: 4px 8px; }
  .chat-pane { flex: 7; min-width: 0; }
  .side-pane { flex: 3; min-width: 280px; max-width: 420px; overflow-y: auto; }
  .side-pane > * { flex-shrink: 0; }
  @media (max-width: 900px) {
    .main { flex-direction: column; }
    .side-pane { max-width: none; min-width: 0; flex: 0 0 34%; }
  }
  .pane-title { margin-bottom: 6px; flex-shrink: 0; }
  .pane-title-left, .kv-row, .kv-val, .member-name, .member-meta, .picker-detail, .bg-filename, .drawer-subtitle, .layer-name, .layer-meta, .dirty-path, .diff-file-path, .theme-card-name {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .pane-title-left { font-weight: 700; }
  .search-trigger-btn {
    display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; font-size: 11px; color: var(--muted); background: var(--bg-elev);
  }
  .search-trigger-btn:hover, .search-trigger-btn[aria-expanded="true"], .search-nav-btn:hover:not(:disabled), .search-ctx-btn:hover, .cmd-chip:hover, .theme-card:hover {
    background: var(--bg-hover);
  }
  .search-trigger-btn:hover, .search-trigger-btn[aria-expanded="true"], .search-nav-btn:hover:not(:disabled), .search-ctx-btn:hover {
    border-color: var(--accent-text);
  }
  .search-trigger-btn:hover, .search-trigger-btn[aria-expanded="true"] { color: var(--fg); }
  .search-kbd { font-size: 10px; padding: 0 4px; border-radius: 3px; border: 1px solid var(--border); color: var(--muted); background: var(--bg); }
  .chat-search-bar {
    display: flex; align-items: center; gap: 6px; padding: 5px 8px; margin-bottom: 6px;
    background: var(--bg-elev); border: 1px solid var(--border); border-radius: 5px; flex-shrink: 0; flex-wrap: wrap;
  }
  .chat-search-bar:focus-within { border-color: var(--accent-text); }
  .chat-search-input { flex: 1; min-width: 140px; background: transparent; border: none; outline: none; color: var(--fg); font: inherit; font-size: 12px; }
  .chat-search-input::placeholder, .cmd-input::placeholder, .layer-input::placeholder { color: var(--muted); }
  .chat-search-count, .entry-time, .entry-time-row, .slider-val, .diff-file-stats { font-variant-numeric: tabular-nums; }
  .chat-search-count { font-size: 11px; color: var(--muted); white-space: nowrap; padding: 0 2px; }
  .chat-search-count.no-hits { color: var(--error); }
  .search-nav-btn { padding: 2px 7px; font-size: 11px; line-height: 1.3; }
  .search-nav-btn:disabled { opacity: 0.4; cursor: default; }
  .search-nav-btn[aria-pressed="true"], .fit-btn[aria-pressed="true"] {
    background: var(--accent); border-color: var(--accent); color: var(--accent-fg); font-weight: 700;
  }
  .chat-search-empty {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; margin-bottom: 6px;
    background: var(--bg-elev); border: 1px dashed var(--border); border-radius: 5px; color: var(--muted); font-size: 12px; flex-shrink: 0;
  }
  .chat-entry, .member-block, .code-block { contain: layout style; }
  .chat-entry.search-hidden { display: none; }
  .chat-entry.search-match { border-left: 2px solid var(--warn); padding: 4px 8px 6px 8px; border-radius: 3px; }
  .chat-entry.search-active {
    border-left: 3px solid var(--accent-text); padding: 4px 8px 6px 7px; background: rgba(var(--bg-rgb), 0.35);
    box-shadow: inset 0 0 0 1px var(--border); border-radius: 4px;
  }
  mark.search-hit { background: var(--warn); color: var(--pill-dark-fg); border-radius: 2px; padding: 0 1px; font-weight: 600; }
  mark.search-hit.search-hit-active { background: var(--accent); color: var(--accent-fg); box-shadow: 0 0 0 1px var(--accent-text); }
  .search-ctx-btn {
    margin-left: auto; padding: 1px 6px; font: inherit; font-size: 10px; font-weight: 500; color: var(--accent-text);
    background: var(--bg-elev); border: 1px solid var(--border); border-radius: 3px; cursor: pointer;
  }

  .chat-scroll, .chat-entry, .entry-rich, .notices, .picker-list, .overlay-scroll, .drawer-body, .drawer-section, .drawer-header-stack, .theme-card, .bg-preview-wrap, .slider-row, .layer-ws-card, .layer-list, .layer-row-main, .dirty-list, .diff-panel, .diff-file {
    display: flex; flex-direction: column;
  }
  .chat-scroll { flex: 1; min-height: 0; overflow-y: auto; padding-right: 4px; gap: 2px; }
  .chat-scroll::-webkit-scrollbar, .side-pane::-webkit-scrollbar, .picker-list::-webkit-scrollbar, .overlay-scroll::-webkit-scrollbar, .drawer-body::-webkit-scrollbar, .diff-pre::-webkit-scrollbar { width: 6px; }
  .code-block-pre::-webkit-scrollbar, .diff-pre::-webkit-scrollbar { height: 6px; }
  .chat-scroll::-webkit-scrollbar-thumb, .side-pane::-webkit-scrollbar-thumb, .picker-list::-webkit-scrollbar-thumb, .overlay-scroll::-webkit-scrollbar-thumb, .drawer-body::-webkit-scrollbar-thumb, .code-block-pre::-webkit-scrollbar-thumb, .diff-pre::-webkit-scrollbar-thumb {
    background: var(--border); border-radius: 3px;
  }
  .rule { border: none; border-top: 1px solid var(--border); margin: 6px 0; }
  .entry-label { margin-top: 4px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .entry-time, .entry-time-row { color: var(--muted); font-size: 11px; }
  .entry-time { font-weight: 400; margin-left: 2px; }
  .entry-time-row, .entry-body, .entry-rich, .entry-tool-call, .entry-tool-out, .entry-tool-error, .entry-hint, .thinking-box { padding-left: 14px; }
  .entry-time-row { margin-top: 4px; }
  .entry-body, .entry-text, .entry-tool-out, .entry-error, .entry-tool-error, .thinking-line, .note-row, .overlay-log, .layer-feedback { white-space: pre-wrap; word-break: break-word; }
  .entry-rich { gap: 6px; min-width: 0; }
  .inline-code { background: var(--inline-bg); border: 1px solid var(--border); border-radius: 3px; padding: 0 4px; color: var(--inline-fg); font-size: 12.5px; }
  .code-block { background: var(--code-bg); border: 1px solid var(--border); border-radius: 5px; overflow: hidden; margin: 2px 0; min-width: 0; }
  .code-block-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 10px; background: var(--code-header); border-bottom: 1px solid var(--border); font-size: 11.5px; }
  .code-block-lang { color: var(--accent-text); font-weight: 700; text-transform: lowercase; letter-spacing: 0.02em; }
  .code-copy-btn { background: transparent; border: 1px solid var(--border); border-radius: 3px; color: var(--muted); font: inherit; font-size: 11px; padding: 1px 7px; cursor: pointer; }
  .code-copy-btn:hover { border-color: var(--accent); color: var(--fg); }
  .code-copy-btn.copied { border-color: var(--ok); color: var(--ok); }
  .code-block-pre { margin: 0; padding: 8px 10px; overflow-x: auto; font-family: var(--font-mono); font-size: 12.5px; line-height: 1.5; tab-size: 4; color: var(--syn-plain); }
  .code-line { display: flex; min-height: 1.5em; }
  .code-lineno { width: 32px; flex-shrink: 0; text-align: right; padding-right: 10px; color: var(--code-lineno); user-select: none; }
  .code-line-content { white-space: pre; flex: 1; min-width: 0; }
  .chat-entry { gap: 2px; }
  .tk { color: var(--syn-keyword); }
  .ts { color: var(--syn-string); }
  .tn { color: var(--syn-number); }
  .tt { color: var(--syn-type); }
  .tf { color: var(--syn-function); }
  .tc { color: var(--syn-comment); }
  .to { color: var(--syn-operator); }
  .tp { color: var(--syn-punctuation); }
  .ta, .diff-line.add { color: var(--syn-diff-add); }
  .td, .diff-line.del { color: var(--syn-diff-del); }
  .th, .diff-line.hunk { color: var(--syn-diff-hunk); }
  .entry-tool-call { display: flex; gap: 6px; align-items: baseline; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .entry-tool-out, .entry-hint, .thinking-box, .queued-item { color: var(--muted); }
  .entry-error, .entry-tool-error { color: var(--error); }
  .entry-hint { white-space: pre-wrap; }
  .thinking-box { margin: 2px 0 4px; }
  .queued-item { margin-top: 4px; }
  .live-bar { border-top: 1px solid var(--border); margin-top: 6px; padding-top: 5px; color: var(--muted); flex-shrink: 0; }
  .empty-chat { margin: auto 0; padding: 12px 4px; color: var(--muted); }
  .empty-chat-title { color: var(--fg); margin-bottom: 6px; }
  .cmd-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 6px 14px; margin-top: 10px; }
  .cmd-chip { background: transparent; border: 1px solid var(--border); border-radius: 4px; padding: 5px 8px; color: var(--fg); font: inherit; text-align: left; cursor: pointer; display: flex; flex-direction: column; gap: 2px; }
  .cmd-chip:hover { border-color: var(--accent); }
  .cmd-chip-name { color: var(--accent-text); }
  .cmd-chip-desc { color: var(--muted); font-size: 12px; }

  .pill { display: inline-block; padding: 0 6px; border-radius: 2px; font-weight: 600; font-size: 12px; line-height: 1.4; white-space: nowrap; }
  .pill-running, .pill-awaiting-approve { background: var(--accent); color: var(--accent-fg); }
  .pill-done { background: var(--ok); color: var(--pill-dark-fg); }
  .pill-failed, .pill-blocked { background: var(--error); color: var(--pill-dark-fg); }
  .pill-partial { background: var(--warn); color: var(--pill-dark-fg); }
  .pill-waiting, .pill-not-run, .pill-idle { background: var(--border); color: var(--fg); }

  .side-section-title { margin-bottom: 4px; }
  .kv-row { display: flex; gap: 8px; }
  .kv-key { color: var(--muted); width: 82px; flex-shrink: 0; }
  .member-block { margin-bottom: 5px; }
  .member-name { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .member-meta { padding-left: 14px; color: var(--muted); font-size: 12px; }
  .progress-bar { display: flex; align-items: center; gap: 8px; margin: 4px 0 6px; }
  .progress-track { flex: 1; height: 4px; background: var(--border); border-radius: 2px; overflow: hidden; }
  .progress-fill { height: 100%; background: var(--accent); transition: width 0.2s ease; }
  .activity-row { font-size: 12px; margin-bottom: 3px; }
  .activity-detail { padding-left: 46px; color: var(--muted); font-size: 12px; }

  .notices { gap: 2px; flex-shrink: 0; max-height: 28vh; overflow-y: auto; }
  .standing-row { color: var(--warn); white-space: pre-wrap; }
  .note-row { border-left: 2px solid var(--accent); padding-left: 8px; }
  .alert-row { white-space: pre-wrap; }
  .status-line { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; color: var(--muted); font-size: 12px; flex-shrink: 0; }
  .picker { border: 1px solid var(--border); border-radius: 6px; background: var(--bg-elev); padding: 4px 6px; flex-shrink: 0; }
  .picker-list { max-height: 180px; overflow-y: auto; gap: 1px; }
  .picker-item { display: flex; align-items: baseline; gap: 12px; padding: 3px 6px; border-radius: 3px; cursor: pointer; border: none; background: transparent; color: var(--fg); font: inherit; text-align: left; width: 100%; }
  .picker-item:hover, .picker-item.selected { background: var(--bg-hover); }
  .picker-item.selected { color: var(--accent-text); font-weight: 700; }
  .picker-item.disabled { color: var(--muted); cursor: not-allowed; }
  .picker-detail { color: var(--muted); font-weight: 400; font-size: 12px; }
  .picker-more { color: var(--muted); font-size: 11.5px; padding: 3px 6px; }

  .input-box { border: 1px solid var(--accent); border-radius: 6px; padding: 6px 10px; display: flex; align-items: center; gap: 8px; flex-shrink: 0; background: var(--bg); }
  .cmd-input { flex: 1; min-width: 0; background: transparent; border: none; outline: none; color: var(--fg); font: inherit; caret-color: var(--accent-text); }
  .stat-strip { display: flex; align-items: center; gap: 6px; font-size: 12px; white-space: nowrap; flex-shrink: 0; }
  .stop-btn { background: transparent; border: 1px solid var(--error); color: var(--error); border-radius: 4px; padding: 2px 8px; font: inherit; font-size: 12px; cursor: pointer; }
  .stop-btn:hover { background: rgba(255, 92, 122, 0.12); }

  .overlay-pane { flex: 1; min-height: 0; border: 1px solid var(--accent); border-radius: 6px; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; background: var(--bg-elev); }
  .overlay-scroll { flex: 1; min-height: 0; overflow-y: auto; gap: 4px; }
  .overlay-log { border-left: 2px solid var(--border); padding-left: 10px; }
  .overlay-option { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 5px 8px; border-radius: 4px; border: 1px solid transparent; background: transparent; color: var(--fg); font: inherit; text-align: left; cursor: pointer; }
  .overlay-option:hover, .overlay-option.selected { background: var(--bg-hover); border-color: var(--accent); color: var(--accent-text); }
  .overlay-option.disabled { color: var(--muted); cursor: not-allowed; border-color: transparent; }
  .overlay-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

  .drawer-backdrop { position: fixed; inset: 0; z-index: 40; background: rgba(0, 0, 0, 0.45); display: flex; justify-content: flex-end; }
  .drawer { width: min(390px, 100vw); height: 100%; background: var(--bg-elev); border-left: 1px solid var(--border); color: var(--fg); display: flex; flex-direction: column; overflow: hidden; }
  .drawer-wide { width: min(470px, 100vw); }
  .drawer-header { gap: 12px; padding: 14px 16px; border-bottom: 1px solid var(--border); flex-shrink: 0; }
  .drawer-header-stack { gap: 2px; min-width: 0; }
  .drawer-header-actions { display: flex; align-items: center; gap: 6px; }
  .drawer-title { margin: 0; font-size: 14px; color: var(--fg); }
  .drawer-subtitle { font-size: 11.5px; color: var(--muted); }
  .drawer-body { flex: 1; overflow-y: auto; padding: 16px; gap: 20px; }
  .drawer-section { gap: 10px; }
  .drawer-section-title { margin: 0; font-size: 13px; color: var(--fg); }
  .drawer-hint { margin: 0; font-size: 12px; color: var(--muted); }
  .drawer-hint.ok { color: var(--ok); }
  .drawer-hint.warn { color: var(--warn); }
  .theme-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .theme-card { gap: 6px; padding: 9px 10px; border-radius: 5px; border: 1px solid var(--border); background: var(--bg); color: var(--fg); font: inherit; text-align: left; cursor: pointer; }
  .theme-card[aria-pressed="true"] { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
  .theme-swatches { display: flex; height: 14px; border-radius: 3px; overflow: hidden; border: 1px solid var(--border); }
  .theme-swatch { flex: 1; }
  .theme-card-name { font-size: 12px; }
  .theme-card-meta { font-size: 11px; color: var(--muted); }
  .drop-zone { border: 1px dashed var(--border); border-radius: 5px; padding: 14px 12px; background: var(--bg); display: flex; flex-direction: column; align-items: center; gap: 8px; text-align: center; }
  .drop-zone.drag-over { border-color: var(--accent); background: var(--bg-hover); }
  .bg-error { color: var(--error); font-size: 12px; padding: 6px 8px; border: 1px solid var(--error); border-radius: 4px; }
  .bg-preview-wrap { gap: 8px; padding: 10px; border: 1px solid var(--border); border-radius: 5px; background: var(--bg); }
  .bg-preview-img { width: 100%; height: 112px; object-fit: cover; border-radius: 3px; border: 1px solid var(--border); display: block; background: var(--bg-elev); }
  .bg-filename { font-size: 12px; color: var(--muted); min-width: 0; }
  .fit-group { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
  .fit-btn { color: var(--muted); font-size: 12px; padding: 5px 6px; }
  .fit-btn:hover { border-color: var(--accent); color: var(--fg); }
  .slider-row { gap: 4px; }
  .slider-label { font-size: 12px; color: var(--fg); }
  .slider-val { color: var(--muted); }
  .range-input { width: 100%; accent-color: var(--accent); cursor: pointer; }
  .drawer-footer { padding: 12px 16px; border-top: 1px solid var(--border); flex-shrink: 0; }

  .kv-row-btn {
    display: flex; gap: 8px; width: 100%; padding: 1px 4px; margin: 0 -4px; border: none; border-radius: 3px;
    background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .kv-row-btn:hover { background: var(--bg-hover); }
  .kv-row-btn:hover .kv-val, .model-trigger-btn:hover { color: var(--accent-text); }
  .layer-inline-form { display: flex; align-items: center; gap: 6px; }
  .layer-input { flex: 1; min-width: 0; background: var(--bg); border: 1px solid var(--border); border-radius: 4px; color: var(--fg); font: inherit; font-size: 12px; padding: 5px 8px; outline: none; }
  .layer-input:focus { border-color: var(--accent); }
  .layer-feedback { font-size: 12px; padding: 7px 10px; border-radius: 4px; border: 1px solid var(--border); background: var(--bg); }
  .layer-feedback.ok { border-color: var(--ok); color: var(--ok); }
  .layer-feedback.warn { border-color: var(--warn); color: var(--warn); }
  .layer-feedback.error { border-color: var(--error); color: var(--error); }
  .layer-ws-card { padding: 9px 10px; border: 1px solid var(--warn); border-radius: 5px; background: var(--bg); gap: 6px; }
  .layer-list { gap: 5px; }
  .layer-row { padding: 6px 8px; border: 1px solid var(--border); border-radius: 5px; background: var(--bg); }
  .layer-row.active { border-color: var(--accent); }
  .layer-row-main { gap: 2px; min-width: 0; flex: 1; }
  .layer-row-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .layer-tag { font-size: 10.5px; padding: 0 5px; border-radius: 3px; border: 1px solid var(--border); color: var(--muted); white-space: nowrap; flex-shrink: 0; }
  .layer-tag-accent { border-color: var(--accent); color: var(--accent-text); }
  .layer-meta { font-size: 11.5px; color: var(--muted); }
  .layer-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
  .dirty-list { gap: 3px; max-height: 140px; overflow-y: auto; padding: 6px 8px; border: 1px solid var(--border); border-radius: 5px; background: var(--bg); }
  .dirty-item { display: flex; align-items: center; gap: 7px; font-size: 12px; min-width: 0; }
  .dirty-badge { width: 12px; text-align: center; flex-shrink: 0; }
  .dirty-badge.added { color: var(--ok); }
  .dirty-badge.modified { color: var(--warn); }
  .dirty-badge.deleted { color: var(--error); }
  .dirty-path { min-width: 0; }
  .diff-panel { gap: 8px; padding: 10px; border: 1px solid var(--border); border-radius: 5px; background: var(--code-bg); }
  .diff-file { border: 1px solid var(--border); border-radius: 4px; overflow: hidden; }
  .diff-file-hdr { padding: 4px 8px; background: var(--code-header); border-bottom: 1px solid var(--border); font-size: 11.5px; }
  .diff-file-stats { display: flex; gap: 6px; flex-shrink: 0; }
  .diff-pre { margin: 0; padding: 6px 8px; overflow: auto; max-height: 220px; font-family: var(--font-mono); font-size: 11.5px; line-height: 1.45; }
  .diff-line { white-space: pre; display: block; }
  .diff-line.ctx { color: var(--muted); }
  .hdr-ephemeral { font-size: 11px; font-weight: 700; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--warn); color: var(--warn); background: rgba(var(--bg-rgb), 0.45); }
  .model-trigger-btn { cursor: pointer; border-radius: 4px; padding: 1px 5px; }
  .model-trigger-btn:hover { background: var(--bg-hover); }
  .entry-copy-btn { margin-left: auto; padding: 1px 6px; font: inherit; font-size: 10.5px; color: var(--muted); background: transparent; border: 1px solid transparent; border-radius: 3px; cursor: pointer; opacity: 0.7; }
  .entry-label:hover .entry-copy-btn, .entry-copy-btn.copied { opacity: 1; border-color: var(--border); color: var(--accent-text); }
  .conclave-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  .load-older-btn { align-self: center; font-size: 12px; padding: 4px 12px; margin-bottom: 4px; }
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
      <span class="hdr-ephemeral hidden" id="hdr-ephemeral" title="Temporary home directory because another piroboros session holds the main lock">Ephemeral</span>
      <span id="hdr-dot" class="ok">●</span>
      <span id="hdr-words">ready</span>
      <span class="sep">│</span>
      <span class="muted" id="hdr-members">8 members</span>
      <span class="muted hidden" id="hdr-conclave"></span>
      <span class="sep">│</span>
      <button type="button" class="appearance-btn" id="layers-btn" aria-haspopup="dialog" aria-controls="layers-drawer">Layers</button>
      <button type="button" class="appearance-btn" id="appearance-btn" aria-haspopup="dialog" aria-controls="appearance-drawer">Theme &amp; Background</button>
      <button type="button" class="appearance-btn" id="help-btn" title="Show commands and keyboard shortcuts (/help)">Help</button>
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
          <span class="muted model-trigger-btn" id="chat-model-label" role="button" tabindex="0" title="Click to switch main model (/model)"> (no model set)</span>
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
        <input id="chat-search-input" class="chat-search-input" type="text" placeholder="Search session messages…" autocomplete="off" aria-label="Search session messages" />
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
  <div class="picker hidden" id="picker"><div class="picker-list" id="picker-list"></div></div>

  <form class="input-box" id="input-form" autocomplete="off">
    <span class="prompt-chevron">&gt;</span>
    <input id="cmd-input" class="cmd-input" type="text" placeholder="Enter sends, / commands, ↑/↓ history, Esc stops, Ctrl+T thinking, Alt+T steps" autofocus />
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
  const TUI_BG_IDS = ${tuiBgIdsJson};
  const THINKING_LEVELS = ${thinkingLevelsJson};
  const baseTh = THEMES[0][3];
  for (let ti = 0; ti < THEMES.length; ti++) {
    const src = THEMES[ti][3];
    const full = [];
    for (let j = 0; j < src.length; j++) {
      const hex = src[j] || baseTh[j];
      full.push("#" + hex);
      if (j === 0) {
        const n = parseInt(hex, 16);
        full.push(((n >> 16) & 255) + ", " + ((n >> 8) & 255) + ", " + (n & 255));
      }
    }
    THEMES[ti][3] = full;
  }
  const els = {};
  const EL_ALIAS = { "appearance-done-btn": "appearanceDone", "appearance-reset-btn": "appearanceReset", "layers-done-btn": "layersDone" };
  for (const id of "bg-layer bg-canvas hdr-ephemeral hdr-dot hdr-words hdr-members hdr-conclave appearance-btn appearance-backdrop appearance-drawer appearance-close appearance-done-btn appearance-reset-btn help-btn layers-btn layers-backdrop layers-drawer layers-close layers-done-btn layers-refresh-btn layers-subtitle layers-feedback layers-ws-card layers-diff-head-btn layers-save-form layers-note-input layers-save-btn layers-dirty-summary layers-dirty-list layers-diff-panel layers-diff-title layers-diff-close-btn layers-diff-files layers-branch-list layers-branch-form layers-branch-input layers-branch-btn layers-commit-list theme-grid bg-drop-zone bg-file-input bg-upload-btn bg-error bg-preview-wrap bg-preview-img bg-filename bg-remove-btn bg-fit-group bg-opacity-slider bg-opacity-val bg-blur-slider bg-blur-val bg-pane-slider bg-pane-val chat-model-label chat-cwd chat-scroll live-bar live-bar-text chat-search-btn chat-search-bar chat-search-input chat-search-count chat-search-prev chat-search-next chat-search-filter chat-search-close chat-search-empty chat-search-empty-text chat-search-clear-btn stop-btn side-pane notices status-line picker picker-list input-form cmd-input stat-strip main-panes overlay-pane overlay-title overlay-log overlay-body overlay-cancel".split(" ")) {
    els[EL_ALIAS[id] || id.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = document.getElementById(id);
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

  try {
    const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) || "null");
    if (Array.isArray(parsed)) cmdHistory = parsed.filter((v) => typeof v === "string" && v.trim() !== "").slice(-MAX_HISTORY);
  } catch {}
  const saveHistory = () => { try { localStorage.setItem(HISTORY_KEY, JSON.stringify(cmdHistory)); } catch {} };
  function recordHistory(raw) {
    const res = transitionHistory(cmdHistory, historyState, { type: "record", text: raw }, MAX_HISTORY);
    const changed = res.entries.length !== cmdHistory.length || res.entries[res.entries.length - 1] !== cmdHistory[cmdHistory.length - 1];
    cmdHistory = res.entries;
    historyState = res.state;
    if (changed) saveHistory();
  }
  const resetHistoryCursor = () => { historyState = transitionHistory(cmdHistory, historyState, { type: "reset" }, MAX_HISTORY).state; };
  function navigateHistory(dir) {
    const res = transitionHistory(cmdHistory, historyState, dir === "prev" ? { type: "prev", currentInput: els.cmdInput.value } : { type: "next" }, MAX_HISTORY);
    historyState = res.state;
    if (res.output === undefined) return false;
    els.cmdInput.value = res.output;
    els.cmdInput.setSelectionRange(res.output.length, res.output.length);
    pickerDismissed = true;
    suggestions = [];
    renderPicker();
    return true;
  }

  const QUICK_COMMANDS = [
    ["/model", "pick main model or custom provider"],
    ["/setup", "run the guided setup wizard"],
    ["/thinking", "set model thinking effort"],
    ["/conclave ", "run the 8-agent review pipeline"],
    ["/doctor", "check environment, config & auth"],
    ["/layer ", "checkpoints, branches, diff & rewind"],
    ["/theme", "switch theme or background"],
    ["/help", "commands and keyboard shortcuts"],
  ];

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function mkBtn(cls, text, onClick, title) {
    const b = el("button", cls, text);
    b.type = "button";
    if (title) b.title = title;
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }
  const txt = (s) => document.createTextNode(s);

  async function copyCodeText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; }
    } catch {}
    try {
      const ta = el("textarea");
      ta.value = text;
      Object.assign(ta.style, { position: "fixed", opacity: "0" });
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      return true;
    } catch { return false; }
  }

  function appendInlineText(parent, text) {
    const str = String(text || "");
    const re = /\`([^\`\\n]+)\`/g;
    let last = 0, m;
    while ((m = re.exec(str)) !== null) {
      if (m.index > last) parent.appendChild(txt(str.slice(last, m.index)));
      parent.appendChild(el("code", "inline-code", m[1]));
      last = re.lastIndex;
    }
    if (last < str.length) parent.appendChild(txt(str.slice(last)));
  }

  const decodeCompactCode = (lines) => lines.map((row) => row.map((sp) => (typeof sp === "string" ? sp : sp[0])).join("")).join("\\n");

  function buildCodeBlock(seg) {
    const isTuple = Array.isArray(seg);
    const langLabel = (isTuple ? seg[0] : seg.displayLang) || "code";
    const lines = (isTuple ? seg[1] : seg.lines) || [];
    const wrap = el("div", "code-block");
    wrap.dataset.lang = langLabel;
    const hdr = el("div", "code-block-header");
    hdr.appendChild(el("span", "code-block-lang", langLabel));
    const copyBtn = mkBtn("code-copy-btn", "Copy", async () => {
      const ok = await copyCodeText(isTuple ? decodeCompactCode(lines) : (seg.code || ""));
      copyBtn.textContent = ok ? "Copied" : "Copy failed";
      copyBtn.classList.toggle("copied", ok);
      setTimeout(() => { copyBtn.textContent = "Copy"; copyBtn.classList.remove("copied"); }, 1600);
    });
    copyBtn.setAttribute("aria-label", "Copy " + langLabel + " code");
    hdr.appendChild(copyBtn);
    wrap.appendChild(hdr);

    const pre = el("pre", "code-block-pre");
    const codeEl = el("code");
    const frag = document.createDocumentFragment();
    const gutterWidth = Math.max(26, String(Math.max(1, lines.length)).length * 8 + 14) + "px";

    for (let idx = 0; idx < lines.length; idx++) {
      const spans = lines[idx];
      const row = el("div", "code-line");
      const ln = el("span", "code-lineno", String(idx + 1));
      ln.setAttribute("aria-hidden", "true");
      ln.style.width = gutterWidth;
      const content = el("span", "code-line-content");
      if (!spans || spans.length === 0) {
        content.appendChild(txt(" "));
      } else if (isTuple) {
        for (const sp of spans) {
          if (typeof sp === "string") content.appendChild(txt(sp));
          else {
            const sn = el("span", null, sp[0]);
            let cls = sp[1] ? ("t" + sp[1]) : "";
            const flags = sp[2] || 0;
            if (flags & 1) cls += (cls ? " " : "") + "tb";
            if (flags & 2) cls += (cls ? " " : "") + "ti";
            if (cls) sn.className = cls;
            content.appendChild(sn);
          }
        }
      } else {
        for (const sp of spans) {
          if (!sp.token && !sp.color && !sp.bold && !sp.italic && !sp.dim) content.appendChild(txt(sp.text));
          else {
            const sn = el("span", null, sp.text);
            if (sp.token) sn.style.color = "var(--syn-" + sp.token + ")";
            else if (sp.color) sn.style.color = sp.color;
            if (sp.bold) sn.style.fontWeight = "700";
            if (sp.italic) sn.style.fontStyle = "italic";
            if (sp.dim && !sp.color && !sp.token) sn.style.color = "var(--muted)";
            content.appendChild(sn);
          }
        }
      }
      row.append(ln, content);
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
    const box = el("div", "entry-rich");
    for (const seg of segments) {
      if (typeof seg === "string" || (!Array.isArray(seg) && seg.kind !== "code")) {
        const str = typeof seg === "string" ? seg : (seg.text || "");
        if (str.trim() !== "") {
          const p = el("div", "entry-text");
          appendInlineText(p, str.replace(/^\\n+|\\n+$/g, ""));
          box.appendChild(p);
        }
      } else {
        box.appendChild(buildCodeBlock(seg));
      }
    }
    parent.appendChild(box);
  }

  const pillClass = (st) => "pill pill-" + String(st || "idle").replace(/\\s+/g, "-");
  const stateDotColor = (st) => st === "done" ? "var(--ok)" : st === "partial" ? "var(--warn)" : (st === "failed" || st === "blocked") ? "var(--error)" : (st === "running" || st === "awaiting approve") ? "var(--accent-text)" : "var(--muted)";
  const formatCount = (n) => (n < 1000 ? String(n) : (Math.round(n / 100) / 10).toFixed(1) + "k");
  const formatNumber = (n) => new Intl.NumberFormat("en-US").format(n);
  const formatCachePct = (cacheRead, prompt, uncachedInput = 0) => {
    if (!Number.isFinite(prompt) || prompt <= 0 || !Number.isFinite(cacheRead) || cacheRead <= 0) return "0%";
    if (cacheRead >= prompt && !(uncachedInput > 0)) return "100%";
    const pct = Math.min(99.9, Math.max(0, Math.round((cacheRead / prompt) * 1000) / 10));
    return pct.toFixed(1) + "%";
  };
  const formatCacheDisplay = (u) => {
    const lastIn = u.input || 0, lastRead = u.cacheRead || 0, lastPrompt = lastIn + lastRead + (u.cacheWrite || 0);
    if (lastPrompt <= 0) return null;
    const turnPct = formatCachePct(lastRead, lastPrompt, lastIn);
    if (u.session) {
      const sIn = u.session.input || 0, sRead = u.session.cacheRead || 0, sPrompt = sIn + sRead + (u.session.cacheWrite || 0);
      if (sPrompt > 0) return turnPct + " (ses " + formatCachePct(sRead, sPrompt, sIn) + ")";
    }
    return turnPct;
  };
  const csrfToken = () => { const m = /(?:^|;\\s*)piroboros_csrf=([^;]+)/.exec(document.cookie || ""); return m ? m[1] : ""; };

  async function postJson(url, body) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-Piroboros-Token": csrfToken() }, body: JSON.stringify(body) });
    return res.ok ? res.json() : null;
  }

  const renderSigs = {};
  const sameSig = (k, v) => (renderSigs[k] === v ? true : ((renderSigs[k] = v), false));
  const swap = (t, fn) => { const f = document.createDocumentFragment(); fn(f); t.replaceChildren(f); };

  function renderHeader(s) {
    const lb = s.session && s.session.layers;
    const conclaveSig = s.conclaveCount ? (s.conclaveCount.done + "/" + s.conclaveCount.total) : "";
    const layerText = lb && lb.branch ? ("Layers · " + lb.branch + (lb.headId !== null && lb.dirtyCount > 0 ? " *" + lb.dirtyCount : "")) : "Layers";
    if (sameSig("h", [s.ephemeral ? "1" : "0", String(s.header.color || ""), s.header.words, s.membersCount, conclaveSig, s.settings.main || "", s.cwd || "", layerText].join("\\x00"))) return;
    els.hdrEphemeral.classList.toggle("hidden", !s.ephemeral);
    const COLOR_MAP = { "#3DDC97": "var(--ok)", "#FF5C7A": "var(--error)", "#E5B84B": "var(--warn)", "#A4133C": "var(--accent)" };
    const rc = String(s.header.color || "");
    els.hdrDot.style.color = COLOR_MAP[rc] || rc;
    els.hdrWords.textContent = s.header.words;
    els.hdrMembers.textContent = s.membersCount + " members";
    els.hdrConclave.classList.toggle("hidden", !s.conclaveCount);
    if (s.conclaveCount) els.hdrConclave.textContent = "conclave " + s.conclaveCount.done + "/" + s.conclaveCount.total;
    els.chatModelLabel.textContent = " (" + (s.settings.main || "no model set") + ")";
    els.chatCwd.textContent = s.cwd || "";
    els.layersBtn.textContent = layerText;
  }

  const chatLineNodes = new Map();
  let chatEmptyNode = null, chatTruncNode = null, chatLiveSlot = null, chatPendingSlot = null, lastLiveSig = "", lastPendingSig = "";
  const formatClock = (ms) => { const at = new Date(ms); return String(at.getHours()).padStart(2, "0") + ":" + String(at.getMinutes()).padStart(2, "0"); };

  function addEntryCopyBtn(lbl, line) {
    const cp = mkBtn("entry-copy-btn", "Copy", (ev) => {
      ev.stopPropagation();
      void copyCodeText(searchableLineText(line)).then((ok) => {
        if (!ok) return;
        cp.textContent = "Copied";
        cp.classList.add("copied");
        setTimeout(() => { cp.textContent = "Copy"; cp.classList.remove("copied"); }, 1400);
      });
    });
    lbl.appendChild(cp);
  }

  function buildChatEntryNode(line, showLabel, showHr) {
    const wrap = el("div", "chat-entry");
    wrap.dataset.key = line.key;
    if (showHr) wrap.appendChild(el("hr", "rule"));
    const timeText = (line.role === "user" || line.role === "assistant") && typeof line.ts === "number" && Number.isFinite(line.ts) ? formatClock(line.ts) : "";
    if (showLabel) {
      const lbl = el("div", "entry-label");
      if (line.role === "user") {
        lbl.append(el("span", "accent", "●"), el("span", null, "You"));
        if (timeText) lbl.appendChild(el("span", "entry-time", timeText));
      } else if (line.role === "report") {
        const st = (line.badge && line.badge.state) || (line.failed ? "failed" : "done");
        lbl.append(el("span", "accent-text", "◆ " + (line.member || "member") + " report"), el("span", pillClass(st), st));
        if (line.badge && line.badge.duration) lbl.appendChild(el("span", "muted", "(" + line.badge.duration + ")"));
        addEntryCopyBtn(lbl, line);
      } else {
        lbl.appendChild(el("span", "accent-text", "◆ piroboros"));
        if (timeText) lbl.appendChild(el("span", "entry-time", timeText));
        addEntryCopyBtn(lbl, line);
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
    if (line.role === "error" && !line.bounded) wrap.appendChild(el("div", "entry-error", "✗ " + line.text));
    else if (line.role === "error" && line.bounded) {
      const d = el("div", "entry-tool-error");
      d.append(el("strong", null, "✗ " + (line.toolName || "tool") + "  "), txt(line.detail || line.text));
      wrap.appendChild(d);
    } else if (line.role === "system") wrap.appendChild(el("div", "entry-body", "system: " + line.text));
    else if (line.role === "hint") wrap.appendChild(el("div", "entry-hint", line.text));
    else if (line.role === "tool") {
      const rawLines = String(line.text || "").replace(/\\s+$/, "").split("\\n");
      wrap.appendChild(el("div", "entry-tool-out", rawLines.slice(0, 3).join("\\n") + (rawLines.length > 3 ? "\\n(" + (rawLines.length - 3) + " more lines)" : "")));
    } else if (line.role === "assistant") {
      if (segs || line.body) renderRichBody(wrap, line.body || "", segs);
      for (const c of line.calls || []) {
        const row = el("div", "entry-tool-call");
        row.append(el("span", "accent", "▸"), el("strong", null, c.name));
        if (c.arg) row.appendChild(el("span", "muted", c.arg));
        wrap.appendChild(row);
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
    const hasMain = Boolean(s.settings && s.settings.main);

    if (!hasContent) {
      if (chatEmptyNode && chatEmptyNode.dataset.hasMain !== (hasMain ? "1" : "0")) { chatEmptyNode.remove(); chatEmptyNode = null; }
      if (!chatEmptyNode) {
        box.innerHTML = "";
        chatLineNodes.clear();
        chatTruncNode = chatLiveSlot = chatPendingSlot = null;
        lastLiveSig = lastPendingSig = "";
        const empty = el("div", "empty-chat");
        empty.dataset.hasMain = hasMain ? "1" : "0";
        empty.append(el("div", "empty-chat-title", hasMain ? "◆ piroboros durable chat ready" : "◆ piroboros setup needed"), el("div", null, hasMain ? "Send a message to start a turn, or type / to open commands." : "Configure a model provider or run the guided setup wizard."));
        if (!hasMain) {
          const setupBtn = mkBtn("btn btn-primary", "Run Guided Setup", () => { void submitText("/setup"); });
          setupBtn.id = "empty-setup-btn";
          empty.appendChild(setupBtn);
        }
        const grid = el("div", "cmd-grid");
        for (const [cmd, desc] of QUICK_COMMANDS) {
          const btn = mkBtn("cmd-chip", undefined, () => {
            if (cmd.endsWith(" ")) { els.cmdInput.value = cmd; els.cmdInput.focus(); void refreshSuggestions(); }
            else void submitText(cmd);
          });
          btn.append(el("span", "cmd-chip-name", cmd.trim()), el("span", "cmd-chip-desc", desc));
          grid.appendChild(btn);
        }
        empty.appendChild(grid);
        chatEmptyNode = empty;
        box.appendChild(empty);
      }
    } else {
      if (chatEmptyNode) { chatEmptyNode.remove(); chatEmptyNode = null; }
      if (s.truncatedHistory) {
        if (!chatTruncNode) {
          chatTruncNode = mkBtn("btn load-older-btn", "Load older messages", () => {
            chatTruncNode.disabled = true;
            chatTruncNode.textContent = "Loading...";
            void postJson("/api/action", { action: "load-older-history" });
          });
          chatTruncNode.id = "load-older-btn";
          box.insertBefore(chatTruncNode, box.firstChild);
        } else { chatTruncNode.disabled = false; chatTruncNode.textContent = "Load older messages"; }
      } else if (chatTruncNode) { chatTruncNode.remove(); chatTruncNode = null; }
      if (!chatLiveSlot) { chatLiveSlot = el("div", "chat-entry"); box.appendChild(chatLiveSlot); }
      if (!chatPendingSlot) { chatPendingSlot = el("div", "chat-entry"); box.appendChild(chatPendingSlot); }

      const activeKeys = new Set();
      let currentGroup = null;
      let cursor = chatTruncNode ? chatTruncNode.nextSibling : box.firstChild;
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        activeKeys.add(line.key);
        const group = line.role === "user" ? "user" : (line.role === "assistant" || line.role === "tool" || (line.role === "error" && line.bounded)) ? "assistant" : line.role === "report" ? "report:" + line.key : null;
        const showLabel = group !== null && group !== currentGroup;
        if (group !== null) currentGroup = group;
        const showHr = showLabel && line.role === "user" && idx > 0;
        const ctxKey = (showLabel ? "1" : "0") + (showHr ? "1" : "0");
        let rec = chatLineNodes.get(line.key);
        let node;
        if (rec && rec.ref === line && rec.ctx === ctxKey) { node = rec.el; }
        else {
          const lineSig = ctxKey + JSON.stringify(line);
          if (rec && rec.sig === lineSig) { rec.ref = line; rec.ctx = ctxKey; node = rec.el; }
          else {
            node = buildChatEntryNode(line, showLabel, showHr);
            if (rec && rec.el.parentNode === box) { rec.el.replaceWith(node); if (cursor === rec.el) cursor = node; }
            chatLineNodes.set(line.key, { ref: line, ctx: ctxKey, sig: lineSig, el: node });
          }
        }
        if (node !== cursor) box.insertBefore(node, cursor && cursor.parentNode === box ? cursor : chatLiveSlot);
        else cursor = cursor.nextSibling;
      }
      for (const [k, rec] of chatLineNodes.entries()) if (!activeKeys.has(k)) { rec.el.remove(); chatLineNodes.delete(k); }

      const liveSig = s.live ? (currentGroup + JSON.stringify(s.live)) : "";
      if (liveSig !== lastLiveSig) {
        lastLiveSig = liveSig;
        chatLiveSlot.innerHTML = "";
        const lv = s.live;
        const lvTl = lv && (lv.tl || lv.thinkingLines);
        const lvSegs = lv && (lv.cs || lv.segments);
        if (lv && (lv.writing || lvSegs || (lvTl && lvTl.length > 0))) {
          if (currentGroup !== "assistant") { const lbl = el("div", "entry-label"); lbl.appendChild(el("span", "accent-text", "◆ piroboros")); chatLiveSlot.appendChild(lbl); }
          if (lvTl && lvTl.length > 0) {
            const tb = el("div", "thinking-box");
            for (const t of lvTl) tb.appendChild(el("div", "thinking-line", t));
            chatLiveSlot.appendChild(tb);
          }
          if (lvSegs) { renderRichBody(chatLiveSlot, lv.writing || "", lvSegs); chatLiveSlot.appendChild(el("div", "entry-hint", "(writing)")); }
          else if (lv.writing) chatLiveSlot.appendChild(el("div", "entry-body muted", lv.writing + " (writing)"));
        }
      }

      const pendingSig = s.pending && s.pending.length > 0 ? JSON.stringify(s.pending) : "";
      if (pendingSig !== lastPendingSig) {
        lastPendingSig = pendingSig;
        chatPendingSlot.innerHTML = "";
        for (const item of s.pending || []) {
          const label = item.source === "conclave" ? "(queued) report from " + (item.member || "member") : "(queued) " + String(item.text || "").split(/\\r\\n?|\\n/)[0];
          chatPendingSlot.appendChild(el("div", "queued-item", label));
        }
      }
    }

    if (s.running || (s.pane && s.pane.live)) {
      els.liveBar.classList.remove("hidden");
      els.liveBarText.textContent = s.liveLabel || "piroboros is working";
      els.stopBtn.classList.toggle("hidden", !s.running);
    } else els.liveBar.classList.add("hidden");

    const activeSearch = isChatSearchOpen(searchState) && chatSearchQuery(searchState).trim() !== "";
    if (activeSearch) applySearchState(false);
    if (atBottom && !activeSearch) box.scrollTop = box.scrollHeight;
  }

  function searchableLineText(line) {
    const parts = [];
    if (line.member) parts.push(line.member);
    if (line.toolName) parts.push(line.toolName);
    if (line.body) parts.push(line.body);
    else if (line.text) parts.push(line.text);
    if (line.detail && line.detail !== line.text) parts.push(line.detail);
    for (const seg of line.cs || []) parts.push(typeof seg === "string" ? seg : decodeCompactCode(seg[1] || []));
    for (const c of line.calls || []) { parts.push(c.name || ""); if (c.arg) parts.push(c.arg); }
    return parts.join("\\n");
  }

  function unwrapSearchMarks(root) {
    for (const m of root.querySelectorAll("mark.search-hit")) {
      const p = m.parentNode;
      if (p) { p.replaceChild(txt(m.textContent || ""), m); p.normalize(); }
    }
    for (const b of root.querySelectorAll(".search-ctx-btn")) b.remove();
  }

  function highlightContainerText(container, lowerNeedle, isActive) {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => n.parentElement && !n.parentElement.closest(".code-copy-btn, .entry-copy-btn, .code-lineno, .entry-time, .entry-time-row, .search-ctx-btn") && n.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
    });
    const nodes = [];
    for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) nodes.push(cur);
    if (nodes.length === 0) return 0;
    let full = "";
    const spans = nodes.map((node) => { const start = full.length; full += node.nodeValue || ""; return { node, start, end: full.length }; });
    const lowerFull = full.toLowerCase();
    const ranges = [];
    for (let pos = 0; ;) {
      const idx = lowerFull.indexOf(lowerNeedle, pos);
      if (idx < 0) break;
      ranges.push([idx, idx + lowerNeedle.length]);
      pos = idx + lowerNeedle.length;
    }
    if (ranges.length === 0) return 0;
    for (const s of spans) {
      const overlaps = ranges.map(([ra, rb]) => [Math.max(s.start, ra) - s.start, Math.min(s.end, rb) - s.start]).filter(([a, b]) => a < b);
      if (overlaps.length === 0) continue;
      const text = s.node.nodeValue || "";
      const frag = document.createDocumentFragment();
      let cursor = 0;
      for (const [a, b] of overlaps) {
        if (a > cursor) frag.appendChild(txt(text.slice(cursor, a)));
        const mk = el("mark", isActive ? "search-hit search-hit-active" : "search-hit", text.slice(a, b));
        frag.appendChild(mk);
        cursor = b;
      }
      if (cursor < text.length) frag.appendChild(txt(text.slice(cursor)));
      if (s.node.parentNode) s.node.parentNode.replaceChild(frag, s.node);
    }
    return ranges.length;
  }

  function highlightEntryNode(entryEl, lowerNeedle, isActive) {
    unwrapSearchMarks(entryEl);
    if (!lowerNeedle) return;
    for (const b of entryEl.querySelectorAll(".entry-label, .entry-text, .entry-body, .entry-error, .entry-tool-out, .entry-tool-error, .entry-tool-call, .entry-hint, .thinking-line, .code-line-content")) {
      highlightContainerText(b, lowerNeedle, isActive);
    }
  }

  function scrollToActiveMatch(smooth) {
    const key = chatSearchActiveKey(searchState);
    const rec = key && chatLineNodes.get(key);
    if (!rec || !rec.el) return;
    const mark = rec.el.querySelector("mark.search-hit-active") || rec.el;
    try { mark.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "center" }); } catch { rec.el.scrollIntoView(); }
  }

  function applySearchState(shouldScroll, nextQueryOverride) {
    const rawQuery = nextQueryOverride !== undefined ? nextQueryOverride : chatSearchQuery(searchState);
    const q = isChatSearchOpen(searchState) ? rawQuery.trim() : "";
    const lower = q.toLowerCase();
    const lines = (state && Array.isArray(state.lines)) ? state.lines : [];
    const matchedKeys = new Set();
    const nextMatches = [];
    if (lower !== "") {
      for (const line of lines) {
        if (searchableLineText(line).toLowerCase().includes(lower)) { matchedKeys.add(line.key); nextMatches.push(line.key); }
      }
    }
    if (isChatSearchOpen(searchState)) {
      searchState = transitionChatSearch(searchState, nextQueryOverride !== undefined ? { type: "set-query", query: rawQuery, matchKeys: nextMatches } : { type: "sync-matches", matchKeys: nextMatches });
    }
    const activeKey = chatSearchActiveKey(searchState) || null;
    const activeMatches = searchState.kind === "matched" ? searchState.matchKeys : [];
    const activeIdx = searchState.kind === "matched" ? searchState.activeIndex : -1;
    const filterOnly = Boolean(searchState.filterOnly);
    for (const [k, rec] of chatLineNodes.entries()) {
      const node = rec.el;
      if (lower === "") { node.classList.remove("search-hidden", "search-match", "search-active"); unwrapSearchMarks(node); continue; }
      const isMatch = matchedKeys.has(k), isActive = k === activeKey;
      node.classList.toggle("search-hidden", filterOnly && !isMatch);
      node.classList.toggle("search-match", isMatch);
      node.classList.toggle("search-active", isActive);
      if (isMatch) {
        highlightEntryNode(node, lower, isActive);
        if (isActive && filterOnly) {
          const lbl = node.querySelector(".entry-label");
          if (lbl) lbl.appendChild(mkBtn("search-ctx-btn", "Show in context", (ev) => {
            ev.stopPropagation();
            searchState = transitionChatSearch(searchState, { type: "set-filter", filterOnly: false });
            els.chatSearchFilter.setAttribute("aria-pressed", "false");
            applySearchState(true);
          }));
        }
      } else unwrapSearchMarks(node);
    }
    const hasMatches = activeMatches.length > 0;
    els.chatSearchPrev.disabled = els.chatSearchNext.disabled = !hasMatches;
    els.chatSearchFilter.setAttribute("aria-pressed", String(filterOnly));
    els.chatSearchCount.textContent = lower === "" ? "" : !hasMatches ? "0 matches" : ((activeIdx + 1) + " / " + activeMatches.length);
    els.chatSearchCount.classList.toggle("no-hits", lower !== "" && !hasMatches);
    els.chatSearchEmpty.classList.toggle("hidden", lower === "" || hasMatches);
    if (lower !== "" && !hasMatches) els.chatSearchEmptyText.textContent = 'No messages match "' + q + '" in this session.';
    if (shouldScroll && hasMatches) scrollToActiveMatch(true);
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
  const stepChatSearch = (dir) => { if (searchState.kind === "matched") { searchState = transitionChatSearch(searchState, { type: "step", dir }); applySearchState(true); } };

  function renderSidePane(s) {
    if (sameSig("s", JSON.stringify([s.pane, s.session, s.members, s.activity, s.lastReply]))) return;
    swap(els.sidePane, (pane) => {
      const kvRow = (k, v, cls) => { const r = el("div", "kv-row"); r.append(el("span", "kv-key", k), el("span", "kv-val" + (cls ? " " + cls : ""), v)); pane.appendChild(r); };
      const kvBtn = (id, k, v, cls, title, onClick) => { const r = mkBtn("kv-row-btn", undefined, onClick, title); r.id = id; r.append(el("span", "kv-key", k), el("span", "kv-val" + (cls ? " " + cls : ""), v)); pane.appendChild(r); };
      const p = s.pane, visible = Boolean(p && p.visible);
      pane.appendChild(el("div", "side-section-title", visible ? ("◆ Conclave " + (p.mode === "review" ? "review" : "execution")) : "◆ Session"));

      if (visible) {
        const done = p.rows.filter((r) => r.state === "done").length;
        const pct = p.rows.length ? Math.round((done / p.rows.length) * 100) : 0;
        const bar = el("div", "progress-bar"), track = el("div", "progress-track"), fill = el("div", "progress-fill");
        fill.style.width = pct + "%"; track.appendChild(fill); bar.append(track, el("span", "muted", done + "/" + p.rows.length)); pane.appendChild(bar);
      } else {
        const sess = s.session;
        kvBtn("side-model-row", "MAIN", sess.main || "not set", null, "Switch main model or add custom provider (/model)", () => { void submitText("/model"); });
        kvBtn("side-thinking-row", "THINKING", sess.thinking, null, "Change thinking effort (/thinking)", () => { void submitText("/thinking"); });
        for (const [k, v, cls] of [
          ["VIEW", Math.round(sess.viewBytes / 1000) + " KB / " + Math.round(sess.viewMax / 1000) + " KB", null],
          ["COMPACTOR", sess.compactor, null],
          ["MEMORY", sess.memoryText, sess.memoryText !== "ok" && sess.memoryText !== "not read yet" ? "warn" : null],
          ["WEB", sess.webText, sess.webKeyMissing ? "warn" : null],
          ["CODEMODE", sess.codemode ? (sess.codemode.enabled ? ("on (" + sess.codemode.toolCount + " tools)") : "off") : "on", sess.codemode && !sess.codemode.enabled ? "muted" : null],
        ]) kvRow(k, v, cls);
        if (sess.layers) {
          const lb = sess.layers;
          const layerVal = lb.branch + " · " + (lb.commitsCount === 1 ? "1 save" : lb.commitsCount + " saves") + " · " + (lb.headId === null ? "no baseline" : lb.dirtyCount === 0 ? "clean" : lb.dirtyCount + " changed") + (lb.workspace ? (" · ws:" + lb.workspace.state) : "");
          const layerCls = (lb.workspace && (lb.workspace.state === "held" || lb.workspace.state === "conflicted")) || (lb.headId !== null && lb.dirtyCount > 0) ? "warn" : null;
          kvBtn("side-layers-row", "LAYERS", layerVal, layerCls, "Open Layers drawer (checkpoints, branches, diff & rewind)", openLayersDrawer);
        }
        pane.appendChild(el("div", "muted", sess.outcome ? ("last run: " + sess.outcome) : "/conclave <task>"));
      }

      pane.appendChild(el("hr", "rule"));
      for (const m of s.members || []) {
        const block = el("div", "member-block"), row = el("div", "member-row"), nameWrap = el("span", "member-name"), dot = el("span", null, "●");
        dot.style.color = stateDotColor(m.state);
        nameWrap.append(dot, el("span", null, m.name));
        row.append(nameWrap, el("span", pillClass(m.state), m.state));
        block.appendChild(row);
        if (m.meta) block.appendChild(el("div", "member-meta", m.meta));
        if (m.description) block.appendChild(el("div", "member-meta", m.description));
        pane.appendChild(block);
      }

      if (visible && p.active && ((p.child && p.child.length) || (p.thinkingLines && p.thinkingLines.length))) {
        pane.append(el("hr", "rule"), el("div", "accent-text", "▸ " + p.active.name));
        for (const t of p.thinkingLines || []) pane.appendChild(el("div", "muted", t));
        for (const line of (p.child || []).slice(-6)) pane.appendChild(el("div", "muted", line));
      }
      if (visible && p.hint) pane.appendChild(el("div", "muted", p.hint));

      const conclaveActions = [];
      const ws = s.session && s.session.layers && s.session.layers.workspace;
      if (visible && p.live) conclaveActions.push(["Cancel", "/conclave cancel", false]);
      else if (visible && p.rows && p.rows.some((r) => r.state === "awaiting approve")) conclaveActions.push(["Approve", "/conclave approve", true], ["Cancel", "/conclave cancel", false]);
      else if (visible && p.mode === "execute" && (!ws || ws.state !== "merged")) conclaveActions.push(["Retry", "/conclave retry", false]);
      if (ws && (ws.state === "held" || ws.state === "conflicted")) conclaveActions.push(["Merge", "/conclave merge", true], ["Discard", "/conclave discard", false]);
      if (s.session && typeof s.session.outcome === "string" && s.session.outcome.includes("done")) conclaveActions.push(["Undo", "/conclave undo", false]);
      if (conclaveActions.length > 0) {
        const actionBar = el("div", "conclave-actions");
        actionBar.id = "conclave-actions";
        for (const [label, cmd, primary] of conclaveActions) {
          const b = mkBtn(primary ? "btn btn-primary" : "btn", label, () => { void submitText(cmd); });
          Object.assign(b.style, { fontSize: "11px", padding: "2px 8px" });
          actionBar.appendChild(b);
        }
        pane.appendChild(actionBar);
      }

      pane.append(el("hr", "rule"), el("div", "side-section-title", "◆ Recent Activity"));
      if (!s.activity || s.activity.length === 0) pane.appendChild(el("div", "muted", "no conclave run yet"));
      else for (const ev of s.activity) {
        const row = el("div", "activity-row"), stEl = el("span", null, ev.state);
        stEl.style.color = stateDotColor(ev.state);
        row.append(el("span", "muted", ev.time + "  "), el("span", null, ev.name), el("span", "muted", " → "), stEl);
        pane.appendChild(row);
        if (ev.detail) pane.appendChild(el("div", "activity-detail", ev.detail));
      }

      if (s.lastReply) {
        const u = s.lastReply, prompt = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
        pane.append(el("hr", "rule"), el("div", "side-section-title", "◆ Resource Usage"));
        kvRow("Input", formatNumber(u.input || 0) + " tokens");
        kvRow("Output", formatNumber(u.output || 0) + " tokens");
        kvRow("Read", formatNumber(u.cacheRead || 0) + " tokens");
        const cacheText = formatCacheDisplay(u);
        if (cacheText) kvRow("Cache", cacheText);
        if (u.contextWindow && u.contextWindow > 0) {
          const pct = Math.min(100, Math.round(((prompt + (u.output || 0)) / u.contextWindow) * 100));
          const r = el("div", "progress-bar"), track = el("div", "progress-track"), fill = el("div", "progress-fill");
          fill.style.width = pct + "%"; track.appendChild(fill);
          r.append(el("span", "muted", "Context " + pct + "%"), track);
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
        const stats = [["IN", formatCount(u.input || 0)], ["OUT", formatCount(u.output || 0)]];
        const cacheText = formatCacheDisplay(u);
        if (cacheText) stats.push(["CACHE", cacheText]);
        if (u.contextWindow && u.contextWindow > 0) {
          stats.push(["CTX", Math.round(((prompt + (u.output || 0)) / u.contextWindow) * 100) + "%"]);
        }
        swap(els.statStrip, (ssFrag) => {
          stats.forEach(([k, v], i) => {
            if (i > 0) ssFrag.appendChild(el("span", "sep", "│"));
            ssFrag.append(el("span", "muted", k), el("span", null, v));
          });
        });
        els.statStrip.classList.remove("hidden");
      } else els.statStrip.classList.add("hidden");
    }
    if (!sameSig("r", Boolean(s.running))) {
      els.cmdInput.placeholder = s.running
        ? "Esc stops the turn, or type to steer..."
        : "Enter sends, / commands, ↑/↓ history, Esc stops, Ctrl+T thinking, Alt+T steps";
    }
  }

  function renderOverlay(s) {
    const ov = s.overlay, nowOpen = Boolean(ov && (ov.request || ov.waiting));
    if (wasOverlayOpen && !nowOpen) suggestMemCache.clear();
    wasOverlayOpen = nowOpen;
    if (!nowOpen) {
      els.overlayPane.classList.add("hidden");
      els.mainPanes.classList.remove("hidden");
      els.inputForm.classList.remove("hidden");
      lastOverlayKey = "";
      activeChooseFilterInput = activeOverlayReqId = null;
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
      const k = item.kind === "error" ? "error" : item.kind === "warn" ? "warn" : "muted";
      els.overlayLog.appendChild(el("div", "overlay-log " + k, item.text));
    }
    const body = els.overlayBody;
    body.innerHTML = "";
    activeChooseFilterInput = null;
    if (!req) return;
    const reqPatch = typeof reqId === "number" ? { reqId } : {};

    if (req.kind === "choose") {
      const filterInput = el("input", "cmd-input");
      filterInput.type = "text";
      filterInput.placeholder = "Find / filter options (↑/↓ move, Enter pick, Esc clear)...";
      Object.assign(filterInput.style, {
        border: "1px solid var(--border)",
        borderRadius: "4px",
        padding: "5px 8px",
        marginBottom: "4px",
        width: "100%",
      });
      activeChooseFilterInput = filterInput;
      const matchMeta = el("div", "overlay-log muted");
      matchMeta.style.marginBottom = "6px";
      const list = el("div", "overlay-scroll");
      list.style.maxHeight = "44vh";
      const allOpts = req.options || [];
      let enabledButtons = [];
      let activeIdx = 0;

      const setSelected = (nextIdx) => {
        if (enabledButtons.length === 0) { activeIdx = -1; return; }
        activeIdx = Math.max(0, Math.min(nextIdx, enabledButtons.length - 1));
        enabledButtons.forEach((b, i) => b.classList.toggle("selected", i === activeIdx));
        if (typeof enabledButtons[activeIdx].scrollIntoView === "function") {
          enabledButtons[activeIdx].scrollIntoView({ block: "nearest" });
        }
      };
      const renderOptions = () => {
        const trimmed = filterInput.value.trim();
        const cleaned = trimmed.startsWith("/") ? trimmed.slice(1).trim() : trimmed;
        const tokens = cleaned === "" ? [] : cleaned.toLowerCase().split(/\\s+/u).filter(Boolean);
        const matched = tokens.length === 0 ? allOpts : allOpts.filter((opt) => {
          const hay = ((opt.label || "") + " " + (opt.id || "") + " " + (opt.keywords || "")).toLowerCase();
          return tokens.every((tok) => hay.includes(tok));
        });
        list.innerHTML = "";
        enabledButtons = [];
        matchMeta.textContent = tokens.length === 0
          ? (allOpts.length + " options")
          : (matched.length === 0 ? ("No matches (0 / " + allOpts.length + ")") : (matched.length + " / " + allOpts.length + " matches"));
        if (matched.length === 0) {
          list.appendChild(el("div", "overlay-log muted", 'No matches for "' + filterInput.value + '" — press Esc to clear'));
          activeIdx = -1;
          return;
        }
        for (const opt of matched) {
          const onPick = opt.disabled ? null : () => {
            void postJson("/api/overlay", { action: "choose", id: opt.id, ...reqPatch });
          };
          const btn = mkBtn("overlay-option" + (opt.disabled ? " disabled" : ""), undefined, onPick);
          btn.appendChild(el("span", null, opt.label));
          if (opt.disabled) btn.appendChild(el("span", "muted", opt.disabled));
          else enabledButtons.push(btn);
          list.appendChild(btn);
        }
        setSelected(0);
      };
      filterInput.addEventListener("input", renderOptions);
      filterInput.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown" && enabledButtons.length > 0) {
          e.preventDefault();
          setSelected((activeIdx + 1) % enabledButtons.length);
        } else if (e.key === "ArrowUp" && enabledButtons.length > 0) {
          e.preventDefault();
          setSelected((activeIdx - 1 + enabledButtons.length) % enabledButtons.length);
        } else if (e.key === "Enter" && activeIdx >= 0 && enabledButtons[activeIdx]) {
          e.preventDefault();
          enabledButtons[activeIdx].click();
        }
      });
      body.append(filterInput, matchMeta, list);
      renderOptions();
      setTimeout(() => filterInput.focus(), 0);
    } else if (req.kind === "confirm") {
      const actions = el("div", "overlay-actions");
      actions.append(
        mkBtn("btn btn-primary", "Yes", () => { void postJson("/api/overlay", { action: "confirm", value: true, ...reqPatch }); }),
        mkBtn("btn", "No", () => { void postJson("/api/overlay", { action: "confirm", value: false, ...reqPatch }); }),
      );
      body.appendChild(actions);
    } else if (req.kind === "text" || req.kind === "secret") {
      const form = el("form", "overlay-actions");
      const inp = el("input", "cmd-input");
      inp.type = req.kind === "secret" ? "password" : "text";
      inp.value = req.value || "";
      if (req.placeholder) inp.placeholder = req.placeholder;
      Object.assign(inp.style, { border: "1px solid var(--accent)", borderRadius: "4px", padding: "6px 8px", flex: "1" });
      const submit = el("button", "btn btn-primary", "Submit");
      submit.type = "submit";
      form.append(inp, submit);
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
    theme: THEME_IDS, bg: TUI_BG_IDS, thinking: THINKING_LEVELS, help: BUILTINS.map((c) => c[0]),
    learn: ["now", "accept", "reject", "undo", "retry", "skip"], "thinking-steps": ["collapsed", "summary", "expanded", "global"],
    akashic: ["status", "accept", "vault"],
  };
  const VAULT_SUBS = ["status", "init", "sync", "commit", "push", "import", "accept"];
  const STEP_GLOBAL_SUBS = ["collapsed", "summary", "expanded", "clear"];
  let loadedSkills = [], loadedSkillsRev = -1, skillsFetching = false;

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
      if (els.cmdInput.value.startsWith("/") && !/\\s/.test(els.cmdInput.value)) void refreshSuggestions();
    } catch {} finally { skillsFetching = false; }
  }

  function localSuggest(val) {
    if (!val.startsWith("/")) return [];
    if (!/\\s/.test(val)) {
      const prefix = val.slice(1);
      if (!/^[a-z0-9-]*$/.test(prefix)) return [];
      const out = BUILTINS.filter((b) => b[0].startsWith(prefix)).map((b) => ({ complete: "/" + b[0] + " ", label: "/" + b[0], detail: b[1] + (b[2] ? "  " + b[2] : "") }));
      if (loadedSkillsRev !== lastSuggestRev) void ensureSkillsLoaded();
      for (const sk of (state && state.skills) || loadedSkills || []) {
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
    const tokens = m[2].split(/\\s+/);
    const lead = "/" + name + " " + tokens.slice(0, -1).join(" ") + (tokens.length > 1 ? " " : "");
    const last = tokens[tokens.length - 1].toLowerCase();
    const matchWords = (choices, more) =>
      choices.filter((c) => c.startsWith(last)).map((c) => ({ complete: lead + c + (more && more.includes(c) ? " " : ""), label: c }));
    if (name === "thinking-steps") {
      return tokens.length === 1
        ? matchWords(STATIC_SUBS[name], ["global"])
        : (tokens.length === 2 && tokens[0] === "global" ? matchWords(STEP_GLOBAL_SUBS) : []);
    }
    if (name === "akashic") {
      return tokens.length === 1
        ? matchWords(STATIC_SUBS[name], ["vault"])
        : (tokens.length === 2 && tokens[0] === "vault" ? matchWords(VAULT_SUBS) : []);
    }
    if (name === "codemode") return tokens.length > 1 ? [] : matchWords(STATIC_SUBS[name], ["eval"]);
    if (name === "layer") {
      return tokens.length > 1 ? [] : matchWords(STATIC_SUBS[name], ["save", "diff", "branch", "switch", "rewind", "merge", "delete"]);
    }
    return STATIC_SUBS[name] && tokens.length <= 1 ? matchWords(STATIC_SUBS[name]) : [];
  }

  function renderPicker() {
    if (!isPickerOpen()) { els.picker.classList.add("hidden"); return; }
    els.picker.classList.remove("hidden");
    const shown = suggestions.slice(0, 12);
    pickerIndex = Math.min(Math.max(0, pickerIndex), shown.length - 1);
    swap(els.pickerList, (frag) => {
      shown.forEach((entry, i) => {
        const btn = el("button", "picker-item" + (i === pickerIndex ? " selected" : "") + (entry.disabled ? " disabled" : ""));
        btn.type = "button";
        btn.appendChild(el("span", null, entry.label));
        if (entry.disabled || entry.detail) btn.appendChild(el("span", "picker-detail", entry.disabled || entry.detail));
        if (!entry.disabled) btn.addEventListener("mousedown", (e) => { e.preventDefault(); chooseSuggestion(entry); });
        frag.appendChild(btn);
      });
      if (suggestTotal > shown.length) frag.appendChild(el("div", "picker-more", "+" + (suggestTotal - shown.length) + " more — type to filter"));
    });
  }

  function chooseSuggestion(entry) {
    if (!entry || entry.disabled) return;
    if (entry.complete.endsWith(" ") || entry.args) {
      els.cmdInput.value = entry.complete; pickerDismissed = false; els.cmdInput.focus(); void refreshSuggestions();
    } else {
      els.cmdInput.value = ""; suggestions = []; suggestTotal = 0; renderPicker(); void submitText(entry.complete);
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
    if (cached) { suggestions = cached.items; suggestTotal = cached.total; pickerIndex = 0; renderPicker(); return; }
    if (suggestAbort) suggestAbort.abort();
    const ctrl = new AbortController(); suggestAbort = ctrl;
    const seq = ++suggestSeq;
    try {
      const res = await fetch("/api/suggest?q=" + encodeURIComponent(val), { signal: ctrl.signal });
      if (!res.ok || seq !== suggestSeq) return;
      const data = await res.json();
      const items = data.items || [], total = data.total || items.length;
      if (suggestMemCache.size >= 40) suggestMemCache.delete(suggestMemCache.keys().next().value);
      suggestMemCache.set(val, { items, total });
      suggestions = items; suggestTotal = total; pickerIndex = 0; renderPicker();
    } catch {}
  }

  const APPEARANCE_KEY = "piroboros.appearance", MAX_BG_BYTES = 8 * 1024 * 1024;
  let appearance = { theme: "crimson", background: { opacity: 0.42, blur: 0, paneOpacity: 0.88, fit: "cover" } };
  let lastAppearanceSig = "", appliedThemeId = "", pendingPreviewUrl = "", bgImgUrl = "", bgImgEl = null, bgBaseCanvas = null, bgBaseKey = "", bgCanvasKey = "";
  let bgPreviewRaf = 0, bgPreviewDirtyBlur = false, appliedBgOpacity = "", appliedPaneAlpha = "", bgResizeTimer = null;

  const themeById = (id) => THEMES.find((t) => t[0] === id) || THEMES[0];
  function setBgError(msg) { els.bgError.textContent = msg || ""; els.bgError.classList.toggle("hidden", !msg); }
  const setBgOpacity = (val) => { const s = String(val); if (s !== appliedBgOpacity) { appliedBgOpacity = s; els.bgLayer.style.opacity = s; } };
  const setPaneAlpha = (val) => { const s = String(val); if (s !== appliedPaneAlpha) { appliedPaneAlpha = s; document.documentElement.style.setProperty("--pane-alpha", s); } };

  function drawFitted(ctx, img, fit, cw, ch, vw, vh) {
    const iw = img.naturalWidth, ih = img.naturalHeight, ratio = cw / vw;
    if (fit === "tile") {
      const pat = ctx.createPattern(img, "repeat");
      if (pat) { ctx.save(); ctx.scale(ratio, ratio); ctx.fillStyle = pat; ctx.fillRect(0, 0, vw, vh); ctx.restore(); }
      return;
    }
    const s = fit === "center" ? ratio : fit === "contain" ? Math.min(cw / iw, ch / ih) : Math.max(cw / iw, ch / ih);
    ctx.drawImage(img, (cw - iw * s) / 2, (ch - ih * s) / 2, iw * s, ih * s);
  }

  function ensureBgBase(fit, cw, ch, vw, vh) {
    const key = bgImgUrl + "|" + fit + "|" + cw + "x" + ch;
    if (bgBaseCanvas && bgBaseKey === key) return bgBaseCanvas;
    if (!bgBaseCanvas) bgBaseCanvas = el("canvas");
    if (bgBaseCanvas.width !== cw) bgBaseCanvas.width = cw;
    if (bgBaseCanvas.height !== ch) bgBaseCanvas.height = ch;
    const bctx = bgBaseCanvas.getContext("2d");
    if (bctx) { bctx.clearRect(0, 0, cw, ch); drawFitted(bctx, bgImgEl, fit, cw, ch, vw, vh); }
    bgBaseKey = key;
    return bgBaseCanvas;
  }

  function renderBgCanvas(force) {
    const bg = appearance.background, canvas = els.bgCanvas;
    if (!bg.ext || !bgImgEl || !bgImgEl.naturalWidth) {
      if (canvas.width || canvas.height) canvas.width = canvas.height = 0;
      bgBaseKey = bgCanvasKey = ""; return;
    }
    const vw = Math.max(1, window.innerWidth || 1280), vh = Math.max(1, window.innerHeight || 720), blur = bg.blur || 0;
    const blurScale = uiDrawerState.appearanceDragging ? 0.25 : blur >= 4 ? 0.25 : blur > 0 ? 0.5 : 0;
    let cw, ch;
    if (blurScale > 0) { cw = Math.max(64, Math.round(vw * blurScale)); ch = Math.max(64, Math.round(vh * blurScale)); }
    else {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5), rawW = vw * dpr, rawH = vh * dpr, cap = Math.min(1, 1920 / Math.max(rawW, rawH));
      cw = Math.max(1, Math.round(rawW * cap)); ch = Math.max(1, Math.round(rawH * cap));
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
      const base = ensureBgBase(bg.fit, cw, ch, vw, vh), blurPx = blur * (cw / vw), pad = blurPx > 0 && (bg.fit === "cover" || bg.fit === "tile") ? Math.ceil(blurPx * 2) : 0;
      ctx.save();
      if (blurPx > 0) ctx.filter = "blur(" + blurPx.toFixed(2) + "px)";
      ctx.drawImage(base, -pad, -pad, cw + pad * 2, ch + pad * 2);
      ctx.restore();
    } else drawFitted(ctx, bgImgEl, bg.fit, cw, ch, vw, vh);
  }

  function loadBgImage(bgUrl) {
    if (bgImgUrl === bgUrl && bgImgEl) { if (bgImgEl.complete && bgImgEl.naturalWidth) renderBgCanvas(false); return; }
    bgImgUrl = bgUrl; bgImgEl = null; bgBaseKey = bgCanvasKey = "";
    const img = new Image(); img.decoding = "async";
    img.onload = () => { if (bgImgUrl === bgUrl) { bgImgEl = img; renderBgCanvas(true); } };
    img.src = bgUrl;
  }

  function flushBgPreview() {
    bgPreviewRaf = 0;
    const bg = appearance.background;
    setPaneAlpha(bg.paneOpacity);
    if (bg.ext) { setBgOpacity(bg.opacity); if (bgPreviewDirtyBlur) { bgPreviewDirtyBlur = false; renderBgCanvas(false); } }
  }
  const scheduleBgPreview = (needsBlur) => { if (needsBlur) bgPreviewDirtyBlur = true; if (!bgPreviewRaf) bgPreviewRaf = requestAnimationFrame(flushBgPreview); };

  function applyAppearance(next, cacheLocal = true, fromServer = false) {
    if (!next || typeof next !== "object") return;
    if (fromServer) {
      uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "server-appearance" });
      if (!uiDrawerState.acceptServerAppearance) return;
    }
    const normalized = { theme: next.theme || "crimson", background: { opacity: 0.42, blur: 0, paneOpacity: 0.88, fit: "cover", ...(next.background || {}) } };
    const sig = JSON.stringify(normalized);
    if (sig === lastAppearanceSig) return;
    lastAppearanceSig = sig;
    appearance = normalized;
    if (cacheLocal) try { localStorage.setItem(APPEARANCE_KEY, sig); } catch {}

    const preset = themeById(appearance.theme), root = document.documentElement;
    if (appliedThemeId !== preset[0]) {
      appliedThemeId = preset[0]; root.dataset.theme = preset[0]; root.dataset.mode = preset[2] ? "light" : "dark";
      const vals = preset[3];
      for (let i = 0; i < CSS_VARS.length; i++) root.style.setProperty(CSS_VARS[i], vals[i]);
    }
    const bg = appearance.background;
    setPaneAlpha(bg.paneOpacity);
    const hasBg = Boolean(bg.ext);
    document.body.classList.toggle("has-custom-bg", hasBg);
    if (hasBg) {
      const bgUrl = "/api/background?v=" + encodeURIComponent(String(bg.updatedAt || 1));
      setBgOpacity(bg.opacity); loadBgImage(bgUrl); pendingPreviewUrl = bgUrl;
      if (isAppearanceOpen() && els.bgPreviewImg.getAttribute("src") !== bgUrl) els.bgPreviewImg.src = bgUrl;
      els.bgFilename.textContent = bg.filename || ("background" + bg.ext);
      els.bgPreviewWrap.classList.remove("hidden");
    } else {
      pendingPreviewUrl = bgImgUrl = ""; bgImgEl = null;
      setBgOpacity(0); renderBgCanvas(true);
      els.bgPreviewWrap.classList.add("hidden"); els.bgPreviewImg.removeAttribute("src"); els.bgFilename.textContent = "";
    }
    renderAppearanceControls();
  }

  function renderThemeGrid() {
    els.themeGrid.innerHTML = "";
    for (const preset of THEMES) {
      const btn = mkBtn("theme-card", undefined, () => { applyAppearance({ ...appearance, theme: preset[0] }); void persistAppearanceNow(); });
      btn.dataset.themeId = preset[0];
      btn.setAttribute("aria-pressed", String(appearance.theme === preset[0]));
      const swatches = el("div", "theme-swatches"), vals = preset[3];
      for (const idx of [0, 5, 10]) { const sw = el("span", "theme-swatch"); sw.style.background = vals[idx]; swatches.appendChild(sw); }
      btn.append(swatches, el("span", "theme-card-name", preset[1]), el("span", "theme-card-meta", preset[2] ? "Light" : "Dark"));
      els.themeGrid.appendChild(btn);
    }
  }

  function renderAppearanceControls() {
    for (const btn of els.themeGrid.querySelectorAll(".theme-card")) btn.setAttribute("aria-pressed", String(btn.dataset.themeId === appearance.theme));
    const bg = appearance.background;
    for (const btn of els.bgFitGroup.querySelectorAll(".fit-btn")) btn.setAttribute("aria-pressed", String(btn.dataset.fit === bg.fit));
    const opPct = Math.round(bg.opacity * 100), panePct = Math.round(bg.paneOpacity * 100);
    els.bgOpacitySlider.value = String(opPct); els.bgOpacityVal.textContent = opPct + "%";
    els.bgBlurSlider.value = String(bg.blur); els.bgBlurVal.textContent = bg.blur + "px";
    els.bgPaneSlider.value = String(panePct); els.bgPaneVal.textContent = panePct + "%";
  }

  async function persistAppearanceNow() {
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "appearance-commit-start" });
    try { const res = await postJson("/api/appearance", appearance); if (res && res.appearance) applyAppearance(res.appearance); }
    finally { uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "appearance-commit-done" }); }
  }
  function commitSliderAppearance() {
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "drag-end" });
    if (bgPreviewRaf) { cancelAnimationFrame(bgPreviewRaf); flushBgPreview(); }
    if (appearance.background.ext) renderBgCanvas(false);
    if (!uiDrawerState.appearanceDirty) return;
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "appearance-commit-start" });
    const sig = JSON.stringify(appearance); lastAppearanceSig = sig;
    try { localStorage.setItem(APPEARANCE_KEY, sig); } catch {}
    void persistAppearanceNow();
  }

  const syncDrawerDom = () => {
    const mode = uiDrawerState.activeDrawer;
    els.appearanceBackdrop.classList.toggle("hidden", mode !== "appearance");
    els.layersBackdrop.classList.toggle("hidden", mode !== "layers");
  };
  const isAppearanceOpen = () => uiDrawerState.activeDrawer === "appearance";
  const isLayersOpen = () => uiDrawerState.activeDrawer === "layers";
  function openAppearanceDrawer() {
    transitionDrawer(uiDrawerState.activeDrawer, "open-appearance");
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "open-appearance" });
    syncDrawerDom(); setBgError("");
    if (pendingPreviewUrl && els.bgPreviewImg.getAttribute("src") !== pendingPreviewUrl) els.bgPreviewImg.src = pendingPreviewUrl;
    els.appearanceClose.focus();
  }
  function closeAppearanceDrawer() {
    if (uiDrawerState.appearanceDirty) commitSliderAppearance();
    transitionDrawer(uiDrawerState.activeDrawer, "close");
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "close-appearance" });
    syncDrawerDom(); els.cmdInput.focus();
  }

  function setLayersFeedback(msg, tone) {
    els.layersFeedback.textContent = msg || "";
    els.layersFeedback.className = !msg ? "layer-feedback hidden" : ("layer-feedback" + (tone ? " " + tone : ""));
  }
  const syncLayersButtons = () => { els.layersSaveBtn.disabled = els.layersBranchBtn.disabled = els.layersRefreshBtn.disabled = uiDrawerState.layersBusy; };
  function hideLayerDiff() { uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "hide-diff" }); els.layersDiffPanel.classList.add("hidden"); }

  function renderLayersDrawer(st) {
    if (!st) return;
    els.layersSubtitle.textContent = st.branch + " · " + st.trackedFiles + " files · " + st.casObjects + (st.casObjects === 1 ? " object" : " objects");
    if (st.workspace) {
      const ws = st.workspace;
      els.layersWsCard.innerHTML = "";
      const top = el("div", "layer-ws-row");
      top.append(el("strong", "warn", "Conclave Workspace #" + ws.id + " (" + ws.state + ")"), el("span", "layer-tag", ws.changedCount + " files · " + ws.checkpoints + " saves"));
      els.layersWsCard.appendChild(top);
      if (ws.holdLabel) els.layersWsCard.appendChild(el("div", "drawer-hint", ws.holdLabel));
      const actions = el("div", "layer-actions");
      if (ws.state === "held" || ws.state === "conflicted") {
        actions.append(
          mkBtn("btn-sm", "Merge", () => { closeLayersDrawer(); void submitText("/conclave merge"); }),
          mkBtn("btn-sm btn-sm-danger", "Discard", () => { closeLayersDrawer(); void submitText("/conclave discard"); }),
        );
      } else actions.appendChild(mkBtn("btn-sm", "Inspect status", () => { closeLayersDrawer(); void submitText("/conclave status"); }));
      els.layersWsCard.appendChild(actions);
      els.layersWsCard.classList.remove("hidden");
    } else els.layersWsCard.classList.add("hidden");

    const dirty = st.dirty || [];
    if (st.headId === null || dirty.length === 0) {
      els.layersDirtySummary.textContent = st.headId === null ? "No baseline yet — save a checkpoint or create a branch to start tracking." : ("Working tree clean at #" + st.headId + ".");
      els.layersDirtySummary.className = st.headId === null ? "drawer-hint" : "drawer-hint ok";
      els.layersDirtyList.classList.add("hidden"); els.layersDiffHeadBtn.classList.add("hidden");
    } else {
      els.layersDirtySummary.textContent = dirty.length + (dirty.length === 1 ? " file changed" : " files changed") + " since #" + st.headId + ".";
      els.layersDirtySummary.className = "drawer-hint warn";
      els.layersDiffHeadBtn.classList.remove("hidden");
      els.layersDirtyList.innerHTML = "";
      for (const ch of dirty.slice(0, 14)) {
        const row = el("div", "dirty-item");
        row.append(el("span", "dirty-badge " + ch.kind, ch.kind === "added" ? "+" : ch.kind === "deleted" ? "-" : "~"), el("span", "dirty-path", ch.path));
        els.layersDirtyList.appendChild(row);
      }
      if (dirty.length > 14) els.layersDirtyList.appendChild(el("div", "drawer-hint", "+" + (dirty.length - 14) + " more files"));
      els.layersDirtyList.classList.remove("hidden");
    }

    els.layersBranchList.innerHTML = "";
    for (const br of st.branches || []) {
      const row = el("div", "layer-row" + (br.active ? " active" : ""));
      const main = el("div", "layer-row-main");
      const top = el("div", "layer-row-top");
      top.append(
        el("span", br.active ? "ok" : "muted", br.active ? "●" : "○"),
        el("span", "layer-name", br.name),
        el("span", "layer-tag" + (br.active ? " layer-tag-accent" : ""), br.head !== null ? ("#" + br.head) : "empty"),
      );
      main.appendChild(top);
      const actions = el("div", "layer-actions");
      if (!br.active) {
        actions.appendChild(mkBtn("btn-sm", "Switch", () => {
          void runLayerPost(
            "/api/layers/switch",
            { name: br.name },
            "Could not switch branch.",
            (r) => "Switched to " + br.name + " (" + r.written + " written, " + r.deleted + " removed" + (r && r.safetyCommitId ? " · saved safety #" + r.safetyCommitId : "") + ").",
          );
        }));
        if (br.head !== null) {
          actions.appendChild(mkBtn("btn-sm", "Merge", () => { void runLayerMerge(br.name); }, "3-way merge " + br.name + " into " + st.branch));
        }
        if (br.name !== "main") {
          const delBtn = mkBtn("btn-sm btn-sm-danger", "×", () => {
            void runLayerPost("/api/layers/delete-branch", { name: br.name }, "Could not delete branch.", () => "Deleted branch " + br.name + ".", false);
          }, "Delete branch " + br.name);
          delBtn.setAttribute("aria-label", "Delete branch " + br.name);
          actions.appendChild(delBtn);
        }
      } else actions.appendChild(el("span", "layer-tag layer-tag-accent", "active"));
      row.append(main, actions);
      els.layersBranchList.appendChild(row);
    }

    els.layersCommitList.innerHTML = "";
    const commits = st.commits || [];
    if (commits.length === 0) els.layersCommitList.appendChild(el("div", "drawer-hint", "No checkpoints on " + st.branch + " yet."));
    else for (const c of commits) {
      const row = el("div", "layer-row" + (c.isHead ? " active" : ""));
      const main = el("div", "layer-row-main");
      const top = el("div", "layer-row-top");
      top.appendChild(el("span", "layer-tag" + (c.isHead ? " layer-tag-accent" : ""), "#" + c.id));
      if (c.kind && c.kind !== "checkpoint") top.appendChild(el("span", "layer-tag", c.kind));
      top.appendChild(el("span", "layer-name", c.note || "(checkpoint)"));
      const metaParts = [formatClock(c.at), c.changed + " chg"];
      if (c.mergeParent) metaParts.push("merge #" + c.mergeParent);
      main.append(top, el("div", "layer-meta", metaParts.join(" · ")));
      const actions = el("div", "layer-actions");
      actions.appendChild(mkBtn("btn-sm", "Diff", () => { void loadLayerDiff("#" + c.id); }));
      if (!c.isHead || dirty.length > 0) {
        actions.appendChild(mkBtn("btn-sm", "Rewind", () => {
          void runLayerPost(
            "/api/layers/rewind",
            { ref: "#" + c.id },
            "Could not rewind.",
            (r) => "Rewound to #" + r.targetId + " as #" + r.commit.id + " (" + r.written + " written, " + r.deleted + " removed" + (r && r.safetyCommitId ? " · safety #" + r.safetyCommitId : "") + ").",
          );
        }, "Restore working tree to #" + c.id + " (auto-saves safety checkpoint)"));
      }
      row.append(main, actions);
      els.layersCommitList.appendChild(row);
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
    } finally { syncLayersButtons(); }
  }

  async function loadLayerDiff(ref) {
    setLayersFeedback("", "");
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "diff-fetch-start" });
    const reqSeq = uiDrawerState.activeDiffReqSeq, mutationSeq = uiDrawerState.mutationSeq;
    try {
      const res = await fetch("/api/layers/diff?ref=" + encodeURIComponent(ref), { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not compute diff.");
      uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "diff-fetch-ok", reqSeq, mutationSeq });
      if (!uiDrawerState.diffValid || reqSeq !== uiDrawerState.activeDiffReqSeq || mutationSeq !== uiDrawerState.mutationSeq) return;
      els.layersDiffTitle.textContent = "Diff vs " + data.refLabel + " (#" + data.commitId + ") · " + data.files.length + (data.files.length === 1 ? " file" : " files");
      els.layersDiffFiles.innerHTML = "";
      if (!data.files || data.files.length === 0) els.layersDiffFiles.appendChild(el("div", "drawer-hint", "Working tree matches #" + data.commitId + " identically."));
      else for (const f of data.files.slice(0, 20)) {
        const card = el("div", "diff-file"), hdr = el("div", "diff-file-hdr"), stats = el("div", "diff-file-stats"), pre = el("pre", "diff-pre");
        if (f.binary) stats.appendChild(el("span", "muted", "binary"));
        else { if (f.additions > 0) stats.appendChild(el("span", "ok", "+" + f.additions)); if (f.deletions > 0) stats.appendChild(el("span", "error", "-" + f.deletions)); }
        hdr.append(el("span", "diff-file-path", f.path), stats);
        for (const line of String(f.patch || "").split("\\n").slice(0, 120)) {
          pre.appendChild(el("span", "diff-line " + (line.startsWith("+ ") ? "add" : line.startsWith("- ") ? "del" : line.startsWith("@@") ? "hunk" : "ctx"), line));
        }
        card.append(hdr, pre);
        els.layersDiffFiles.appendChild(card);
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
    syncLayersButtons(); setLayersFeedback("", "");
    let ok = false;
    try { await fn(); ok = true; }
    catch (err) { setLayersFeedback(err instanceof Error ? err.message : fallbackMsg, "error"); }
    finally { uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "layers-mutate-done", ok }); syncLayersButtons(); }
  }
  async function apiLayerPost(url, body) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-Piroboros-Token": csrfToken() }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(data.error || "Layers request failed.");
    return data;
  }
  function runLayerPost(url, body, fallback, msgFn, clearDiff = true) {
    return runLayerAction(fallback, async () => {
      const data = await apiLayerPost(url, body);
      if (clearDiff) hideLayerDiff();
      renderLayersDrawer(data.status);
      const out = typeof msgFn === "function" ? msgFn(data.result, data) : msgFn;
      if (Array.isArray(out)) setLayersFeedback(out[0], out[1]);
      else setLayersFeedback(out, "ok");
    });
  }
  const runLayerMerge = (branch) => runLayerPost("/api/layers/merge", { branch }, "Merge failed.", (r) => {
    if (r && r.merged) return [r.message, "ok"];
    if (r && r.conflicts && r.conflicts.length > 0) return ["Merge refused (non-destructive) — conflicts: " + r.conflicts.map((c) => c.path + " (" + c.kind + ")").join(", "), "error"];
    return [(r && r.message) || "Merge did not complete.", "warn"];
  });

  function openLayersDrawer() {
    if (isAppearanceOpen() && uiDrawerState.appearanceDirty) commitSliderAppearance();
    transitionDrawer(uiDrawerState.activeDrawer, "open-layers");
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "open-layers" });
    syncDrawerDom(); setLayersFeedback("", ""); hideLayerDiff(); els.layersClose.focus();
    void refreshLayers(false);
  }
  function closeLayersDrawer() {
    transitionDrawer(uiDrawerState.activeDrawer, "close");
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "close-layers" });
    syncDrawerDom(); els.cmdInput.focus();
  }

  els.layersBtn.addEventListener("click", openLayersDrawer);
  els.layersClose.addEventListener("click", closeLayersDrawer);
  els.layersDone.addEventListener("click", closeLayersDrawer);
  els.layersRefreshBtn.addEventListener("click", () => { void refreshLayers(false); });
  els.layersDiffHeadBtn.addEventListener("click", () => { void loadLayerDiff("HEAD"); });
  els.layersDiffCloseBtn.addEventListener("click", hideLayerDiff);
  els.layersBackdrop.addEventListener("click", (e) => { if (e.target === els.layersBackdrop) closeLayersDrawer(); });
  els.layersSaveForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const note = els.layersNoteInput.value.trim();
    void runLayerPost("/api/layers/checkpoint", { note }, "Checkpoint failed.", (r) => {
      els.layersNoteInput.value = "";
      return r && r.created && r.commit ? ["Saved #" + r.commit.id + " on " + r.branch + " (" + r.changed + " changed).", "ok"] : ["Working tree is already clean on " + r.branch + ".", "warn"];
    });
  });
  els.layersBranchForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = els.layersBranchInput.value.trim();
    if (!name) return;
    void runLayerPost("/api/layers/branch", { name, switch: true }, "Could not create branch.", (r) => {
      els.layersBranchInput.value = "";
      return "Created and switched to branch " + name + (r && r.baselineCommitId ? " (baseline #" + r.baselineCommitId + ")" : "") + ".";
    });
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
    if (file.size === 0) { setBgError("Selected file is empty."); return; }
    if (file.size > MAX_BG_BYTES) { setBgError("Image exceeds the 8 MB limit."); return; }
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
      if (!res.ok || !payload.ok) { setBgError(payload.error || "Could not upload background image."); return; }
      if (payload.appearance) applyAppearance(payload.appearance);
    } catch (err) { setBgError(err instanceof Error ? err.message : "Upload failed."); }
    finally {
      els.bgUploadBtn.disabled = false;
      els.bgUploadBtn.textContent = "Choose Image (.jpg, .jpeg, .png)";
      els.bgFileInput.value = "";
    }
  }

  renderThemeGrid();
  try {
    applyAppearance(JSON.parse(localStorage.getItem(APPEARANCE_KEY) || "null") || appearance, false);
  } catch {
    applyAppearance(appearance, false);
  }

  els.appearanceBtn.addEventListener("click", openAppearanceDrawer);
  els.appearanceClose.addEventListener("click", closeAppearanceDrawer);
  els.appearanceDone.addEventListener("click", closeAppearanceDrawer);
  els.appearanceBackdrop.addEventListener("click", (e) => { if (e.target === els.appearanceBackdrop) closeAppearanceDrawer(); });
  els.bgUploadBtn.addEventListener("click", () => els.bgFileInput.click());
  els.bgFileInput.addEventListener("change", () => { void handleBackgroundFile(els.bgFileInput.files && els.bgFileInput.files[0]); });
  els.bgDropZone.addEventListener("dragover", (e) => { e.preventDefault(); els.bgDropZone.classList.add("drag-over"); });
  els.bgDropZone.addEventListener("dragleave", () => { els.bgDropZone.classList.remove("drag-over"); });
  els.bgDropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    els.bgDropZone.classList.remove("drag-over");
    void handleBackgroundFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
  });
  els.bgRemoveBtn.addEventListener("click", async () => {
    setBgError("");
    const res = await fetch("/api/background", { method: "DELETE", headers: { "X-Piroboros-Token": csrfToken() } });
    const payload = await res.json().catch(() => ({}));
    if (res.ok && payload.appearance) applyAppearance(payload.appearance);
  });
  for (const btn of els.bgFitGroup.querySelectorAll(".fit-btn")) {
    btn.addEventListener("click", () => {
      applyAppearance({ ...appearance, background: { ...appearance.background, fit: btn.dataset.fit || "cover" } });
      void persistAppearanceNow();
    });
  }
  for (const [slider, valEl, key, div, unit, needsBlur] of [
    [els.bgOpacitySlider, els.bgOpacityVal, "opacity", 100, "%", false],
    [els.bgBlurSlider, els.bgBlurVal, "blur", 1, "px", true],
    [els.bgPaneSlider, els.bgPaneVal, "paneOpacity", 100, "%", false],
  ]) {
    slider.addEventListener("input", () => {
      const v = Number(slider.value);
      valEl.textContent = v + unit;
      appearance = { ...appearance, background: { ...appearance.background, [key]: v / div } };
      uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "drag-start" });
      scheduleBgPreview(needsBlur);
    });
    slider.addEventListener("change", commitSliderAppearance);
  }
  window.addEventListener("resize", () => {
    if (!appearance.background.ext) return;
    if (bgResizeTimer) clearTimeout(bgResizeTimer);
    bgResizeTimer = setTimeout(() => { bgResizeTimer = null; renderBgCanvas(false); }, 150);
  });
  els.appearanceReset.addEventListener("click", async () => {
    setBgError("");
    uiDrawerState = transitionUiDrawer(uiDrawerState, { type: "appearance-commit-start" });
    await fetch("/api/background", { method: "DELETE", headers: { "X-Piroboros-Token": csrfToken() } });
    applyAppearance({ theme: "crimson", background: { opacity: 0.42, blur: 0, paneOpacity: 0.88, fit: "cover" } });
    await persistAppearanceNow();
  });

  async function submitText(raw) {
    const text = raw.trim();
    if (!text) return;
    recordHistory(text);
    els.cmdInput.value = ""; suggestions = []; pickerDismissed = false; renderPicker();
    const res = await postJson("/api/input", { text });
    if (res && res.restore !== undefined) els.cmdInput.value = res.restore;
    if (res && res.openAppearance) openAppearanceDrawer();
  }
  const isPickerOpen = () =>
    !pickerDismissed && suggestions.length > 0 && !(state && state.overlay && (state.overlay.request || state.overlay.waiting));

  els.chatSearchBtn.addEventListener("click", () => { if (isChatSearchOpen(searchState)) closeChatSearch(); else openChatSearch(); });
  els.chatSearchInput.addEventListener("input", () => applySearchState(true, els.chatSearchInput.value));
  els.chatSearchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); stepChatSearch(e.shiftKey ? "prev" : "next"); }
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
    if (chatSearchActiveKey(searchState) !== prevKey) applySearchState(false);
  });

  function applyRestoredIfNewer(text, seq) {
    if (text === undefined || text === null) return;
    const nextSeq = typeof seq === "number" ? seq : lastRestoredSeq + 1;
    if (nextSeq > lastRestoredSeq) { lastRestoredSeq = nextSeq; resetHistoryCursor(); els.cmdInput.value = text; }
  }

  async function resyncFullState(requestId) {
    try {
      const res = await fetch("/api/state", { cache: "no-store" });
      if (!res.ok) { sseState = transitionSseClient(sseState, { type: "resync_err", requestId }).state; return; }
      const rawRevHdr = res.headers.get("x-piroboros-rev");
      const revHdr = rawRevHdr !== null && rawRevHdr.trim() !== "" ? Number(rawRevHdr) : NaN;
      const epochHdr = res.headers.get("x-piroboros-epoch");
      const full = await res.json();
      const tr = transitionSseClient(sseState, {
        type: "resync_ok",
        requestId,
        rev: Number.isFinite(revHdr) && revHdr >= 0 ? revHdr : (full && typeof full.rev === "number" ? full.rev : -1),
        epoch: epochHdr || (full && typeof full.epoch === "string" ? full.epoch : null),
      });
      sseState = tr.state;
      if (tr.effect.kind === "apply_full") applyFullState(full);
    } catch { sseState = transitionSseClient(sseState, { type: "resync_err", requestId }).state; }
  }

  function applyFullState(next) {
    state = next;
    if (typeof next.suggestRev === "number" && next.suggestRev !== lastSuggestRev) { lastSuggestRev = next.suggestRev; suggestMemCache.clear(); }
    applyRestoredIfNewer(next.restoredInput, next.restoredInputSeq);
    if (next.appearance) applyAppearance(next.appearance, true, true);
    renderHeader(next); renderOverlay(next); renderPicker(); renderChat(next); renderSidePane(next); renderNoticesAndStatus(next);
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
      const tr = transitionSseClient(sseState, {
        type: "sse_patch",
        rev: typeof msg.rev === "number" ? msg.rev : -1,
        baseRev: typeof msg.b === "number" ? msg.b : -1,
        epoch: msgEpoch,
      });
      sseState = tr.state;
      if (tr.effect.kind === "start_resync") { void resyncFullState(tr.effect.requestId); return; }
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
        if (Array.isArray(delList)) for (const dk of delList) if (typeof dk === "string" && isSafePatchKey(dk)) delete out[dk];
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

      for (const k of Array.isArray(msg.d) ? msg.d : []) if (typeof k === "string" && isSafePatchKey(k)) { delete state[k]; markDirty(k); }
      for (const k of Object.keys(p)) {
        if (!isSafePatchKey(k)) continue;
        const v = p[k];
        if (k === DELETE_SENTINEL && Array.isArray(v)) {
          for (const dk of v) if (typeof dk === "string" && isSafePatchKey(dk)) { delete state[dk]; markDirty(dk); }
          continue;
        }
        state[k] = v; markDirty(k);
      }
      if (msg.m && typeof msg.m === "object") {
        for (const k of Object.keys(msg.m)) {
          if (!isSafePatchKey(k)) continue;
          state[k] = applyMergePatch(Object.prototype.hasOwnProperty.call(state, k) ? state[k] : undefined, msg.m[k]);
          markDirty(k);
        }
      }
      if (typeof state.suggestRev === "number" && state.suggestRev !== lastSuggestRev) { lastSuggestRev = state.suggestRev; suggestMemCache.clear(); }
      if (p.restoredInput !== undefined || p.restoredInputSeq !== undefined) applyRestoredIfNewer(state.restoredInput, state.restoredInputSeq);
      if (Array.isArray(msg.la) && msg.la.length > 0) {
        if (!Array.isArray(state.lines)) state.lines = [];
        state.lines.push(...msg.la);
        dChat = true;
      }
      if (dAppearance && state.appearance) applyAppearance(state.appearance, true, true);
      if (dHeader || dSide) renderHeader(state);
      if (dOverlay) { renderOverlay(state); renderPicker(); }
      if (dChat) renderChat(state);
      if (dSide) { renderSidePane(state); if (isLayersOpen() && !uiDrawerState.layersBusy) void refreshLayers(true); }
      if (dNotices) renderNoticesAndStatus(state);
      return;
    }
    applyFullState(msg);
  }

  els.cmdInput.addEventListener("input", () => { resetHistoryCursor(); pickerDismissed = false; void refreshSuggestions(); });
  els.cmdInput.addEventListener("keydown", (e) => {
    if (isPickerOpen()) {
      const cap = Math.min(12, suggestions.length);
      if (e.key === "ArrowDown") { e.preventDefault(); pickerIndex = (pickerIndex + 1) % cap; renderPicker(); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); pickerIndex = (pickerIndex - 1 + cap) % cap; renderPicker(); return; }
      if (e.key === "Tab") {
        e.preventDefault();
        const item = suggestions[pickerIndex];
        if (item && !item.disabled) { resetHistoryCursor(); els.cmdInput.value = item.complete; void refreshSuggestions(); }
        return;
      }
      if (e.key === "Enter") {
        const item = suggestions[pickerIndex];
        if (item && !item.disabled && els.cmdInput.value.trim() !== item.complete.trim()) { e.preventDefault(); chooseSuggestion(item); return; }
      }
    }
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      if (navigateHistory(e.key === "ArrowUp" ? "prev" : "next")) e.preventDefault();
    }
  });

  const overlayCancelBody = () => activeOverlayReqId !== null ? { action: "cancel", reqId: activeOverlayReqId } : { action: "cancel" };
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
      if (!isAppearanceOpen() && !isLayersOpen() && !(state && state.overlay && (state.overlay.request || state.overlay.waiting))) { e.preventDefault(); openChatSearch(); return; }
    }
    if (e.key === "Escape") {
      const action = resolveEscapeAction({
        layersDrawerOpen: isLayersOpen(), drawerOpen: isAppearanceOpen(),
        overlayOpen: Boolean(state && state.overlay && (state.overlay.request || state.overlay.waiting)),
        searchOpen: isChatSearchOpen(searchState), pickerOpen: isPickerOpen(), turnRunning: Boolean(state && state.running),
      });
      if (action === "close-layers-drawer") { e.preventDefault(); closeLayersDrawer(); }
      else if (action === "close-drawer") { e.preventDefault(); closeAppearanceDrawer(); }
      else if (action === "cancel-overlay") { e.preventDefault(); handleOverlayEscape(); }
      else if (action === "close-search") { e.preventDefault(); closeChatSearch(); }
      else if (action === "dismiss-picker") { e.preventDefault(); pickerDismissed = true; renderPicker(); }
      else if (action === "abort-turn") { e.preventDefault(); void postJson("/api/action", { action: "abort" }); }
    } else if (e.ctrlKey && !e.altKey && (e.key === "t" || e.key === "T")) {
      e.preventDefault(); void postJson("/api/action", { action: "cycle-thinking-level" });
    } else if (e.altKey && !e.ctrlKey && (e.key === "t" || e.key === "T")) {
      e.preventDefault(); void postJson("/api/action", { action: "cycle-thinking-steps" });
    }
  });

  els.inputForm.addEventListener("submit", (e) => { e.preventDefault(); void submitText(els.cmdInput.value); });
  els.stopBtn.addEventListener("click", () => { void postJson("/api/action", { action: "abort" }); });
  els.overlayCancel.addEventListener("click", () => { void postJson("/api/overlay", overlayCancelBody()); });
  els.helpBtn.addEventListener("click", () => { void submitText("/help"); });
  els.chatModelLabel.addEventListener("click", () => { void submitText("/model"); });
  els.chatModelLabel.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); void submitText("/model"); } });

  function boot() {
    const es = new EventSource("/api/events");
    es.onmessage = (evt) => { try { applyMessage(JSON.parse(evt.data)); } catch (err) { console.error("SSE message error", err); } };
  }
  boot();
})();
</script>
</body>
</html>`;
}
