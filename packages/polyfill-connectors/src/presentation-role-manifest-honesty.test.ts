// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import test from "node:test";

interface JsonSchema {
	type?: string | string[];
	x_pdpp_role?: string;
}

interface ManifestStream {
	name?: string;
	display?: { feed_role?: string };
	relationships?: {
		cardinality?: string;
		foreign_key?: string;
		stream?: string;
	}[];
	schema?: {
		properties?: Record<string, JsonSchema>;
	};
}

interface ConnectorManifest {
	connector_key?: string;
	streams?: ManifestStream[];
}

import {
	manifestPath as MANIFEST_PATH,
	manifestFileNames,
} from "./connector-paths.ts";

const FIELD_ROLES = new Set([
	"primary-title",
	"secondary",
	"event-time",
	"actor",
	"amount",
	"media",
]);
const STRING_ROLES = new Set(["primary-title", "secondary", "actor", "media"]);
const FEED_ROLES = new Set(["row", "part", "facet", "account"]);
// A part shows inside one parent: under a feed item (row) or inside a
// container's own view (facet), never under an account summary or another part.
const PART_PARENT_ROLES = new Set<unknown>(["row", "facet"]);

function schemaTypes(schema: JsonSchema): string[] {
	const { type } = schema;
	if (typeof type === "string") {
		return [type];
	}
	if (Array.isArray(type)) {
		return type.filter((entry): entry is string => typeof entry === "string");
	}
	return [];
}

function manifestFiles(): string[] {
	return manifestFileNames()
		.filter((name) => name.endsWith(".json"))
		.sort();
}

function readManifest(file: string): ConnectorManifest {
	return JSON.parse(
		readFileSync(MANIFEST_PATH(file.replace(/\.json$/, "")), "utf8"),
	) as ConnectorManifest;
}

test("connector manifest streams declare a feed role and parts declare a row or facet parent", () => {
	const violations: string[] = [];

	for (const file of manifestFiles()) {
		const manifest = readManifest(file);
		const connectorKey = manifest.connector_key ?? file.replace(/\.json$/, "");
		const streams = manifest.streams ?? [];
		for (const stream of streams) {
			const key = `${connectorKey}.${stream.name ?? "<unnamed>"}`;
			const role = stream.display?.feed_role;
			if (role === undefined || !FEED_ROLES.has(role)) {
				violations.push(
					`${key}: expected row, part, facet, or account, got ${role}`,
				);
			}
			if (role !== "part") continue;

			const hasParent = stream.relationships?.some(
				(relation) =>
					relation.cardinality === "has_one" &&
					typeof relation.foreign_key === "string" &&
					Object.hasOwn(
						stream.schema?.properties ?? {},
						relation.foreign_key,
					) &&
					typeof relation.stream === "string" &&
					streams.some(
						(parent) =>
							parent !== stream &&
							parent.name === relation.stream &&
							PART_PARENT_ROLES.has(parent.display?.feed_role),
					),
			);
			if (!hasParent) {
				violations.push(
					`${key}: part must declare a has_one link to a row or facet parent stream`,
				);
			}
		}
	}

	assert.equal(violations.length, 0, violations.join("\n"));
});

test("connector manifest streams declare presentation roles for model and UI surfaces", () => {
	const violations: string[] = [];

	for (const file of manifestFiles()) {
		const manifest = readManifest(file);
		const connectorKey = manifest.connector_key ?? file.replace(/\.json$/, "");

		for (const stream of manifest.streams ?? []) {
			const streamName = stream.name ?? "<unnamed>";
			const roleEntries = Object.entries(
				stream.schema?.properties ?? {},
			).flatMap(([field, schema]) => {
				const role = schema.x_pdpp_role;
				return typeof role === "string" && role.length > 0
					? [{ field, role }]
					: [];
			});

			if (roleEntries.length === 0) {
				violations.push(
					`${connectorKey}.${streamName}: no schema.properties[field].x_pdpp_role declarations`,
				);
				continue;
			}

			for (const { field, role } of roleEntries) {
				if (!FIELD_ROLES.has(role)) {
					violations.push(
						`${connectorKey}.${streamName}.${field}: unknown x_pdpp_role="${role}"`,
					);
				}
				const types = schemaTypes(stream.schema?.properties?.[field] ?? {});
				const stringCompatible =
					types.includes("string") ||
					(role === "actor" && types.includes("array"));
				if (STRING_ROLES.has(role) && !stringCompatible) {
					violations.push(
						`${connectorKey}.${streamName}.${field}: x_pdpp_role="${role}" requires a string field`,
					);
				}
			}

			const primaryTitleCount = roleEntries.filter(
				({ role }) => role === "primary-title",
			).length;
			if (primaryTitleCount > 1) {
				violations.push(
					`${connectorKey}.${streamName}: declares ${primaryTitleCount} primary-title fields`,
				);
			}
		}
	}

	assert.deepEqual(violations, []);
});
