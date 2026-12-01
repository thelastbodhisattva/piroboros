#!/usr/bin/env node
// Launcher: checks the Node version, then loads the program. A checkout (src/main.ts present and no node_modules
// segment in this file's real path) runs the TypeScript sources through Node type stripping; an install runs the
// compiled dist/, because Node does not strip types under node_modules. prepack builds dist/.
const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19)) {
	console.error(`piroboros: Node 22.19.0 or newer is required (found ${process.versions.node}).`);
	process.exit(2);
}
const cliArgs = process.argv.slice(2);
if (cliArgs.length === 1 && (cliArgs[0] === "--help" || cliArgs[0] === "-h")) {
	process.stdout.write([
		"usage: piroboros [command]",
		"",
		"  (no command)            start the terminal UI",
		"  setup                   guided setup",
		"  doctor                  check runtime requirements, config, and credentials",
		"  update                  update piroboros (git pull + build, or global package update)",
		"      --check             check for updates without changing any files",
		"      --yes, -y           apply update without prompting",
		"      --manager <name>    package manager to use (npm, bun, pnpm)",
		"  uninstall               remove piroboros (global package, config, chat database, and workspaces)",
		"      --dry-run           show what would be removed without deleting anything",
		"      --yes, -y           uninstall without prompting",
		"      --keep-data         uninstall the package only; keep PIROBOROS_HOME and workspaces",
		"      --manager <name>    package manager to use (npm, bun, pnpm)",
		"  --print <message>       send one message, print the answer, and exit",
		"      --model <p/m>       use this model for this run only",
		"      --no-codemode       disable the codemode sandbox tool for this run",
		"  --backup <file>         write a copy of the chat database",
		"  --help                  show this text",
		"",
		"exit codes: 0 ok, 1 failure, 2 missing requirement or no main model, 3 another process is running,",
		"            4 login required, 5 config files changed outside piroboros, 6 the model failed the turn",
		"",
	].join("\n"));
	process.exit(0);
}
// chalk reads FORCE_COLOR but not NO_COLOR, so NO_COLOR is turned into FORCE_COLOR=0 before anything loads it.
if (process.env.NO_COLOR && process.env.FORCE_COLOR === undefined) process.env.FORCE_COLOR = "0";
const { existsSync, realpathSync } = await import("node:fs");
const hasDist = existsSync(new URL("../dist/main.js", import.meta.url));
let fromSource = false;
if (!hasDist && existsSync(new URL("../src/main.ts", import.meta.url))) {
	const { fileURLToPath } = await import("node:url");
	const here = realpathSync(fileURLToPath(import.meta.url));
	fromSource = !/[\\/]node_modules[\\/]/.test(here);
}
const { main } = await import(fromSource ? "../src/main.ts" : "../dist/main.js");
process.exitCode = await main(cliArgs);
