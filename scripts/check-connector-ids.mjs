#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Compare the records a signed published release and the current checkout
// emit from the same existing PageShim fixture. Run with Node 24 and the
// repository's Playwright Chromium installed. PREVIOUS_CATALOG can point to
// the verified catalog supplied by the publish workflow; otherwise fetch it.

import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { assertCatalog } from "../packages/connector-installer-core/catalog-schema.mjs";
import { fetchResolvedArtifact } from "../packages/connector-installer-core/index.mjs";
import { fetchCatalog } from "../packages/connector-installer-core/oci-catalog.mjs";
import { canonicalJson } from "./connector-content-digest.mjs";
import { isSemver } from "./published-state.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));

const usableId = (id) =>
	typeof id === "number" || (typeof id === "string" && id.length > 0);

// The content of each record without its ID and the stream's declared
// run-dependent fields. Content that several IDs share proves no move.
function contentById(records, exclude) {
	const contents = new Map();
	for (const { id, ...fields } of records) {
		if (!usableId(id)) continue;
		for (const field of exclude) delete fields[field];
		contents.set(String(id), canonicalJson(fields));
	}
	return contents;
}

function idByUniqueContent(contents) {
	const ids = new Map();
	for (const [id, content] of contents)
		ids.set(content, ids.has(content) ? null : id);
	return ids;
}

// An ID that is gone is always a break: the app keeps the old record beside
// the new one. IDs that are all still there can only have traded places, so
// a move counts when it closes a circle. An edit that happens to repeat
// another record's old content does not. IDs that trade places while the
// content of one of them changes too cannot be told from ordinary edits.
function compareStreams(streams, before, after) {
	const declared = new Map(streams.map((stream) => [stream.name, stream]));
	const names = new Set([
		...declared.keys(),
		...before.keys(),
		...after.keys(),
	]);
	const changedIds = [];
	const missingIds = [];
	const notCompared = [];
	let comparedIds = 0;
	for (const stream of names) {
		const exclude =
			declared.get(stream)?.compaction_fingerprint?.exclude_keys ?? [];
		const published = contentById(before.get(stream) ?? [], exclude);
		const candidate = contentById(after.get(stream) ?? [], exclude);
		if (published.size === 0) {
			notCompared.push({
				stream,
				reason:
					candidate.size === 0
						? "neither version emitted records with an ID"
						: "the published version emitted no records with an ID",
			});
			continue;
		}
		comparedIds += published.size;

		const oldIds = idByUniqueContent(published);
		const newIds = idByUniqueContent(candidate);
		const movedTo = new Map();
		for (const [content, oldId] of oldIds) {
			const newId = newIds.get(content);
			if (oldId !== null && newId != null && newId !== oldId)
				movedTo.set(oldId, newId);
		}
		for (const oldId of published.keys()) {
			const newId = movedTo.get(oldId);
			if (!candidate.has(oldId)) {
				if (newId !== undefined && !published.has(newId))
					changedIds.push({ stream, oldId, newId });
				else missingIds.push({ stream, id: oldId });
				continue;
			}
			// Each step leads to another ID, so the walk ends within one round.
			let at = newId;
			for (let steps = 0; at !== undefined && at !== oldId; steps++)
				at = steps < movedTo.size ? movedTo.get(at) : undefined;
			if (at === oldId) changedIds.push({ stream, oldId, newId });
		}
	}
	return { comparedIds, changedIds, missingIds, notCompared };
}

export function summarizeResults(rows) {
	const counts = { compared: 0, partial: 0, unavailable: 0, noFixture: 0 };
	for (const row of rows) {
		if (row.status === "no fixture") counts.noFixture++;
		else if (row.comparedIds === undefined) counts.unavailable++;
		else if (row.notCompared.length > 0) counts.partial++;
		else counts.compared++;
	}
	return {
		line: `${counts.compared} compared, ${counts.partial} partly compared, ${counts.unavailable} not replayable, ${counts.noFixture} no fixtures`,
		exitCode:
			rows.some((row) => row.status === "refused") ||
			!rows.some((row) => row.comparedIds > 0)
				? 1
				: 0,
	};
}

/** Matches the publish check's last published version selection, using its exact signed bytes. */
export async function checkConnectorIds({ root = REPO, catalog, replay }) {
	const published = new Map(
		catalog.connectors.map((entry) => [entry.connector_key, entry.latest]),
	);
	const results = [];
	for (const connector of (await readdir(join(root, "connectors"))).sort()) {
		const dir = join(root, "connectors", connector);
		const manifestPath = join(dir, "manifest.json");
		if (!existsSync(manifestPath)) continue;
		const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
		const release = published.get(manifest.connector_key);
		const streams = manifest.streams ?? [];
		const row = {
			connector,
			publishedVersion: release?.version ?? null,
			candidateVersion: manifest.version,
		};

		const fixture = join(
			root,
			"scripts",
			"pageshim",
			"fixtures",
			`${connector}.mjs`,
		);
		const allUncompared = (reason) =>
			streams.map(({ name }) => ({ stream: name, reason }));
		if (!existsSync(fixture)) {
			const hasFiles = [
				"fixtures",
				"__fixtures__",
				"fixtures.ts",
				"evidence/claim.json",
			].some((path) => existsSync(join(dir, path)));
			results.push({
				...row,
				status: hasFiles ? "unreplayable" : "no fixture",
				reason: hasFiles
					? "Existing fixture files have no PageShim replay case"
					: undefined,
				notCompared: allUncompared(
					hasFiles ? "no PageShim replay case" : "no fixture",
				),
			});
			continue;
		}
		if (!release) {
			results.push({
				...row,
				status: "unpublished",
				reason: "The signed catalog has no release",
				notCompared: allUncompared("no published release"),
			});
			continue;
		}

		let side = "Published";
		try {
			if (!isSemver(release.version) || !isSemver(manifest.version)) {
				throw new Error("Cannot compare main version numbers");
			}
			// Some cases calculate fixture timestamps when they load. Load once so
			// those values, including timestamps used as IDs, match on both runs.
			const { pageshimCase, reset } = await import(pathToFileURL(fixture).href);
			if (!pageshimCase) throw new Error("Fixture has no PageShim replay case");
			const input = {
				connector,
				connectorKey: manifest.connector_key,
				pageshimCase,
				reset,
			};
			const before = await replay({ ...input, release });
			side = "Candidate";
			const after = await replay(input);
			const comparison = compareStreams(streams, before, after);
			const newMajor =
				Number(manifest.version.split(".")[0]) >
				Number(release.version.split(".")[0]);
			const status =
				comparison.changedIds.length > 0 || comparison.missingIds.length > 0
					? newMajor
						? "major update"
						: "refused"
					: comparison.notCompared.length > 0
						? "partly compared"
						: "kept";
			results.push({ ...row, status, ...comparison });
		} catch (error) {
			results.push({
				...row,
				status: "unreplayable",
				reason: `${side}: ${error.message}`,
				notCompared: allUncompared("replay unavailable"),
			});
		}
	}
	return results;
}

export function formatResult(row) {
	const versions = `${row.publishedVersion ?? "unpublished"} -> ${row.candidateVersion}`;
	const changes = row.changedIds?.map(
		({ stream, oldId, newId }) =>
			`${stream} ID ${JSON.stringify(oldId)} changed to ${JSON.stringify(newId)}`,
	);
	const removals = row.missingIds?.map(
		({ stream, id }) => `${stream} ID ${JSON.stringify(id)} disappeared`,
	);
	const unmatched = row.notCompared.map(
		({ stream, reason }) => `${stream} not compared (${reason})`,
	);
	return [
		`${row.connector} ${versions} ${row.status}`,
		...(row.reason ? [row.reason] : []),
		...(changes ?? []),
		...(removals ?? []),
		...unmatched,
	].join(" | ");
}

async function replayFixture({
	connector,
	connectorKey,
	pageshimCase,
	reset,
	release,
	scratch,
	clockNowMs,
}) {
	const side = release ? "published" : "candidate";
	// Every replay uses a new browser context. Stateful fixture modules can
	// also expose the same reset used by their existing tests.
	reset?.();

	const bundle = join(scratch, `${connector}-${side}.js`);
	try {
		if (release) {
			const artifact = await fetchResolvedArtifact(null, {
				artifactKind: "pdpp-collection-profile",
				connectorId: connectorKey,
				connectorKey,
				entrypointPath: "collection-profile.mjs",
				manifestPath: "collection-profile.json",
				oci: {
					repository: `pdp-connect/connector/${connectorKey}`,
					digest: release.digest,
				},
				provenancePath: "provenance.json",
				version: release.version,
			});
			const asset = artifact.assetFiles.find(
				({ path }) => path === `assets/pageshim/${connector}.js`,
			);
			if (!asset) throw new Error("Signed release has no PageShim bundle");
			await writeFile(bundle, asset.buffer);
		} else {
			const { buildPageshim } = await import("./pageshim/build.mjs");
			await buildPageshim({ connector, outfile: bundle });
		}

		const { runFixtureHarness } = await import("./pageshim/harness.mjs");
		let scopes = pageshimCase.grants ?? pageshimCase.scopes;
		if (!pageshimCase.grants && pageshimCase.recentWindowDays !== undefined) {
			const since = new Date(
				clockNowMs - pageshimCase.recentWindowDays * 86_400_000,
			)
				.toISOString()
				.slice(0, 10);
			scopes = scopes.map((name) =>
				pageshimCase.untimedScopes?.includes(name)
					? name
					: { name, time_range: { since } },
			);
		}
		const run = await runFixtureHarness({
			bundle,
			clockNowMs,
			fixtures: pageshimCase.fixtures,
			resultSpoolDirectory: join(scratch, `${connector}-${side}-results`),
			scopes,
			signal: AbortSignal.timeout(60_000),
		});
		if (!run.ret?.ok || run.data.error || run.stubHits.length > 0) {
			throw new Error(
				run.data.error ||
					run.stubHits[0] ||
					"PageShim collection did not finish",
			);
		}
		if (
			!isDeepStrictEqual(run.result?.errors, pageshimCase.partialErrors ?? [])
		) {
			throw new Error(
				`Unexpected fixture errors: ${JSON.stringify(run.result?.errors ?? null)}`,
			);
		}
		const records = new Map();
		for (const scope of pageshimCase.scopes) {
			records.set(
				scope.slice(scope.lastIndexOf(".") + 1),
				run.result?.[scope]?.records ?? [],
			);
		}
		return records;
	} finally {
		await rm(bundle, { force: true });
	}
}

async function main() {
	const {
		values: { json },
	} = parseArgs({ options: { json: { type: "boolean" } } });
	const catalog = process.env.PREVIOUS_CATALOG
		? assertCatalog(
				JSON.parse(await readFile(process.env.PREVIOUS_CATALOG, "utf8")),
			)
		: (await fetchCatalog()).catalog;
	const scratch = await mkdtemp(join(tmpdir(), "check-connector-ids-"));
	try {
		const clockNowMs = Date.now();
		const results = await checkConnectorIds({
			catalog,
			replay: (input) => replayFixture({ ...input, scratch, clockNowMs }),
		});
		const summary = summarizeResults(results);
		if (json) {
			console.log(
				JSON.stringify(
					{
						catalogCommit: catalog.source_commit,
						results,
						summary: summary.line,
					},
					null,
					2,
				),
			);
		} else {
			for (const row of results) console.log(formatResult(row));
			console.log(summary.line);
		}
		if (summary.exitCode) process.exitCode = summary.exitCode;
	} finally {
		await rm(scratch, { force: true, recursive: true });
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	main().catch((error) => {
		console.error(error.message);
		process.exitCode = 2;
	});
}
