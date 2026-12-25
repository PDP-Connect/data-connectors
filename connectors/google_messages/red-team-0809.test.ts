// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Archive pagination, stable recency, and owner-visible error contracts.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	connectorDir,
	connectorEntrypoint,
	packageRoot as PACKAGE_ROOT,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	collect,
	fetchAndParseGmcliMessages,
	GmcliError,
	type GmcliInvoker,
	sortChatsByRecency,
} from "./index.ts";

const ENTRYPOINT = connectorEntrypoint("google_messages");
const FAKE_GMCLI = join(
	connectorDir("google_messages"),
	"fixtures",
	"fake-gmcli.mjs",
);
const INDEX_SOURCE = readFileSync(ENTRYPOINT, "utf8");

function records(
	messages: readonly EmittedMessage[],
	stream: string,
): Record<string, unknown>[] {
	return messages
		.filter(
			(m): m is Extract<EmittedMessage, { type: "RECORD" }> =>
				m.type === "RECORD",
		)
		.filter((m) => m.stream === stream)
		.map((m) => m.data);
}

function skips(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "SKIP_RESULT" }>[] {
	return messages.filter(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
}

/** The state the server keeps: a skip without a continuation keeps the old one. */
function projectState(
	messages: readonly EmittedMessage[],
	prior: Record<string, unknown> = {},
): Record<string, unknown> {
	const held = new Set(
		skips(messages)
			.filter((m) => !(m as { continuation?: unknown }).continuation)
			.map((m) => m.stream),
	);
	return {
		...prior,
		...Object.fromEntries(
			messages.flatMap((message) =>
				message.type === "STATE" && !held.has(message.stream)
					? [[message.stream, message.cursor]]
					: [],
			),
		),
	};
}

function idsOf(rows: readonly Record<string, unknown>[]): Set<string> {
	return new Set(rows.map((r) => String(r.id)));
}

interface RawChat {
	conversation_id: string;
	is_group?: boolean;
	last_message_time_ms?: number;
	name: string;
	source_platform: string;
}

interface RawMessage {
	body?: string;
	conversation_id: string;
	is_from_me: boolean;
	media_id?: string;
	message_id: string;
	mime_type?: string;
	sender_id: string;
	source_platform: string;
	status: number;
	timestamp_ms: number;
}

function chat(
	overrides: Partial<RawChat> & Pick<RawChat, "conversation_id">,
): RawChat {
	return {
		source_platform: "rcs",
		name: overrides.conversation_id,
		is_group: false,
		...overrides,
	};
}

function msg(
	overrides: Partial<RawMessage> &
		Pick<RawMessage, "message_id" | "timestamp_ms" | "conversation_id">,
): RawMessage {
	return {
		source_platform: "rcs",
		sender_id: "+15551230001",
		body: `body for ${overrides.message_id}`,
		status: 1,
		is_from_me: false,
		...overrides,
	};
}

function runGoogleMessagesCustom(
	chats: RawChat[],
	messages: RawMessage[],
	state: Record<string, unknown>,
	env: Record<string, string> = {},
	timeoutMs = 15_000,
): Promise<{ code: number | null; messages: EmittedMessage[] }> {
	return runConnectorProtocolSubprocess({
		cwd: PACKAGE_ROOT,
		entrypoint: ENTRYPOINT,
		env: {
			PDPP_BLOB_UPLOAD_TOKEN: "",
			PDPP_RS_URL: "",
			RS_URL: "",
			GMCLI_BIN: FAKE_GMCLI,
			FAKE_GMCLI_MODE: "custom",
			FAKE_GMCLI_CHATS_JSON: JSON.stringify(chats),
			FAKE_GMCLI_MESSAGES_JSON: JSON.stringify(messages),
			...env,
		},
		start: {
			scope: {
				streams: [{ name: "messages" }],
			},
			state,
			type: "START",
		},
		timeoutMs,
	});
}

test("an archive larger than either old cap is fully enumerated, including a timestamp tie", async () => {
	const newest = 1_754_071_000_000;
	const chats = Array.from({ length: 250 }, (_, i) =>
		chat({ conversation_id: `chat_${i}`, last_message_time_ms: newest }),
	);
	const archive = chats.flatMap(({ conversation_id }, i) =>
		Array.from({ length: i === 0 ? 1200 : 1 }, (_, n) =>
			msg({
				conversation_id,
				message_id: `${conversation_id}_${n}`,
				timestamp_ms: newest - (n < 600 ? 0 : n),
			}),
		),
	);
	const calls: string[][] = [];
	const fixture: GmcliInvoker = (argv) => {
		calls.push([...argv]);
		const value = (key: string) =>
			argv.includes(key) ? argv[argv.indexOf(key) + 1] : undefined;
		const limit = Number(value("--limit") ?? 50);
		const since =
			Date.parse(value("--since") ?? "") || Number.NEGATIVE_INFINITY;
		const until =
			Date.parse(value("--until") ?? "") || Number.POSITIVE_INFINITY;
		const result = argv.includes("chats")
			? chats
			: archive
					.filter(
						(row) =>
							row.conversation_id === value("--conv") &&
							row.timestamp_ms >= since &&
							row.timestamp_ms <= until,
					)
					.sort((a, b) => b.timestamp_ms - a.timestamp_ms);
		return Promise.resolve({
			exitCode: 0,
			stderr: "",
			stdout: JSON.stringify(result.slice(0, limit)),
		});
	};
	const full = await fetchAndParseGmcliMessages(fixture);
	assert.equal(full.reason, undefined);
	assert.equal(full.parsed?.length, 1449);
	assert.equal(new Set(full.parsed?.map((row) => row.chat_id)).size, 250);
	assert.deepEqual(
		new Set(full.parsed?.map((row) => row.id)),
		new Set(archive.map((row) => row.message_id)),
	);
	assert.deepEqual(
		calls.filter((call) => call.includes("chats")).map((call) => call.at(-1)),
		["200", "400"],
	);

	const scoped = await fetchAndParseGmcliMessages(fixture, {
		since: newest - 750,
		until: newest,
	});
	assert.equal(scoped.reason, undefined);
	assert.equal(scoped.parsed?.length, 151);
	assert.ok(
		scoped.parsed?.every(
			(row) =>
				Date.parse(row.sent_at ?? "") >= newest - 750 &&
				Date.parse(row.sent_at ?? "") < newest,
		),
	);
});

test("after a full history read, a later message is emitted once", async () => {
	const chats = [
		chat({ conversation_id: "chat_alice", last_message_time_ms: 2000 }),
	];
	const initial = [
		msg({
			conversation_id: "chat_alice",
			message_id: "first",
			timestamp_ms: 1000,
		}),
	];
	const next = msg({
		conversation_id: "chat_alice",
		message_id: "next",
		timestamp_ms: 2000,
	});
	const run1 = await runGoogleMessagesCustom(chats, initial, {});
	assert.deepEqual(
		idsOf(records(run1.messages, "messages")),
		new Set(["first"]),
	);
	const run2 = await runGoogleMessagesCustom(
		chats,
		[...initial, next],
		projectState(run1.messages),
	);
	assert.deepEqual(
		idsOf(records(run2.messages, "messages")),
		new Set(["next"]),
	);
	const run3 = await runGoogleMessagesCustom(
		chats,
		[...initial, next],
		projectState(run2.messages),
	);
	assert.deepEqual(idsOf(records(run3.messages, "messages")), new Set());
	assert.equal(skips(run3.messages).length, 0);
});

test("finding 2 — sortChatsByRecency: orders chats by last_message_time_ms descending", () => {
	const chats = [
		{ id: "old", name: null, lastMessageTimeMs: 100 },
		{ id: "newest", name: null, lastMessageTimeMs: 300 },
		{ id: "mid", name: null, lastMessageTimeMs: 200 },
	];
	const sorted = sortChatsByRecency(chats);
	assert.deepEqual(
		sorted.map((c) => c.id),
		["newest", "mid", "old"],
	);
});

test("finding 2 — sortChatsByRecency: equal timestamps break ties by conversation_id ascending, deterministically", () => {
	const chats = [
		{ id: "chat_z", name: null, lastMessageTimeMs: 500 },
		{ id: "chat_a", name: null, lastMessageTimeMs: 500 },
		{ id: "chat_m", name: null, lastMessageTimeMs: 500 },
	];
	const sorted = sortChatsByRecency(chats);
	assert.deepEqual(
		sorted.map((c) => c.id),
		["chat_a", "chat_m", "chat_z"],
		"equal timestamps must not depend on input order — sorted purely by id",
	);

	// Determinism: reversing the input order must not change the output.
	const sortedReversed = sortChatsByRecency([...chats].reverse());
	assert.deepEqual(
		sortedReversed.map((c) => c.id),
		["chat_a", "chat_m", "chat_z"],
	);
});

test("finding 2 — sortChatsByRecency: missing/null last_message_time_ms sorts last, never wins priority over a real timestamp", () => {
	const chats = [
		{ id: "no_timestamp_b", name: null, lastMessageTimeMs: null },
		{ id: "has_timestamp", name: null, lastMessageTimeMs: 1 },
		{ id: "no_timestamp_a", name: null, lastMessageTimeMs: null },
	];
	const sorted = sortChatsByRecency(chats);
	assert.equal(
		sorted[0]?.id,
		"has_timestamp",
		"any real timestamp, however small, outranks a missing one",
	);
	assert.deepEqual(
		sorted.slice(1).map((c) => c.id),
		["no_timestamp_a", "no_timestamp_b"],
		"chats with no timestamp signal still get a deterministic, id-ordered tie-break among themselves",
	);
});

// ─── Finding 2: chat-scan truncation behavior (subprocess, end-to-end) ────

test("finding 4 — collect() never spreads outcome.skip into the emitted SKIP_RESULT (opaque to the reason-emission scanner)", () => {
	// A SpreadElement inside `emit({ type: "SKIP_RESULT", ... })` is exactly
	// the shape the reason-emission scanner cannot resolve — it fails closed
	// on it rather than guessing. This pins the source-level fix: no
	// `...outcome.skip`-shaped spread anywhere in a SKIP_RESULT construction,
	// AND no nested member chain (`outcome.skip.reason`) either — the
	// reason-emission-scan.ts completeness scanner's one-hop resolution
	// bound cannot follow either shape without deepening past what it's
	// deliberately scoped to (see reason-messages-current-0809's
	// /tmp/reason-messages-redteam-0810.md finding 2 and its follow-up: the
	// fix moved from "destructure the nested object one level" to
	// "GmcliFetchOutcome carries flat reason/message fields directly, no
	// nesting at all" once the scanner's one-hop bound turned out not to
	// reach even the destructured nested form).
	assert.doesNotMatch(
		INDEX_SOURCE,
		/type:\s*["']SKIP_RESULT["'][^}]*\.\.\.\w+(\.\w+)*/su,
		"a SKIP_RESULT emission must never spread a connector-owned object — write reason/message as explicit properties instead",
	);
	assert.doesNotMatch(
		INDEX_SOURCE,
		/reason:\s*outcome\.skip\.reason/u,
		"GmcliFetchOutcome must carry reason/message as flat top-level fields, not nested under skip — a nested member chain is also opaque to the completeness scanner's one-hop bound",
	);
	assert.match(
		INDEX_SOURCE,
		/reason:\s*outcome\.reason,\s*message:\s*outcome\.message/u,
		"expected the flat reason/message emission this fix introduced",
	);
});

test("finding 4 — behavioral: distinct reason code paths still surface their correct, distinct reason/message after skip was flattened to top-level fields", async () => {
	// Two different code sites that both populate GmcliFetchOutcome's flat
	// reason/message fields — classifyGmcliFetchError's not_installed
	// branch, and fetchAndParseGmcliMessages's own schema-drift branch —
	// proving the flattened `reason: outcome.reason, message: outcome.message`
	// emission at the call site carries each one through unchanged, not just
	// whichever single path integration.test.ts happens to exercise via
	// subprocess.
	const notInstalledInvoker: GmcliInvoker = () =>
		Promise.reject(
			new GmcliError("gmcli binary not found: gmcli", "not_installed"),
		);
	const notInstalledOutcome =
		await fetchAndParseGmcliMessages(notInstalledInvoker);
	assert.equal(notInstalledOutcome.reason, "gmcli_not_installed");
	assert.match(notInstalledOutcome.message ?? "", /gmcli binary not found/);

	const schemaDriftInvoker: GmcliInvoker = () =>
		Promise.resolve({ exitCode: 0, stderr: "", stdout: "not json" });
	const schemaDriftOutcome =
		await fetchAndParseGmcliMessages(schemaDriftInvoker);
	assert.equal(schemaDriftOutcome.reason, "gmcli_schema_drift");
	assert.ok(
		schemaDriftOutcome.message,
		"gmcli_schema_drift must carry a non-empty message",
	);
});

test("archive read failures retain connector-owned display copy", async () => {
	const { default: manifest } = await import("./manifest.json", {
		with: { type: "json" },
	});
	assert.ok(manifest.reason_display_messages?.gmcli_query_failed);
	assert.ok(manifest.reason_display_messages?.gmcli_schema_drift);
});

// ─── Grants, failures and old state against the full-archive read ────────

/** gmcli's archive queries, as gmkit answers them: inclusive ms bounds, newest first, a limit. */
function archiveInvoker(
	chats: RawChat[],
	archive: RawMessage[],
	...failConversations: string[]
): GmcliInvoker {
	return (argv) => {
		const value = (key: string) =>
			argv.includes(key) ? argv[argv.indexOf(key) + 1] : undefined;
		if (failConversations.includes(value("--conv") ?? "")) {
			return Promise.reject(new GmcliError("boom", "query_failed"));
		}
		const limit = Number(value("--limit") ?? 50);
		const since = value("--since")
			? Date.parse(String(value("--since")))
			: Number.NEGATIVE_INFINITY;
		const until = value("--until")
			? Date.parse(String(value("--until")))
			: Number.POSITIVE_INFINITY;
		const rows = argv.includes("chats")
			? chats
			: archive
					.filter(
						(row) =>
							row.conversation_id === value("--conv") &&
							row.timestamp_ms >= since &&
							row.timestamp_ms <= until,
					)
					.sort((a, b) => b.timestamp_ms - a.timestamp_ms);
		return Promise.resolve({
			exitCode: 0,
			stderr: "",
			stdout: JSON.stringify(rows.slice(0, limit)),
		});
	};
}

async function collectOnce(
	invoke: GmcliInvoker,
	state: Record<string, unknown> = {},
	timeRange?: { since?: string; until?: string },
	isRecordSelected?: (
		stream: string,
		record: Record<string, unknown>,
	) => boolean,
): Promise<EmittedMessage[]> {
	const emitted: EmittedMessage[] = [];
	await collect(
		{
			state,
			requested: new Map([
				[
					"messages",
					{ name: "messages", ...(timeRange ? { time_range: timeRange } : {}) },
				],
			]),
			emit: async (message: EmittedMessage) => {
				emitted.push(message);
			},
			emitRecord: async (stream: string, data: Record<string, unknown>) => {
				emitted.push({ type: "RECORD", stream, data } as EmittedMessage);
			},
			progress: async (message: string) => {
				emitted.push({ type: "PROGRESS", message } as EmittedMessage);
			},
			...(isRecordSelected ? { isRecordSelected } : {}),
		} as never,
		invoke,
	);
	return emitted;
}

const coverageOf = (messages: readonly EmittedMessage[]) => {
	const coverage = messages.find((m) => m.type === "DETAIL_COVERAGE");
	return [coverage?.considered, coverage?.covered];
};
const lastProgress = (messages: readonly EmittedMessage[]) =>
	String(messages.findLast((m) => m.type === "PROGRESS")?.message);

const T0 = 1_754_000_000_000;
const rowsAt = (conversation: string, offsets: number[]) =>
	offsets.map((offset) =>
		msg({
			conversation_id: conversation,
			message_id: `${conversation}_${offset}`,
			timestamp_ms: T0 + offset,
		}),
	);

test("an until-only grant reads its older messages, up to but not including the until", async () => {
	const chats = [
		chat({ conversation_id: "a", last_message_time_ms: T0 + 5000 }),
	];
	const archive = rowsAt("a", [0, 1000, 2000, 3000, 3500, 4000, 5000]);
	const out = await collectOnce(
		archiveInvoker(chats, archive),
		{},
		{
			until: new Date(T0 + 3500).toISOString(),
		},
	);
	assert.deepEqual(
		idsOf(records(out, "messages")),
		new Set(["a_0", "a_1000", "a_2000", "a_3000"]),
	);
	assert.equal(skips(out).length, 0);
});

test("a since grant keeps a message exactly at its start", async () => {
	const chats = [
		chat({ conversation_id: "a", last_message_time_ms: T0 + 5000 }),
	];
	const archive = rowsAt("a", [0, 999, 1000, 2000]);
	const out = await collectOnce(
		archiveInvoker(chats, archive),
		{},
		{
			since: new Date(T0 + 1000).toISOString(),
		},
	);
	assert.deepEqual(
		idsOf(records(out, "messages")),
		new Set(["a_1000", "a_2000"]),
	);
});

test("a failed conversation read keeps the others and their state, and lowers the coverage; the retry delivers only the rest", async () => {
	const chats = [
		chat({ conversation_id: "a", last_message_time_ms: T0 + 2000 }),
		chat({ conversation_id: "b", last_message_time_ms: T0 + 1000 }),
	];
	const archive = [...rowsAt("a", [1000, 2000]), ...rowsAt("b", [0, 1000])];
	const failed = await collectOnce(archiveInvoker(chats, archive, "b"));
	assert.equal(records(failed, "messages").length, 2);
	assert.equal(skips(failed).length, 0);
	assert.deepEqual(coverageOf(failed), [3, 2]);
	const retry = await collectOnce(
		archiveInvoker(chats, archive),
		projectState(failed),
	);
	assert.equal(records(retry, "messages").length, 2);
	assert.equal(skips(retry).length, 0);
});

test("state saved while only the newest 500 messages were read still works: only the older ones are new", async () => {
	const chats = [
		chat({ conversation_id: "a", last_message_time_ms: T0 + 600 }),
	];
	const archive = rowsAt(
		"a",
		Array.from({ length: 600 }, (_, n) => n),
	);
	// What an earlier run saw: the newest 500 of the same conversation.
	const earlier = await collectOnce(archiveInvoker(chats, archive.slice(100)));
	assert.equal(records(earlier, "messages").length, 500);
	const later = await collectOnce(
		archiveInvoker(chats, archive),
		projectState(earlier),
	);
	assert.deepEqual(
		idsOf(records(later, "messages")),
		new Set(archive.slice(0, 100).map((row) => row.message_id)),
	);
});
test("a full scan prunes deleted fingerprints and the reappearing message is not gated", async () => {
	const chats = [chat({ conversation_id: "a" })];
	const [kept, deleted] = rowsAt("a", [1000, 2000]) as [RawMessage, RawMessage];
	const first = await collectOnce(archiveInvoker(chats, [kept, deleted]));
	const pruned = await collectOnce(
		archiveInvoker(chats, [kept]),
		projectState(first),
	);
	const fingerprints = (
		projectState(pruned).messages as { fingerprints: Record<string, string> }
	).fingerprints;
	assert.deepEqual(Object.keys(fingerprints), [kept.message_id]);
	const after = await collectOnce(
		archiveInvoker(chats, [kept, deleted]),
		projectState(pruned),
	);
	assert.deepEqual(
		idsOf(records(after, "messages")),
		new Set([deleted.message_id]),
	);
});

test("a failed conversation carries forward fingerprints even for earlier rows not seen this time", async () => {
	const chats = [
		chat({ conversation_id: "a", last_message_time_ms: T0 + 5000 }),
		chat({ conversation_id: "b", last_message_time_ms: T0 + 4000 }),
		chat({ conversation_id: "c", last_message_time_ms: T0 + 1000 }),
	];
	const earlier = [
		...rowsAt("a", [1000, 2000]),
		...rowsAt("b", [0]),
		...rowsAt("c", [0]),
	];
	const first = await collectOnce(archiveInvoker(chats, earlier));
	const next = msg({
		conversation_id: "a",
		message_id: "new-a",
		timestamp_ms: T0 + 5000,
	});
	const another = msg({
		conversation_id: "b",
		message_id: "new-b",
		timestamp_ms: T0 + 4000,
	});
	const failed = await collectOnce(
		archiveInvoker(
			chats,
			[earlier[0], next, another, earlier[3]] as RawMessage[],
			"c",
		),
		projectState(first),
	);
	const fingerprints = (
		projectState(failed).messages as { fingerprints: Record<string, string> }
	).fingerprints;
	assert.deepEqual(
		new Set(Object.keys(fingerprints)),
		new Set([
			...earlier.map((row) => row.message_id),
			next.message_id,
			another.message_id,
		]),
	);
});

test("the manifest no longer describes a per-conversation bound or the removed caps", () => {
	const text = readFileSync(
		join(connectorDir("google_messages"), "manifest.json"),
		"utf8",
	);
	assert.doesNotMatch(text, /bounded per conversation/i);
	assert.doesNotMatch(text, /GMCLI_MAX_CHATS|GMCLI_MESSAGES_PER_CHAT_LIMIT/);
	assert.doesNotMatch(text, /per_chat_limit_reached|chat_scan_limit_reached/);
});

test("a message withheld by a narrow grant arrives once widened, without re-sending the delivered message", async () => {
	const chats = [
		chat({ conversation_id: "a", last_message_time_ms: T0 + 2000 }),
	];
	const archive = rowsAt("a", [1000, 2000]);
	const onlyFirst = (_stream: string, record: Record<string, unknown>) =>
		record.id === "a_1000";
	const fingerprintsOf = (out: EmittedMessage[]) =>
		(projectState(out).messages as { fingerprints: Record<string, string> })
			.fingerprints;

	// Narrow: a_2000 is handed to the runtime, which withholds it.
	const narrow = await collectOnce(
		archiveInvoker(chats, archive),
		{},
		undefined,
		onlyFirst,
	);
	assert.deepEqual(
		idsOf(records(narrow, "messages").filter((r) => onlyFirst("messages", r))),
		new Set(["a_1000"]),
		"only the selected message is delivered",
	);
	assert.deepEqual(
		Object.keys(fingerprintsOf(narrow)),
		["a_1000"],
		"the withheld message leaves no fingerprint",
	);
	const narrowCoverage = narrow.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "messages",
	);
	assert.equal(narrowCoverage?.considered, 2);
	assert.equal(narrowCoverage?.covered, 2);
	assert.ok(
		narrow.some(
			(m) =>
				m.type === "PROGRESS" &&
				m.message === "Saved 1 new or changed message from Google Messages",
		),
		"the withheld message is not counted as saved",
	);

	// Wide, unchanged archive: the archive is re-read every run, so the
	// skipped message arrives once and the delivered one is not resent.
	const wide = await collectOnce(
		archiveInvoker(chats, archive),
		projectState(narrow),
	);
	assert.deepEqual(idsOf(records(wide, "messages")), new Set(["a_2000"]));
	assert.deepEqual(
		new Set(Object.keys(fingerprintsOf(wide))),
		new Set(["a_1000", "a_2000"]),
	);

	// Narrowing again must not prune a_2000's older fingerprint in the
	// full-scan prune, or widening once more would re-send it.
	const narrowAgain = await collectOnce(
		archiveInvoker(chats, archive),
		projectState(wide),
		undefined,
		onlyFirst,
	);
	assert.equal(
		fingerprintsOf(narrowAgain).a_2000,
		fingerprintsOf(wide).a_2000,
		"the withheld message keeps its older fingerprint",
	);
	const wideAgain = await collectOnce(
		archiveInvoker(chats, archive),
		projectState(narrowAgain),
	);
	assert.deepEqual(records(wideAgain, "messages"), []);
});

test("messages an older version marked as sent though the runtime withheld them arrive on the next sync", async () => {
	const chats = [
		chat({ conversation_id: "a", last_message_time_ms: T0 + 2000 }),
	];
	const archive = rowsAt("a", [1000, 2000]);
	const first = await collectOnce(archiveInvoker(chats, archive));
	const { fingerprints } = projectState(first).messages as {
		fingerprints: Record<string, string>;
	};
	assert.equal(Object.keys(fingerprints).length, 2);

	// State as versions up to 0.1.7 saved it: a bare fingerprint map that also
	// lists messages the runtime dropped. Nothing in it says which ones.
	const upgraded = await collectOnce(archiveInvoker(chats, archive), {
		messages: { fingerprints },
	});
	assert.deepEqual(
		idsOf(records(upgraded, "messages")),
		new Set(["a_1000", "a_2000"]),
		"every shared message is sent once more, the lost ones among them",
	);

	const next = await collectOnce(
		archiveInvoker(chats, archive),
		projectState(upgraded),
	);
	assert.deepEqual(records(next, "messages"), [], "the re-send happens once");
});

test("an older saved state read under a narrow choice still sends the rest once the choice widens", async () => {
	const chats = [
		chat({ conversation_id: "a", last_message_time_ms: T0 + 2000 }),
	];
	const archive = rowsAt("a", [1000, 2000]);
	const { fingerprints } = projectState(
		await collectOnce(archiveInvoker(chats, archive)),
	).messages as { fingerprints: Record<string, string> };
	const narrow = await collectOnce(
		archiveInvoker(chats, archive),
		{ messages: { fingerprints } },
		undefined,
		(_stream, record) => record.id === "a_1000",
	);
	const wide = await collectOnce(
		archiveInvoker(chats, archive),
		projectState(narrow),
	);
	assert.deepEqual(idsOf(records(wide, "messages")), new Set(["a_2000"]));
});

test("a message without a date is reported, and every other message still arrives", async () => {
	const chats = [
		chat({ conversation_id: "new", last_message_time_ms: T0 + 9000 }),
		chat({ conversation_id: "old", last_message_time_ms: T0 + 100 }),
	];
	const undated = msg({
		conversation_id: "new",
		message_id: "undated",
		timestamp_ms: 0,
	});
	const archive = [
		...rowsAt("new", [8000, 9000]),
		undated,
		...rowsAt("old", [100]),
	];
	const first = await collectOnce(archiveInvoker(chats, archive));
	assert.deepEqual(
		idsOf(records(first, "messages")),
		new Set(["new_8000", "new_9000", "old_100"]),
	);
	assert.deepEqual(
		skips(first),
		[],
		"a skip would make every sync send everything again",
	);
	assert.match(lastProgress(first), /^1 message could not be copied/);
	assert.deepEqual(coverageOf(first), [4, 3]);

	const second = await collectOnce(
		archiveInvoker(chats, archive),
		projectState(first),
	);
	assert.deepEqual(records(second, "messages"), []);

	const dated = archive.map((row) =>
		row === undated ? { ...row, timestamp_ms: T0 + 8500 } : row,
	);
	const third = await collectOnce(
		archiveInvoker(chats, dated),
		projectState(second),
	);
	assert.deepEqual(idsOf(records(third, "messages")), new Set(["undated"]));
	assert.deepEqual(coverageOf(third), [4, 4]);
});

test("a conversation that never can be read does not hold back the older ones", async () => {
	const ids = ["a", "b", "c", "d"];
	const chats = ids.map((id, i) =>
		chat({ conversation_id: id, last_message_time_ms: T0 + 9000 - i }),
	);
	const archive = ids.flatMap((id) => rowsAt(id, [1000]));
	const first = await collectOnce(archiveInvoker(chats, archive, "b"));
	assert.deepEqual(
		idsOf(records(first, "messages")),
		new Set(["a_1000", "c_1000", "d_1000"]),
	);
	assert.match(lastProgress(first), /^1 conversation could not be read/);
	const second = await collectOnce(
		archiveInvoker(chats, archive, "b"),
		projectState(first),
	);
	assert.deepEqual(records(second, "messages"), [], "nothing is sent again");
	const third = await collectOnce(
		archiveInvoker(chats, archive),
		projectState(second, projectState(first)),
	);
	assert.deepEqual(idsOf(records(third, "messages")), new Set(["b_1000"]));
});

for (const [name, broken] of [
	["without a sender side", { is_from_me: undefined }],
	["with a date that no calendar has", { timestamp_ms: 9e18 }],
] as const) {
	for (const range of [undefined, { since: new Date(T0).toISOString() }]) {
		test(`a message ${name} costs only that message (${range ? "with" : "without"} a start date)`, async () => {
			const chats = [
				chat({ conversation_id: "a", last_message_time_ms: T0 + 9000 }),
				chat({ conversation_id: "b", last_message_time_ms: T0 + 100 }),
			];
			const [bad, ...good] = rowsAt("a", [3000, 2000, 1000]);
			const archive = [
				{ ...bad, ...broken } as RawMessage,
				...good,
				...rowsAt("b", [100]),
			];
			const out = await collectOnce(archiveInvoker(chats, archive), {}, range);
			assert.deepEqual(
				idsOf(records(out, "messages")),
				new Set(["a_2000", "a_1000", "b_100"]),
			);
			assert.deepEqual(skips(out), []);
			assert.deepEqual(coverageOf(out), [4, 3]);
		});
	}
}

test("after five conversations in a row that fail, the rest is read from the other end", async () => {
	const ids = ["a", "b", "c", "d", "e", "f", "g"];
	const chats = ids.map((id, i) =>
		chat({ conversation_id: id, last_message_time_ms: T0 + 9000 - i }),
	);
	const archive = ids.flatMap((id) => rowsAt(id, [1000]));
	const asked: string[] = [];
	const invoke = archiveInvoker(chats, archive, ...ids.slice(1, 6));
	const out = await collectOnce((argv) => {
		if (argv.includes("--conv"))
			asked.push(argv[argv.indexOf("--conv") + 1] ?? "");
		return invoke(argv);
	});
	assert.deepEqual(asked, ["a", "b", "c", "d", "e", "f", "g"]);
	assert.deepEqual(
		idsOf(records(out, "messages")),
		new Set(["a_1000", "g_1000"]),
	);
	assert.deepEqual(skips(out), []);
	assert.deepEqual(coverageOf(out), [7, 2]);
});

test("when not one conversation can be read, the sync says so and keeps the old position", async () => {
	const chats = [
		chat({ conversation_id: "a" }),
		chat({ conversation_id: "b" }),
	];
	const out = await collectOnce(archiveInvoker(chats, [], "a", "b"));
	assert.deepEqual(
		skips(out).map((s) => s.reason),
		["gmcli_query_failed"],
	);
	assert.equal(
		out.some((m) => m.type === "STATE" || m.type === "DETAIL_COVERAGE"),
		false,
	);
});

for (const [undatedCount, datedCount] of [
	[1, 501],
	[501, 1],
] as const) {
	test(`${undatedCount} undated and ${datedCount} dated messages in one conversation are read to the end`, async () => {
		const chats = [
			chat({ conversation_id: "long", last_message_time_ms: T0 + 9000 }),
			chat({ conversation_id: "old", last_message_time_ms: T0 }),
		];
		const undated = Array.from({ length: undatedCount }, (_, i) =>
			msg({
				conversation_id: "long",
				message_id: `undated_${i}`,
				timestamp_ms: 0,
			}),
		);
		const dated = rowsAt(
			"long",
			Array.from({ length: datedCount }, (_, i) => i + 1),
		);
		const out = await collectOnce(
			archiveInvoker(chats, [...undated, ...dated, ...rowsAt("old", [0])]),
		);
		assert.equal(records(out, "messages").length, datedCount + 1);
		assert.ok(idsOf(records(out, "messages")).has("old_0"));
	});
}

test("a photo without a caption says that it is one, and stored messages are corrected in place", async () => {
	const chats = [
		chat({ conversation_id: "a", last_message_time_ms: T0 + 2000 }),
	];
	const [text, photo] = rowsAt("a", [1000, 2000]) as [RawMessage, RawMessage];
	delete photo.body;
	photo.media_id = "synthetic-media";
	photo.mime_type = "image/jpeg";
	const archive = archiveInvoker(chats, [text, photo]);
	const out = await collectOnce(archive, {
		messages: {
			fingerprints: { a_1000: "earlier", a_2000: "earlier" },
			sent_only: true,
		},
	});
	assert.deepEqual(
		records(out, "messages")
			.map((r) => [r.id, r.body, r.has_media, r.mime_type])
			.sort(),
		[
			["a_1000", "body for a_1000", false, null],
			["a_2000", "", true, "image/jpeg"],
		],
	);
	assert.deepEqual(
		records(await collectOnce(archive, projectState(out)), "messages"),
		[],
		"each is sent once",
	);
});
