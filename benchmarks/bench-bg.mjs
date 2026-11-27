#!/usr/bin/env node
/**
 * Reproducible browser-side compositor & frame-timing benchmark for piroboros
 * theme + static background rendering.
 *
 * Drives the pre-installed `playwright-cli` against http://localhost:3000 (1440x900)
 * using a deterministic 2560x1440 JPEG static background and measures rAF frame
 * deltas (p50, p95, p99, max, % > 16.6ms) + CDP Performance metrics across:
 *   1. Chat scroll (60-message history)
 *   2. Streaming turn (rapid DOM token appends)
 *   3. Live editor drag (60-tick blur + opacity slider sweep)
 *
 * Usage:
 *   node benchmarks/bench-bg.mjs [--record <label>] [--url http://localhost:3000]
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { resolve } from "node:path";

const args = process.argv.slice(2);
const recordIdx = args.indexOf("--record");
const recordLabel = recordIdx >= 0 ? args[recordIdx + 1] : null;
const urlIdx = args.indexOf("--url");
const targetUrl = urlIdx >= 0 ? args[urlIdx + 1] : "http://localhost:3000";

function fetchBrotliBytes(urlStr) {
	return new Promise((resolvePromise, reject) => {
		const u = new URL(urlStr);
		const req = http.request(
			{
				hostname: u.hostname,
				port: u.port || 80,
				path: u.pathname + u.search,
				method: "GET",
				headers: { "Accept-Encoding": "br" },
			},
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => {
					const buf = Buffer.concat(chunks);
					resolvePromise({
						status: res.statusCode ?? 0,
						encoding: String(res.headers["content-encoding"] || "identity"),
						wireBytes: buf.length,
					});
				});
			},
		);
		req.on("error", reject);
		req.end();
	});
}

function runPw(pwArgs) {
	return execFileSync("playwright-cli", pwArgs, {
		encoding: "utf8",
		maxBuffer: 16 * 1024 * 1024,
	});
}

function summarizeDeltas(deltas) {
	const sorted = [...deltas].sort((a, b) => a - b);
	const pct = (p) => {
		if (sorted.length === 0) return 0;
		const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
		return sorted[idx];
	};
	const sum = sorted.reduce((acc, v) => acc + v, 0);
	const dropped20 = sorted.filter((v) => v > 20.0).length;
	const severe33 = sorted.filter((v) => v > 33.3).length;
	return {
		frames: sorted.length,
		p50: Number(pct(50).toFixed(2)),
		p95: Number(pct(95).toFixed(2)),
		p99: Number(pct(99).toFixed(2)),
		max: Number((sorted.at(-1) ?? 0).toFixed(2)),
		mean: Number((sorted.length ? sum / sorted.length : 0).toFixed(2)),
		dropped20Count: dropped20,
		dropped20Pct: Number((sorted.length ? (dropped20 / sorted.length) * 100 : 0).toFixed(1)),
		severe33Count: severe33,
		severe33Pct: Number((sorted.length ? (severe33 / sorted.length) * 100 : 0).toFixed(1)),
	};
}

const BENCH_CODE = `async (page) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");

  const readCdp = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    const map = {};
    for (const m of metrics) map[m.name] = m.value;
    return {
      layoutCount: map.LayoutCount || 0,
      recalcStyleCount: map.RecalcStyleCount || 0,
      taskDurationMs: Number(((map.TaskDuration || 0) * 1000).toFixed(2)),
      scriptDurationMs: Number(((map.ScriptDuration || 0) * 1000).toFixed(2)),
      jsHeapMB: Number(((map.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
    };
  };

  const diffCdp = (a, b) => ({
    layoutDelta: b.layoutCount - a.layoutCount,
    recalcStyleDelta: b.recalcStyleCount - a.recalcStyleCount,
    taskDurationMs: Number((b.taskDurationMs - a.taskDurationMs).toFixed(2)),
    scriptDurationMs: Number((b.scriptDurationMs - a.scriptDurationMs).toFixed(2)),
    jsHeapMB: b.jsHeapMB,
  });

  try {
    // 1. Synthesize deterministic 2560x1440 JPEG background & upload via POST /api/background
    const bgInfo = await page.evaluate(async () => {
      const w = 2560;
      const h = 1440;
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      const ctx = c.getContext("2d");
      const grad = ctx.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, "#120c1c");
      grad.addColorStop(0.4, "#4b1630");
      grad.addColorStop(0.75, "#19334d");
      grad.addColorStop(1, "#0b131e");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
      // High-frequency geometric bands + grid so blur/compositing cost is realistic
      let seed = 1337;
      const rand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 4294967296;
      };
      for (let i = 0; i < 320; i++) {
        ctx.fillStyle = "hsla(" + Math.floor(rand() * 360) + ", 65%, 55%, 0.18)";
        ctx.beginPath();
        ctx.arc(rand() * w, rand() * h, 18 + rand() * 140, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.strokeStyle = "rgba(255,255,255,0.14)";
      ctx.lineWidth = 2;
      for (let x = 0; x < w; x += 48) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x + 120, h);
        ctx.stroke();
      }
      const csrf = (/(?:^|;\s*)piroboros_csrf=([^;]+)/.exec(document.cookie || "") || [])[1] || "";
      const dataUrl = c.toDataURL("image/jpeg", 0.9);
      const up = await fetch("/api/background", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Piroboros-Token": csrf },
        body: JSON.stringify({ filename: "bench-2560x1440.jpg", dataBase64: dataUrl }),
      });
      if (!up.ok) throw new Error("Upload failed: " + up.status);
      const ap = await fetch("/api/appearance", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Piroboros-Token": csrf },
        body: JSON.stringify({
          theme: "crimson",
          background: { opacity: 0.65, blur: 12, paneOpacity: 0.85, fit: "cover" },
        }),
      });
      if (!ap.ok) throw new Error("Appearance update failed: " + ap.status);
      const apJson = await ap.json();
      return {
        width: w,
        height: h,
        jpegBase64Bytes: dataUrl.length,
        appearance: apJson.appearance,
      };
    });

    // Wait for background image fetch + decode + canvas/CSS paint to settle
    await page.waitForTimeout(500);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    // Capture compositor layer/canvas diagnostics
    const domAudit = await page.evaluate(() => {
      const chatPane = document.querySelector(".chat-pane");
      const header = document.querySelector(".header");
      const bgLayer = document.getElementById("bg-layer");
      const bgCanvas = document.getElementById("bg-canvas");
      return {
        hasCustomBg: document.body.classList.contains("has-custom-bg"),
        chatBackdropFilter: chatPane ? getComputedStyle(chatPane).backdropFilter : "",
        headerBackdropFilter: header ? getComputedStyle(header).backdropFilter : "",
        bgLayerFilter: bgLayer ? getComputedStyle(bgLayer).filter : "",
        bgLayerContain: bgLayer ? getComputedStyle(bgLayer).contain : "",
        bgCanvasSize: bgCanvas ? bgCanvas.width + "x" + bgCanvas.height : "none",
      };
    });

    // Seed 60 deterministic realistic chat messages in #chat-scroll
    const scrollMetrics = await page.evaluate(() => {
      const box = document.getElementById("chat-scroll");
      box.innerHTML = "";
      for (let i = 0; i < 60; i++) {
        const entry = document.createElement("div");
        entry.className = "chat-entry";
        const isUser = i % 2 === 0;
        const lbl = document.createElement("div");
        lbl.className = "chat-label";
        lbl.textContent = isUser ? "● You  14:2" + (i % 10) : "◆ piroboros  14:2" + (i % 10);
        entry.appendChild(lbl);
        const body = document.createElement("div");
        body.className = "chat-body";
        body.textContent = isUser
          ? "Benchmark prompt #" + i + ": Inspect compositing layers, static background pre-blur sizing, and scroll frame latency across 60 turns."
          : "Turn #" + i + " analysis: Moving blur off foreground panes onto an isolated fixed layer eliminates per-frame backdrop sampling while preserving visual contrast across dark and light palettes. " +
            "Each rendered message block carries syntax tokens, timestamps, and bounded row geometry.";
        entry.appendChild(body);
        if (!isUser && i % 4 === 1) {
          const pre = document.createElement("pre");
          pre.className = "code-body";
          pre.style.margin = "4px 0 0 14px";
          pre.style.padding = "8px";
          pre.style.background = "var(--code-bg)";
          pre.style.borderRadius = "4px";
          pre.textContent = "export function renderFrame(width: number, blur: number): number {\\n  const scale = blur > 0 ? Math.max(0.25, 0.5 - blur * 0.01) : 1;\\n  return Math.round(width * scale);\\n}";
          entry.appendChild(pre);
        }
        box.appendChild(entry);
      }
      box.scrollTop = 0;
      return {
        childCount: box.children.length,
        scrollHeight: box.scrollHeight,
        clientHeight: box.clientHeight,
      };
    });

    // Warm up 10 frames
    await page.evaluate(() => new Promise((resolve) => {
      let n = 0;
      const step = () => (++n >= 10 ? resolve() : requestAnimationFrame(step));
      requestAnimationFrame(step);
    }));

    // WORKLOAD 1: Chat Scroll (90 rAF frames)
    const cdpScrollBefore = await readCdp();
    const scrollDeltas = await page.evaluate(() => new Promise((resolve) => {
      const box = document.getElementById("chat-scroll");
      const maxScroll = Math.max(1, box.scrollHeight - box.clientHeight);
      const deltas = [];
      let prev = 0;
      let frame = 0;
      const totalFrames = 90;
      const tick = (now) => {
        if (prev > 0) deltas.push(now - prev);
        prev = now;
        // Continuous scroll sweep down then back up
        const phase = frame / totalFrames;
        const pos = phase <= 0.5 ? phase * 2 : (1 - phase) * 2;
        box.scrollTop = Math.round(pos * maxScroll);
        frame++;
        if (frame <= totalFrames) requestAnimationFrame(tick);
        else resolve(deltas);
      };
      requestAnimationFrame(tick);
    }));
    const cdpScrollAfter = await readCdp();

    // Pause 10 frames before Workload 2
    await page.evaluate(() => new Promise((resolve) => {
      let n = 0;
      const step = () => (++n >= 10 ? resolve() : requestAnimationFrame(step));
      requestAnimationFrame(step);
    }));

    // WORKLOAD 2: Streaming Turn (60 rAF frames of token appends + scroll pin)
    const cdpStreamBefore = await readCdp();
    const streamDeltas = await page.evaluate(() => new Promise((resolve) => {
      const box = document.getElementById("chat-scroll");
      const entry = document.createElement("div");
      entry.className = "chat-entry";
      const lbl = document.createElement("div");
      lbl.className = "chat-label";
      lbl.textContent = "◆ piroboros  streaming";
      const body = document.createElement("div");
      body.className = "chat-body";
      body.textContent = "";
      entry.appendChild(lbl);
      entry.appendChild(body);
      box.appendChild(entry);
      const tokens = [
        "Compositing ", "static ", "backgrounds ", "on ", "a ", "downscaled ", "canvas ",
        "eliminates ", "per-frame ", "GPU ", "blur ", "passes ", "during ", "token ", "streaming. ",
        "\\nLine ", "delta ", "remains ", "under ", "16.6ms ", "at ", "60fps. ",
      ];
      const deltas = [];
      let prev = 0;
      let frame = 0;
      const totalFrames = 60;
      const tick = (now) => {
        if (prev > 0) deltas.push(now - prev);
        prev = now;
        body.textContent += tokens[frame % tokens.length] + tokens[(frame + 5) % tokens.length];
        box.scrollTop = box.scrollHeight;
        frame++;
        if (frame <= totalFrames) requestAnimationFrame(tick);
        else resolve(deltas);
      };
      requestAnimationFrame(tick);
    }));
    const cdpStreamAfter = await readCdp();

    // Pause 10 frames before Workload 3
    await page.evaluate(() => new Promise((resolve) => {
      let n = 0;
      const step = () => (++n >= 10 ? resolve() : requestAnimationFrame(step));
      requestAnimationFrame(step);
    }));

    // WORKLOAD 3: Live Editor Drag (60 rAF ticks sweeping blur + opacity sliders)
    await page.click("#appearance-btn");
    await page.waitForTimeout(120);

    const cdpDragBefore = await readCdp();
    const dragResult = await page.evaluate(() => new Promise((resolve) => {
      const blurSlider = document.getElementById("bg-blur-slider");
      const opSlider = document.getElementById("bg-opacity-slider");
      const origSetItem = Storage.prototype.setItem;
      const origFetch = window.fetch;
      let lsWrites = 0;
      let apiPosts = 0;
      Storage.prototype.setItem = function (...a) {
        lsWrites++;
        return origSetItem.apply(this, a);
      };
      window.fetch = function (input, init) {
        if (typeof input === "string" && input.includes("/api/appearance")) apiPosts++;
        return origFetch.apply(this, arguments);
      };

      const deltas = [];
      let prev = 0;
      let frame = 0;
      const totalTicks = 60;
      const finish = () => {
        const dragLsWrites = lsWrites;
        const dragApiPosts = apiPosts;
        blurSlider.dispatchEvent(new Event("change", { bubbles: true }));
        opSlider.dispatchEvent(new Event("change", { bubbles: true }));
        setTimeout(() => {
          Storage.prototype.setItem = origSetItem;
          window.fetch = origFetch;
          resolve({
            deltas,
            dragLsWrites,
            dragApiPosts,
            totalLsWritesAfterCommit: lsWrites,
            totalApiPostsAfterCommit: apiPosts,
          });
        }, 260);
      };
      const tick = (now) => {
        if (prev > 0) deltas.push(now - prev);
        prev = now;
        const blurVal = frame < 30 ? Math.round((frame / 29) * 24) : Math.round(((59 - frame) / 29) * 24);
        const opVal = 15 + Math.round((frame / 59) * 80);
        blurSlider.value = String(blurVal);
        blurSlider.dispatchEvent(new Event("input", { bubbles: true }));
        opSlider.value = String(opVal);
        opSlider.dispatchEvent(new Event("input", { bubbles: true }));
        frame++;
        if (frame < totalTicks) requestAnimationFrame(tick);
        else finish();
      };
      requestAnimationFrame(tick);
    }));
    const cdpDragAfter = await readCdp();

    // Cleanup appearance back to default state
    await page.click("#appearance-close");
    await page.evaluate(async () => {
      const csrf = (/(?:^|;\s*)piroboros_csrf=([^;]+)/.exec(document.cookie || "") || [])[1] || "";
      await fetch("/api/background", { method: "DELETE", headers: { "X-Piroboros-Token": csrf } });
      await fetch("/api/appearance", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Piroboros-Token": csrf },
        body: JSON.stringify({
          theme: "crimson",
          background: { opacity: 0.42, blur: 0, paneOpacity: 0.88, fit: "cover" },
        }),
      });
      try { localStorage.removeItem("piroboros.appearance"); } catch {}
    });

    return {
      bgInfo: {
        width: bgInfo.width,
        height: bgInfo.height,
        jpegBase64Bytes: bgInfo.jpegBase64Bytes,
      },
      domAudit,
      scrollMetrics,
      workloads: {
        chatScroll: {
          deltas: scrollDeltas,
          cdp: diffCdp(cdpScrollBefore, cdpScrollAfter),
        },
        streamingTurn: {
          deltas: streamDeltas,
          cdp: diffCdp(cdpStreamBefore, cdpStreamAfter),
        },
        editorDrag: {
          deltas: dragResult.deltas,
          dragLsWrites: dragResult.dragLsWrites,
          dragApiPosts: dragResult.dragApiPosts,
          totalLsWritesAfterCommit: dragResult.totalLsWritesAfterCommit,
          totalApiPostsAfterCommit: dragResult.totalApiPostsAfterCommit,
          cdp: diffCdp(cdpDragBefore, cdpDragAfter),
        },
      },
    };
  } finally {
    await cdp.detach().catch(() => {});
  }
}`;

function parseRunCodeResult(output) {
	const marker = "### Result\n";
	const start = output.indexOf(marker);
	if (start === -1) {
		throw new Error(`Unexpected playwright-cli output:\n${output.slice(0, 600)}`);
	}
	const rest = output.slice(start + marker.length);
	const end = rest.indexOf("\n### ");
	const jsonText = (end === -1 ? rest : rest.slice(0, end)).trim();
	return JSON.parse(jsonText);
}

async function main() {
	const wire = await fetchBrotliBytes(targetUrl);
	let rawResult;
	try {
		runPw(["open", "--browser=chromium", targetUrl]);
		runPw(["resize", "1440", "900"]);
		const out = runPw(["run-code", BENCH_CODE]);
		rawResult = parseRunCodeResult(out);
	} finally {
		try {
			runPw(["close"]);
		} catch {
			// browser already closed
		}
	}

	const summary = {
		label: recordLabel ?? "ad-hoc",
		timestamp: new Date().toISOString(),
		node: process.version,
		viewport: "1440x900",
		image: `${rawResult.bgInfo.width}x${rawResult.bgInfo.height} JPEG`,
		getRootBrotli: wire,
		domAudit: rawResult.domAudit,
		scrollHistory: rawResult.scrollMetrics,
		chatScroll: {
			...summarizeDeltas(rawResult.workloads.chatScroll.deltas),
			cdp: rawResult.workloads.chatScroll.cdp,
		},
		streamingTurn: {
			...summarizeDeltas(rawResult.workloads.streamingTurn.deltas),
			cdp: rawResult.workloads.streamingTurn.cdp,
		},
		editorDrag: {
			...summarizeDeltas(rawResult.workloads.editorDrag.deltas),
			dragLsWrites: rawResult.workloads.editorDrag.dragLsWrites,
			dragApiPosts: rawResult.workloads.editorDrag.dragApiPosts,
			totalLsWritesAfterCommit: rawResult.workloads.editorDrag.totalLsWritesAfterCommit,
			totalApiPostsAfterCommit: rawResult.workloads.editorDrag.totalApiPostsAfterCommit,
			cdp: rawResult.workloads.editorDrag.cdp,
		},
	};

	console.log(JSON.stringify(summary, null, 2));

	if (recordLabel) {
		const mdPath = resolve("benchmarks/metrics.md");
		const jsonPath = resolve(`benchmarks/${recordLabel}.json`);
		writeFileSync(jsonPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
		const rows = [
			`## Run: \`${recordLabel}\` (${summary.timestamp}, Headless Chromium ${summary.viewport}, ${summary.image})`,
			"",
			`- **GET / (${wire.encoding})**: \`${wire.wireBytes} B\` (HTTP ${wire.status})`,
			`- **DOM Audit**: \`chat.backdropFilter=${summary.domAudit.chatBackdropFilter}\`, \`header.backdropFilter=${summary.domAudit.headerBackdropFilter}\`, \`bgLayer.filter=${summary.domAudit.bgLayerFilter}\`, \`bgLayer.contain=${summary.domAudit.bgLayerContain}\`, \`bgCanvas=${summary.domAudit.bgCanvasSize}\``,
			"",
			"| Workload | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Mean (ms) | Dropped >20ms | Severe >33.3ms | Layout Δ | RecalcStyle Δ | Task (ms) | Heap (MB) |",
			"|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
			`| Chat scroll (60 msgs, 90f) | ${summary.chatScroll.p50} | ${summary.chatScroll.p95} | ${summary.chatScroll.p99} | ${summary.chatScroll.max} | ${summary.chatScroll.mean} | ${summary.chatScroll.dropped20Count}/${summary.chatScroll.frames} (${summary.chatScroll.dropped20Pct}%) | ${summary.chatScroll.severe33Count}/${summary.chatScroll.frames} (${summary.chatScroll.severe33Pct}%) | ${summary.chatScroll.cdp.layoutDelta} | ${summary.chatScroll.cdp.recalcStyleDelta} | ${summary.chatScroll.cdp.taskDurationMs} | ${summary.chatScroll.cdp.jsHeapMB} |`,
			`| Streaming turn (60f) | ${summary.streamingTurn.p50} | ${summary.streamingTurn.p95} | ${summary.streamingTurn.p99} | ${summary.streamingTurn.max} | ${summary.streamingTurn.mean} | ${summary.streamingTurn.dropped20Count}/${summary.streamingTurn.frames} (${summary.streamingTurn.dropped20Pct}%) | ${summary.streamingTurn.severe33Count}/${summary.streamingTurn.frames} (${summary.streamingTurn.severe33Pct}%) | ${summary.streamingTurn.cdp.layoutDelta} | ${summary.streamingTurn.cdp.recalcStyleDelta} | ${summary.streamingTurn.cdp.taskDurationMs} | ${summary.streamingTurn.cdp.jsHeapMB} |`,
			`| Live editor drag (60 ticks) | ${summary.editorDrag.p50} | ${summary.editorDrag.p95} | ${summary.editorDrag.p99} | ${summary.editorDrag.max} | ${summary.editorDrag.mean} | ${summary.editorDrag.dropped20Count}/${summary.editorDrag.frames} (${summary.editorDrag.dropped20Pct}%) | ${summary.editorDrag.severe33Count}/${summary.editorDrag.frames} (${summary.editorDrag.severe33Pct}%) | ${summary.editorDrag.cdp.layoutDelta} | ${summary.editorDrag.cdp.recalcStyleDelta} | ${summary.editorDrag.cdp.taskDurationMs} | ${summary.editorDrag.cdp.jsHeapMB} |`,
			"",
			`- **Live editor drag side-effects**: \`localStorage.setItem\` during drag = \`${summary.editorDrag.dragLsWrites}\` (after commit: \`${summary.editorDrag.totalLsWritesAfterCommit}\`), \`POST /api/appearance\` during drag = \`${summary.editorDrag.dragApiPosts}\` (after commit: \`${summary.editorDrag.totalApiPostsAfterCommit}\`).`,
			"",
			"---",
			"",
		].join("\n");
		appendFileSync(mdPath, "\n" + rows, "utf8");
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
