// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { connectorsDir, manifestPath } from "./connector-paths.ts";

/** The streams whose records never change once collected, each with the reason. A server refuses a changed copy of these. */
const IMMUTABLE_EVENTS: Record<string, string> = {
	"gmail/message_bodies": "the body of a message already sent",
	"signal/reactions": "the ID is made of every field",
	"whatsapp/messages":
		"the ID covers every field, so an edit gives a new record",
};

interface Manifest {
	streams?: { name: string; semantics?: string }[];
}

test("every append_only stream has a reason why its records never change", () => {
	const declared = readdirSync(connectorsDir)
		.filter((name) => existsSync(manifestPath(name)))
		.flatMap((name) => {
			const { streams = [] }: Manifest = JSON.parse(
				readFileSync(manifestPath(name), "utf8"),
			);
			return streams
				.filter(({ semantics }) => semantics === "append_only")
				.map((stream) => `${name}/${stream.name}`);
		});
	assert.deepEqual(
		declared.sort(),
		Object.keys(IMMUTABLE_EVENTS).sort(),
		"Use mutable_state when a later sync can send the same record with different data; otherwise add the reason here.",
	);
});
