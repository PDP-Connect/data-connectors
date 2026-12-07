// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "@pdpp/connector-protocol";
import { runConformance } from "../packages/polyfill-connectors/scripts/conformance.ts";
import {
	declaredNoHttpExemption,
	requiredForReview,
} from "../packages/polyfill-connectors/scripts/conformance-readiness.ts";
import { KNOWN_SCAFFOLD_CONNECTORS } from "../packages/polyfill-connectors/src/connector-conformance-roster.ts";

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const connectorsDirectory = path.join(repoRoot, "connectors");
const indexPath = path.join(repoRoot, "connector-conformance-index.json");
const SCAFFOLDS = new Set(KNOWN_SCAFFOLD_CONNECTORS);
const VALID_TIERS = new Set(["development", "preview", "supported"]);

export function evaluateStaticEntry(
	dir,
	manifest,
	{ isKnownScaffold, noHttpExemption, steps },
) {
	const declaredTier = manifest?.capabilities?.public_listing?.tier;
	const tier =
		typeof declaredTier === "string" && VALID_TIERS.has(declaredTier)
			? declaredTier
			: null;
	const id =
		manifest?.connector_key ??
		manifest?.connector_id?.split("/").pop() ??
		dir.replaceAll("_", "-");
	const promotedTier = tier === "preview" || tier === "supported";
	const gaps = steps
		.filter((step) => {
			const required = requiredForReview(step, {
				isKnownScaffold,
				promotedTier,
				legacyPromotion: false,
				noHttpExemption,
			});
			return required && step.verdict !== "PASS";
		})
		.map((step) => ({
			detail: step.detail,
			name: step.name,
			verdict: step.verdict,
		}));
	return {
		dir,
		gaps,
		id,
		isKnownScaffold,
		staticPassed: gaps.length === 0,
		tier,
	};
}

async function buildConformanceIndex() {
	const dirs = (await readdir(connectorsDirectory))
		.filter((dir) =>
			existsSync(path.join(connectorsDirectory, dir, "manifest.json")),
		)
		.sort();
	const connectors = await Promise.all(
		dirs.map(async (dir) => {
			const manifest = JSON.parse(
				await readFile(
					path.join(connectorsDirectory, dir, "manifest.json"),
					"utf8",
				),
			);
			const entry = path.join(connectorsDirectory, dir, "index.ts");
			const noHttpExemption = existsSync(entry)
				? Boolean(declaredNoHttpExemption(await readFile(entry, "utf8")))
				: false;
			const steps = runConformance(dir, { staticOnly: true });
			return evaluateStaticEntry(dir, manifest, {
				isKnownScaffold: SCAFFOLDS.has(dir),
				noHttpExemption,
				steps,
			});
		}),
	);
	connectors.sort((a, b) => a.id.localeCompare(b.id));
	return formatJson(
		`${JSON.stringify({ connectors, mode: "static", schema: "pdpp.conformance-index/1" }, null, 2)}\n`,
	);
}

function formatJson(source) {
	return new Promise((resolve, reject) => {
		const biome = spawn(
			path.join(repoRoot, "node_modules", ".bin", "biome"),
			["format", "--stdin-file-path", indexPath],
		);
		biome.stdout.setEncoding("utf8");
		biome.stderr.setEncoding("utf8");
		let output = "";
		let error = "";
		biome.stdout.on("data", (chunk) => {
			output += chunk;
		});
		biome.stderr.on("data", (chunk) => {
			error += chunk;
		});
		biome.on("error", reject);
		biome.on("exit", (code) => {
			if (code === 0) {
				resolve(output);
			} else {
				reject(
					new Error(
						`Biome failed to format connector-conformance-index.json: ${error}`,
					),
				);
			}
		});
		biome.stdin.end(source);
	});
}

async function main() {
	const expected = await buildConformanceIndex();
	if (process.argv.includes("--check")) {
		const actual = await readFile(indexPath, "utf8").catch(() => "");
		assert.equal(
			actual,
			expected,
			"connector-conformance-index.json is stale; run npm run connector-conformance-index:generate",
		);
		process.stdout.write("PASS connector conformance index is current.\n");
	} else {
		await writeFile(indexPath, expected);
		process.stdout.write("Wrote connector-conformance-index.json.\n");
	}
}

if (isMainModule(import.meta.url)) {
	await main();
}
