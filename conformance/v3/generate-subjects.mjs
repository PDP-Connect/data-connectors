#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Writes the `subjects` list in parameters.json: the source declaration of the
// newest published version of every connector. It reads the signed connector
// catalogue and each artifact it names, so the list is what people install, not
// what this checkout holds.
//
//   node conformance/v3/generate-subjects.mjs

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fetchCatalog } from "../../packages/connector-installer-core/oci-catalog.mjs";
import {
	DEFAULT_OCI_REGISTRY as registry,
	fetchBlob,
	fetchManifestByDigest,
	isValidDigest,
	settleWithConcurrency,
} from "../../packages/connector-installer-core/oci-registry.mjs";

const parametersFile = new URL("parameters.json", import.meta.url);
const declarationFile = new URL("declaration.json", import.meta.url);
const readJson = (url) => JSON.parse(readFileSync(url, "utf8"));

/** The digest of the source declaration inside one published artifact. */
async function declarationDigest(connector) {
	const repository = `pdp-connect/connector/${connector.connector_key}`;
	const { manifest } = await fetchManifestByDigest({ registry, repository, digest: connector.latest.digest });
	const config = await fetchBlob({ registry, repository, digest: manifest.config.digest });
	return JSON.parse(config.toString("utf8")).source_declaration_digest;
}

/**
 * One subject for each declaration. Connectors for the same service can publish
 * one declaration (its digest is the same), so it is listed once.
 */
export function subjectsOf(published, product) {
	const subjects = new Map();
	for (const { connector_key: name, version, digest } of published) {
		if (!isValidDigest(digest)) {
			throw new Error(`${name} ${version} was published without the digest of its source declaration`);
		}
		if (!subjects.has(digest)) {
			subjects.set(digest, {
				kind: "source-declaration",
				name,
				version,
				url: `https://${registry}/v2/pdp-connect/connector/${name}/blobs/${digest}`,
				digest,
				about: { name: product.name, version: product.version },
				origin: "published",
			});
		}
	}
	return [...subjects.values()];
}

async function main() {
	const { catalog } = await fetchCatalog();
	const digests = await settleWithConcurrency(catalog.connectors, 8, declarationDigest);
	const published = catalog.connectors.map(({ connector_key, latest }, index) => {
		const result = digests[index];
		if (result.status === "rejected") {
			throw new Error(`${connector_key}: ${result.reason.message}`);
		}
		return { connector_key, version: latest.version, digest: result.value };
	});
	const subjects = subjectsOf(published, readJson(declarationFile).product);
	writeFileSync(parametersFile, `${JSON.stringify({ ...readJson(parametersFile), subjects }, null, 2)}\n`);
	process.stderr.write(
		`${published.length} published connectors, ${subjects.length} declarations (catalogue of ${catalog.generated_at})\n`,
	);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	await main();
}
