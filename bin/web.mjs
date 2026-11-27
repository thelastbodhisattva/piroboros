#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, "dist", "web-server.js");

if (!existsSync(entry)) {
	const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
	execFileSync(npmCmd, ["run", "build"], { cwd: root, stdio: "inherit", ...(process.platform === "win32" ? { shell: true } : {}) });
}

await import(new URL("../dist/web-server.js", import.meta.url).href);
