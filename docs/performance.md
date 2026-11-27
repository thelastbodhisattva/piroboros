# Performance Architecture and Benchmarks

[Back to the README](../README.md)

This document describes the rendering, wire-protocol, and filesystem-scanning optimizations in piroboros, their cache eviction bounds, and how to reproduce all measurements in `benchmarks/metrics.md`.

## Benchmark Summary

All numbers below come directly from recorded runs of `benchmarks/bench.ts` logged in `benchmarks/metrics.md` (Node `v22.23.5`, local server on `127.0.0.1:3000`).

### End-to-End HTTP Latency & Wire Bytes

| Endpoint | Baseline p50 / p95 / p99 (ms) | Post-Audit (`blindspots-audit`) p50 / p95 / p99 (ms) | Res Wire (B) |
| --- | ---: | ---: | ---: |
| `GET /` (`br`) | 1.16 / 2.86 / 3.81 | 0.73 / 1.02 / 1.39 | 23,947 |
| `GET /` (`304 ETag`) | 0.69 / 1.13 / 1.82 | 0.73 / 1.11 / 1.65 | 0 |
| `GET /api/state` (`br`) | 0.89 / 3.04 / 7.78 | 0.71 / 1.58 / 1.84 | 709 |
| `GET /api/state` (`304 ETag`) | 0.97 / 2.72 / 4.49 | 0.68 / 1.61 / 3.28 | 0 |
| `GET /api/suggest` (`/layer `) | 0.73 / 1.06 / 1.66 | 0.86 / 2.44 / 2.76 | 137 |
| `GET /api/layers` (`br`) | 14.83 / 32.52 / 38.42 | 4.74 / 8.35 / 9.33 | 573 |
| `POST /api/input` (`/status`) | 0.90 / 1.27 / 1.49 | 1.07 / 1.43 / 1.50 | 11 |

### Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)

| Metric | Baseline | Post-Audit (`blindspots-audit`) | Delta |
| --- | ---: | ---: | ---: |
| Initial full snapshot (raw / br) | 30,044 B / 1,938 B | 30,044 B / 1,938 B | — |
| Avg append-turn SSE patch (raw / br) | 853 B / 437 B | 621 B / 314 B | -27.2% raw / -28.1% br |
| Avg meta-tick SSE patch (raw) | 365 B | 132 B | -63.8% |
| Total 20-turn outbound wire bytes (raw / br) | 54,407 B / 15,592 B | 45,103 B / 10,858 B | -17.1% raw / -30.4% br |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.34 / 0.40 / 0.46 ms | 0.08 / 0.11 / 0.20 ms | -76.5% p50 |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.01 / 0.02 / 0.25 ms | 0.02 / 0.04 / 0.39 ms | +0.01 ms p50 |

### TUI Frame Render Time (ms/frame)

| Workload | Baseline p50 / p95 / p99 (ms) | Post-Audit (`blindspots-audit`) p50 / p95 / p99 (ms) | Output |
| --- | ---: | ---: | --- |
| Cold 60-entry frame incl. JIT first-paint (`w=100`) | 10.93 / 47.18 / 47.18 | 2.52 / 45.66 / 45.66 | 284 rows (sample #0 = 45.66 ms) |
| Cold 60-entry frame post-JIT (`w=100`) | *(not separated)* | 1.53 / 2.84 / 6.45 | 284 rows (mean 1.94 ms) |
| Steady-state 60-entry tick (`w=100`) | 8.09 / 30.51 / 33.46 | 0.10 / 0.25 / 0.40 | 284 rows (-98.8% p50) |
| Steady-state 120-entry tick (`w=100`) | 18.19 / 34.58 / 42.88 | 0.08 / 0.38 / 6.09 | 569 rows (-99.6% p50) |
| Viewport resize 60-entry cached (`w=100↔84`) | 7.69 / 26.34 / 39.55 | 0.07 / 0.19 / 2.54 | 299 rows (hits 16-variant LRU) |
| Monotonic resize sweep 60-entry uncached (`w=120→60`) | *(added in audit)* | 1.48 / 2.69 / 13.76 | 61 unique widths (269–299 rows, mean 1.96 ms) |
| Search-highlighted 60-entry frame (`w=100`) | 8.12 / 22.71 / 23.38 | 0.14 / 1.27 / 1.30 | 30 matches (-98.3% p50) |

### LayerStore Scan & Event-Loop Lag

| Metric | Baseline p50 / p95 / p99 (ms) | Post-Audit (`blindspots-audit`) p50 / p95 / p99 (ms) | Delta |
| --- | ---: | ---: | ---: |
| `LayerStore.brief()` (80-file project) | 0.02 / 0.03 / 0.06 | 0.02 / 0.03 / 0.13 | ~0.02 ms p50 |
| `LayerStore.status()` (80-file project) | 3.18 / 5.08 / 8.87 | 1.37 / 1.82 / 2.21 | -56.9% p50 |
| Event-loop lag (mixed burst) | 9.09 / 17.92 / 24.81 | 1.25 / 2.50 / 2.52 | -86.2% p50 / -89.8% p99 |

## 1. TUI Row-Level Memoization and Fast Paths

Chat rendering in `src/tui/app.ts`, `src/tui/highlight.ts`, `src/tui/viewport.ts`, and `src/tui/sanitize.ts` avoids redundant tokenization, wrapping, and ANSI parsing on unmodified blocks.

### Memoization Layers and Invalidation Rules

1. **`linesOfMemo` (`src/tui/app.ts`):** `WeakMap<readonly Entry[], { len, firstId, lastId, lines }>`. Reuses derived `Line[]` when the durable `Entry[]` reference, length, head ID, and tail ID match.
2. **`labelPlanMemo` (`src/tui/app.ts`):** `WeakMap<readonly Line[], { len, plan }>`. Reuses group-header placement (`label` / `blank` flags) for an unchanged `Line[]`.
3. **`framedRowsMemo` (`src/tui/app.ts`):** `WeakMap<Line, Map<dimKey, FramedRowCacheEntry>>`, capped at `FRAMED_ROWS_MAX_VARIANTS = 16` per `Line` via LRU eviction.
   - **Cache key (`dimKey`):** `${width}|${label ? 1 : 0}|${blank ? 1 : 0}|${badge?.state ?? ""}|${badge?.duration ?? ""}|${fmtId}|${thinkId}`, where `fmtId` and `thinkId` are stable object IDs tracked in `fnIdentityMemo` (`WeakMap<object, number>`).
   - **Strict staleness guard (`matchesLineSnapshot`):** Even on a `WeakMap` + `dimKey` hit, every display field (`key`, `role`, `text`, `body`, `timestamp`, `member`, `failed`, `bounded`, `calls`, `toolName`, `detail`) is checked by reference/value equality before returning cached rows. Any mutation invalidates immediately.
4. **Highlight & Block Layout Caches (`src/tui/highlight.ts`):**
   - `spanLinesCache` (LRU cap 256, skips code blocks > 32,768 chars): caches picocolors-tokenized `Span[][]` keyed on `lang + "\0" + code`.
   - `segmentsCache` (LRU cap 256, skips texts > 65,536 chars): caches parsed `HighlightedSegment[]` for the web UI.
   - `messageRowsCache` (LRU cap 512, skips texts > 16,384 chars): caches wrapped `FrameLine[]` keyed on `${bodyWidth}\0${indent}\0${defaultColor}\0${text}`.

### Cold-Frame p99 Root Cause and ASCII Fast Paths

Profiling the initial ~40 ms cold-frame p99 identified two distinct contributors:

1. **One-time cold process initialization (~29–46 ms on sample #0 only):** The first non-ASCII call into `string-width` initializes its internal `Intl.Segmenter` and Unicode tables (~28.9 ms), combined with V8 JIT compilation on sample #0. Because `cold60` takes 15 samples starting from a cold process, `p95`, `p99`, and `max` all select sample #0 (`45.66 ms`).
2. **Per-frame Unicode overhead on chrome & ASCII text (fixed):**
   - `ruleLine(width)` previously passed `"─".repeat(width)` through `spanLine` -> `sanitizeTerminal` -> `stringWidth`, costing ~0.20 ms per rule line (~2.8 ms per 60-entry frame). Because `U+2500` is provably safe and 1 column wide, `ruleLine` now builds `{ text, spans }` directly.
   - `sanitizeTerminal` (`src/tui/sanitize.ts`) now short-circuits pure safe ASCII (`0x20..0x7E`, `\t`, `\n`) without executing the three global Unicode regex passes (including the `Extended_Pictographic` lookbehind).
   - `fastWidth` (`src/tui/viewport.ts`) and `spanRow` bypass `string-width` whenever text is printable ASCII, and `highlightCodeFrameLines` computes its 4-column box prefix width directly (`4 + fastWidth(displayLang)`).
   - `capRows` skips `[...text].slice(0, limit).join("")` array spread allocation whenever `text.length <= limit`.

After JIT warmup, cold 60-entry frames render in **1.53 ms p50 / 6.45 ms p99**, and a full uncached 61-width monotonic resize sweep (`w=120 → 60`) renders in **1.48 ms p50 / 13.76 ms p99** — comfortably inside a 16.6 ms (60 fps) frame budget.

## 2. Wire Protocol & Single-Pass Snapshot Indexing

Implemented in `src/web-perf.ts`, `src/web-server.ts`, and `src/web-ui.ts`:

- **Single-pass `indexSnapshot`:** Memoizes each chat line's JSON serialization by full-field comparison in a bounded 256-entry LRU (`web.lineJsonMemo`) and assembles both `sectionJson["lines"]` and the final UTF-8 `jsonBuf` in a single pass instead of serializing the snapshot three times. Reduced `indexSnapshot` p50 from **0.34 ms** to **0.08 ms** (-76.5%).
- **Append-only chat deltas (`la`) + RFC 7396 nested merge-patches (`m`):** `computeSnapshotPatch` emits `{ t: "p", rev, p, m?, la? }` (using `"$del"` / `d` sentinels so explicit JSON `null` fields survive intact). When chat lines only grow at the tail, only newly appended items go in `la`. When nested plain objects (`session`, `header`, `appearance`, `settings`) change a single field (such as `session.viewBytes`), `diffPlainObject` emits a minimal RFC 7396 merge-patch under `m` whenever it is strictly smaller on the wire than replacing the full section. This cut metadata-only SSE patches from **365 B** to **132 B** (-63.8%) and 20-turn Brotli outbound traffic from **15,592 B** to **10,858 B** (-30.4%).
- **Compression, state-machine CSS minification & conditional GETs:** Static HTML/CSS/JS is minified (`minifyWebHtml`, with state-machine `minifyCss` preserving descendant pseudo-selectors, `calc()`, quoted strings, and `url()` payloads) and pre-compressed once at startup with Brotli quality 11 and gzip level 9; dynamic JSON payloads >= 180 B use fast Brotli quality 4 / gzip level 1. Strong encoding-aware ETags return `304 Not Modified` (0 body bytes) on `/`, `/api/state`, `/api/suggest`, and `/api/layers`.

## 3. `LayerStore` Zero-Staleness Scanning and Coalescing

Implemented in `src/ws/layers.ts` and `src/web-server.ts`:

- **In-memory `layer_stat` mirror (`statMemo`):** Eliminates per-scan SQLite `SELECT * FROM layer_stat` full-table reads while still checking live filesystem `lstatSync` `mtime` and `size` on every scan (zero staleness). Only files whose `mtime` or `size` changed are read and SHA-256 hashed via a 12-worker async pool.
- **Immutable commit tree cache (`treeMemo`):** Replays parent deltas only back to the nearest cached ancestor commit.
- **In-flight status coalescing (`inFlightStatus`):** Concurrent `status()` / `/api/layers` requests for the same `(project, logLimit)` share one live scan promise instead of duplicating disk walks.
- **Fast guard path & combined secret regex:** When no `guard.deny` root lies inside the project directory, directory traversal skips per-path `checkRead` calls, and secret filenames are matched against a single precompiled `WIDE_SECRET_RE`. Cooperative `setImmediate` yields every 256 scanned files keep event-loop lag low.
- **`/api/layers` ETag/304:** Weak/strong ETag comparison skips resending unchanged layer payloads.

Together, these cut `LayerStore.status()` p50 from **3.18 ms** to **1.37 ms** (-56.9%) and `GET /api/layers` p50 from **14.83 ms** to **4.74 ms** (-68.0%).

## 4. Memory, Cache Bounds & Working-Set Hit-Rate Audit

Every long-lived cache in the rendering, snapshot, summary-tree, and layer subsystems has an explicit upper bound (or GC-managed `WeakMap`) and zero-allocation hit/miss/eviction telemetry in `src/cache-telemetry.ts`:

| Cache | Location | Policy | Cap / Bound |
| --- | --- | --- | --- |
| `tui.linesOfMemo`, `tui.entryLinesMemo`, `tui.labelPlanMemo`, `fnIdentityMemo` | `src/tui/app.ts` | `WeakMap` (+ incremental prefix reuse in `labelPlan`) | GC-bounded |
| `tui.framedRowsMemo` | `src/tui/app.ts` | `WeakMap<Line, Map>` + per-`Line` LRU | `16` variants / `Line` |
| `tui.spanLinesCache` | `src/tui/highlight.ts` | Scan-resistant SLRU (25/75) | `256` entries (bypasses >32 KiB) |
| `tui.segmentsCache` | `src/tui/highlight.ts` | Scan-resistant SLRU (25/75) | `256` entries (bypasses >64 KiB) |
| `tui.messageRowsCache` | `src/tui/highlight.ts` | Scan-resistant SLRU (25/75) | `512` entries (bypasses >16 KiB) |
| `web.lineJsonMemo` | `src/web-perf.ts` | Bounded full-field LRU (`SegmentedLruCache` / `LruCache`) | `256` entries |
| `web.compactSegCache`, `web.thinkingLinesCache` | `src/web-server.ts` | Scan-resistant SLRU (25/75) | `256` entries each |
| `web.suggestCache` | `src/web-server.ts` | LRU | `64` entries |
| `layers.statMemo` | `src/ws/layers.ts` | Project LRU × FileCap | `16` projects × `10,000` files |
| `layers.briefCache` | `src/ws/layers.ts` | LRU + 3 s TTL (UI-only telemetry) | `32` projects (invalidated on write & synced on `status()`) |
| `layers.treeMemo` | `src/ws/layers.ts` | LRU (refreshed on ancestor hits) | `64` immutable commits |
| `chat.nodeTextCache` | `src/chat/tree.ts` | Per-harness SLRU (25/75) | `4,096` immutable `NodeDoc`s |
| `chat.compactorContextTexts` | `src/chat/compactor.ts` | Scan-resistant SLRU (25/75) | `4,096` built nodes |
| `chat.scrubMemo` | `src/chat/outbound.ts` | 2-Generation Map | `2 × 1,024` chunks (<=1 KiB each) |
| `chat.prefixWarmGate` / `chat.compactorPrefixGate` | `src/chat/prefix-gate.ts` | Single-Flight LRU + 4.5 min TTL (5-dim key + min-token bypass) | `128` prefix keys |
| `agent.zoomTraces` | `src/state/agent-tree-fsm.ts` | Bounded FIFO Map (for child-tree `zoom`) | `64` recent child traces |
| `chains`, `inFlightStatus` | `src/ws/layers.ts` | In-flight Map | Deleted immediately in `.finally()` |

### Measured Heap & RSS Bounds (`optchat-cache-hardening`)

Stress test: warm caches to cap, then run 2 consecutive waves of 3 × 61 distinct widths (183 uncached 60-entry frames per wave with unique per-pass text payloads) plus a 40-turn snapshot session per wave (with `NODE_OPTIONS=--expose-gc`):

| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
| --- | ---: | ---: | ---: | ---: |
| V8 `heapUsed` | 48.62 | 48.62 | 48.64 | +0.02 |
| Process `rss` | 222.43 | 223.09 | 223.09 | +0.66 |

### High-Cardinality Working-Set Telemetry (220 Turns × 5 Streaming Ticks, Zero Synthetic Pre-Warming)

Overall weighted working-set hit rate across all active caches in `optchat-cache-hardening`: **97.67%** (`169,663` hits / `4,041` misses):

| Cache | Policy | Cap | Hits | Misses | Evictions | Hit Rate |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `tui.entryLinesMemo` | WeakMap | weak | 72,710 | 660 | 0 | **99.10%** |
| `tui.framedRowsMemo` | WeakMap + LRU(16) | 16 | 72,490 | 660 | 0 | **99.10%** |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | 659 | 1 | 0 | **99.85%** |
| `web.lineJsonMemo` | LRU (full-field) | 256 | 14,220 | 220 | 0 | **98.48%** |
| `chat.scrubMemo` | 2-Gen Map (2×1024) | 2,048 | 2,946 | 24 | 0 | **99.19%** |
| `layers.statMemo` | Project LRU(16) × 10k | 16 | 6,045 | 75 | 0 | **98.77%** |
| `layers.treeMemo` | LRU | 64 | 89 | 12 | 0 | **88.12%** |
| `layers.briefCache` | LRU + 3s TTL | 32 | 32 | 12 | 0 | **72.73%** |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 33 | 11 | 0 | **75.00%** (3/4 max) |
| `chat.nodeTextCache` | SLRU (25/75) | 4,096 | 220 | 220 | 0 | **50.00%** |

### LLM Prompt-Cache Replay Verification (`src/chat/optchat-audit.test.ts`)

Deterministic fake-provider replay of 65 model requests (**55 consecutive tool steps + a 16-tool parallel burst adding 32 blocks in one step + 5 mid-turn `<plan>` updates + 10 post-restart follow-up turns**) plus an 8-worker concurrent cold compactor burst:

- **Anthropic Messages simulator (strict schema: zero consecutive identical roles, `tool_use` -> leading `tool_result` adjacency, `<= 4` breakpoints, 20-block lookback, byte-immutable `messages[0]`):** **97.56%** cached-token hit rate (`460,629 / 472,156` tokens, `10,054` write tokens, `maxBreakpointsObserved = 4`). Mid-turn `<plan>` blocks fold unconditionally into the trailing `user` message via `normalizeAnthropicMessages` (even when cache retention is disabled), keeping Slot 4 on the immutable `tool_result` / steer block ahead of `<plan>`.
- **OpenAI prefix simulator:** **97.59%** cached-token hit rate (`458,011 / 469,302` tokens).
- **8 concurrent cold compactor jobs (`SingleFlightPrefixGate` + `<chat>` breakpoint hygiene):** **1 cold cache write + 7 warm cache reads** (`0` duplicate cold writes). Gate keys hash length-prefixed `(provider, modelId, systemPrompt, canonical(tools), prefix)` (with strict JSON `"null"` serialization and post-success warm TTL refresh — failed calls never extend TTL) and bypass single-flight serialization below provider minimum cacheable token thresholds (`minCacheablePrefixTokens`: `512` tokens for Claude 5.x including `claude-mythos-5*`, `1,024` for Opus 4.8 / Sonnet 5, `2,048` for Opus 4.7, `4,096` for Opus 4.5–4.6).
- **Opt-in live-API verification (`scripts/smoke-live-cache.ts`, `npm run smoke:live`):** Set `PIROBOROS_LIVE_SMOKE=1` with `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` to test real provider extended-thinking turns, mid-turn `<plan>` folding, and 2-scout forked-prefix cache reads end-to-end.
- **Forked-prefix 4-scout fan-out (`src/conclave/agent-tree.test.ts`):** Same-model read-only scouts spawned via `Conclave.runForkedScouts` inherit the byte-identical `(system, tools, chat_tree)` prefix (keeping write tools in `tools` JSON to preserve the cumulative Anthropic prefix hash while blocking mutating tool calls at runtime in `guard.ts`), plus the single-block `<chat>` Slot 2 anchor fix in `src/models.ts` (`markCache`). Across `1` root warm + `28` concurrent scout steps (4 scouts × 7 steps) on `claude-sonnet-5-5`: **99.61%** scout-only cache hit rate, **96.18%** combined end-to-end cache hit rate, **`1` cold write** (`0` duplicate cold writes), and `maxBreakpointsObserved = 3`. Clean-context verifiers (`Conclave.runCleanVerifier`) hash a distinct `cleanContextPrefixFingerprint` with zero parent CoT tokens.
- **Zero-regression post-hardening verification (`npm run bench` & `bench-bg.mjs`, Node v22.23.5):** `GET /` Brotli wire size remains `25,001 B`, `tui.framedRowsMemo` hit rate `99.10%` (`97.67%` weighted across active caches), two-wave post-GC `heapUsed` steady delta `+0.01 MB` (`48.81 → 48.82 MB`), and headless Chromium `bench-bg.mjs` reports `0 (0%)` dropped frames across chat scroll, streaming turn, and 60-tick live slider drag.

## 5. Static Background Compositing & Theme Switching

Implemented in `src/web-ui.ts`, `src/tui/theme.ts`, `src/tui/appearance.ts`, `src/tui/highlight.ts`, and `src/tui/app.ts`:

- **Zero per-frame `backdrop-filter` on foreground surfaces:** Removed `backdrop-filter: blur(8px)` from `.header`, `.pane` (chat + side panel), `.input-box`, `.picker`, `.overlay-pane`, `.notices`, and `.status-line`. Foreground surfaces use cheap `rgba(var(--bg-rgb), var(--pane-alpha))` translucency over the pre-blurred background layer, eliminating per-frame backdrop re-sampling during chat scrolling and token streaming.
- **Isolated fixed background layer + tiered bounded canvas pre-blur:** Static background images (`.png`, `.jpg`, `.jpeg`) stay strictly on disk (`<home>/backgrounds/custom.{jpg,png}`, written atomically via temp file + `renameSync` and served via immutable `GET /api/background?v=<updatedAt>` with ETag/304 — raw image bytes never enter `/api/state`, SSE patches, or `localStorage`). On the client, `.bg-layer` (`position: fixed; inset: 0; contain: strict; transform: translateZ(0); pointer-events: none;`) renders onto `<canvas id="bg-canvas">` using tiered downscaling:
  - `blur === 0` at rest: sharp canvas capped to `min(dpr, 1.5)` and max 1920 px on the longest edge so 4K/8K images cannot bloat VRAM.
  - `1px <= blur <= 3px` at rest: `0.5×` resolution base canvas (`720×450` on 1440×900) so subtle blur radii stay crisp without premature softening.
  - `blur >= 4px` (or while actively dragging the blur slider): `0.25×` cached base canvas (`360×225` on 1440×900 — 46× smaller pixel area than a 2560×1440 source), blurred once on load/change with edge overscan padding and scaled up via CSS.
- **Non-blocking editor sliders:** Slider `input` handlers update readouts immediately and coalesce visual changes into one `requestAnimationFrame` callback with cached-value guards (`appliedBgOpacity`, `appliedPaneAlpha`) so dragging opacity or blur never triggers redundant `:root` style recalcs, `localStorage.setItem` writes, or `/api/appearance` requests. Persistence commits once on `change` (or drawer close).
- **TUI theme-switch parity:** `THEME` and `SYNTAX` in `src/tui/theme.ts` update live via `activateTuiTheme()` with a monotonic `activeThemeVersion` and synchronous `onThemeChange` invalidation. `ansiLineToSpans` reads live `SYNTAX` tokens dynamically (instead of a frozen module-load map), `spanLinesCache` / `segmentsCache` / `messageRowsCache` flush immediately on theme switch, and `framedRowsMemo` evicts stale-theme variants per `Line` bucket without leaking old entries.

### Browser Benchmark (`benchmarks/bench-bg.mjs`, Headless Chromium 1440×900, 2560×1440 JPEG, blur 12 px)

Missed-vsync thresholds are calibrated to 60 Hz (`16.67 ms` nominal): `> 20.0 ms` = dropped frame, `> 33.3 ms` = severe multi-frame drop.

| Workload | rAF p50 / p99 / Max (ms) | Dropped (>20 ms) | Severe (>33.3 ms) | CDP Task / Script (ms) |
| --- | ---: | ---: | ---: | ---: |
| Chat scroll (60 msgs, 90f) | 16.7 / 16.8 / 16.8 | **0 (0%)** | **0 (0%)** | 76.93 / 6.51 |
| Streaming turn (60f) | 16.7 / 16.8 / 16.8 | **0 (0%)** | **0 (0%)** | 106.66 / 6.72 |
| Live editor drag (60 ticks) | 16.7 / 16.8 / 16.8 | **0 (0%)** | **0 (0%)** | 147.88 / 19.58 |

- **`localStorage.setItem` during 60-tick slider drag:** `0` (`1` write on commit).
- **`POST /api/appearance` during 60-tick slider drag:** `0` (`1` request on commit).
- **`GET /` (br) wire size:** `25,001 B`.

## 6. Running the Benchmark Suite

Start the web server (`npm start` on port `3000`), then run:

```bash
# Core HTTP / SSE / TUI / LayerStore / Memory benchmark
npm run bench

# Record a named core run to benchmarks/<label>.json and append to benchmarks/metrics.md
npm run bench -- --record my-label

# Browser-side static background & slider compositor benchmark (requires playwright-cli)
node benchmarks/bench-bg.mjs --record bg-check
```

`npm run bench` runs `NODE_OPTIONS=--expose-gc npx --yes tsx benchmarks/bench.ts` so the two-wave memory check reports exact post-GC heap plateaus. If run without `--expose-gc`, the memory check still executes and clearly annotates `(no --expose-gc)` in its output.
