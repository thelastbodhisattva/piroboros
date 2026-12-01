#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, "dist", "web-server.js");

if (!existsSync(entry)) {
	if (process.platform === "win32") {
		execFileSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm.cmd run build"], { cwd: root, stdio: "inherit", windowsHide: true });
	} else {
		execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
	}
}

await import(new URL("../dist/web-server.js", import.meta.url).href);
