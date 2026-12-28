// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Instinct shows sent trust requests without a way to read past the first 20.
 * A full page of them must not keep the other trusted people away, and must not
 * pass for a complete list either.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { RecordData } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { HOSTS, type Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import { collectInstinct } from "./index.ts";
import { validateRecord } from "./schemas.ts";

const MANIFEST = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];
const DEVICES = JSON.parse(
	readFileSync(new URL("./fixtures/devices.json", import.meta.url), "utf8"),
) as unknown;
const OBSERVED_AT = "2026-12-01T00:00:00.000Z";

const person = (id: string) => ({
	createdAt: 1_789_068_400,
	displayName: `Fictional ${id}`,
	expiresAt: null,
	id,
	phoneNumber: "+15550105555",
	status: "active",
});
const many = (count: number, name: string) =>
	Array.from({ length: count }, (_, index) =>
		person(`${name}-${String(index)}`),
	);

interface Source {
	/** Contacts come on two pages. */
	contacts: string[];
	/** The second page of contacts does not arrive. */
	breaksOff?: boolean;
	/** Instinct answers with a refusal. */
	refused?: boolean;
	/** The received request has a status too long to be stored. */
	unstorable?: boolean;
	sent: number;
}

/** One sync, applied to what is stored the way the host does it. */
async function sync(
	host: Host,
	stored: Map<string, RecordData>,
	source: Source,
	fullRefresh = true,
) {
	const page = (items: unknown[], cursor: string | null = null) => ({
		cursor,
		items,
	});
	const run = await runOnce(
		{
			host,
			manifest: MANIFEST,
			streams: ["trusted_people", "devices"],
			validateRecord,
			collect: (ctx) =>
				collectInstinct({
					...ctx,
					graphql: (query, variables = {}) => {
						if (query.includes("PdppInstinctDevices"))
							return Promise.resolve({ json: DEVICES, status: 200 });
						assert.match(query, /PdppInstinctTrustedNetwork/);
						const second = variables.contactsCursor === "more";
						if (second && source.breaksOff)
							return Promise.resolve({ json: null, status: 0 });
						if (source.refused)
							return Promise.resolve({ json: null, status: 400 });
						const [first, ...rest] = source.contacts;
						return Promise.resolve({
							json: {
								data: {
									agentToAgentSettings: { enabled: true },
									trustedNetworkBlockedPeople: page([person("b")]),
									trustedNetworkContacts: second
										? page(rest.map(person))
										: page([person(first ?? "none")], "more"),
									trustedNetworkRequests: page([
										source.unstorable
											? { ...person("r"), status: "x".repeat(65) }
											: person("r"),
									]),
									trustedNetworkSentRequests: many(source.sent, "s"),
								},
							},
							status: 200,
						});
					},
					observedAt: OBSERVED_AT,
					requested: new Set(ctx.requested.keys()),
					scopes: ctx.requested,
				}),
		},
		{ gaps: new Map(), positions: {} },
		fullRefresh,
	);
	const kept = host.decide(run);
	if (kept.replaced.includes("trusted_people")) stored.clear();
	for (const message of run.messages) {
		if (message.type !== "RECORD" || message.stream !== "trusted_people")
			continue;
		if (kept.rows) stored.set(String(message.key), message.data);
	}
	const about = run.messages.filter(
		(message) =>
			message.type !== "RECORD" &&
			"stream" in message &&
			message.stream === "trusted_people",
	);
	return { about, kept, run };
}

const contacts = (stored: Map<string, RecordData>) =>
	[...stored.keys()].filter((id) => id.startsWith("contact:")).sort();

for (const host of HOSTS) {
	test(`${host.name}: 20 sent requests do not keep the other people away`, async () => {
		const stored = new Map<string, RecordData>();
		await sync(host, stored, { contacts: ["a", "gone"], sent: 3 });
		const { about, kept, run } = await sync(host, stored, {
			contacts: ["a", "new"],
			sent: 20,
		});
		assert.equal(run.done.status, "succeeded");
		assert.deepEqual(contacts(stored), [
			"contact:a",
			"contact:gone",
			"contact:new",
		]);
		assert.equal(
			stored.size,
			3 + 1 + 1 + 20,
			"blocked, received and all 20 sent",
		);
		assert.deepEqual(about, [
			{
				message:
					"Instinct showed 20 sent trust requests and no way to read past them, so there may be more.",
				reason: "instinct_stream_incomplete",
				recovery_hint: { action: "not_retriable", retryable: false },
				stream: "trusted_people",
				type: "SKIP_RESULT",
			},
		]);
		assert.ok(!kept.complete.includes("trusted_people"));
		assert.deepEqual(
			kept.positions,
			["devices"],
			"the other list keeps its place",
		);
	});

	test(`${host.name}: 20 sent requests and contacts that break off fail as before`, async () => {
		const stored = new Map<string, RecordData>();
		await sync(host, stored, { contacts: ["a", "gone"], sent: 3 });
		const before = [...stored.keys()];
		const { about, kept, run } = await sync(host, stored, {
			breaksOff: true,
			contacts: ["a", "new"],
			sent: 20,
		});
		assert.equal(run.done.status, "failed");
		assert.deepEqual([...stored.keys()], before);
		assert.deepEqual(
			about.map((message) => "reason" in message && message.reason),
			["stream_collection_failed"],
		);
		assert.ok(!kept.positions.includes("trusted_people"));
	});

	test(`${host.name}: 20 sent requests and a person that cannot be stored fail as before`, async () => {
		const stored = new Map<string, RecordData>();
		const { about, run } = await sync(host, stored, {
			contacts: ["a"],
			sent: 20,
			unstorable: true,
		});
		assert.equal(run.done.status, "failed");
		assert.equal(stored.size, 0);
		assert.deepEqual(
			about.map((message) => "reason" in message && message.reason),
			["stream_collection_failed"],
		);
	});

	test(`${host.name}: with 19 sent requests the list is complete again`, async () => {
		const stored = new Map<string, RecordData>();
		await sync(host, stored, { contacts: ["a", "gone"], sent: 20 });
		const { about, kept } = await sync(host, stored, {
			contacts: ["a", "new"],
			sent: 19,
		});
		assert.deepEqual(
			about.map((message) => message.type),
			["DETAIL_COVERAGE", "STATE"],
		);
		assert.ok(kept.complete.includes("trusted_people"));
		assert.ok(kept.positions.includes("trusted_people"));
		// The server keeps what a list no longer shows; the apps replace it.
		assert.deepEqual(
			contacts(stored),
			host.name === "server"
				? ["contact:a", "contact:gone", "contact:new"]
				: ["contact:a", "contact:new"],
		);
	});

	test(`${host.name}: a refused list fails and does not ask to be tried again`, async () => {
		const { about, run } = await sync(host, new Map(), {
			contacts: ["a"],
			refused: true,
			sent: 3,
		});
		assert.equal(run.done.status, "failed");
		assert.deepEqual(
			about.map(
				(message) => "recovery_hint" in message && message.recovery_hint,
			),
			[{ action: "not_retriable", retryable: false }],
		);
	});
}
