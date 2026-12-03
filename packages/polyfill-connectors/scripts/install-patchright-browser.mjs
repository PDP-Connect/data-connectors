// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Plain JavaScript, not TypeScript: this file runs as an npm postinstall
// hook, which spawns it with plain `node`, no TypeScript loader. That's
// fine for this package's own development and for consumers importing its
// exports (both go through a loader like tsx) — but a package installed as
// a dependency lands under node_modules, and Node refuses to strip types
// from any file there by policy, regardless of loader flags a caller might
// pass. A .ts version of this exact file, once vendored into another repo's
// node_modules, crashed every `npm ci` with
// ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING before this file's own logic
// (which already skips the browser download in most CI runs) ever got to
// run.

import { spawnSync } from "node:child_process";
import { platform } from "node:process";
import { fileURLToPath } from "node:url";

export const isTruthyEnv = (value) => {
	if (value === undefined) {
		return false;
	}
	return !["", "0", "false", "off"].includes(value.toLowerCase());
};

// spawnSync resolves a bare command name via PATH lookup only; on win32 that
// misses the .cmd shim npm writes for bin entries (no shell means no PATHEXT
// resolution), so this failed with ENOENT on every Windows install of a
// consumer package. shell:true routes resolution through cmd.exe, which does
// resolve .cmd shims; scoped to win32 because shell:true on POSIX
// reinterprets argv through /bin/sh, which is unwanted where direct PATH
// resolution already works.
export const needsShellForPatchrightSpawn = (platformName) =>
	platformName === "win32";

const main = () => {
	if (platform === "darwin") {
		console.log(
			"macOS uses system Chrome. Install or update Google Chrome in /Applications before running a browser connector. Skipping the bundled Chromium download.",
		);
		process.exit(0);
	}

	if (
		isTruthyEnv(process.env.PATCHRIGHT_SKIP_BROWSER_DOWNLOAD) ||
		isTruthyEnv(process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD)
	) {
		console.log(
			"Skipping Patchright browser download because a browser-download skip env variable is set.",
		);
		process.exit(0);
	}

	const result = spawnSync("patchright", ["install", "chromium"], {
		shell: needsShellForPatchrightSpawn(platform),
		stdio: "inherit",
	});

	if (!result.error && result.status === 0) return;

	const reason =
		result.error?.message ??
		(result.signal
			? `installer interrupted by ${result.signal}`
			: `installer exited with status ${result.status ?? "unknown"}`);
	if (isTruthyEnv(process.env.PDPP_REQUIRE_PATCHRIGHT_BROWSER_DOWNLOAD)) {
		console.error(`Patchright browser download failed: ${reason}`);
		process.exit(result.status || 1);
	}
	console.warn(
		`Patchright browser download skipped after a failure: ${reason}. Run patchright install chromium later. Set PDPP_REQUIRE_PATCHRIGHT_BROWSER_DOWNLOAD=1 to require it during installation.`,
	);
};

// Run only when invoked directly (`node scripts/install-patchright-browser.mjs`),
// not when imported by tests.
const SELF_PATH = fileURLToPath(import.meta.url);
if (process.argv[1] === SELF_PATH) {
	main();
}
