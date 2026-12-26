// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Every connector, with each of its lists chosen alone, and with all of them.
 * It sends every kind of message about every list, as one that reads a list
 * only because another needs it may do. No host may end the sync over it, and a
 * chosen list must not look complete when something it hangs on was not read.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import { connectorsDir } from "../../../packages/polyfill-connectors/src/connector-paths.ts";
import { streamParentsOf } from "../../../packages/polyfill-connectors/src/connector-runtime.ts";
import { RequestedStreamsOnly } from "../../../packages/polyfill-connectors/src/requested-streams-only.ts";
import { HOSTS, type StreamFacts } from "./hosts.ts";
import { ServerMessages } from "./server-messages.ts";

const connectors = readdirSync(connectorsDir)
	.filter((name) => !name.startsWith("_"))
	.filter((name) => existsSync(join(connectorsDir, name, "manifest.json")))
	.map((name) => {
		const manifest = JSON.parse(
			readFileSync(join(connectorsDir, name, "manifest.json"), "utf8"),
		) as { streams?: StreamFacts[] };
		return { name, streams: manifest.streams ?? [] };
	});

const RETRY = { action: "retry_by_runtime", retryable: true };

/** Every kind of message about one list, in the form that the manifest allows. */
function about(facts: StreamFacts): object[] {
	const { name: stream, parent_streams: parents, state_stream: state } = facts;
	const counts = {
		type: "DETAIL_COVERAGE",
		reference_only: true,
		stream,
		required_keys: ["a", "b"],
		hydrated_keys: ["a"],
	};
	return [
		{ type: "PROGRESS", stream, message: "Reading" },
		{ type: "RECORD", stream, key: "a", data: { id: "a" }, emitted_at: "" },
		{ type: "SKIP_RESULT", stream, reason: "x", message: "x" },
		{
			type: "SKIP_RESULT",
			stream,
			reason: "x_deferred",
			message: "x",
			recovery_hint: RETRY,
		},
		{
			type: "DETAIL_GAP",
			stream,
			record_key: "b",
			status: "pending",
			reason: "temporary_unavailable",
			retryable: true,
			detail_locator: {},
		},
		{
			type: "DETAIL_GAP_RECOVERED",
			reference_only: true,
			stream,
			gap_id: "1",
		},
		{
			type: "DETAIL_GAP_ATTEMPTED",
			reference_only: true,
			stream,
			gap_id: "1",
			lease_id: "1",
		},
		...(state
			? [
					{
						type: "STREAM_EVIDENCE",
						reference_only: true,
						stream,
						considered: 1,
						outcomes: { emitted: 1, unchanged: 0, gapped: 0, unaccounted: 0 },
					},
				]
			: (parents?.length ? parents : [stream]).flatMap((parent) => [
					{ ...counts, state_stream: parent },
					{ ...counts, state_stream: parent },
				])),
		{ type: "STATE", stream, cursor: { at: 1 } },
	];
}

const decide = (
	streams: StreamFacts[],
	asked: string[],
	messages: object[],
): [string, ReturnType<(typeof HOSTS)[number]["decide"]>][] =>
	HOSTS.map((host) => [
		host.name,
		host.decide({
			messages: messages as EmittedMessage[],
			done: { status: "succeeded", threw: false },
			fullRefresh: false,
			knownGaps: [],
			manifest: streams,
			requested: new Map(asked.map((name) => [name, { name }])),
			withheldAtOrAfterUntil: new Set(),
		}),
	]);

for (const { name, streams } of connectors) {
	const names = streams.map((facts) => facts.name);
	const parents = streamParentsOf(name);

	test(`${name}: no message about a list that was not chosen ends the sync`, () => {
		for (const asked of [names, ...names.map((one) => [one])]) {
			const view = new RequestedStreamsOnly(asked, parents);
			const server = new ServerMessages(streams, asked);
			const shown = [...streams.flatMap(about), { type: "DONE" }].flatMap(
				(message) => view.shown(message as { type: string }),
			);
			for (const message of shown as EmittedMessage[]) {
				server.check(message);
				const named = "stream" in message ? message.stream : undefined;
				assert.ok(
					named === undefined || asked.includes(named),
					`${asked.join()}: ${message.type} names ${named}`,
				);
			}
			decide(streams, asked, shown);
		}
	});

	for (const [child, above] of Object.entries(parents))
		for (const parent of above)
			test(`${name}: ${child} alone is not complete when ${parent} could not be read`, () => {
				for (const fault of about({ name: parent }).filter((message) =>
					["SKIP_RESULT", "DETAIL_GAP", "DETAIL_COVERAGE"].includes(
						(message as { type: string }).type,
					),
				)) {
					const view = new RequestedStreamsOnly([child], parents);
					const shown = [
						fault,
						{ type: "STATE", stream: child, cursor: { at: 1 } },
						{ type: "DONE" },
					].flatMap((message) => view.shown(message as { type: string }));
					for (const [host, { complete, positions }] of decide(
						streams,
						[child],
						shown,
					))
						assert.deepEqual(
							{ complete, positions },
							{ complete: [], positions: [] },
							`${host}, ${JSON.stringify(fault)}`,
						);
				}
			});
}
