// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { buildFullScanCoverageMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import { databasesSchema } from "./schemas.ts";

const toyDatabaseMetadata = {
	id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
	title: "Invented table",
	parent_type: null,
	parent_id: null,
	url: null,
	archived: null,
	created_time: null,
	last_edited_time: null,
	property_names: [],
};

test("Notion database metadata preserves dashed and compact ID spellings", () => {
	for (const id of [
		toyDatabaseMetadata.id,
		toyDatabaseMetadata.id.replaceAll("-", ""),
	]) {
		assert.equal(databasesSchema.parse({ ...toyDatabaseMetadata, id }).id, id);
	}
});

test("Notion database metadata preserves property label order and Unicode", () => {
	const labels = ["Zebra", "Café", "alpha"];
	const row = databasesSchema.parse({
		...toyDatabaseMetadata,
		property_names: labels,
	});
	assert.deepEqual(row.property_names, labels);
});

test("Notion full-scan coverage records the enumerated boundary, including empty", () => {
	assert.deepEqual(buildFullScanCoverageMessage("pages", 0), {
		type: "DETAIL_COVERAGE",
		reference_only: true,
		whole_stream: true,
		stream: "pages",
		state_stream: "pages",
		required_keys: [],
		hydrated_keys: [],
		considered: 0,
		covered: 0,
	});
	assert.deepEqual(buildFullScanCoverageMessage("databases", 162), {
		type: "DETAIL_COVERAGE",
		reference_only: true,
		whole_stream: true,
		stream: "databases",
		state_stream: "databases",
		required_keys: [],
		hydrated_keys: [],
		considered: 162,
		covered: 162,
	});
});

import {
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";

const ENTRYPOINT = connectorEntrypoint("notion");
const PAGE_ID = "11111111-1111-4111-8111-111111111111";
const DATABASE_ID = "22222222-2222-4222-8222-222222222222";
const ACTOR_ID = "33333333-3333-4333-8333-333333333333";

function protocolMessagesFor(
	messages: readonly EmittedMessage[],
	type: EmittedMessage["type"],
): EmittedMessage[] {
	return messages.filter((message) => message.type === type);
}

function lastDone(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "DONE" }> {
	const done = messages.findLast(
		(message): message is Extract<EmittedMessage, { type: "DONE" }> =>
			message.type === "DONE",
	);
	assert.ok(done, "connector emits DONE");
	return done;
}

async function runRealNotionConnector(
	mode:
		| "complete"
		| "provider_failure"
		| "contradictory_pagination"
		| "malformed_success"
		| "verified_empty"
		| "terminal_page_with_cursor"
		| "first_visible"
		| "cut_body"
		| "web_page_body"
		| "unauthorized_unreadable"
		| "break_after_pages",
	state: Record<string, unknown> = {},
) {
	const harnessDir = await mkdtemp(join(tmpdir(), "pdpp-notion-protocol-"));
	const wrapperPath = join(harnessDir, "notion-wrapper.mjs");
	const entrypointUrl = pathToFileURL(ENTRYPOINT).href;
	await writeFile(
		wrapperPath,
		`
const mode = ${JSON.stringify(mode)};
const unreadable = (status) => ({
  status,
  headers: new Headers(),
  text: async () => { throw new Error("invented cut"); },
});
globalThis.fetch = async (input, init) => {
  if (mode === "cut_body") return unreadable(200);
  if (mode === "unauthorized_unreadable") return unreadable(401);
  if (mode === "web_page_body") {
    return new Response("<html>invented-proxy-marker</html>", { status: 200, headers: { "content-type": "text/html" } });
  }
  if (String(input).includes("/blocks/")) {
    return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (mode === "provider_failure") {
    return new Response(JSON.stringify({ message: "bounded mock provider failure" }), { status: 503 });
  }
  if (String(input).includes("/databases/")) {
    return new Response(JSON.stringify({
      id: ${JSON.stringify(DATABASE_ID)},
      object: "database",
      parent: { type: "workspace", workspace: true },
      title: [{ plain_text: "Bounded database" }],
      url: "https://www.notion.so/${DATABASE_ID}",
      in_trash: false,
      created_time: "2026-08-10T00:00:00.000Z",
      last_edited_time: "2026-08-10T01:00:00.000Z"
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  const body = JSON.parse(init?.body ?? "{}");
  const object = body.filter?.value;
  const isPage = object === "page";
  if (mode === "break_after_pages" && object === "data_source") {
    return unreadable(200);
  }
  if (body.filter?.in_trash) {
    return new Response(JSON.stringify({ results: [], has_more: false, next_cursor: null }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (mode === "malformed_success" || mode === "verified_empty") {
    const page = mode === "verified_empty" ? { results: [], has_more: false, next_cursor: null } : {};
    return new Response(JSON.stringify(page), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (mode === "contradictory_pagination" && isPage) {
    return new Response(JSON.stringify({
      has_more: true,
      next_cursor: null,
      results: []
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (mode === "terminal_page_with_cursor" && isPage) {
    return new Response(JSON.stringify({
      has_more: false,
      next_cursor: "synthetic-next",
      results: []
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(JSON.stringify({
    has_more: false,
    next_cursor: null,
    results: isPage
      ? [
          {
            id: ${JSON.stringify(PAGE_ID)},
            object: "page",
            parent: { type: "workspace", workspace: true },
            properties: { Name: { type: "title", title: [{ plain_text: "Bounded page" }] } },
            url: "https://www.notion.so/${PAGE_ID}",
            archived: false,
            created_time: "2026-08-12T00:00:00.000Z",
            last_edited_time: "2026-08-12T01:00:00.000Z",
            created_by: { id: ${JSON.stringify(ACTOR_ID)} },
            last_edited_by: { id: ${JSON.stringify(ACTOR_ID)} }
          },
          {
            id: "44444444-4444-4444-8444-444444444444",
            object: "page",
            parent: { type: "workspace", workspace: true },
            properties: { Name: { type: "title", title: [{ plain_text: "Second bounded page" }] } },
            url: "https://www.notion.so/44444444444444444444444444444444",
            archived: false,
            created_time: "2026-08-11T00:00:00.000Z",
            last_edited_time: "2026-08-11T01:00:00.000Z",
            created_by: { id: ${JSON.stringify(ACTOR_ID)} },
            last_edited_by: { id: ${JSON.stringify(ACTOR_ID)} }
          }
        ]
      : [
          {
            id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            object: "data_source",
            parent: { type: "database_id", database_id: ${JSON.stringify(DATABASE_ID)} },
            database_parent: { type: "workspace", workspace: true },
            title: [{ plain_text: "Bounded database" }],
            properties: { Name: { type: "title" } },
            url: "https://www.notion.so/${DATABASE_ID}",
            archived: false,
            created_time: "2026-08-10T00:00:00.000Z",
            last_edited_time: "2026-08-10T01:00:00.000Z"
          }
        ]
  }, (key, value) => key === "results" && mode === "first_visible" && isPage ? value.slice(0, 1) : value),
    { status: 200, headers: { "content-type": "application/json" } });
};
await import(${JSON.stringify(entrypointUrl)});
`,
		"utf8",
	);

	try {
		return await runConnectorProtocolSubprocess({
			allowFailedDone: mode !== "complete",
			cwd: PACKAGE_ROOT,
			entrypoint: wrapperPath,
			env: { NOTION_API_TOKEN: "bounded-test-token" },
			start: {
				scope: { streams: [{ name: "pages" }, { name: "databases" }] },
				state,
				type: "START",
			},
		});
	} finally {
		await rm(harnessDir, { force: true, recursive: true });
	}
}

test("a newly visible page older than the saved watermark", async () => {
	const first = await runRealNotionConnector("first_visible");
	assert.equal(first.code, 0);
	const prior = first.messages.find(
		(m) => m.type === "STATE" && m.stream === "pages",
	);
	assert.ok(prior && prior.type === "STATE");
	assert.equal(
		(prior.cursor as { last_edited_time?: string }).last_edited_time,
		"2026-08-12T01:00:00.000Z",
	);
	const second = await runRealNotionConnector("complete", {
		pages: prior.cursor,
	});
	assert.equal(second.code, 0);
	const emitted = second.messages.flatMap((m) =>
		m.type === "RECORD" && m.stream === "pages" ? [m.data.id] : [],
	);
	assert.deepEqual(emitted, ["44444444-4444-4444-8444-444444444444"]);
	const coverage = second.messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "pages",
	);
	assert.ok(coverage && coverage.type === "DETAIL_COVERAGE");
	assert.equal(coverage.covered, 2);
});

test("real Notion connector distinguishes malformed success from verified empty search", async () => {
	const malformed = await runRealNotionConnector("malformed_success");
	assert.equal(malformed.code, 1);
	assert.equal(lastDone(malformed.messages).status, "failed");
	assert.equal(
		protocolMessagesFor(malformed.messages, "DETAIL_COVERAGE").length,
		0,
	);
	assert.equal(protocolMessagesFor(malformed.messages, "STATE").length, 0);

	const empty = await runRealNotionConnector("verified_empty");
	assert.equal(empty.code, 0);
	assert.equal(
		protocolMessagesFor(empty.messages, "DETAIL_COVERAGE").length,
		2,
	);
	assert.equal(protocolMessagesFor(empty.messages, "STATE").length, 2);
});

test("real Notion connector fails closed when has_more is true without a cursor", async () => {
	const result = await runRealNotionConnector("contradictory_pagination");
	assert.equal(
		result.code,
		1,
		"a contradictory pagination response fails the run",
	);
	assert.equal(
		protocolMessagesFor(result.messages, "DETAIL_COVERAGE").length,
		0,
	);
	assert.equal(protocolMessagesFor(result.messages, "STATE").length, 0);
	assert.equal(lastDone(result.messages).status, "failed");
});

test("real Notion connector fails closed when a terminal page supplies a cursor", async () => {
	const result = await runRealNotionConnector("terminal_page_with_cursor");
	assert.equal(result.code, 1, "a terminal page with a cursor fails the run");
	assert.equal(
		protocolMessagesFor(result.messages, "DETAIL_COVERAGE").length,
		0,
	);
	assert.equal(protocolMessagesFor(result.messages, "STATE").length, 0);
	assert.equal(lastDone(result.messages).status, "failed");
});

test("real Notion connector protocol emits coverage and STATE after complete pages/databases enumeration", async () => {
	const result = await runRealNotionConnector("complete");
	assert.equal(result.code, 0);

	const coverages = protocolMessagesFor(result.messages, "DETAIL_COVERAGE");
	const states = protocolMessagesFor(result.messages, "STATE");
	for (const [stream, considered] of [
		["pages", 2],
		["databases", 1],
	] as const) {
		const coverage = coverages.find(
			(message) =>
				message.type === "DETAIL_COVERAGE" && message.stream === stream,
		);
		assert.ok(
			coverage && coverage.type === "DETAIL_COVERAGE",
			`${stream} DETAIL_COVERAGE is on the wire`,
		);
		assert.equal(coverage.state_stream, stream);
		assert.equal(coverage.considered, considered);
		assert.equal(coverage.covered, considered);
		assert.deepEqual(coverage.required_keys, []);
		assert.deepEqual(coverage.hydrated_keys, []);

		const state = states.find(
			(message) => message.type === "STATE" && message.stream === stream,
		);
		assert.ok(
			state && state.type === "STATE",
			`${stream} STATE is on the wire`,
		);
		assert.ok(state.cursor && typeof state.cursor === "object");
	}
	assert.equal(
		lastDone(result.messages).status,
		"succeeded",
		"complete enumeration succeeds",
	);
});

test("real Notion connector protocol emits no coverage proof or STATE when provider enumeration fails", async () => {
	const result = await runRealNotionConnector("provider_failure");
	assert.equal(
		result.code,
		1,
		"failed connector exits with its normal failed-run status",
	);
	assert.equal(
		protocolMessagesFor(result.messages, "DETAIL_COVERAGE").length,
		0,
	);
	assert.equal(protocolMessagesFor(result.messages, "STATE").length, 0);
	const done = lastDone(result.messages);
	assert.equal(done.status, "failed");
	// The mock answers 503: an outage passes, so the next sync tries again.
	assert.equal(done.error?.retryable, true);
	assert.equal(
		done.error?.message,
		"Notion did not respond, and the next sync will try again.",
	);
});

test("real Notion connector: a cut-off or web-page answer is tried again", async () => {
	for (const mode of ["cut_body", "web_page_body"] as const) {
		const result = await runRealNotionConnector(mode);
		assert.equal(result.code, 1, mode);
		const done = lastDone(result.messages);
		assert.equal(done.status, "failed", mode);
		assert.equal(done.error?.retryable, true, mode);
		assert.equal(done.error?.recovery_hint, "retry_by_runtime", mode);
		assert.equal(
			done.error?.message,
			"Notion did not respond, and the next sync will try again.",
			mode,
		);
		assert.equal(protocolMessagesFor(result.messages, "STATE").length, 0, mode);
	}
});

test("real Notion connector: a break after the pages keeps their records and does not move the next position", async () => {
	const result = await runRealNotionConnector("break_after_pages", {
		databases: {
			last_edited_time: "2026-01-01T00:00:00.000Z",
			delivered_edits: {},
		},
	});
	assert.equal(result.code, 1);
	const emitted = result.messages.flatMap((m) =>
		m.type === "RECORD" && m.stream === "pages" ? [m.data.id] : [],
	);
	assert.deepEqual(emitted, [
		PAGE_ID,
		"44444444-4444-4444-8444-444444444444",
	]);
	const stateStreams = protocolMessagesFor(result.messages, "STATE").flatMap(
		(m) => (m.type === "STATE" ? [m.stream] : []),
	);
	assert.deepEqual(stateStreams, ["pages"]);
	const done = lastDone(result.messages);
	assert.equal(done.error?.retryable, true);
	assert.equal(
		done.error?.message,
		"Notion did not respond, and the next sync will try again.",
	);
});

test("real Notion connector: a refused token with an unreadable body still asks for a new token", async () => {
	const result = await runRealNotionConnector("unauthorized_unreadable");
	assert.equal(result.code, 1);
	const done = lastDone(result.messages);
	assert.equal(done.error?.retryable, false);
	assert.equal(done.error?.recovery_hint, "refresh_credentials");
	assert.equal(
		done.error?.message,
		"Notion did not accept the integration token, so add a new one.",
	);
});

test("real Notion connector: a web-page answer is quoted nowhere", async () => {
	const result = await runRealNotionConnector("web_page_body");
	assert.equal(result.code, 1);
	assert.ok(
		!JSON.stringify(result.messages).includes("invented-proxy-marker"),
		"no part of the web page reaches the run messages",
	);
});

const fictionalSummary = {
	id: "00000000-0000-4000-8000-000000000001",
	parent_type: null,
	parent_id: null,
	title: "Fixture notebook",
	url: null,
	archived: null,
	created_time: null,
	last_edited_time: "2026-10-01T12:00:00.000Z",
	body_text: null,
};

test("Notion page validation identifies a malformed edit timestamp", async () => {
	const { validateRecord } = await import("./schemas.ts");
	const page = {
		...fictionalSummary,
		object: "page",
		created_by_id: null,
		last_edited_by_id: null,
	};
	assert.ok(validateRecord("pages", page).ok);

	const result = validateRecord("pages", {
		...page,
		last_edited_time: "not-a-timestamp",
	});
	if (result.ok) assert.fail("expected malformed timestamp to be rejected");
	assert.deepEqual(
		result.issues.map((issue) => issue.path),
		["last_edited_time"],
	);
});

test("Notion database validation identifies a scalar property-name list", async () => {
	const { validateRecord } = await import("./schemas.ts");
	const database = { ...fictionalSummary, property_names: ["Fixture column"] };
	assert.ok(validateRecord("databases", database).ok);

	const result = validateRecord("databases", {
		...database,
		property_names: "Fixture column",
	});
	if (result.ok) assert.fail("expected scalar property names to be rejected");
	assert.deepEqual(
		result.issues.map((issue) => issue.path),
		["property_names"],
	);
});

// --- Page body text (blocks) acceptance -------------------------------------
// Fake Notion API: search returns the given pages; GET
// /blocks/{id}/children returns the scenario's canned block pages per block
// id (successive requests walk the array, so cursor paging is exercised), or
// an HTTP status. Every block request URL is appended to a log file the test
// reads back, so "no block requests" is asserted from evidence, not absence
// of output.

interface BlockPage {
	has_more: boolean;
	next_cursor: string | null;
	results: unknown[];
}

type BlockScenario = Record<
	string,
	| BlockPage[]
	| { status: number }
	// Endless listing: every request returns another page, its cursor taken
	// in turn from this list (so ["A", "A"] repeats A, ["A", "B"] cycles).
	| { cycle: string[] }
	// One block page of this many paragraphs, to size a valid tree past any
	// engine argument-count ceiling without a huge fixture.
	| { generate: number }
>;

function notionPage(id: string, title: string, edited: string) {
	return {
		id,
		object: "page",
		parent: { type: "workspace", workspace: true },
		properties: { Name: { type: "title", title: [{ plain_text: title }] } },
		url: `https://www.notion.so/${id.replaceAll("-", "")}`,
		archived: false,
		created_time: "2026-08-12T00:00:00.000Z",
		last_edited_time: edited,
		created_by: { id: ACTOR_ID },
		last_edited_by: { id: ACTOR_ID },
	};
}

function textBlock(
	id: string,
	type: string,
	text: string,
	hasChildren = false,
) {
	return {
		id,
		object: "block",
		type,
		has_children: hasChildren,
		[type]: { rich_text: [{ type: "text", plain_text: text }] },
	};
}

async function runNotionPagesScenario(
	pages: unknown[],
	blocks: BlockScenario,
	state: Record<string, unknown> = {},
	serverDate?: string,
) {
	const harnessDir = await mkdtemp(join(tmpdir(), "pdpp-notion-blocks-"));
	const wrapperPath = join(harnessDir, "notion-wrapper.mjs");
	const logPath = join(harnessDir, "block-requests.log");
	await writeFile(logPath, "", "utf8");
	await writeFile(
		wrapperPath,
		`
import { appendFileSync } from "node:fs";
const pages = ${JSON.stringify(pages)};
const blocks = ${JSON.stringify(blocks)};
const serverDate = ${JSON.stringify(serverDate)};
const counts = {};
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const blockMatch = url.match(/\\/blocks\\/([^/]+)\\/children/);
  if (blockMatch) {
    appendFileSync(${JSON.stringify(logPath)}, url + "\\n");
    const id = decodeURIComponent(blockMatch[1]);
    const entry = blocks[id];
    if (!entry) {
      return new Response(JSON.stringify({ message: "unknown block id" }), { status: 404 });
    }
    const index = counts[id] ?? 0;
    counts[id] = index + 1;
    if (!Array.isArray(entry) && entry.generate !== undefined) {
      const results = Array.from({ length: entry.generate }, (_, i) => ({
        id: "generated-" + i, object: "block", type: "paragraph", has_children: false,
        paragraph: { rich_text: [{ type: "text", plain_text: "line " + i }] },
      }));
      return new Response(JSON.stringify({ has_more: false, next_cursor: null, results }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (!Array.isArray(entry) && entry.cycle) {
      if (index >= 40) {
        return new Response(JSON.stringify({ message: "listing never ended" }), { status: 500 });
      }
      return new Response(JSON.stringify({
        has_more: true,
        next_cursor: entry.cycle[index % entry.cycle.length],
        results: [{ id: "c" + index, object: "block", type: "paragraph", has_children: false, paragraph: { rich_text: [{ type: "text", plain_text: "cycle " + index }] } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (!Array.isArray(entry)) {
      return new Response(JSON.stringify({ message: "bounded block failure" }), { status: entry.status });
    }
    const page = entry[index];
    if (!page) {
      return new Response(JSON.stringify({ message: "block page out of range" }), { status: 500 });
    }
    return new Response(JSON.stringify(page), { status: 200, headers: { "content-type": "application/json", ...(serverDate ? { date: serverDate } : {}) } });
  }
  const body = JSON.parse(init?.body ?? "{}");
  const isPage = body.filter?.value === "page" && !body.filter.in_trash;
  return new Response(JSON.stringify({
    has_more: false,
    next_cursor: null,
    results: isPage ? pages : [],
  }), { status: 200, headers: { "content-type": "application/json" } });
};
await import(${JSON.stringify(pathToFileURL(ENTRYPOINT).href)});
`,
		"utf8",
	);
	try {
		const result = await runConnectorProtocolSubprocess({
			cwd: PACKAGE_ROOT,
			entrypoint: wrapperPath,
			env: { NOTION_API_TOKEN: "bounded-test-token" },
			start: { scope: { streams: [{ name: "pages" }] }, state, type: "START" },
		});
		const { readFile } = await import("node:fs/promises");
		const log = await readFile(logPath, "utf8");
		return {
			...result,
			blockRequests: log.split("\n").filter(Boolean),
		};
	} finally {
		await rm(harnessDir, { force: true, recursive: true });
	}
}

function pageRecords(messages: readonly EmittedMessage[]) {
	return messages.flatMap((m) =>
		m.type === "RECORD" && m.stream === "pages" ? [m.data] : [],
	);
}

const TOGGLE_ID = "55555555-5555-4555-8555-555555555555";

function richPageScenario() {
	const pages = [notionPage(PAGE_ID, "Rich page", "2026-08-12T01:00:00.000Z")];
	const blocks: BlockScenario = {
		[PAGE_ID]: [
			{
				has_more: false,
				next_cursor: null,
				results: [
					textBlock("b1", "heading_1", "Heading"),
					textBlock("b2", "paragraph", "First paragraph."),
					textBlock(TOGGLE_ID, "toggle", "Toggle label", true),
					textBlock("b3", "paragraph", "Second paragraph."),
				],
			},
		],
		// The toggle's children span two block pages.
		[TOGGLE_ID]: [
			{
				has_more: true,
				next_cursor: "toggle-cursor-2",
				results: [textBlock("b4", "paragraph", "Inside toggle one.")],
			},
			{
				has_more: false,
				next_cursor: null,
				results: [textBlock("b5", "paragraph", "Inside toggle two.")],
			},
		],
	};
	return { pages, blocks };
}

test("a page carries its block text in reading order, descending into toggles across block pages", async () => {
	const { pages, blocks } = richPageScenario();
	const result = await runNotionPagesScenario(pages, blocks);
	assert.equal(result.code, 0);
	const records = pageRecords(result.messages);
	assert.equal(records.length, 1);
	assert.equal(
		records[0]?.body_text,
		[
			"Heading",
			"First paragraph.",
			"Toggle label",
			"Inside toggle one.",
			"Inside toggle two.",
			"Second paragraph.",
		].join("\n"),
	);
	// Full cursor paging: the toggle children were read in two requests, the
	// second carrying the cursor the first returned.
	const toggleRequests = result.blockRequests.filter((u) =>
		u.includes(`/blocks/${TOGGLE_ID}/children`),
	);
	assert.equal(toggleRequests.length, 2);
	assert.ok(toggleRequests[1]?.includes("start_cursor=toggle-cursor-2"));
	const coverage = result.messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "pages",
	);
	assert.ok(coverage && coverage.type === "DETAIL_COVERAGE");
	assert.equal(coverage.considered, 1);
	assert.equal(coverage.covered, 1);
});

test("a second run with no edits makes no block requests", async () => {
	const { pages, blocks } = richPageScenario();
	const first = await runNotionPagesScenario(pages, blocks);
	assert.equal(first.code, 0);
	assert.ok(first.blockRequests.length > 0);
	const state = first.messages.find(
		(m) => m.type === "STATE" && m.stream === "pages",
	);
	assert.ok(state && state.type === "STATE");
	const second = await runNotionPagesScenario(pages, blocks, {
		pages: state.cursor,
	});
	assert.equal(second.code, 0);
	assert.deepEqual(second.blockRequests, []);
	// Unchanged page is suppressed, yet the stream still reads fully covered.
	assert.deepEqual(pageRecords(second.messages), []);
	const coverage = second.messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "pages",
	);
	assert.ok(coverage && coverage.type === "DETAIL_COVERAGE");
	assert.equal(coverage.considered, 1);
	assert.equal(coverage.covered, 1);
});

test("a 403 on one page's blocks emits no row for it and leaves the stream incomplete while other pages keep their text", async () => {
	const otherId = "44444444-4444-4444-8444-444444444444";
	const pages = [
		notionPage(PAGE_ID, "Forbidden page", "2026-08-12T01:00:00.000Z"),
		notionPage(otherId, "Readable page", "2026-08-12T02:00:00.000Z"),
	];
	const blocks: BlockScenario = {
		[PAGE_ID]: { status: 403 },
		[otherId]: [
			{
				has_more: false,
				next_cursor: null,
				results: [textBlock("b9", "paragraph", "Readable body.")],
			},
		],
	};
	const result = await runNotionPagesScenario(pages, blocks);
	assert.equal(
		result.code,
		0,
		"one page's block failure does not fail the run",
	);
	const records = pageRecords(result.messages);
	assert.equal(
		records.find((r) => r.id === PAGE_ID),
		undefined,
		"an unread page must not overwrite whatever text is already stored",
	);
	assert.equal(records.length, 1);
	const readable = records.find((r) => r.id === otherId);
	assert.equal(readable?.body_text, "Readable body.");
	const coverage = result.messages.find(
		(m) => m.type === "DETAIL_COVERAGE" && m.stream === "pages",
	);
	assert.ok(coverage && coverage.type === "DETAIL_COVERAGE");
	assert.equal(coverage.considered, 2);
	assert.equal(coverage.covered, 1, "unread page is not covered");
	assert.equal(coverage.gap_keys, undefined, "the server takes no gap that is not required");
	const gap = result.messages.find((m) => m.type === "DETAIL_GAP");
	assert.ok(gap && gap.type === "DETAIL_GAP");
	assert.equal(gap.record_key, PAGE_ID);
	// The failed page is retried next run even though nothing was edited:
	// its edit stamp was not stored as read.
	const state = result.messages.find(
		(m) => m.type === "STATE" && m.stream === "pages",
	);
	assert.ok(state && state.type === "STATE");
	const retry = await runNotionPagesScenario(pages, blocks, {
		pages: state.cursor,
	});
	assert.ok(
		retry.blockRequests.some((u) => u.includes(`/blocks/${PAGE_ID}/children`)),
		"failed page's blocks are read again next run",
	);
	assert.ok(
		!retry.blockRequests.some((u) => u.includes(`/blocks/${otherId}/children`)),
		"readable unchanged page costs no block request",
	);
});

test("the diagnostic watermark passes a repaired page even when a newer page was delivered while it was failing", async () => {
	const newerId = "44444444-4444-4444-8444-444444444444";
	const olderEdited = "2026-08-12T05:00:00.000Z";
	const newerEdited = "2026-08-12T10:00:00.000Z";
	const pages = [
		notionPage(PAGE_ID, "Older page", olderEdited),
		notionPage(newerId, "Newer page", newerEdited),
	];
	const readable = (text: string) => [
		{
			has_more: false,
			next_cursor: null,
			results: [textBlock(`b-${text}`, "paragraph", text)],
		},
	];
	const partial = await runNotionPagesScenario(pages, {
		[PAGE_ID]: { status: 403 },
		[newerId]: readable("newer"),
	});
	const partialState = stateOf(partial.messages);
	assert.ok(partialState.delivered_edits[newerId], "newer page was delivered");
	assert.equal(
		partialState.last_edited_time,
		null,
		"the watermark cannot pass the unread older page",
	);
	const repaired = await runNotionPagesScenario(
		pages,
		{ [PAGE_ID]: readable("older"), [newerId]: readable("newer") },
		{ pages: partialState },
	);
	assert.equal(
		stateOf(repaired.messages).last_edited_time,
		newerEdited,
		"the unchanged newer page's edit time counts once the older page reads",
	);
});

function stateOf(messages: readonly EmittedMessage[]) {
	const state = messages.find(
		(m) => m.type === "STATE" && m.stream === "pages",
	);
	assert.ok(state && state.type === "STATE");
	return state.cursor as {
		delivered_edits: Record<string, string>;
		last_edited_time: string | null;
	};
}

function gapsOf(messages: readonly EmittedMessage[]) {
	return messages.flatMap((m) => (m.type === "DETAIL_GAP" ? [m] : []));
}

test("a failed read after an edit keeps the stored text, reports the gap, and the retry replaces it", async () => {
	const oldBody = [
		{
			has_more: false,
			next_cursor: null,
			results: [textBlock("b1", "paragraph", "Old body.")],
		},
	];
	const first = await runNotionPagesScenario(
		[notionPage(PAGE_ID, "Plan", "2026-08-12T01:00:00.000Z")],
		{ [PAGE_ID]: oldBody },
	);
	assert.equal(pageRecords(first.messages)[0]?.body_text, "Old body.");

	// The page is edited, then one block request fails.
	const edited = [notionPage(PAGE_ID, "Plan", "2026-08-13T01:00:00.000Z")];
	const failed = await runNotionPagesScenario(
		edited,
		{ [PAGE_ID]: { status: 403 } },
		{ pages: stateOf(first.messages) },
	);
	assert.equal(failed.code, 0);
	assert.deepEqual(
		pageRecords(failed.messages),
		[],
		"no replacement row: the old body stays searchable",
	);
	const gaps = gapsOf(failed.messages);
	assert.equal(gaps.length, 1);
	assert.equal(gaps[0]?.record_key, PAGE_ID);
	assert.equal(
		stateOf(failed.messages).delivered_edits[PAGE_ID],
		undefined,
		"the edit is not checkpointed, so the next run retries",
	);

	const retry = await runNotionPagesScenario(
		edited,
		{
			[PAGE_ID]: [
				{
					has_more: false,
					next_cursor: null,
					results: [textBlock("b1", "paragraph", "New body.")],
				},
			],
		},
		{ pages: stateOf(failed.messages) },
	);
	assert.equal(pageRecords(retry.messages)[0]?.body_text, "New body.");
	assert.deepEqual(gapsOf(retry.messages), []);
});

test("a page that is read successfully and is now empty replaces its old text with an empty string", async () => {
	const first = await runNotionPagesScenario(
		[notionPage(PAGE_ID, "Plan", "2026-08-12T01:00:00.000Z")],
		{
			[PAGE_ID]: [
				{
					has_more: false,
					next_cursor: null,
					results: [textBlock("b1", "paragraph", "Old body.")],
				},
			],
		},
	);
	const second = await runNotionPagesScenario(
		[notionPage(PAGE_ID, "Plan", "2026-08-13T01:00:00.000Z")],
		{ [PAGE_ID]: [{ has_more: false, next_cursor: null, results: [] }, { has_more: false, next_cursor: null, results: [] }] },
		{ pages: stateOf(first.messages) },
	);
	assert.equal(pageRecords(second.messages)[0]?.body_text, "");
	assert.equal(second.blockRequests.length, 2);
	assert.deepEqual(gapsOf(second.messages), []);
});

for (const [label, cycle] of [
	["a cursor repeated at once (A to A)", ["A", "A"]],
	["a cursor that returns after another (A to B to A)", ["A", "B", "A"]],
] as const) {
	test(`a block listing with ${label} stops with a retryable gap`, async () => {
		const result = await runNotionPagesScenario(
			[notionPage(PAGE_ID, "Loop", "2026-08-12T01:00:00.000Z")],
			{ [PAGE_ID]: { cycle: [...cycle] } },
		);
		assert.equal(result.code, 0);
		assert.ok(
			result.blockRequests.length <= 4,
			`listing was requested ${result.blockRequests.length} times`,
		);
		assert.deepEqual(pageRecords(result.messages), []);
		const gaps = gapsOf(result.messages);
		assert.equal(gaps.length, 1);
		assert.equal(gaps[0]?.retryable, true);
		assert.equal(gaps[0]?.detail?.class, "block_pagination_cycle");
		assert.equal(stateOf(result.messages).delivered_edits[PAGE_ID], undefined);
	});
}

test("a valid page with a very large child listing is read without an argument-count ceiling", async () => {
	const toggleId = "66666666-6666-4666-8666-666666666666";
	const count = 300_000;
	const result = await runNotionPagesScenario(
		[notionPage(PAGE_ID, "Big", "2026-08-12T01:00:00.000Z")],
		{
			[PAGE_ID]: [
				{
					has_more: false,
					next_cursor: null,
					results: [textBlock(toggleId, "toggle", "Top", true)],
				},
			],
			[toggleId]: { generate: count },
		},
	);
	assert.equal(result.code, 0);
	assert.deepEqual(gapsOf(result.messages), []);
	const body = String(pageRecords(result.messages)[0]?.body_text);
	assert.equal(body.split("\n").length, count + 1);
	assert.ok(body.endsWith(`line ${count - 1}`));
});


test("the real block reader uses the service Date to recheck a same-minute edit", async () => {
	const pages = [notionPage(PAGE_ID, "Plan", "2026-08-12T01:00:00.000Z")];
	const body = (text: string): BlockScenario => ({ [PAGE_ID]: [{
		has_more: false, next_cursor: null, results: [textBlock("b1", "paragraph", text)],
	}] });
	const first = await runNotionPagesScenario(pages, body("First body"), {}, "Wed, 12 Aug 2026 01:00:20 GMT");
	assert.equal(first.code, 0);
	assert.equal(pageRecords(first.messages)[0]?.body_text, "First body");
	const second = await runNotionPagesScenario(pages, body("Second body"), { pages: stateOf(first.messages) }, "Wed, 12 Aug 2026 01:06:00 GMT");
	assert.equal(second.code, 0);
	assert.equal(pageRecords(second.messages)[0]?.body_text, "Second body");
	assert.equal(second.blockRequests.length, 1);
	const third = await runNotionPagesScenario(pages, body("Second body"), { pages: stateOf(second.messages) }, "Wed, 12 Aug 2026 01:07:00 GMT");
	assert.equal(third.code, 0);
	assert.deepEqual(third.blockRequests, []);
});
