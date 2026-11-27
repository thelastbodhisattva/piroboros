# Piroboros Benchmark Metrics Log

Reproducible measurements collected via `npx --yes tsx benchmarks/bench.ts --record <label>`.

## Run: `baseline` (2026-11-23T22:51:40.272Z, Node v22.23.5)

### 1. End-to-End HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 1.16 | 2.86 | 3.81 | 67 | 23434 |
| GET / (304 ETag) | 304 | identity | 0.69 | 1.13 | 1.82 | 102 | 0 |
| GET /api/state (br) | 200 | br | 0.89 | 3.04 | 7.78 | 76 | 645 |
| GET /api/state (304 ETag) | 304 | identity | 0.97 | 2.72 | 4.49 | 111 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.73 | 1.06 | 1.66 | 92 | 137 |
| GET /api/layers | 200 | br | 14.83 | 32.52 | 38.42 | 77 | 301 |
| POST /api/input (/status) | 200 | identity | 0.9 | 1.27 | 1.49 | 147 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 853 B / 437 B |
| Avg meta-tick SSE patch (raw) | 365 B |
| Total 20-turn outbound wire bytes (raw / br) | 54407 B / 15592 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.34 / 0.4 / 0.46 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.01 / 0.02 / 0.25 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame (w=100) | 10.93 | 47.18 | 47.18 | 14.53 | 284 rows |
| Steady-state 60-entry tick (w=100) | 8.09 | 30.51 | 33.46 | 11.46 | 284 rows |
| Steady-state 120-entry tick (w=100) | 18.19 | 34.58 | 42.88 | 22.26 | 569 rows |
| Viewport resize 60-entry (w=100↔84) | 7.69 | 26.34 | 39.55 | 11.32 | 299 rows |
| Search-highlighted 60-entry frame | 8.12 | 22.71 | 23.38 | 10.91 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.02 | 0.03 | 0.06 | 0.06 |
| `LayerStore.status()` (80-file project) | 3.18 | 5.08 | 8.87 | 8.87 |
| Event-loop lag (mixed burst) | 9.09 | 17.92 | 24.81 | 24.81 |

---

## Run: `iter1-tui-memo` (2026-11-23T23:02:42.801Z, Node v22.23.5)

### 1. End-to-End HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.72 | 1 | 1.2 | 67 | 23434 |
| GET / (304 ETag) | 304 | identity | 0.57 | 0.66 | 0.7 | 102 | 0 |
| GET /api/state (br) | 200 | br | 0.63 | 0.78 | 0.81 | 76 | 707 |
| GET /api/state (304 ETag) | 304 | identity | 0.63 | 0.81 | 4.61 | 111 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.62 | 0.72 | 1.03 | 92 | 137 |
| GET /api/layers | 200 | br | 10.61 | 11.09 | 11.54 | 77 | 496 |
| POST /api/input (/status) | 200 | identity | 0.84 | 1.07 | 1.43 | 147 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 853 B / 437 B |
| Avg meta-tick SSE patch (raw) | 365 B |
| Total 20-turn outbound wire bytes (raw / br) | 54407 B / 15592 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.33 / 0.35 / 0.37 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.01 / 0.02 / 0.25 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame (w=100) | 4.15 | 40.8 | 40.8 | 7.1 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.06 | 0.07 | 0.24 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.07 | 0.16 | 0.25 | 0.09 | 569 rows |
| Viewport resize 60-entry (w=100↔84) | 0.03 | 0.08 | 3.89 | 0.16 | 299 rows |
| Search-highlighted 60-entry frame | 0.14 | 0.19 | 1 | 0.18 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.02 | 0.02 | 0.04 | 0.04 |
| `LayerStore.status()` (80-file project) | 2.63 | 4.13 | 5.82 | 5.82 |
| Event-loop lag (mixed burst) | 1.15 | 2.07 | 3.58 | 3.58 |

---

## Run: `iter2-wire-snapshot` (2026-11-23T23:04:46.609Z, Node v22.23.5)

### 1. End-to-End HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.78 | 1.25 | 1.63 | 67 | 23947 |
| GET / (304 ETag) | 304 | identity | 0.61 | 0.73 | 0.84 | 102 | 0 |
| GET /api/state (br) | 200 | br | 0.73 | 1.05 | 3.7 | 76 | 645 |
| GET /api/state (304 ETag) | 304 | identity | 0.62 | 0.73 | 0.77 | 111 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.68 | 0.85 | 0.85 | 92 | 137 |
| GET /api/layers | 200 | br | 12.65 | 15.19 | 17.33 | 77 | 523 |
| POST /api/input (/status) | 200 | identity | 0.93 | 1.19 | 1.2 | 147 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.08 / 0.1 / 0.18 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.03 / 0.37 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame (w=100) | 4.21 | 42.44 | 42.44 | 7.22 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.06 | 0.08 | 0.25 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.07 | 0.2 | 0.22 | 0.09 | 569 rows |
| Viewport resize 60-entry (w=100↔84) | 0.03 | 0.11 | 3.97 | 0.17 | 299 rows |
| Search-highlighted 60-entry frame | 0.15 | 1 | 4.22 | 0.32 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.02 | 0.02 | 0.04 | 0.04 |
| `LayerStore.status()` (80-file project) | 2.85 | 5.61 | 6.2 | 6.2 |
| Event-loop lag (mixed burst) | 1.04 | 1.88 | 2.26 | 2.26 |

---

## Run: `iter3-layers-fast` (2026-11-23T23:07:45.961Z, Node v22.23.5)

### 1. End-to-End HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.72 | 1.21 | 1.51 | 67 | 23947 |
| GET / (304 ETag) | 304 | identity | 0.64 | 0.72 | 0.78 | 102 | 0 |
| GET /api/state (br) | 200 | br | 0.71 | 1.15 | 4.67 | 76 | 645 |
| GET /api/state (304 ETag) | 304 | identity | 0.65 | 0.84 | 0.91 | 111 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.67 | 0.81 | 0.95 | 92 | 137 |
| GET /api/layers | 200 | br | 7.08 | 9.4 | 10.84 | 77 | 546 |
| POST /api/input (/status) | 200 | identity | 0.88 | 1.48 | 2.23 | 147 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.08 / 0.1 / 0.19 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.03 / 0.39 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame (w=100) | 4.29 | 44.26 | 44.26 | 7.49 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.06 | 0.07 | 0.27 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.07 | 0.16 | 0.26 | 0.09 | 569 rows |
| Viewport resize 60-entry (w=100↔84) | 0.03 | 0.08 | 3.77 | 0.16 | 299 rows |
| Search-highlighted 60-entry frame | 0.14 | 0.99 | 3.43 | 0.29 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.02 | 0.02 | 0.04 | 0.04 |
| `LayerStore.status()` (80-file project) | 1.66 | 2.02 | 2.17 | 2.17 |
| Event-loop lag (mixed burst) | 1.06 | 1.89 | 2.25 | 2.25 |

---

## Run: `final` (2026-11-23T23:09:16.396Z, Node v22.23.5)

### 1. End-to-End HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.69 | 0.92 | 1.24 | 67 | 23947 |
| GET / (304 ETag) | 304 | identity | 0.55 | 0.7 | 0.72 | 102 | 0 |
| GET /api/state (br) | 200 | br | 0.62 | 0.83 | 1.01 | 76 | 645 |
| GET /api/state (304 ETag) | 304 | identity | 0.58 | 0.73 | 3.53 | 111 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.57 | 0.74 | 0.92 | 92 | 137 |
| GET /api/layers | 200 | br | 4.57 | 5.82 | 5.83 | 77 | 560 |
| POST /api/input (/status) | 200 | identity | 0.87 | 1.21 | 1.63 | 147 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.08 / 0.14 / 0.19 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.05 / 0.37 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame (w=100) | 4.29 | 40 | 40 | 7.09 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.06 | 0.09 | 0.24 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.07 | 0.17 | 0.36 | 0.1 | 569 rows |
| Viewport resize 60-entry (w=100↔84) | 0.03 | 0.07 | 3.96 | 0.17 | 299 rows |
| Search-highlighted 60-entry frame | 0.15 | 0.98 | 3.93 | 0.31 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.02 | 0.02 | 0.04 | 0.04 |
| `LayerStore.status()` (80-file project) | 1.35 | 1.58 | 1.59 | 1.59 |
| Event-loop lag (mixed burst) | 1.04 | 2.13 | 2.46 | 2.46 |

---


## Run: `blindspots-audit` (2026-11-23T23:35:38.369Z, Node v22.23.5)

### 1. End-to-End HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.73 | 1.02 | 1.39 | 67 | 23947 |
| GET / (304 ETag) | 304 | identity | 0.73 | 1.11 | 1.65 | 102 | 0 |
| GET /api/state (br) | 200 | br | 0.71 | 1.58 | 1.84 | 76 | 709 |
| GET /api/state (304 ETag) | 304 | identity | 0.68 | 1.61 | 3.28 | 111 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.86 | 2.44 | 2.76 | 92 | 137 |
| GET /api/layers | 200 | br | 4.74 | 8.35 | 9.33 | 77 | 573 |
| POST /api/input (/status) | 200 | identity | 1.07 | 1.43 | 1.5 | 147 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.08 / 0.11 / 0.2 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.04 / 0.39 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 2.52 | 45.66 | 45.66 | 5.34 | 284 rows (s0=45.66ms) |
| Cold 60-entry frame post-JIT (w=100) | 1.53 | 2.84 | 6.45 | 1.94 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.1 | 0.25 | 0.4 | 0.11 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.08 | 0.38 | 6.09 | 0.29 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.07 | 0.19 | 2.54 | 0.16 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 1.48 | 2.69 | 13.76 | 1.96 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.14 | 1.27 | 1.3 | 0.24 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.02 | 0.03 | 0.13 | 0.13 |
| `LayerStore.status()` (80-file project) | 1.37 | 1.82 | 2.21 | 2.21 |
| Event-loop lag (mixed burst) | 1.25 | 2.5 | 2.52 | 2.52 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 47 | 47 | 47 | +0 |
| Process `rss` | 231.62 | 231.96 | 232.2 | +0.58 |

---


## Run: `bg-baseline` (2026-11-24T00:03:10.606Z, Headless Chromium 1440x900, 2560x1440 JPEG)

- **GET / (br)**: `23947 B` (HTTP 200)
- **DOM Audit**: `chat.backdropFilter=blur(8px)`, `header.backdropFilter=blur(8px)`, `bgLayer.filter=blur(12px)`, `bgLayer.contain=none`, `bgCanvas=none`

| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Mean (ms) | Dropped >16.6ms | Layout Δ | RecalcStyle Δ | Task (ms) | Heap (MB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Chat scroll (60 msgs, 90f) | 16.7 | 16.7 | 16.8 | 16.8 | 16.67 | 73/90 (81.1%) | 0 | 0 | 97.29 | 3.51 |
| Streaming turn (60f) | 16.7 | 16.7 | 16.8 | 16.8 | 16.66 | 43/60 (71.7%) | 62 | 62 | 146.1 | 3.54 |
| Live editor drag (60 ticks) | 16.7 | 16.7 | 33.3 | 33.3 | 16.95 | 51/59 (86.4%) | 62 | 73 | 304.05 | 3.91 |

- **Live editor drag side-effects**: `localStorage.setItem` during drag = `109` (after commit: `109`), `POST /api/appearance` during drag = `0` (after commit: `1`).

---

## Run: `bg-optimized` (2026-11-24T00:07:30.585Z, Headless Chromium 1440x900, 2560x1440 JPEG)

- **GET / (br)**: `24769 B` (HTTP 200)
- **DOM Audit**: `chat.backdropFilter=none`, `header.backdropFilter=none`, `bgLayer.filter=none`, `bgLayer.contain=strict`, `bgCanvas=360x225`

| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Mean (ms) | Dropped >16.6ms | Layout Δ | RecalcStyle Δ | Task (ms) | Heap (MB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Chat scroll (60 msgs, 90f) | 16.7 | 16.7 | 33.3 | 33.3 | 16.85 | 59/90 (65.6%) | 0 | 0 | 106.45 | 3.5 |
| Streaming turn (60f) | 16.7 | 16.7 | 16.8 | 16.8 | 16.67 | 58/60 (96.7%) | 62 | 62 | 105.24 | 3.52 |
| Live editor drag (60 ticks) | 16.7 | 16.8 | 33.4 | 33.4 | 16.95 | 44/59 (74.6%) | 60 | 107 | 165.42 | 3.81 |

- **Live editor drag side-effects**: `localStorage.setItem` during drag = `0` (after commit: `1`), `POST /api/appearance` during drag = `0` (after commit: `1`).

---

## Run: `bg-optimized-v2` (2026-11-24T00:08:57.266Z, Headless Chromium 1440x900, 2560x1440 JPEG)

- **GET / (br)**: `24972 B` (HTTP 200)
- **DOM Audit**: `chat.backdropFilter=none`, `header.backdropFilter=none`, `bgLayer.filter=none`, `bgLayer.contain=strict`, `bgCanvas=360x225`

| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Mean (ms) | Dropped >16.6ms | Layout Δ | RecalcStyle Δ | Task (ms) | Heap (MB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Chat scroll (60 msgs, 90f) | 16.7 | 16.7 | 16.8 | 16.8 | 16.67 | 58/90 (64.4%) | 0 | 0 | 78.46 | 3.51 |
| Streaming turn (60f) | 16.7 | 16.8 | 16.8 | 16.8 | 16.67 | 57/60 (95%) | 62 | 62 | 116.38 | 3.53 |
| Live editor drag (60 ticks) | 16.7 | 16.7 | 16.8 | 16.8 | 16.67 | 46/59 (78%) | 60 | 107 | 157.77 | 3.82 |

- **Live editor drag side-effects**: `localStorage.setItem` during drag = `0` (after commit: `1`), `POST /api/appearance` during drag = `0` (after commit: `1`).

---

## Run: `bg-tiered-blur` (2026-11-24T00:28:39.834Z, Headless Chromium 1440x900, 2560x1440 JPEG)

- **GET / (br)**: `25001 B` (HTTP 200)
- **DOM Audit**: `chat.backdropFilter=none`, `header.backdropFilter=none`, `bgLayer.filter=none`, `bgLayer.contain=strict`, `bgCanvas=360x225`

| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Mean (ms) | Dropped >20ms | Severe >33.3ms | Layout Δ | RecalcStyle Δ | Task (ms) | Heap (MB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Chat scroll (60 msgs, 90f) | 16.7 | 16.7 | 16.8 | 16.8 | 16.67 | 0/90 (0%) | 0/90 (0%) | 0 | 0 | 75.33 | 3.51 |
| Streaming turn (60f) | 16.7 | 16.8 | 33.3 | 33.3 | 16.94 | 1/60 (1.7%) | 1/60 (1.7%) | 62 | 62 | 117.28 | 3.53 |
| Live editor drag (60 ticks) | 16.7 | 16.8 | 16.8 | 16.8 | 16.66 | 0/59 (0%) | 0/59 (0%) | 60 | 107 | 175.41 | 3.82 |

- **Live editor drag side-effects**: `localStorage.setItem` during drag = `0` (after commit: `1`), `POST /api/appearance` during drag = `0` (after commit: `1`).

---
## Run: `optchat-cache-hardening` (2026-11-24T00:50:52.508Z, Node v22.23.5)

### 1. End-to-End HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.74 | 1.18 | 1.48 | 67 | 25001 |
| GET / (304 ETag) | 304 | identity | 0.61 | 0.71 | 0.78 | 102 | 0 |
| GET /api/state (br) | 200 | br | 0.72 | 1.02 | 1.43 | 76 | 647 |
| GET /api/state (304 ETag) | 304 | identity | 0.68 | 0.79 | 0.94 | 111 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.66 | 1.15 | 2.91 | 92 | 137 |
| GET /api/layers | 200 | br | 5.05 | 7.64 | 16.44 | 77 | 808 |
| POST /api/input (/status) | 200 | identity | 1.23 | 1.85 | 3.25 | 147 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.08 / 0.1 / 0.18 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.03 / 0.36 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 2.11 | 37.11 | 37.11 | 4.54 | 284 rows (s0=37.11ms) |
| Cold 60-entry frame post-JIT (w=100) | 1.28 | 2.6 | 5.42 | 1.61 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.06 | 0.1 | 0.23 | 0.07 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.04 | 0.06 | 0.13 | 0.05 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.07 | 0.21 | 2.19 | 0.15 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 1.23 | 3.3 | 7.88 | 1.64 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.13 | 1.09 | 4.77 | 0.33 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.02 | 0.02 | 0.04 | 0.04 |
| `LayerStore.status()` (80-file project) | 1.34 | 1.66 | 1.66 | 1.66 |
| Event-loop lag (mixed burst) | 1 | 1.76 | 1.97 | 1.97 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 48.62 | 48.62 | 48.64 | +0.02 |
| Process `rss` | 222.43 | 223.09 | 223.09 | +0.66 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.67%** (169,663 hits / 4,041 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | WeakMap (GC-bounded) | weak | WeakMap | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 255 | 219 | 386 | 132 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 255 | 0 | 220 | 6 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 511 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6045 | 75 | 0 | 98.77% |
| `layers.treeMemo` | LRU | 64 | 12 | 89 | 12 | 0 | 88.12% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 32 | 12 | 0 | 72.73% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 220 | 220 | 0 | 50% |

---

## Run: `hillclimb-before` (2026-11-26T10:47:53.838Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.75 | 0.99 | 4.31 | 293 | 27501 |
| GET / (304 ETag) | 304 | identity | 0.43 | 0.65 | 0.72 | 331 | 0 |
| GET /api/state | 200 | br | 0.54 | 0.71 | 0.78 | 308 | 3123 |
| GET /api/state (304 ETag) | 304 | identity | 0.45 | 0.6 | 0.64 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.52 | 0.66 | 0.97 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.41 | 0.53 | 0.74 | 362 | 0 |
| GET /api/layers | 200 | br | 7.83 | 16.72 | 20.37 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 7.65 | 9.93 | 10.96 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.53 | 0.79 | 0.93 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.14 / 0.32 / 0.56 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.04 / 0.36 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 1.4 | 36.6 | 36.6 | 3.77 | 284 rows (s0=36.6ms) |
| Cold 60-entry frame post-JIT (w=100) | 1.08 | 1.84 | 4.04 | 1.24 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.06 | 0.11 | 0.29 | 0.07 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.08 | 0.14 | 0.15 | 0.09 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.05 | 0.17 | 1.61 | 0.11 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.94 | 1.32 | 5.91 | 1.08 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 1 | 2.98 | 6.63 | 1.32 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.13 | 0.2 | 0.42 | 0.42 |
| `LayerStore.status()` (80-file project) | 5.56 | 5.92 | 6.04 | 6.04 |
| `LayerStore.diff()` (80-file project) | 7.57 | 9.6 | 9.6 | 9.6 |
| `LayerStore.checkpoint()` (80-file project) | 8.86 | 9.54 | 9.54 | 9.54 |
| Event-loop lag (mixed burst) | 0.92 | 1.57 | 2.21 | 2.21 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 42.97 | 42.88 | 42.89 | -0.08 |
| Process `rss` | 208.77 | 208.58 | 208.39 | -0.38 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.66%** (169,658 hits / 4,070 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6260 | 100 | 0 | 98.43% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 163.34 ms |
| Cold `startWeb()` | 442.26 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.59 / 0.74 / 0.74 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 1.18 / 1.45 / 1.45 ms |
| Live SSE `/api/events` 20-turn stream (identity) | 11276 B |
| Live SSE event delivery (p50 / p95 / p99) | 2.13 / 4.89 / 7.08 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.35 / 0.7 / 0.7 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.02 / 0.04 / 0.04 ms |
| `AkashicStore` 50 inserts | 50.42 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.4 / 0.68 / 0.8 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.23 / 0.38 / 0.49 ms |

## Run: `hillclimb-after` (2026-11-26T11:16:47.601Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.7 | 0.98 | 5.17 | 293 | 27538 |
| GET / (304 ETag) | 304 | identity | 0.48 | 0.69 | 0.74 | 331 | 0 |
| GET /api/state | 200 | br | 0.58 | 0.95 | 1.16 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.46 | 0.77 | 1.03 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.47 | 0.63 | 0.72 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.46 | 0.56 | 0.58 | 362 | 0 |
| GET /api/layers | 200 | br | 11.39 | 18.7 | 19.89 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 11.97 | 18.73 | 18.79 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 1.22 | 1.57 | 1.61 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.12 / 0.17 / 0.41 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.04 / 0.38 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 1.28 | 35.37 | 35.37 | 3.56 | 284 rows (s0=35.37ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.99 | 1.18 | 3.82 | 1.12 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.05 | 0.13 | 0.31 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.08 | 0.12 | 0.13 | 0.09 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.05 | 0.09 | 1.37 | 0.1 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.86 | 1.17 | 6.28 | 0.98 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.52 | 0.88 | 2.08 | 0.62 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.14 | 0.25 | 0.37 | 0.37 |
| `LayerStore.status()` (80-file project) | 4.97 | 5.92 | 6.29 | 6.29 |
| `LayerStore.diff()` (80-file project) | 7.45 | 15.85 | 15.85 | 15.85 |
| `LayerStore.checkpoint()` (80-file project) | 8.79 | 10.16 | 10.16 | 10.16 |
| Event-loop lag (mixed burst) | 0.92 | 1.54 | 2.17 | 2.17 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 42.34 | 42.26 | 42.3 | -0.04 |
| Process `rss` | 203.7 | 202.86 | 203.89 | +0.19 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.66%** (169,661 hits / 4,067 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6263 | 97 | 0 | 98.47% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 197.33 ms |
| Cold `startWeb()` | 494.78 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.65 / 1.39 / 1.39 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.97 / 1.08 / 1.08 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1283 B |
| Live SSE event delivery (p50 / p95 / p99) | 2.31 / 4.01 / 8.84 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.71 / 0.95 / 0.95 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.03 / 0.05 / 0.05 ms |
| `AkashicStore` 50 inserts | 69.82 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.38 / 0.94 / 1.17 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.21 / 0.45 / 0.54 ms |

---

## Run: `hillclimb-after` (2026-11-26T14:28:58.925Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.72 | 0.81 | 0.95 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.43 | 0.61 | 3.5 | 331 | 0 |
| GET /api/state | 200 | br | 0.48 | 0.65 | 0.75 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.43 | 0.6 | 0.63 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.43 | 0.62 | 0.67 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.42 | 0.58 | 0.65 | 362 | 0 |
| GET /api/layers | 200 | br | 9.39 | 19.89 | 20.46 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 7.4 | 10.32 | 11.22 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.66 | 0.79 | 0.79 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.12 / 0.2 / 0.4 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.05 / 0.36 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 1.18 | 34.87 | 34.87 | 3.45 | 284 rows (s0=34.87ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.93 | 1.33 | 3.45 | 1.09 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.05 | 0.09 | 0.3 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.09 | 0.12 | 0.12 | 0.09 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.05 | 0.07 | 1.39 | 0.09 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.86 | 1.18 | 6.29 | 0.97 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.52 | 1.18 | 2.03 | 0.64 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.13 | 0.18 | 0.31 | 0.31 |
| `LayerStore.status()` (80-file project) | 4.8 | 5.1 | 5.15 | 5.15 |
| `LayerStore.diff()` (80-file project) | 7.5 | 8.74 | 8.74 | 8.74 |
| `LayerStore.checkpoint()` (80-file project) | 8.51 | 9.29 | 9.29 | 9.29 |
| Event-loop lag (mixed burst) | 0.79 | 1.52 | 2.95 | 2.95 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 42.33 | 42.26 | 42.29 | -0.04 |
| Process `rss` | 203.7 | 203.76 | 204.83 | +1.13 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.65%** (169,649 hits / 4,079 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6251 | 109 | 0 | 98.29% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 151.07 ms |
| Cold `startWeb()` | 356.87 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.52 / 0.64 / 0.64 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.78 / 0.94 / 0.94 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1282 B |
| Live SSE event delivery (p50 / p95 / p99) | 2.22 / 4.31 / 5.14 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.34 / 0.7 / 0.7 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.02 / 0.02 / 0.03 ms |
| `AkashicStore` 50 inserts | 51.67 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.35 / 0.5 / 0.54 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.2 / 0.25 / 0.29 ms |

---

## Run: `hillclimb-v2` (2026-11-26T15:07:41.400Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.72 | 0.9 | 4.01 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.48 | 0.62 | 0.75 | 331 | 0 |
| GET /api/state | 200 | br | 0.51 | 0.59 | 0.7 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.36 | 0.53 | 0.55 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.35 | 0.56 | 0.58 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.25 | 0.5 | 0.65 | 362 | 0 |
| GET /api/layers | 200 | br | 6.89 | 8.9 | 12.04 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 13.26 | 18.07 | 18.32 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.62 | 0.82 | 0.87 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.11 / 0.17 / 0.4 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.04 / 0.35 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 1.17 | 34.57 | 34.57 | 3.42 | 284 rows (s0=34.57ms) |
| Cold 60-entry frame post-JIT (w=100) | 1.05 | 1.31 | 4.13 | 1.18 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.05 | 0.08 | 0.29 | 0.05 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.08 | 0.14 | 0.16 | 0.09 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.05 | 0.15 | 1.32 | 0.1 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.79 | 1.07 | 6.44 | 0.9 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.52 | 0.84 | 2.07 | 0.61 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.12 | 0.16 | 0.23 | 0.23 |
| `LayerStore.status()` (80-file project) | 4.33 | 5.55 | 6.87 | 6.87 |
| `LayerStore.diff()` (80-file project) | 6.57 | 7.26 | 7.26 | 7.26 |
| `LayerStore.checkpoint()` (80-file project) | 7.51 | 8.11 | 8.11 | 8.11 |
| Event-loop lag (mixed burst) | 1.25 | 1.48 | 3.59 | 3.59 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 42.35 | 42.24 | 42.27 | -0.08 |
| Process `rss` | 201.38 | 203.4 | 203.79 | +2.41 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.65%** (169,651 hits / 4,077 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6253 | 107 | 0 | 98.32% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 149.49 ms |
| Cold `startWeb()` | 377.48 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.96 / 1.19 / 1.19 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.74 / 0.88 / 0.88 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1284 B |
| Live SSE event delivery (p50 / p95 / p99) | 2.29 / 4.38 / 6.44 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.36 / 0.77 / 0.77 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.02 / 0.03 / 0.04 ms |
| `AkashicStore` 50 inserts | 55.22 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.37 / 0.44 / 0.67 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.21 / 0.27 / 0.28 ms |

---

## Run: `hillclimb-v2` (2026-11-26T15:21:21.398Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.64 | 0.88 | 3.98 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.44 | 0.55 | 0.73 | 331 | 0 |
| GET /api/state | 200 | br | 0.4 | 0.5 | 0.56 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.34 | 0.55 | 0.64 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.23 | 0.46 | 0.56 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.42 | 0.61 | 0.72 | 362 | 0 |
| GET /api/layers | 200 | br | 7.12 | 13.2 | 17 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 7.98 | 17.39 | 19.07 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 1.19 | 1.39 | 1.43 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.11 / 0.17 / 0.41 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.03 / 0.32 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 1.17 | 34.37 | 34.37 | 3.34 | 284 rows (s0=34.37ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.92 | 1.27 | 3.62 | 1.07 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.05 | 0.08 | 0.3 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.09 | 0.12 | 0.13 | 0.09 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.05 | 0.08 | 1.51 | 0.1 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.8 | 1.08 | 6.73 | 0.92 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.5 | 0.92 | 2.04 | 0.62 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.12 | 0.16 | 0.19 | 0.19 |
| `LayerStore.status()` (80-file project) | 4.3 | 6.6 | 6.72 | 6.72 |
| `LayerStore.diff()` (80-file project) | 6.97 | 7.89 | 7.89 | 7.89 |
| `LayerStore.checkpoint()` (80-file project) | 7.58 | 8.06 | 8.06 | 8.06 |
| Event-loop lag (mixed burst) | 0.82 | 1.85 | 3.22 | 3.22 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 42.32 | 42.22 | 42.26 | -0.06 |
| Process `rss` | 201.93 | 204.13 | 204.34 | +2.41 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.65%** (169,653 hits / 4,075 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6255 | 105 | 0 | 98.35% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 153.22 ms |
| Cold `startWeb()` | 390.28 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.52 / 0.72 / 0.72 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.77 / 0.86 / 0.86 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1280 B |
| Live SSE event delivery (p50 / p95 / p99) | 2.22 / 3.37 / 5.84 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.34 / 0.7 / 0.7 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.02 / 0.04 / 0.04 ms |
| `AkashicStore` 50 inserts | 44.38 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.79 / 0.9 / 0.94 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.41 / 0.55 / 0.55 ms |

---

## Run: `hillclimb-v2` (2026-11-26T15:22:54.970Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.77 | 0.95 | 5.01 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.41 | 0.57 | 0.69 | 331 | 0 |
| GET /api/state | 200 | br | 0.47 | 0.63 | 0.66 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.39 | 0.54 | 0.55 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.46 | 0.61 | 0.73 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.4 | 0.63 | 0.75 | 362 | 0 |
| GET /api/layers | 200 | br | 17.54 | 20.09 | 23.98 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 12.06 | 19.13 | 21.22 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 1.11 | 1.57 | 1.59 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.11 / 0.16 / 0.37 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.04 / 0.34 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 1.15 | 35.32 | 35.32 | 3.44 | 284 rows (s0=35.32ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.91 | 1.33 | 4.04 | 1.1 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.05 | 0.08 | 0.31 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.08 | 0.13 | 0.22 | 0.09 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.05 | 0.08 | 1.43 | 0.1 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.82 | 1.05 | 6.58 | 0.91 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.55 | 0.97 | 2.02 | 0.66 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.12 | 0.16 | 0.19 | 0.19 |
| `LayerStore.status()` (80-file project) | 4.28 | 5.45 | 6.66 | 6.66 |
| `LayerStore.diff()` (80-file project) | 6.4 | 7.65 | 7.65 | 7.65 |
| `LayerStore.checkpoint()` (80-file project) | 7.57 | 8.44 | 8.44 | 8.44 |
| Event-loop lag (mixed burst) | 1.2 | 1.41 | 5.25 | 5.25 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 42.32 | 42.22 | 42.26 | -0.06 |
| Process `rss` | 202.52 | 202.68 | 203.16 | +0.64 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.66%** (169,661 hits / 4,067 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6263 | 97 | 0 | 98.47% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 222.3 ms |
| Cold `startWeb()` | 462.45 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 1.19 / 1.51 / 1.51 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.79 / 1.8 / 1.8 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1283 B |
| Live SSE event delivery (p50 / p95 / p99) | 2.31 / 3.59 / 7.07 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.34 / 0.71 / 0.71 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.02 / 0.03 / 0.04 ms |
| `AkashicStore` 50 inserts | 51.35 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.86 / 1.01 / 1.11 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.46 / 0.64 / 0.69 ms |

---

## Run: `hillclimb-v2` (2026-11-26T15:24:08.073Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.69 | 0.91 | 5.53 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.47 | 0.59 | 0.79 | 331 | 0 |
| GET /api/state | 200 | br | 0.44 | 0.63 | 0.72 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.38 | 0.55 | 0.69 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.41 | 0.53 | 0.56 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.33 | 0.47 | 0.66 | 362 | 0 |
| GET /api/layers | 200 | br | 7.02 | 8.2 | 15.91 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 7.66 | 17.69 | 18.74 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.58 | 0.68 | 0.7 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.12 / 0.21 / 0.39 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.03 / 0.35 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 1.2 | 35.06 | 35.06 | 3.43 | 284 rows (s0=35.06ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.94 | 1.75 | 3.53 | 1.08 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.05 | 0.1 | 0.28 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.08 | 0.11 | 0.13 | 0.08 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.05 | 0.08 | 1.45 | 0.1 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.81 | 1.02 | 6.66 | 0.92 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.52 | 0.87 | 2.16 | 0.63 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.12 | 0.16 | 0.23 | 0.23 |
| `LayerStore.status()` (80-file project) | 4.24 | 4.55 | 6.54 | 6.54 |
| `LayerStore.diff()` (80-file project) | 6.29 | 7.64 | 7.64 | 7.64 |
| `LayerStore.checkpoint()` (80-file project) | 7.45 | 8.2 | 8.2 | 8.2 |
| Event-loop lag (mixed burst) | 0.81 | 1.78 | 2.72 | 2.72 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 42.32 | 42.22 | 42.26 | -0.06 |
| Process `rss` | 203.24 | 204.25 | 205.05 | +1.81 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.65%** (169,651 hits / 4,077 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6253 | 107 | 0 | 98.32% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 178.45 ms |
| Cold `startWeb()` | 402.56 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.51 / 1.96 / 1.96 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.73 / 0.9 / 0.9 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1284 B |
| Live SSE event delivery (p50 / p95 / p99) | 2.36 / 3.89 / 4.78 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.35 / 0.73 / 0.73 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.02 / 0.03 / 0.04 ms |
| `AkashicStore` 50 inserts | 43.27 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.34 / 0.49 / 0.57 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.21 / 0.24 / 0.27 ms |

---

## Run: `hillclimb-v3` (2026-11-26T16:41:04.149Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.63 | 0.83 | 0.88 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.46 | 0.72 | 3.65 | 331 | 0 |
| GET /api/state | 200 | br | 0.46 | 0.58 | 0.64 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.22 | 0.46 | 0.65 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.37 | 0.54 | 0.55 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.37 | 0.51 | 0.52 | 362 | 0 |
| GET /api/layers | 200 | br | 7.6 | 11.37 | 11.58 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 6.04 | 9.86 | 10.37 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.61 | 1 | 1.25 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.12 / 0.18 / 0.4 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.03 / 0.35 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 0.57 | 3.84 | 3.84 | 0.79 | 284 rows (s0=3.84ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.4 | 0.49 | 0.49 | 0.42 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.06 | 0.1 | 0.3 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.08 | 0.12 | 0.12 | 0.09 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.05 | 0.07 | 0.84 | 0.08 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.34 | 0.52 | 2.98 | 0.41 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.66 | 1.15 | 3.1 | 0.8 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.13 | 0.16 | 0.25 | 0.25 |
| `LayerStore.status()` (80-file project) | 2.77 | 3.21 | 3.21 | 3.21 |
| `LayerStore.diff()` (80-file project) | 4.85 | 6.56 | 6.56 | 6.56 |
| `LayerStore.checkpoint()` (80-file project) | 5.96 | 7.14 | 7.14 | 7.14 |
| Event-loop lag (mixed burst) | 1.27 | 1.6 | 3.73 | 3.73 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 41.74 | 41.65 | 41.67 | -0.07 |
| Process `rss` | 187.44 | 189.87 | 188.2 | +0.76 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.64%** (169,627 hits / 4,101 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6229 | 131 | 0 | 97.94% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 141.68 ms |
| Cold `startWeb()` | 383.1 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.17 / 0.27 / 0.27 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.82 / 1 / 1 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1282 B |
| Live SSE event delivery (p50 / p95 / p99) | 1.77 / 2.72 / 4.86 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.35 / 0.69 / 0.69 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.03 / 0.04 / 0.06 ms |
| `AkashicStore` 50 inserts | 45.1 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.35 / 0.47 / 0.57 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.21 / 0.31 / 0.45 ms |

---

## Run: `hillclimb-v3` (2026-11-26T16:49:58.453Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.63 | 0.89 | 4.16 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.4 | 0.57 | 0.62 | 331 | 0 |
| GET /api/state | 200 | br | 0.44 | 0.52 | 0.6 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.37 | 0.48 | 0.51 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.43 | 0.59 | 0.73 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.39 | 0.47 | 0.59 | 362 | 0 |
| GET /api/layers | 200 | br | 6.65 | 7.92 | 13.06 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 9.03 | 11.96 | 12.89 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.63 | 1.05 | 1.14 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.11 / 0.17 / 0.53 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.04 / 0.37 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 0.62 | 3.68 | 3.68 | 0.82 | 284 rows (s0=3.68ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.43 | 0.49 | 0.54 | 0.43 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.05 | 0.09 | 0.29 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.08 | 0.13 | 0.14 | 0.09 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.05 | 0.1 | 0.85 | 0.08 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.33 | 0.4 | 3.21 | 0.38 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.18 | 0.24 | 1.34 | 0.23 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.12 | 0.16 | 0.22 | 0.22 |
| `LayerStore.status()` (80-file project) | 3.14 | 5.34 | 6.35 | 6.35 |
| `LayerStore.diff()` (80-file project) | 4.97 | 6.34 | 6.34 | 6.34 |
| `LayerStore.checkpoint()` (80-file project) | 5.88 | 6.48 | 6.48 | 6.48 |
| Event-loop lag (mixed burst) | 0.82 | 1.49 | 3.88 | 3.88 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 41.73 | 41.64 | 41.66 | -0.07 |
| Process `rss` | 188.45 | 187.85 | 188.25 | -0.2 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.64%** (169,631 hits / 4,097 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6233 | 127 | 0 | 98% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 156.08 ms |
| Cold `startWeb()` | 356.97 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.37 / 0.82 / 0.82 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.77 / 1.03 / 1.03 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1282 B |
| Live SSE event delivery (p50 / p95 / p99) | 1.59 / 2.5 / 4.5 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.34 / 0.7 / 0.7 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.02 / 0.03 / 0.04 ms |
| `AkashicStore` 50 inserts | 44.26 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.35 / 0.88 / 1.06 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.21 / 0.34 / 0.47 ms |

---

## Run: `hillclimb-v3` (2026-11-26T17:06:07.769Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.54 | 0.83 | 5.07 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.36 | 0.5 | 0.65 | 331 | 0 |
| GET /api/state | 200 | br | 0.4 | 0.49 | 0.54 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.24 | 0.55 | 0.56 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.29 | 0.44 | 0.56 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.23 | 0.44 | 0.47 | 362 | 0 |
| GET /api/layers | 200 | br | 9.8 | 12.77 | 12.85 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 7.86 | 14.09 | 15.31 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.8 | 0.91 | 0.99 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.09 / 0.19 / 0.43 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.03 / 0.34 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 0.57 | 3.77 | 3.77 | 0.81 | 284 rows (s0=3.77ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.42 | 0.47 | 0.49 | 0.42 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.05 | 0.1 | 0.31 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.08 | 0.12 | 0.12 | 0.09 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.05 | 0.12 | 0.87 | 0.08 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.33 | 0.44 | 2.74 | 0.38 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.2 | 0.28 | 1.36 | 0.24 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.13 | 0.19 | 0.28 | 0.28 |
| `LayerStore.status()` (80-file project) | 2.74 | 2.94 | 5.65 | 5.65 |
| `LayerStore.diff()` (80-file project) | 4.78 | 6.11 | 6.11 | 6.11 |
| `LayerStore.checkpoint()` (80-file project) | 5.74 | 6.95 | 6.95 | 6.95 |
| Event-loop lag (mixed burst) | 0.86 | 1.69 | 3.23 | 3.23 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 41.79 | 41.71 | 41.71 | -0.08 |
| Process `rss` | 190.05 | 187.77 | 187.73 | -2.32 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.64%** (169,629 hits / 4,099 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6231 | 129 | 0 | 97.97% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 149.86 ms |
| Cold `startWeb()` | 358.84 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.13 / 0.25 / 0.25 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.31 / 0.43 / 0.43 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1284 B |
| Live SSE event delivery (p50 / p95 / p99) | 1.82 / 2.97 / 5.57 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.34 / 0.72 / 0.72 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.02 / 0.03 / 0.04 ms |
| `AkashicStore` 50 inserts | 46.34 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.39 / 0.55 / 0.57 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.22 / 0.38 / 0.43 ms |

---

## Run: `hillclimb-v3` (2026-11-26T17:14:04.335Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.7 | 0.99 | 5.84 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.44 | 0.6 | 0.71 | 331 | 0 |
| GET /api/state | 200 | br | 0.47 | 0.64 | 0.68 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.36 | 0.47 | 0.48 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.4 | 0.52 | 0.57 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.4 | 0.56 | 0.63 | 362 | 0 |
| GET /api/layers | 200 | br | 6.59 | 12.73 | 13.3 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 7.19 | 11.63 | 13.26 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.6 | 0.78 | 0.8 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.1 / 0.16 / 0.39 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.04 / 0.31 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 0.61 | 3.65 | 3.65 | 0.81 | 284 rows (s0=3.65ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.41 | 0.51 | 0.53 | 0.43 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.05 | 0.09 | 0.3 | 0.06 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.09 | 0.13 | 0.17 | 0.09 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.05 | 0.17 | 0.87 | 0.09 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.33 | 0.43 | 2.93 | 0.38 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.19 | 0.25 | 1.34 | 0.23 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0.13 | 0.21 | 0.25 | 0.25 |
| `LayerStore.status()` (80-file project) | 2.52 | 3.09 | 5.57 | 5.57 |
| `LayerStore.diff()` (80-file project) | 4.38 | 5.32 | 5.32 | 5.32 |
| `LayerStore.checkpoint()` (80-file project) | 5.39 | 5.65 | 5.65 | 5.65 |
| Event-loop lag (mixed burst) | 0.99 | 1.61 | 1.93 | 1.93 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 41.79 | 41.7 | 41.71 | -0.08 |
| Process `rss` | 189.7 | 187.84 | 187.8 | -1.9 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.64%** (169,620 hits / 4,108 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6222 | 138 | 0 | 97.83% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 163.99 ms |
| Cold `startWeb()` | 362.87 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.14 / 0.26 / 0.26 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.32 / 0.48 / 0.48 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1284 B |
| Live SSE event delivery (p50 / p95 / p99) | 1.67 / 2.02 / 4.4 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.33 / 0.73 / 0.73 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.02 / 0.03 / 0.04 ms |
| `AkashicStore` 50 inserts | 46.17 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.36 / 1.02 / 1.03 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.21 / 0.6 / 0.66 ms |

---

## Run: `hillclimb-v4` (2026-11-26T23:22:44.618Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.68 | 0.95 | 4.02 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.31 | 0.51 | 0.66 | 331 | 0 |
| GET /api/state | 200 | br | 0.34 | 0.45 | 0.48 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.2 | 0.44 | 0.5 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.28 | 0.49 | 0.53 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.2 | 0.41 | 0.5 | 362 | 0 |
| GET /api/layers | 200 | br | 8.42 | 12.61 | 12.83 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 8.88 | 13.87 | 15.29 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.52 | 0.69 | 0.81 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.1 / 0.19 / 0.39 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.03 / 0.36 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 0.62 | 3.81 | 3.81 | 0.82 | 284 rows (s0=3.81ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.42 | 0.48 | 0.49 | 0.43 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.02 | 0.05 | 0.24 | 0.03 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.02 | 0.05 | 0.06 | 0.03 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.06 | 0.1 | 0.85 | 0.09 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.34 | 0.5 | 3.72 | 0.41 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.13 | 0.22 | 1.28 | 0.18 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0 | 0.01 | 0.02 | 0.02 |
| `LayerStore.status()` (80-file project) | 2.39 | 2.65 | 5.24 | 5.24 |
| `LayerStore.diff()` (80-file project) | 4.69 | 5.9 | 5.9 | 5.9 |
| `LayerStore.checkpoint()` (80-file project) | 5.93 | 6.21 | 6.21 | 6.21 |
| Event-loop lag (mixed burst) | 0.77 | 1.45 | 2.72 | 2.72 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 41.83 | 41.74 | 41.75 | -0.08 |
| Process `rss` | 190.65 | 187.65 | 187.57 | -3.08 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.63%** (169,616 hits / 4,112 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6218 | 142 | 0 | 97.77% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 168.2 ms |
| Cold `startWeb()` | 369.2 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.14 / 0.28 / 0.28 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.4 / 0.7 / 0.7 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1280 B |
| Live SSE event delivery (p50 / p95 / p99) | 1.75 / 2.86 / 7.53 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.34 / 0.71 / 0.71 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.02 / 0.03 / 0.04 ms |
| `AkashicStore` 50 inserts | 45.65 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.33 / 0.7 / 0.77 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.16 / 0.34 / 0.36 ms |

---

## Run: `hillclimb-v4` (2026-11-26T23:23:57.177Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.66 | 0.92 | 5.19 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.41 | 0.54 | 0.6 | 331 | 0 |
| GET /api/state | 200 | br | 0.43 | 0.64 | 0.78 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.35 | 0.48 | 0.58 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.37 | 0.52 | 0.56 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.27 | 0.39 | 0.52 | 362 | 0 |
| GET /api/layers | 200 | br | 7.79 | 9.97 | 10.11 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 6.48 | 12.11 | 14.34 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.63 | 0.87 | 0.92 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.1 / 0.18 / 0.4 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.03 / 0.35 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 0.63 | 3.72 | 3.72 | 0.82 | 284 rows (s0=3.72ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.42 | 0.49 | 0.51 | 0.43 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.02 | 0.05 | 0.29 | 0.03 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.02 | 0.07 | 0.11 | 0.03 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.06 | 0.08 | 0.87 | 0.09 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.33 | 0.48 | 2.8 | 0.39 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.14 | 0.22 | 1.37 | 0.18 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0 | 0.01 | 0.01 | 0.01 |
| `LayerStore.status()` (80-file project) | 2.3 | 2.45 | 5.03 | 5.03 |
| `LayerStore.diff()` (80-file project) | 4.43 | 6.13 | 6.13 | 6.13 |
| `LayerStore.checkpoint()` (80-file project) | 5.87 | 6.64 | 6.64 | 6.64 |
| Event-loop lag (mixed burst) | 0.84 | 1.59 | 2.98 | 2.98 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 41.82 | 41.73 | 41.74 | -0.08 |
| Process `rss` | 188.77 | 187.26 | 187.1 | -1.67 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.63%** (169,617 hits / 4,111 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6219 | 141 | 0 | 97.78% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 145.32 ms |
| Cold `startWeb()` | 393.93 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.21 / 0.6 / 0.6 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.38 / 0.81 / 0.81 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1281 B |
| Live SSE event delivery (p50 / p95 / p99) | 1.64 / 2.75 / 4.57 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.34 / 0.71 / 0.71 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.02 / 0.03 / 0.04 ms |
| `AkashicStore` 50 inserts | 43.91 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.32 / 0.5 / 0.62 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.15 / 0.38 / 0.39 ms |

---

## Run: `hillclimb-v4` (2026-11-26T23:29:50.147Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.75 | 1.01 | 3.87 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.42 | 0.55 | 0.61 | 331 | 0 |
| GET /api/state | 200 | br | 0.39 | 0.57 | 0.64 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.23 | 0.41 | 0.44 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.37 | 0.52 | 0.6 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.34 | 0.47 | 0.48 | 362 | 0 |
| GET /api/layers | 200 | br | 6.75 | 11.62 | 12.06 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 9.59 | 13.81 | 14.02 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.63 | 0.85 | 0.9 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.1 / 0.15 / 0.39 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.04 / 0.35 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 0.59 | 3.77 | 3.77 | 0.8 | 284 rows (s0=3.77ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.41 | 0.47 | 0.47 | 0.42 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.02 | 0.04 | 0.23 | 0.03 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.04 | 0.05 | 0.05 | 0.03 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.06 | 0.09 | 0.83 | 0.08 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.34 | 0.48 | 3.15 | 0.4 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.14 | 0.18 | 1.29 | 0.18 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0 | 0.01 | 0.02 | 0.02 |
| `LayerStore.status()` (80-file project) | 2.41 | 3.34 | 5.45 | 5.45 |
| `LayerStore.diff()` (80-file project) | 4.54 | 5.52 | 5.52 | 5.52 |
| `LayerStore.checkpoint()` (80-file project) | 5.74 | 6.32 | 6.32 | 6.32 |
| Event-loop lag (mixed burst) | 0.97 | 1.44 | 3.14 | 3.14 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 41.82 | 41.73 | 41.74 | -0.08 |
| Process `rss` | 187.37 | 188.08 | 187.83 | +0.46 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.64%** (169,621 hits / 4,107 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6223 | 137 | 0 | 97.85% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 156.9 ms |
| Cold `startWeb()` | 412.56 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.43 / 0.59 / 0.59 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.31 / 1.06 / 1.06 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1281 B |
| Live SSE event delivery (p50 / p95 / p99) | 1.83 / 3.3 / 4.31 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.7 / 1.15 / 1.15 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.02 / 0.03 / 0.04 ms |
| `AkashicStore` 50 inserts | 66.79 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.32 / 0.86 / 0.92 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.15 / 0.37 / 0.39 ms |

---

## Run: `hillclimb-v4` (2026-11-26T23:38:47.327Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.63 | 0.92 | 5.8 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.4 | 0.59 | 0.72 | 331 | 0 |
| GET /api/state | 200 | br | 0.39 | 0.53 | 0.69 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.2 | 0.38 | 0.43 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.21 | 0.44 | 0.49 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.21 | 0.43 | 0.44 | 362 | 0 |
| GET /api/layers | 200 | br | 4.22 | 6.64 | 6.9 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 4.69 | 7.81 | 9.12 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.52 | 0.64 | 0.65 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.1 / 0.15 / 0.38 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.03 / 0.34 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 0.6 | 3.65 | 3.65 | 0.8 | 284 rows (s0=3.65ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.42 | 0.53 | 0.53 | 0.44 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.02 | 0.05 | 0.22 | 0.03 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.04 | 0.05 | 0.05 | 0.03 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.06 | 0.12 | 0.83 | 0.08 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.34 | 0.45 | 2.95 | 0.39 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.13 | 0.18 | 1.24 | 0.18 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0 | 0.01 | 0.02 | 0.02 |
| `LayerStore.status()` (80-file project) | 2.25 | 2.55 | 2.57 | 2.57 |
| `LayerStore.diff()` (80-file project) | 4.52 | 5.37 | 5.37 | 5.37 |
| `LayerStore.checkpoint()` (80-file project) | 5.64 | 8.96 | 8.96 | 8.96 |
| Event-loop lag (mixed burst) | 0.85 | 1.62 | 3.73 | 3.73 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 41.82 | 41.73 | 41.73 | -0.09 |
| Process `rss` | 185.14 | 185.59 | 186.1 | +0.96 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.63%** (169,614 hits / 4,114 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6216 | 144 | 0 | 97.74% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 149.21 ms |
| Cold `startWeb()` | 366.16 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.15 / 0.22 / 0.22 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.29 / 0.42 / 0.42 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1283 B |
| Live SSE event delivery (p50 / p95 / p99) | 1.64 / 2.59 / 7.93 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.36 / 0.74 / 0.74 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.03 / 0.05 / 0.12 ms |
| `AkashicStore` 50 inserts | 45.17 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.31 / 0.37 / 0.45 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.15 / 0.18 / 0.18 ms |

---

## Run: `hillclimb-v5` (2026-11-27T00:49:01.141Z, Node v26.12.1)

### 1. End-to-End Authenticated HTTP Latency & Wire Bytes
| Endpoint | Status | Enc | p50 (ms) | p95 (ms) | p99 (ms) | Req (B) | Res Wire (B) |
|---|---:|---|---:|---:|---:|---:|---:|
| GET / (br) | 200 | br | 0.72 | 1.06 | 5.13 | 293 | 27448 |
| GET / (304 ETag) | 304 | identity | 0.46 | 0.54 | 0.72 | 331 | 0 |
| GET /api/state | 200 | br | 0.48 | 0.64 | 0.79 | 308 | 618 |
| GET /api/state (304 ETag) | 304 | identity | 0.42 | 0.51 | 0.63 | 346 | 0 |
| GET /api/suggest (/layer ) | 200 | br | 0.43 | 0.59 | 0.62 | 324 | 137 |
| GET /api/suggest (304 ETag) | 304 | identity | 0.4 | 0.52 | 0.56 | 362 | 0 |
| GET /api/layers | 200 | br | 8.92 | 9.62 | 9.87 | 309 | 170 |
| GET /api/layers (304 ETag) | 304 | identity | 8.37 | 9.74 | 10.82 | 347 | 0 |
| POST /api/input (/status) | 200 | identity | 0.73 | 0.83 | 0.92 | 379 | 11 |

### 2. Session Wire Efficiency & Snapshot Pipeline (20-Turn Simulation on 60-Msg History)
| Metric | Value |
|---|---:|
| Initial full snapshot (raw / br) | 30044 B / 1938 B |
| Avg append-turn SSE patch (raw / br) | 621 B / 314 B |
| Avg meta-tick SSE patch (raw) | 132 B |
| Total 20-turn outbound wire bytes (raw / br) | 45103 B / 10858 B |
| `indexSnapshot` latency (p50 / p95 / p99) | 0.09 / 0.16 / 0.4 ms |
| `computeSnapshotPatch` latency (p50 / p95 / p99) | 0.02 / 0.03 / 0.31 ms |

### 3. TUI Frame Render Time (ms/frame)
| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Output |
|---|---:|---:|---:|---:|---:|
| Cold 60-entry frame incl. JIT first-paint (w=100) | 0.62 | 3.87 | 3.87 | 0.85 | 284 rows (s0=3.87ms) |
| Cold 60-entry frame post-JIT (w=100) | 0.44 | 0.49 | 0.55 | 0.44 | 284 rows |
| Steady-state 60-entry tick (w=100) | 0.02 | 0.07 | 0.25 | 0.03 | 284 rows |
| Steady-state 120-entry tick (w=100) | 0.02 | 0.06 | 0.06 | 0.03 | 569 rows |
| Viewport resize 60-entry cached (w=100↔84) | 0.02 | 0.04 | 0.93 | 0.06 | 299 rows |
| Monotonic resize sweep 60-entry uncached (w=120→60) | 0.35 | 0.77 | 3.37 | 0.45 | 61 widths (269–299 rows) |
| Search-highlighted 60-entry frame | 0.13 | 0.16 | 1.35 | 0.17 | 30 matches |

### 4. LayerStore Scan & Event-Loop Lag
| Metric | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `LayerStore.brief()` (80-file project) | 0 | 0.01 | 0.02 | 0.02 |
| `LayerStore.status()` (80-file project) | 2.51 | 3.68 | 4.02 | 4.02 |
| `LayerStore.diff()` (80-file project) | 5.26 | 8.05 | 8.05 | 8.05 |
| `LayerStore.checkpoint()` (80-file project) | 6.09 | 7.34 | 7.34 | 7.34 |
| Event-loop lag (mixed burst) | 0.89 | 1.85 | 3.42 | 3.42 |

### 5. Memory & Cache Bounds Check
High-cardinality stress (post-GC): warm-to-cap + 2 waves × (3 passes × 61 distinct widths = 183 uncached 60-entry frames + 40-turn snapshot session).
| Metric | Warm-Cap (MB) | Wave 1 (MB) | Wave 2 (MB) | Steady Delta (MB) |
|---|---:|---:|---:|---:|
| V8 `heapUsed` | 41.86 | 41.77 | 41.77 | -0.09 |
| Process `rss` | 187.67 | 185.36 | 185.91 | -1.76 |

### 6. High-Cardinality Working-Set Cache Telemetry (220 Turns × 5 Streaming Ticks)
Overall weighted hit rate across active caches: **97.65%** (169,649 hits / 4,079 misses).
| Cache | Policy | Cap | Size | Hits | Misses | Evictions | Hit Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `web.lineJsonMemo` | LRU (full-field) | 256 | 220 | 14220 | 220 | 0 | 98.48% |
| `chat.scrubMemo` | 2-Gen Map (2x1024) | 2048 | WeakMap | 2946 | 24 | 0 | 99.19% |
| `tui.spanLinesCache` | SLRU (25/75) | 256 | 256 | 219 | 386 | 131 | 36.2% |
| `tui.segmentsCache` | SLRU (25/75) | 256 | 256 | 0 | 220 | 5 | 0% |
| `tui.messageRowsCache` | SLRU (25/75) | 512 | 512 | 0 | 660 | 660 | 0% |
| `tui.linesOfMemo` | WeakMap (GC-bounded) | weak | WeakMap | 0 | 880 | 0 | 0% |
| `tui.entryLinesMemo` | WeakMap (GC-bounded) | weak | WeakMap | 72710 | 660 | 0 | 99.1% |
| `tui.labelPlanMemo` | WeakMap + prefix-reuse | weak | WeakMap | 659 | 1 | 0 | 99.85% |
| `tui.framedRowsMemo` | WeakMap + per-Line LRU(16) | 16 | WeakMap | 72490 | 660 | 0 | 99.1% |
| `layers.statMemo` | Project LRU(16) x FileCap(10k) | 16 | 1 | 6251 | 109 | 0 | 98.29% |
| `layers.treeMemo` | LRU | 64 | 12 | 93 | 12 | 0 | 88.57% |
| `layers.briefCache` | LRU + 3s TTL | 32 | 1 | 28 | 16 | 0 | 63.64% |
| `chat.prefixWarmGate` | Single-Flight LRU + TTL | 128 | 11 | 33 | 11 | 0 | 75% |
| `chat.nodeTextCache` | SLRU (25/75) | 4096 | 220 | 0 | 220 | 0 | 0% |

### 7. Startup, Live SSE Wire, Highlighter, Thinking & AkashicStore
| Subsystem Metric | Value / Latency |
|---|---:|
| Cold `openRuntime()` | 247.89 ms |
| Cold `startWeb()` | 556.8 ms |
| `buildSnapshot` (meta dirty, p50 / p95 / p99) | 0.22 / 0.53 / 0.53 ms |
| `buildSnapshot` (durable dirty, p50 / p95 / p99) | 0.61 / 0.9 / 0.9 ms |
| Live SSE `/api/events` 20-turn stream (zstd) | 1283 B |
| Live SSE event delivery (p50 / p95 / p99) | 2.22 / 4.72 / 6.27 ms |
| Thinking parser 30-para trace (p50 / p95 / p99) | 0.47 / 0.97 / 0.97 ms |
| Cold syntax highlight 4 code blocks (p50 / p95 / p99) | 0.04 / 0.08 / 0.09 ms |
| `AkashicStore` 50 inserts | 74.76 ms |
| `AkashicStore.searchMemories()` (p50 / p95 / p99) | 0.69 / 0.89 / 0.89 ms |
| `AkashicStore.listMemories()` (p50 / p95 / p99) | 0.33 / 0.43 / 0.46 ms |

---

