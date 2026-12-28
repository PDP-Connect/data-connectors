// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// account_profile, projects and project_documents: the streams that make the
// live connector cover everything the export (connectors/anthropic) offers.
// Response bodies come from fixtures/api-shapes: synthetic values, with the
// keys claude.ai is known to use (see fixtures/api-shapes/README.md).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import { parseProject as parseExportProject } from "../anthropic/parsers.ts";
import { validateRecord as validateExportRecord } from "../anthropic/schemas.ts";
import { collectAnthropicLive } from "./index.ts";
import {
	buildAccountProfileRecord,
	buildProjectDocumentRecord,
	buildProjectRecord,
	omissionsOf,
} from "./parsers.ts";
import { harness, O, ORG, ORGS, type Route } from "./test-support.ts";

const shape = (name: string): unknown =>
	JSON.parse(
		readFileSync(
			new URL(`./fixtures/api-shapes/${name}.json`, import.meta.url),
			"utf8",
		),
	);

const ACCOUNT = shape("account") as Record<string, unknown>;
const PROJECT_LIST = shape("projects") as Record<string, unknown>[];
const PROJECT_DETAIL = shape("project") as Record<string, unknown>;
const DOCS = shape("project-docs") as Record<string, unknown>[];

const P1 = String(PROJECT_LIST[0]?.uuid);
const P2 = String(PROJECT_LIST[1]?.uuid);

/** claude.ai with the account and two projects: P1 has DOCS, P2 none. */
function api(overrides: Record<string, { status: number; body?: unknown }> = {}): Route {
	return (url) => {
		const override = overrides[url.pathname];
		if (override) return override;
		if (url.pathname === "/api/account") return { status: 200, body: ACCOUNT };
		if (url.pathname === `${O}/projects`)
			return { status: 200, body: PROJECT_LIST };
		for (const item of PROJECT_LIST) {
			const id = String(item.uuid);
			if (url.pathname === `${O}/projects/${id}`)
				return { status: 200, body: { ...PROJECT_DETAIL, ...item } };
			if (url.pathname === `${O}/projects/${id}/docs`)
				return { status: 200, body: id === P1 ? DOCS : [] };
		}
		return undefined;
	};
}

const PROFILE_PROJECT_STREAMS = [
	"account_profile",
	"projects",
	"project_documents",
];

const coverage = (h: ReturnType<typeof harness>, stream: string) =>
	h.emitted.filter(
		(m) =>
			(m as { type: string }).type === "DETAIL_COVERAGE" &&
			(m as { stream?: string }).stream === stream,
	);

describe("account_profile", () => {
	test("reads the account name and gives the export's fields and id", async () => {
		const h = harness([], { streams: ["account_profile"], route: api() });
		await collectAnthropicLive(h.ctx);
		const [record] = h.of("account_profile");
		assert.deepEqual(record, {
			id: ORG,
			organization_id: ORG,
			full_name: String(ACCOUNT.full_name),
			plan: null,
			name_source: "account_api",
			metadata_status: "valid",
		});
		assert.equal(validateExportRecord("account_profile", record).ok, true);
		assert.deepEqual(h.skips(), []);
		assert.equal(h.states("account_profile").length, 1);
		assert.equal(coverage(h, "account_profile").length, 1);
		// Only the name is read: no email or phone reaches the record.
		assert.equal(JSON.stringify(record).includes("@"), false);
	});

	test("carries the organization's plan label with a valid name", () => {
		const record = buildAccountProfileRecord(ACCOUNT, {
			...ORGS[1],
			plan_display_name: "Max plan",
		});
		assert.equal(record?.plan, "Max plan");
	});

	test("names why it has no name: absent, malformed, or another organization", () => {
		const org = ORGS[1] ?? {};
		const without = { ...ACCOUNT };
		delete without.full_name;
		assert.deepEqual(
			[
				buildAccountProfileRecord(without, org),
				buildAccountProfileRecord({ ...ACCOUNT, full_name: "  " }, org),
				buildAccountProfileRecord({ ...ACCOUNT, full_name: 7 }, org),
				buildAccountProfileRecord(
					{
						...ACCOUNT,
						memberships: [{ organization: { uuid: "another-org" } }],
					},
					{ ...org, plan_display_name: "Max plan" },
				),
			].map((r) => [r?.metadata_status, r?.name_source, r?.full_name, r?.plan]),
			[
				["absent", "none", null, null],
				["malformed", "none", null, null],
				["malformed", "none", null, null],
				["mismatch", "none", null, null],
			],
		);
		assert.equal(buildAccountProfileRecord([], org), null);
	});

	for (const status of [403, 404]) {
		test(`http ${status} says the profile is not available, without a record`, async () => {
			const h = harness([], {
				streams: ["account_profile"],
				route: api({ "/api/account": { status } }),
			});
			await collectAnthropicLive(h.ctx);
			assert.deepEqual(h.of("account_profile"), []);
			assert.deepEqual(
				h.skips().map((s) => [s.stream, s.reason]),
				[["account_profile", "not_available"]],
			);
			assert.deepEqual(h.states("account_profile"), []);
		});
	}

	test("http 401 fails the run as signed out", async () => {
		const h = harness([], {
			streams: ["account_profile"],
			route: api({ "/api/account": { status: 401 } }),
		});
		await assert.rejects(
			collectAnthropicLive(h.ctx),
			/anthropic_live_auth_failed/,
		);
		assert.deepEqual(h.of("account_profile"), []);
	});

	test("a server error or an unreadable body is a retryable skip", async () => {
		for (const [response, reason] of [
			[{ status: 503 }, "http_error"],
			[{ status: 200, body: ["not", "an", "account"] }, "parse_error"],
		] as const) {
			const h = harness([], {
				streams: ["account_profile"],
				route: api({ "/api/account": response }),
			});
			await collectAnthropicLive(h.ctx);
			const [skip] = h.skips() as unknown as Array<{
				reason: string;
				recovery_hint: { retryable: boolean };
			}>;
			assert.equal(skip?.reason, reason);
			assert.equal(skip?.recovery_hint.retryable, true);
			assert.deepEqual(h.of("account_profile"), []);
		}
	});
});

describe("projects and project_documents", () => {
	test("read every project with its documents, with the export's fields and ids", async () => {
		const h = harness([], {
			streams: PROFILE_PROJECT_STREAMS,
			route: api(),
		});
		await collectAnthropicLive(h.ctx);
		assert.deepEqual(h.ids("projects"), [P1, P2]);
		assert.deepEqual(
			h.ids("project_documents"),
			DOCS.map((d) => String(d.uuid)),
		);
		for (const record of h.of("projects"))
			assert.equal(validateExportRecord("projects", record).ok, true);
		for (const record of h.of("project_documents")) {
			assert.equal(validateExportRecord("project_documents", record).ok, true);
			assert.equal(record.project_id, P1);
			assert.equal(typeof record.filename, "string");
			assert.equal(typeof record.content, "string");
		}
		const [first, second] = h.of("projects");
		assert.equal((first?.raw_docs as unknown[]).length, DOCS.length);
		assert.deepEqual(second?.raw_docs, []);
		assert.deepEqual(h.skips(), []);
		assert.equal(h.states("projects").length, 1);
		assert.equal(h.states("project_documents").length, 1);
		assert.equal(coverage(h, "projects").length, 1);
		assert.equal(coverage(h, "project_documents").length, 1);
	});

	test("give the same records the export parser gives for the same project", () => {
		const raw = { ...PROJECT_DETAIL, ...PROJECT_LIST[0] };
		const live = buildProjectRecord(raw, DOCS);
		const exported = parseExportProject({
			...raw,
			docs: DOCS.map(({ file_name, ...doc }) => ({ ...doc, filename: file_name })),
		});
		assert.ok(live && exported);
		assert.deepEqual({ ...live }, { ...exported.project });
		assert.deepEqual(
			DOCS.map((doc) => ({ ...buildProjectDocumentRecord(doc, String(raw.uuid)) })),
			exported.documents.map((doc) => ({ ...doc })),
		);
	});

	test("an account with no projects reports both streams complete and empty", async () => {
		const h = harness([], {
			streams: ["projects", "project_documents"],
			route: api({ [`${O}/projects`]: { status: 200, body: [] } }),
		});
		await collectAnthropicLive(h.ctx);
		assert.deepEqual(h.records, []);
		assert.deepEqual(h.skips(), []);
		assert.equal(h.states("projects").length, 1);
		assert.equal(h.states("project_documents").length, 1);
		assert.equal(coverage(h, "projects").length, 1);
	});

	for (const status of [403, 404]) {
		test(`a project list http ${status} says projects are not available`, async () => {
			const h = harness([], {
				streams: ["projects", "project_documents"],
				route: api({ [`${O}/projects`]: { status } }),
			});
			await collectAnthropicLive(h.ctx);
			assert.deepEqual(h.records, []);
			const skips = h.skips() as unknown as Array<{
				stream: string;
				reason: string;
				recovery_hint: { retryable: boolean };
			}>;
			assert.deepEqual(
				skips.map((s) => [s.stream, s.reason, s.recovery_hint.retryable]),
				[
					["projects", "not_available", false],
					["project_documents", "not_available", false],
				],
			);
			assert.deepEqual(h.states("projects"), []);
		});
	}

	test("a project list http 401 fails the run as signed out", async () => {
		const h = harness([], {
			streams: ["projects"],
			route: api({ [`${O}/projects`]: { status: 401 } }),
		});
		await assert.rejects(
			collectAnthropicLive(h.ctx),
			/anthropic_live_auth_failed/,
		);
	});

	test("a document read 401 fails the run as signed out", async () => {
		const h = harness([], {
			streams: ["project_documents"],
			route: api({ [`${O}/projects/${P2}/docs`]: { status: 401 } }),
		});
		await assert.rejects(
			collectAnthropicLive(h.ctx),
			/anthropic_live_auth_failed/,
		);
		assert.deepEqual(h.records, []);
	});

	for (const [label, path, status] of [
		["a project's documents fail with http 500", `/docs`, 500],
		["a listed project's detail is gone (http 404)", "", 404],
		["a project's documents are refused (http 403)", `/docs`, 403],
	] as const) {
		test(`${label}: nothing is emitted and the next run retries`, async () => {
			const h = harness([], {
				streams: ["projects", "project_documents"],
				route: api({ [`${O}/projects/${P2}${path}`]: { status } }),
			});
			await collectAnthropicLive(h.ctx);
			// P1 was read before P2 failed; it is not emitted as a partial inventory.
			assert.deepEqual(h.records, []);
			const skips = h.skips() as unknown as Array<{
				reason: string;
				recovery_hint: { retryable: boolean };
			}>;
			assert.deepEqual(
				skips.map((s) => [s.reason, s.recovery_hint.retryable]),
				[
					["http_error", true],
					["http_error", true],
				],
			);
			assert.deepEqual(h.states("projects"), []);
			assert.deepEqual(h.states("project_documents"), []);
		});
	}

	test("an unreadable list or document list is a retryable parse error", async () => {
		for (const overrides of [
			{ [`${O}/projects`]: { status: 200, body: { projects: [] } } },
			{ [`${O}/projects`]: { status: 200, body: [{ name: "no id" }] } },
			{ [`${O}/projects/${P1}/docs`]: { status: 200, body: null } },
		]) {
			const h = harness([], { streams: ["projects"], route: api(overrides) });
			await collectAnthropicLive(h.ctx);
			assert.deepEqual(h.records, []);
			assert.deepEqual(
				h.skips().map((s) => s.reason),
				["parse_error"],
			);
		}
	});

	test("projects alone still copy each project's documents into raw_docs", async () => {
		const h = harness([], { streams: ["projects"], route: api() });
		await collectAnthropicLive(h.ctx);
		assert.equal(
			(h.of("projects")[0]?.raw_docs as unknown[]).length,
			DOCS.length,
		);
		assert.deepEqual(h.of("project_documents"), []);
		assert.deepEqual(h.states("project_documents"), []);
	});

	for (const [label, response] of [
		["fails with http 500", { status: 500 }],
		["makes no project record", { status: 200, body: { uuid: null } }],
	] as const) {
		test(`documents alone do not read the project's detail, so one that ${label} holds nothing back`, async () => {
			const h = harness([], {
				streams: ["project_documents"],
				route: api({ [`${O}/projects/${P2}`]: response }),
			});
			await collectAnthropicLive(h.ctx);
			assert.deepEqual(h.skips(), []);
			assert.deepEqual(
				h.ids("project_documents"),
				DOCS.map((d) => String(d.uuid)),
			);
			assert.equal(h.states("project_documents").length, 1);
			assert.equal(coverage(h, "project_documents").length, 1);
			assert.equal(
				h.calls.some((call) => call.endsWith(`/projects/${P2}`)),
				false,
			);
		});
	}

	test("document text over the inline cap is left absent, never cut, and counted", () => {
		const doc = { ...DOCS[0], content: "\u0000".repeat(2_000_000) };
		const record = buildProjectDocumentRecord(doc, P1);
		assert.ok(record);
		assert.equal("content" in record, false);
		assert.equal(omissionsOf(record).noBlobStore, 1);
		const project = buildProjectRecord(PROJECT_LIST[0], [doc]);
		assert.equal(
			"content" in ((project?.raw_docs as Record<string, unknown>[])[0] ?? {}),
			false,
		);
	});

	test("a time window keeps only records created in it and claims no whole-stream coverage", async () => {
		const h = harness([], {
			streams: ["projects", "project_documents"],
			scopes: {
				projects: { time_range: { since: "2999-01-01T00:00:00Z" } },
			},
			route: api(),
		});
		await collectAnthropicLive(h.ctx);
		assert.deepEqual(h.of("projects"), []);
		assert.equal(h.of("project_documents").length, DOCS.length);
		assert.equal(coverage(h, "projects").length, 0);
		assert.equal(coverage(h, "project_documents").length, 1);
	});
});

describe("a failing conversation list does not take the independent streams with it", () => {
	const ALL = [...PROFILE_PROJECT_STREAMS, "conversations", "messages"];
	for (const [label, response] of [
		["a server error", { status: 503 }],
		["a body that is not a list", { status: 200, body: { error: "oops" } }],
	] as const) {
		test(`${label} fails only the chat streams, retryably`, async () => {
			const h = harness([], {
				streams: ALL,
				route: api({ [`${O}/chat_conversations`]: response }),
			});
			await collectAnthropicLive(h.ctx);
			assert.equal(h.of("account_profile").length, 1);
			assert.deepEqual(h.ids("projects"), [P1, P2]);
			assert.equal(h.ids("project_documents").length, DOCS.length);
			assert.deepEqual(h.failures.map((f) => [f.stream, f.retryable]).sort(), [
				["conversations", true],
				["messages", true],
			]);
			assert.deepEqual(h.states("conversations"), []);
			assert.deepEqual(h.states("messages"), []);
		});
	}

	test("a rate limit on the list still fails the run", async () => {
		const h = harness([], {
			streams: ALL,
			route: api({ [`${O}/chat_conversations`]: { status: 429 } }),
		});
		await assert.rejects(
			collectAnthropicLive(h.ctx),
			/anthropic_live_list_failed: http 429/,
		);
	});

	test("an auth failure on the list still fails the run as signed out", async () => {
		const h = harness([], {
			streams: ALL,
			route: api({ [`${O}/chat_conversations`]: { status: 401 } }),
		});
		await assert.rejects(
			collectAnthropicLive(h.ctx),
			/anthropic_live_auth_failed/,
		);
	});
});
