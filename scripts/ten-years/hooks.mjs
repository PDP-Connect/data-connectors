// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Lets run.mjs use what the connectors' own tests have, without changing them:
 * a test file loaded as `<file>?ten-years` registers no tests and exports its
 * top-level names, after the replacements that sources.mjs asks for (such as
 * the invented service's page size). A package that is not installed is
 * replaced by its stand-in.
 */

import { existsSync, readFileSync } from "node:fs";
import {
	createRequire,
	registerHooks,
	stripTypeScriptTypes,
} from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const MARK = "ten-years";
const STAND_INS = new URL("./stand-ins.mjs", import.meta.url).href;
const require = createRequire(import.meta.url);

/** Packages used from a stand-in in this process. */
export const standIns = new Set();
/** Text replacements by file, set before the import. */
export const replacements = new Map();

const NAMES = {
	"p-queue": "PQueue",
	"p-retry": "pRetry",
};

/** Where to look for a package that the repository's own install lacks. */
const extraRoots = (process.env.TEN_YEARS_NODE_MODULES ?? "")
	.split(":")
	.filter(Boolean);

registerHooks({
	resolve(specifier, context, next) {
		if (specifier === "node:test" && context.parentURL?.includes(`?${MARK}`))
			return {
				url: `${STAND_INS}?no-tests`,
				format: "module",
				shortCircuit: true,
			};
		try {
			return next(specifier, context);
		} catch (error) {
			if (/^(\.|\/|node:|file:|ten-years)/.test(specifier)) throw error;
			for (const root of extraRoots) {
				try {
					return {
						url: pathToFileURL(require.resolve(specifier, { paths: [root] }))
							.href,
						shortCircuit: true,
					};
				} catch {}
			}
			standIns.add(specifier);
			return {
				url: `${STAND_INS}?package=${specifier}`,
				format: "module",
				shortCircuit: true,
			};
		}
	},
	load(url, context, next) {
		if (url === `${STAND_INS}?no-tests`)
			return {
				format: "module",
				shortCircuit: true,
				source: `const f=()=>{};f.skip=f.todo=f.only=f;export default f;
export const test=f,it=f,describe=f,suite=f,before=f,after=f,beforeEach=f,afterEach=f,mock={fn:(g)=>g};`,
			};
		if (url.startsWith(`${STAND_INS}?package=`)) {
			const name = NAMES[url.slice(`${STAND_INS}?package=`.length)];
			return {
				format: "module",
				shortCircuit: true,
				source: `export * from ${JSON.stringify(STAND_INS)};
${name ? `export { ${name} as default } from ${JSON.stringify(STAND_INS)};` : "export default undefined;"}`,
			};
		}
		if (!url.startsWith("file:") || !url.split("?")[0].endsWith(".ts"))
			return next(url, context);
		const path = fileURLToPath(url.split("?")[0]);
		if (!existsSync(path)) return next(url, context);
		let source = readFileSync(path, "utf8");
		for (const [from, to] of replacements.get(path) ?? []) {
			const parts = source.split(from);
			if (parts.length < 2)
				throw new Error(`nothing to replace in ${path}: ${from}`);
			source = parts.join(to);
		}
		source = stripTypeScriptTypes(source, { mode: "transform" });
		if (url.includes(`?${MARK}`)) {
			const imported = [
				...source.matchAll(/^import ([^"']*?) from /gm),
			].flatMap(([, clause]) =>
				clause
					.replace(/[{}]/g, ",")
					.split(",")
					.map((part) =>
						part
							.trim()
							.split(/\s+as\s+/)
							.at(-1),
					)
					.filter((part) => /^[\w$]+$/.test(part)),
			);
			const names = [
				...imported,
				...[
					...source.matchAll(
						/^(?:async )?(?:const|let|function\*?|class) (?:([\w$]+)|\{([^}]*)\})/gm,
					),
				].flatMap((m) => (m[1] ? [m[1]] : [])),
			].filter(
				(n) =>
					!new RegExp(`^export .*\\b${n.replace("$", "\\$")}\\b`, "m").test(
						source,
					),
			);
			source += `\nexport { ${[...new Set(names)].join(", ")} };`;
		}
		return { format: "module", shortCircuit: true, source };
	},
});
