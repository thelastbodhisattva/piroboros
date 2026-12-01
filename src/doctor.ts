import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
	checkIntegrity,
	compactorStatus,
	ensureHome,
	homeOutsideProfileWarning,
	homePaths,
	readJsonFile,
	readSettings,
	withDefaults,
	type Settings,
} from "./config.ts";
import {
	contextCheck,
	createAppModels,
	customProviders,
	hasAuth,
	resolveModel,
	type Models,
} from "./models.ts";
import { FileCredentialStore } from "./auth.ts";
import { probeSearch, type SearchStatus } from "./search.ts";
import { nodeAtLeast } from "./setup.ts";
import { BASH_HINT, findBash } from "./shell.ts";
import { readCachedUpdateHint } from "./update.ts";
import { searchKey, VERSION } from "./web.ts";

// Read-only health check diagnostic (`piroboros doctor` and `/doctor`).

export type DoctorStatus = "ok" | "warn" | "fail";

export interface DoctorCheck {
	name: string;
	status: DoctorStatus;
	detail: string;
	fix?: string;
}

export interface DoctorReport {
	ok: boolean;
	checks: DoctorCheck[];
}

export interface DoctorDeps {
	home: string;
	profile?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	nodeVersion?: string;
	models?: Models;
	settings?: Settings;
	hasProgram?: (name: string) => boolean;
	fffStatus?: () => Promise<SearchStatus>;
}

function defaultHasProgram(name: string): boolean {
	const res = spawnSync(name, ["--version"], { stdio: "ignore", windowsHide: true, timeout: 4_000 });
	return res.error === undefined && res.status === 0;
}

export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
	const env = deps.env ?? process.env;
	const platform = deps.platform ?? process.platform;
	const nodeVersion = deps.nodeVersion ?? process.versions.node;
	const hasProgram = deps.hasProgram ?? defaultHasProgram;
	const checks: DoctorCheck[] = [];
	const paths = homePaths(deps.home);

	// 1. Node.js floor
	if (nodeAtLeast(nodeVersion, [22, 19, 0])) {
		checks.push({ name: "Node.js", status: "ok", detail: `v${nodeVersion}` });
	} else {
		checks.push({
			name: "Node.js",
			status: "fail",
			detail: `v${nodeVersion} (< 22.19.0)`,
			fix: "Install Node.js 22.19.0 or newer.",
		});
	}

	// 2. Data directory
	try {
		ensureHome(deps.home, env);
		const outside = homeOutsideProfileWarning(deps.home, deps.profile);
		if (outside !== undefined) {
			checks.push({ name: "Data directory", status: "warn", detail: deps.home, fix: outside });
		} else {
			checks.push({ name: "Data directory", status: "ok", detail: deps.home });
		}
	} catch (error) {
		checks.push({
			name: "Data directory",
			status: "fail",
			detail: error instanceof Error ? error.message : String(error),
			fix: "Verify PIROBOROS_HOME permissions and path validity.",
		});
	}

	// 3. Bash shell
	const bashPath = findBash(env, platform);
	if (bashPath !== undefined) {
		checks.push({ name: "Shell (bash)", status: "ok", detail: bashPath });
	} else {
		checks.push({ name: "Shell (bash)", status: "fail", detail: "not found", fix: BASH_HINT });
	}

	// 4. git & rg
	const hasGit = hasProgram("git");
	checks.push(
		hasGit
			? { name: "git", status: "ok", detail: "available" }
			: { name: "git", status: "warn", detail: "not found", fix: "Install git for LayerStore diffs and memory vault sync." },
	);
	const hasRg = hasProgram("rg");
	checks.push(
		hasRg
			? { name: "ripgrep (rg)", status: "ok", detail: "available" }
			: { name: "ripgrep (rg)", status: "warn", detail: "not found", fix: "Install ripgrep (rg) for fast exact search." },
	);

	// 5. File search (fff)
	const search = await (deps.fffStatus ?? (() => probeSearch()))();
	if (search.fff.ok) {
		checks.push({ name: "File search (fff)", status: "ok", detail: "native fff available" });
	} else {
		checks.push({
			name: "File search (fff)",
			status: hasRg ? "warn" : "fail",
			detail: `unavailable (${search.fff.reason})`,
			fix: hasRg ? "Falling back to ripgrep." : "Install ripgrep (rg) or repair @ff-labs/fff-node.",
		});
	}

	// 6. Config integrity
	try {
		const integrity = checkIntegrity(deps.home);
		if (integrity.tampered) {
			const files = integrity.changes.map((c) => c.file).join(", ");
			checks.push({
				name: "Config integrity",
				status: "warn",
				detail: `modified externally: ${files}`,
				fix: "Run `piroboros` or `/reload` to review and accept changes.",
			});
		} else {
			checks.push({ name: "Config integrity", status: "ok", detail: "verified" });
		}
	} catch (error) {
		checks.push({
			name: "Config integrity",
			status: "warn",
			detail: error instanceof Error ? error.message : String(error),
		});
	}

	// 7. Models catalog + custom models.json
	let models = deps.models;
	let customCheck: ReturnType<ReturnType<typeof customProviders>["check"]> | undefined;
	if (models === undefined) {
		const store = new FileCredentialStore(paths.auth, paths.authLock, () => {});
		const created = createAppModels(store);
		const custom = customProviders(created, deps.home);
		const reloaded = custom.reload();
		customCheck = reloaded;
		models = created;
	}
	if (existsSync(paths.models)) {
		if (customCheck === undefined) {
			try {
				readJsonFile(paths.models);
				checks.push({ name: "Custom models.json", status: "ok", detail: paths.models });
			} catch (error) {
				checks.push({
					name: "Custom models.json",
					status: "fail",
					detail: error instanceof Error ? error.message : String(error),
					fix: "Fix models.json or regenerate via `/model` -> Add a custom provider.",
				});
			}
		} else if (!customCheck.ok) {
			checks.push({
				name: "Custom models.json",
				status: "fail",
				detail: customCheck.error,
				fix: "Fix models.json or regenerate via `/model` -> Add a custom provider.",
			});
		} else {
			checks.push({
				name: "Custom models.json",
				status: customCheck.warnings && customCheck.warnings.length > 0 ? "warn" : "ok",
				detail: `${customCheck.ids.length} custom provider(s)${customCheck.warnings ? `; ${customCheck.warnings[0]}` : ""}`,
			});
		}
	} else {
		checks.push({ name: "Custom models.json", status: "ok", detail: "none configured" });
	}

	// 8. Settings, Main model, Compactor, Web search
	let settings: Settings = deps.settings ?? {};
	let settingsOk = true;
	if (deps.settings === undefined) {
		try {
			settings = readSettings(deps.home);
		} catch (error) {
			settingsOk = false;
			checks.push({
				name: "Settings",
				status: "fail",
				detail: error instanceof Error ? error.message : String(error),
				fix: "Run `piroboros setup` to repair settings.json.",
			});
		}
	}

	if (settingsOk) {
		const mainRef = settings.main;
		if (mainRef === undefined) {
			checks.push({
				name: "Main model",
				status: "warn",
				detail: "not configured",
				fix: "Run `piroboros setup` or `/model`.",
			});
		} else {
			const resolved = resolveModel(models, mainRef);
			if (resolved === undefined) {
				checks.push({
					name: "Main model",
					status: "fail",
					detail: `${mainRef} not found`,
					fix: "Run `/model` to select an available model.",
				});
			} else if (!contextCheck(resolved, "main").ok) {
				checks.push({
					name: "Main model",
					status: "fail",
					detail: `${mainRef}: ${contextCheck(resolved, "main").reason}`,
				});
			} else if (!(await hasAuth(models, resolved.provider))) {
				checks.push({
					name: "Main model",
					status: "warn",
					detail: `${mainRef} (missing credential)`,
					fix: `Run \`/login ${resolved.provider}\` or set its API key.`,
				});
			} else {
				checks.push({
					name: "Main model",
					status: "ok",
					detail: `${mainRef} (thinking: ${withDefaults(settings).thinking})`,
				});
			}
		}

		const cStatus = compactorStatus(settings);
		if (cStatus === "not configured") {
			checks.push({
				name: "Compactor",
				status: "warn",
				detail: "not configured (long chats remain raw-windowed)",
				fix: "Configure via `piroboros setup` or `/settings compactor.model`.",
			});
		} else if (cStatus === "disabled") {
			checks.push({ name: "Compactor", status: "ok", detail: `${settings.compactor?.model} (disabled)` });
		} else {
			const cModel = resolveModel(models, settings.compactor!.model!);
			const cAuth = cModel === undefined ? false : await hasAuth(models, cModel.provider);
			checks.push(
				cModel === undefined || !cAuth
					? {
							name: "Compactor",
							status: "warn",
							detail: `${settings.compactor!.model} (${cModel === undefined ? "model missing" : "missing credential"})`,
							fix: "Run `/settings compactor.model` or `/login`.",
						}
					: { name: "Compactor", status: "ok", detail: settings.compactor!.model! },
			);
		}

		const web = withDefaults(settings).web;
		if (web.enabled && web.provider !== undefined) {
			const hasKey = searchKey(web.provider, paths.auth, env) !== undefined;
			checks.push(
				hasKey
					? { name: "Web search", status: "ok", detail: `${web.provider} (key ready)` }
					: {
							name: "Web search",
							status: "warn",
							detail: `${web.provider} enabled without key`,
							fix: `Run \`/login web-${web.provider}\`.`,
						},
			);
		}

		if (settings.systemOne !== undefined) {
			const s1 = withDefaults(settings).systemOne;
			if (!s1.enabled) {
				checks.push({
					name: "System One",
					status: "ok",
					detail: `${settings.systemOne.model ?? "unconfigured"} (disabled)`,
				});
			} else {
				const { normalizeSystemOneEndpoint, resolveSystemOneApiKey } = await import("./system-one.ts");
				let endpoint: string | undefined;
				let endpointError: string | undefined;
				try {
					endpoint = normalizeSystemOneEndpoint(s1.baseUrl);
				} catch (error) {
					endpointError = error instanceof Error ? error.message : String(error);
				}
				if (endpointError !== undefined || endpoint === undefined) {
					checks.push({
						name: "System One",
						status: "fail",
						detail: endpointError ?? "invalid baseUrl",
						fix: "Fix `systemOne.baseUrl` in settings.json.",
					});
				} else {
					const resolved = await resolveSystemOneApiKey({
						apiKeyEnv: s1.apiKeyEnv,
						env,
						authPath: paths.auth,
						models,
					});
					const s1Model = settings.systemOne.model ?? "jev-1.14";
					if (resolved !== undefined) {
						checks.push({
							name: "System One",
							status: "ok",
							detail: `${s1Model} -> ${endpoint} (key ready via ${resolved.source}; maxCalls=${s1.maxCallsPerExec}, timeoutMs=${s1.timeoutMs})`,
						});
					} else {
						const smokeCurl = `curl -sS -X POST ${endpoint} -H "Authorization: Bearer $${s1.apiKeyEnv}" -H "Content-Type: application/json" -d '{"model":"${s1Model}","state":"ok","questions":{"q":{"type":"noul","instructions":"Ready?"}}}'`;
						checks.push({
							name: "System One",
							status: "warn",
							detail: `${s1Model} -> ${endpoint} (missing credential)`,
							fix: `Set ${s1.apiKeyEnv} or run \`/login opencode-go\`. Live check: ${smokeCurl}`,
						});
					}
				}
			}
		}
	}

	// 9. Workspace confinement backend availability
	const confine = withDefaults(settings).workspace.confine;
	const backend = platform === "linux" ? "bwrap" : platform === "win32" ? "wsl" : "docker";
	if (confine === "none") {
		checks.push({ name: "Confinement", status: "ok", detail: "disabled (workspace.confine=none)" });
	} else {
		const target = confine === "docker" ? "docker" : backend;
		checks.push(
			hasProgram(target)
				? { name: "Confinement", status: "ok", detail: `${target} available` }
				: {
						name: "Confinement",
						status: "warn",
						detail: `${target} not found`,
						fix: `Install ${target} for isolated Vesperia execution.`,
					},
		);
	}

	// 10. Cached update check hint
	const hint = readCachedUpdateHint(deps.home, VERSION);
	if (hint !== undefined) {
		checks.push({ name: "Updates", status: "warn", detail: hint.summary, fix: "Run `piroboros update`." });
	} else {
		checks.push({ name: "Updates", status: "ok", detail: `v${VERSION} (run \`piroboros update --check\` to query remote)` });
	}

	return {
		ok: !checks.some((c) => c.status === "fail"),
		checks,
	};
}

export function formatDoctorReport(report: DoctorReport): string {
	const icon = (s: DoctorStatus): string => (s === "ok" ? "[ok]" : s === "warn" ? "[warn]" : "[FAIL]");
	const lines = [`piroboros doctor (v${VERSION}):`, ""];
	for (const c of report.checks) {
		lines.push(`  ${icon(c.status).padEnd(6)} ${c.name}: ${c.detail}`);
		if (c.fix !== undefined) lines.push(`         fix: ${c.fix}`);
	}
	const warns = report.checks.filter((c) => c.status === "warn").length;
	const fails = report.checks.filter((c) => c.status === "fail").length;
	lines.push("", fails === 0 ? `Summary: healthy (${warns} warning${warns === 1 ? "" : "s"}).` : `Summary: ${fails} failure(s), ${warns} warning(s).`);
	return lines.join("\n");
}
