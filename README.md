# piroboros

A Windows-first terminal agent harness built around one long-lived chat. Each turn sends a fresh request made from a size-limited view of the chat. A background compactor keeps that view small. A panel of review agents (the Conclave) runs one member at a time, each in its own child conversation.

![A chat turn, a Conclave review and Vesperia's Workspace run merged back into a small project](media/demo.gif)

> Status: early development. The setup wizard, the chat UI, `--print`, `--backup` and the guarded file and shell tools work. The compactor works (`/status` shows its work, its retries and whether it paused after errors). The Conclave pipeline works from the command line of the chat (`/conclave`) and has a side pane. Vesperia's Workspaces and shell confinement work. The memory tools, the `/akashic` commands, the thinking panel and `SKILL.md` skills for the main chat work.

## Safety

piroboros runs the shell commands the model asks for, with the rights of your account. The guard is a tripwire, not a sandbox: it stops common mistakes, and a command can be worded around it. Vesperia works in a Workspace copy of your project, and her shell commands run confined (bubblewrap on Linux or in WSL 2, or Docker) when a backend passes its self-test; the root chat's commands are never confined. For untrusted tasks, use a throwaway directory or account. Web access is off by default. Undo copies can hold file contents unredacted.

More in [Privacy and limits](docs/privacy.md).

## Quickstart

```
npm install -g piroboros
piroboros
```

With no `main` model set, `piroboros` starts a guided wizard: it checks your environment, lets you search models across all providers, add or reuse custom endpoints across compactor and main model setup steps (`models.json` generated automatically), pick (or skip) a compactor model, choose the main model and sign in, then writes `settings.json` once at the end. `piroboros setup` runs the same wizard later, `piroboros doctor` verifies environment health (including optional System One connectivity/auth), `piroboros update` checks for or installs updates, and `piroboros uninstall` cleanly removes the global package, `PIROBOROS_HOME`, and workspaces (`--dry-run` previews, `--keep-data` preserves user data). piroboros has no install hook of its own. Some dependencies (`@google/genai`, `protobufjs`) run install scripts; `--ignore-scripts` is safe to use.

The package pins its dependencies to exact versions. The `overrides` in `package.json` apply only to installs made inside this repository; an install of the package resolves the same pins without them.

### From a source checkout

```
npm ci
npm run setup
npm start
```

A checkout runs the TypeScript sources directly. To type `piroboros` in any terminal from a checkout, run `npm link` once in the folder; `npm unlink -g piroboros` removes it.

## Requirements

- Node.js 26.5 or newer (a checkout runs the sources through Node's type stripping; the installed package runs compiled JavaScript).
- `bash` runs every shell command the model issues. On Windows install Git for Windows, which includes Git Bash; the WSL `bash.exe` launcher is not used. Linux and macOS use their own bash.
- Optional, to confine Vesperia's shell: `bubblewrap` on Linux, WSL 2 with `bubblewrap` on Windows, or a Docker Engine with an image you pulled. See [Shell confinement](docs/tools.md#shell-confinement).
- `git` for the optional memory vault, and `rg` (ripgrep) for exact search and as the fallback when fff cannot load.
- Windows and Linux are both targets.

## How a turn works

```mermaid
flowchart LR
  you["Your message"] --> log[("Chat log")]
  log --> comp["Compactor (background)"]
  comp -->|"summary lines, at most 512 bytes each"| view["Size-limited view"]
  log --> view
  view --> main["Main model"]
  main -->|"tool call"| guard{"Guard"}
  guard -->|"allowed"| tools["File, shell, search, plan and memory tools"]
  guard -->|"refused"| main
  tools -->|"result"| main
  main -->|"reply"| log
```

Every turn builds a new request from the view, so the request stays bounded as the chat grows. OptChat compaction triggers by both context-window percentage and absolute token ceilings (`120K`/`150K` tokens in `src/chat/budget.ts`), ensuring large-window models compact stale tool dumps promptly. Until a compactor is configured, long messages show as "not summarized yet" lines and each request carries a window of at most 128 KB of the view. Your local log keeps the raw text.

## The Conclave

`/conclave <task>` starts a review by eight agents, each in its own child conversation, one at a time.

```mermaid
flowchart TD
  task["/conclave task"] --> plan["Samaela plans"]
  plan --> review["Nytheria, Elaria, Raskreia, Avaritia, Vaelia, Astrelia review in order"]
  review --> verdicts{"Any verdict 'proceed with changes' or 'send back'?"}
  verdicts -->|"yes"| final["Samaela writes the final plan"]
  verdicts -->|"no"| wait["awaiting approve"]
  final --> wait
  wait -->|"/conclave approve"| exec["Vesperia executes the plan"]
  exec --> verdict{"Vesperia's verdict"}
  verdict -->|"done"| fin["Finished. A new task needs a new review"]
  verdict -->|"partial, blocked or failed"| again["/conclave approve runs a new Vesperia with the earlier report"]
  exec -.->|"/conclave undo"| undo["Restore your files from the snapshot taken before the merge"]
```

The reports are held while the pipeline runs and reach the chat together when the review waits for approval or the execution ends. `/conclave cancel` stops a run and cancels active child agents deterministically via the `AgentTree` state machine, while interactive root aborts (`Esc` / `Ctrl+C`) preserve active durable Conclave seats; `/conclave status` shows the current member; and `zoom("Name")` / `zoom(agentId, nodeId)` inspects a member or subagent's full trace while keeping the root chat compact. Cross-directory reads default to the enclosing repository and `guard.extraRoots` (`conclave.readScope`: `"project"`, `"cwd"`, or `"anywhere"`), while protected credential roots and `.env`/secret files stay denied. Vesperia works in an isolated Workspace copy of your project under a single-writer directory lease, and her changes are merged back when her run ends `done`; `/conclave merge`, `/conclave discard` and `/conclave retry` handle a held Workspace (see docs/conclave.md).

Who can do what:

| Seat | Read and search | Write files | Shell | Memory | Web |
| --- | --- | --- | --- | --- | --- |
| Root chat | yes | yes, not while a pipeline runs | yes, not while a pipeline runs | all three tools | no |
| Samaela and the reviewers | yes, plus `zoom` and `date` | no | no | `mnemosia_brief` only | Vaelia only, when `web.enabled` is on |
| Vesperia | yes | in her Workspace, merged back when she ends `done` | yes, confined when a backend passes its self-test | all three tools, records wait for `/akashic accept` | no |

Details: [The Conclave](docs/conclave.md).

## Where your data goes

```mermaid
flowchart LR
  subgraph home["PIROBOROS_HOME on your machine"]
    store[("chat database, auth.json, settings, memory, telemetry, undo copies")]
  end
  home -->|"chat view"| mainp["Main model provider"]
  home -->|"scrubbed text"| compp["Compactor provider"]
  home -->|"each member's own conversation"| memp["Conclave member providers"]
  home -.->|"optional mirror"| vault["Private GitHub vault"]
  vaelia["Vaelia, when web is on"] -.->|"https GET and search queries"| web["Web hosts and search provider"]
  s1["Codemode `s1` (optional)"] -.->|"redacted state & questions"| s1p["System One endpoint"]
```

A compactor on a third-party provider needs your consent (`compactor.allowThirdParty: true`), and optional `systemOne` sends host-redacted payloads only when explicitly configured (`settings.json`). Details: [Privacy and limits](docs/privacy.md), [Web access](docs/web.md), [Memory](docs/memory.md).

## Commands at a glance

| Command | What it does |
| --- | --- |
| `piroboros` / `npm start` | Opens the chat; runs setup first when no main model is set |
| `piroboros setup` / `npm run setup` | Runs the guided setup (also available in-chat as `/setup`) |
| `piroboros doctor` / `npm run doctor` | Checks runtime dependencies, config integrity, and model auth (`/doctor`) |
| `piroboros update` / `npm run update` | Checks for and applies updates (`--check`, `--yes`, `--manager`; `/update` checks in-chat) |
| `piroboros uninstall` | Removes global package, `PIROBOROS_HOME`, and home workspaces (`--dry-run`, `--yes`, `--keep-data`, `--manager`) |
| `--print <message>` | Sends one message and prints the answer |
| `--model provider/model` | Uses another model for that run only |
| `--backup <file>` | Writes a copy of the chat database |
| `/model`, `/thinking`, `/settings`, `/login` | Change the main model or thinking effort, edit `settings.json`, sign in |
| `/theme`, `/bg`, `/help` | Switch color theme, set `.jpg`/`.jpeg`/`.png` wallpaper or background surface inside Piroboros TUI & Web UI (`preset`, `#rrggbb`, `terminal`, `clear`) without mutating host terminal settings, show help |
| `/reload`, `/status` | Re-read the config files, show the view plus truthful last-turn & cumulative session cache hit % |
| `/learn` | Learning loop: status, proposals, accept, reject, undo |
| `/telemetry` | Model requests, latency and cost of the last 24 hours |
| `/conclave <task>`, `approve`, `cancel`, `status`, `undo` | Run and control the Conclave |
| `/conclave merge`, `discard`, `retry` | Merge, drop or retry a held Workspace |
| `/layer`, `/codemode` | Instant checkpoints/branches/diff/rewind/merge and isolated Worker+VM sandbox (with optional `s1` System One bridge) |
| `/akashic` | Memory and vault commands |
| `/thinking-steps`, `/skills`, `/<skill-name>` | Thinking panel mode, skill list, run a skill |
| `/` as the first character | Opens the command list |
| `Ctrl+F`, `Left`/`Right`/`Home`/`End` | Search chat history, move cursor across the grapheme-aware prompt |
| `Ctrl+W`, `Ctrl+D`, `Ctrl+U` | Delete previous word, delete forward character, clear prompt (or overlay filter) |
| `Shift+Enter`, `Alt+Enter`, `Ctrl+J` | Insert a newline in the prompt |
| Esc, Ctrl+C | Stop the turn and put your unanswered messages back in the input; Ctrl+C twice within 2 seconds exits |
| Ctrl+T, Alt+T | Next thinking level, next thinking-steps view |
| PgUp, PgDn, End | Scroll the chat, return to the newest line |

## Architecture & performance

Critical lifecycle, focus, SSE synchronization, Codemode (`s1` `BoundedS1Calls`), and LayerFS workflows run on explicit discriminated-union state machines in `src/state/` paired with TLA+ specifications in `specs/` and runtime-to-TLA+ trace parity tests (`src/state/runtime-trace-parity.test.ts`). Atomic state and config writes go through one `fsync`-backed primitive (`src/atomic-fs.ts`) with SQLite startup `quick_check`, bounded WAL checkpointing, and `SIGKILL` crash-durability tests (`src/durability-chaos.test.ts`). The CLI and compiled Web UI server keep strict module isolation (`0` `ink`/`react` modules loaded by `src/web-server.ts` / `dist/web-server.js`, verified in `src/startup-isolation.test.ts`). Chat rendering uses granular row-level memoization (`framedRows`, `linesOf`, `labelPlan`) with printable-ASCII fast paths, TUI/Web telemetry displays unrounded-at-`100%` last-turn plus cumulative session cache hit rates, web updates use single-pass snapshot serialization plus RFC 7396 SSE merge-patches (`m` + append-only `la`), and `LayerStore` scans use an in-memory `layer_stat` mirror, in-flight coalescing, and recursive `fs.watch` dirty-epoch tracking.

Measured highlights (`v0.5.0`, Node v26.12.1):

| Area | Metric | Baseline | Current |
| --- | --- | ---: | ---: |
| Startup | Cold `bin/piroboros.mjs --help` | ~3,200 ms | 62.9 ms |
| Startup | Cold `startWeb()` (`dist/web-server.js`) | 1,609.15 ms | 172.1 ms |
| Isolation | `ink` / `react` modules in `dist/web-server.js` | coupled | 0 modules |
| Wire protocol | `GET /` (Brotli) wire size | 29,028 B | 28,534 B |
| Wire protocol | Live SSE 20-turn stream (`zstd`) | 1,270 B | 1,272 B |
| Thinking parser | 30-paragraph trace (p50) | 0.53 ms | 0.12 ms |
| AkashicStore | 50 inserts | 61.37 ms | 37.60 ms |
| TUI rendering | Steady-state 60-entry tick (p50) | 0.02 ms | 0.03 ms |
| TUI rendering | Monotonic uncached resize `w=120→60` (p50) | 0.34 ms | 0.42 ms |
| TUI rendering | Search-highlighted 60-entry frame (p50) | 0.15 ms | 0.13 ms |
| Event loop | Mixed-burst event-loop lag (p50 / p95) | 0.82 / 1.62 ms | 0.93 / 1.72 ms |
| Memory bounds | Post-GC `heapUsed` across 2×183 uncached resize frames | 42.04 MB | 40.05 -> 39.98 MB (-0.07 MB) |
| Package footprint | `npm pack` tarball / `dist/` compiled JS | 824.5 kB / 2,734.6 KB | 535.5 kB / 1,836.7 KB |

Developer verification and benchmark commands:

```bash
npm run test:fsm       # Exhaustive BFS & fuzz invariant tests for all 25 FSMs
npm run verify:tla     # Run TLC across all specs/*.tla (requires Java 11+ & tla2tools.jar)
npm run bench          # Run the full HTTP, SSE, TUI, LayerStore & memory benchmark suite
```

## Documentation

- [Configuration and commands](docs/configuration.md): `PIROBOROS_HOME`, `instructions.md`, `models.json`, command-line flags and exit codes, `/login`, `/settings`, `/reload`, `/status`
- [The Conclave](docs/conclave.md): the pipeline, the pane, approve, cancel, undo, retries, Workspaces, member models and limits
- [Interface](docs/interface.md): the command list, the screen layout, the look, thinking steps and keys
- [Memory](docs/memory.md): `akashic_memory`, `mnemosia_brief`, quarantine and the Git vault
- [Web access](docs/web.md): `web_fetch` and `web_search` for Vaelia, URL rules, limits and providers
- [Tools and skills](docs/tools.md): file search, the plan tool, loop limits, shell confinement and `SKILL.md` skills
- [Privacy and limits](docs/privacy.md): what each provider receives, scrubbing, traces and shell limits
- [State machines & formal verification](docs/state-machines.md): explicit FSMs, TLA+ specs, invariants and verification commands
- [Performance & benchmarks](docs/performance.md): TUI memoization, SSE merge-patch protocol, LayerStore scanning, memory bounds and benchmark methodology
- [Development](docs/development.md): typecheck, build, FSM tests, TLC verification, benchmarks and compactor prompt tuning

## License

MIT. See `LICENSE` and `NOTICE` (ported code and credits).

The chat design and prompts come from UniiChat/OptChat by VictorTaelin. The prompts are adapted from the gist (revision 3c190e06), not verbatim; NOTICE lists the changes.
