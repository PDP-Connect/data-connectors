// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Same records, same saved positions as version 0.3.48, with less work.
 *
 * `fixtures/scan-0.3.48.json` is the output of 0.3.48 for the made-up history
 * below. To record it again, run this file with `RECORD_SCAN_FIXTURE=1` in a
 * checkout of the version to compare with.
 */

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
	appendFile,
	chmod,
	cp,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	symlink,
	truncate,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { canonicalJson } from "@pdpp/collector-runtime";
import { connectorEntrypoint } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const FIXTURE = join(import.meta.dirname, "fixtures", "scan-0.3.48.json");
const FIXED_TIME = new Date("2026-07-21T12:00:00.000Z");
/** A change time counts as proof only when it is older than two seconds. */
const SETTLE_MS = 2_100;

type State = Record<string, unknown>;

/** The schema takes only real UUIDs. */
function uuidOf(name: string): string {
	const hex = createHash("sha256").update(name).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function line(
	session: string,
	name: string,
	minute: number,
	extra: Record<string, unknown> = {},
): string {
	const timestamp = `2026-07-21T${String(8 + Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00.000Z`;
	return `${JSON.stringify({
		cwd: `/work/${session}`,
		isSidechain: false,
		message: { role: "user", content: `made-up text ${name}` },
		sessionId: session,
		timestamp,
		type: "user",
		uuid: uuidOf(name),
		version: "1.0.0",
		...extra,
	})}\n`;
}

const toolLine = (session: string, uuid: string, minute: number): string =>
	line(session, uuid, minute, {
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: `calling ${uuid}` },
				{
					id: `tool-${uuid}`,
					input: { n: minute },
					name: "Read",
					type: "tool_use",
				},
			],
		},
		type: "assistant",
	});

/** What the person typed while Claude was working. */
const typedLine = (session: string, name: string, minute: number): string =>
	line(session, name, minute, {
		attachment: { commandMode: "prompt", prompt: name, type: "queued_command" },
		message: undefined,
		type: "attachment",
	});

const nameLine = (session: string, customTitle: string): string =>
	`${JSON.stringify({ customTitle, sessionId: session, type: "custom-title" })}\n`;

const lines = (session: string, prefix: string, from: number, to: number) => {
	let out = "";
	for (let i = from; i < to; i += 1)
		out += (i % 3 === 0 ? toolLine : line)(session, `${prefix}-${i}`, i);
	return out;
};

async function put(path: string, text: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text);
	await utimes(path, FIXED_TIME, FIXED_TIME);
}

async function add(path: string, text: string): Promise<void> {
	await appendFile(path, text);
	const later = new Date(FIXED_TIME.getTime() + 60_000);
	await utimes(path, later, later);
}

/** Put `to` in the place of `from`, with the same modification time. */
async function convert(
	from: string,
	to: string,
	change: (bytes: Buffer) => Buffer,
): Promise<void> {
	const { atime, mtime } = await stat(from);
	await writeFile(to, change(await readFile(from)));
	await utimes(to, atime, mtime);
	await rm(from);
}

const compress = (path: string) =>
	convert(path, `${path}.zst`, (bytes) => zstdCompressSync(bytes));
const unpack = (path: string) =>
	convert(`${path}.zst`, path, (bytes) => zstdDecompressSync(bytes));

/** Every transcript, by its plain path, in the form with this suffix. */
async function transcripts(home: string, suffix = ""): Promise<string[]> {
	const root = join(home, "projects");
	return (await readdir(root, { recursive: true }))
		.filter((name) => name.endsWith(`.jsonl${suffix}`))
		.map((name) => join(root, name.slice(0, name.length - suffix.length)));
}

const compressAll = async (home: string) =>
	Promise.all((await transcripts(home)).map(compress));

const S = (n: number): string =>
	`${String(n).repeat(8)}-0000-4000-8000-000000000000`;

const ORIGINAL = "aaaaaaaa-0000-4000-8000-000000000000";
const COPY = "bbbbbbbb-0000-4000-8000-000000000000";

async function makeHistory(prefix: string) {
	const home = await mkdtemp(join(tmpdir(), prefix));
	const alpha = join(home, "projects", "-work-alpha");
	const beta = join(home, "projects", "-work-beta");
	const files = {
		grows: join(alpha, `${S(1)}.jsonl`),
		agent: join(alpha, S(1), "subagents", "agent-a1.jsonl"),
		toolResult: join(alpha, S(1), "tool-results", "one.txt"),
		note: join(alpha, "memory", "note.md"),
		shortened: join(alpha, `${S(2)}.jsonl`),
		// Session 3 has lines in two files, and one of them also holds session 4.
		shared: join(beta, `${S(3)}.jsonl`),
		mixed: join(beta, `${S(4)}.jsonl`),
		rewritten: join(beta, `${S(5)}.jsonl`),
		replaced: join(beta, `${S(6)}.jsonl`),
		quiet: join(beta, `${S(7)}.jsonl`),
		broken: join(beta, `${S(8)}.jsonl`),
		// The same messages under two sessions: the file read last keeps them.
		original: join(alpha, `${S(3)}-original.jsonl`),
		copy: join(beta, `${S(9)}-copy.jsonl`),
	};
	await put(files.grows, lines(S(1), "grows", 0, 9));
	await put(files.agent, lines("ignored", "agent", 0, 4));
	await put(files.toolResult, "made-up tool output\n");
	await put(files.note, "---\nname: note\n---\nmade-up note\n");
	await put(files.shortened, lines(S(2), "short", 0, 8));
	await put(files.shared, lines(S(3), "shared", 0, 5));
	await put(
		files.mixed,
		line(S(4), "mixed4-first", 0, { version: "2.0.0" }) +
			lines(S(4), "mixed4", 1, 3) +
			line(S(3), "mixed3-first", 19) +
			lines(S(3), "mixed3", 20, 24),
	);
	await put(files.rewritten, lines(S(5), "write", 0, 6));
	await put(files.replaced, lines(S(6), "repl", 0, 6));
	await put(files.quiet, lines(S(7), "quiet", 0, 40));
	await put(
		files.broken,
		`${line(S(8), "broken-0", 0)}{not json}\n${line(S(8), "broken-1", 1)}`,
	);
	for (const [path, session] of [
		[files.original, ORIGINAL],
		[files.copy, COPY],
	] as const) {
		await put(
			path,
			lines(session, "copied", 0, 2) +
				typedLine(session, "copied-typed", 2) +
				typedLine(session, `typed-${session}`, 3) +
				nameLine(session, `name of ${session}`),
		);
	}
	return { files, home };
}

type History = Awaited<ReturnType<typeof makeHistory>>;

const STREAMS = ["sessions", "messages", "attachments", "memory_notes"];

async function run(
	history: History,
	state?: State,
	limits: { bytes?: number; records?: number } = {},
	env: Record<string, string> = {},
) {
	const result = await runConnectorProtocolSubprocess({
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: connectorEntrypoint("claude_code"),
		env: {
			CLAUDE_CODE_HOME: history.home,
			CLAUDE_CODE_PROJECTS_DIR: join(history.home, "projects"),
			...(limits.bytes
				? { PDPP_CLAUDE_CODE_RUN_LIMIT_BYTES: String(limits.bytes) }
				: {}),
			...(limits.records
				? { PDPP_CLAUDE_CODE_RUN_LIMIT_RECORDS: String(limits.records) }
				: {}),
			...env,
		},
		start: {
			scope: { streams: STREAMS.map((name) => ({ name })) },
			...(state ? { state } : {}),
			type: "START",
		},
	});
	assert.equal(result.code, 0, result.stderr);
	const records: Record<string, string> = {};
	const sent: string[] = [];
	const next: State = { ...state };
	const deferred = new Set<string>();
	const progress: string[] = [];
	const skips: string[] = [];
	/** What a person reads about files that could not be read. */
	const notices = new Set<string>();
	for (const message of result.messages) {
		if (message.type === "RECORD") {
			const key = `${message.stream}:${String(message.key)}`;
			sent.push(key);
			// The server keeps the last one, too.
			records[key] = digest(history, message.data);
		} else if (message.type === "STATE") {
			next[message.stream] = message.cursor;
		} else if (message.type === "PROGRESS") {
			progress.push(message.message);
		} else if (message.type === "SKIP_RESULT") {
			if ("continuation" in message && message.continuation)
				deferred.add(message.stream);
			else skips.push(`${message.stream}:${message.reason}`);
			if (message.reason === "source_read_error") notices.add(message.message);
		}
	}
	const telemetry = JSON.parse(
		/local_jsonl_telemetry (\{.*\})/.exec(result.stderr)?.[1] ?? "{}",
	) as Record<string, number>;
	return {
		deferred,
		notices: [...notices],
		progress,
		records,
		sent,
		skips: skips.sort(),
		state: next,
		telemetry,
	};
}

const digest = (history: History, value: unknown): string =>
	createHash("sha256")
		.update(canonicalJson(value).replaceAll(history.home, "<home>"))
		.digest("hex")
		.slice(0, 16);

/** A digest per file and session of what a position says, less the new fields. */
function position(history: History, state: State): Record<string, string> {
	const out: Record<string, string> = {};
	for (const stream of ["sessions", "messages"]) {
		const saved = state[stream] as {
			file_cursors: Record<string, Record<string, unknown>>;
			local_jsonl_cursor_version: number;
			session_aggregates?: Record<string, unknown>;
			source_gaps: unknown;
		};
		for (const [path, cursor] of Object.entries(saved.file_cursors)) {
			const {
				observed_compressed_bytes,
				observed_ctime_ms,
				observed_ino,
				...known
			} = cursor;
			out[`${stream} ${path.replace(history.home, "")}`] = digest(
				history,
				known,
			);
		}
		for (const [id, total] of Object.entries(saved.session_aggregates ?? {}))
			out[`total ${id}`] = digest(history, total);
		// Numbers 4 and 5 of the sessions say only that they were built, and
		// sent, once more; 6 and 7 of the messages, that no card is owed.
		const version = saved.local_jsonl_cursor_version;
		const known = stream === "sessions" ? { 5: 3 } : { 6: 5, 7: 5 };
		out[`${stream} version`] = String(
			(known as Record<number, number>)[version] ?? version,
		);
		out[`${stream} gaps`] = digest(history, saved.source_gaps);
	}
	return sorted(out);
}

const sorted = (records: Record<string, string>): Record<string, string> =>
	Object.fromEntries(
		Object.entries(records).sort(([a], [b]) => a.localeCompare(b)),
	);

const CHANGES: Record<string, (files: History["files"]) => Promise<void>> = {
	first: async () => undefined,
	unchanged: async () => undefined,
	"new lines and a new file": async (files) => {
		await add(files.grows, lines(S(1), "grows", 9, 14));
		await put(
			join(dirname(files.grows), `${S(9)}.jsonl`),
			lines(S(9), "new", 0, 3),
		);
	},
	shortened: async (files) => {
		const text = await readFile(files.shortened, "utf8");
		const end = text.indexOf("\n", text.length / 2) + 1;
		await truncate(files.shortened, end);
		await add(files.shortened, line(S(2), "short-after", 30));
	},
	"rewritten with the same size and time": async (files) => {
		const text = await readFile(files.rewritten, "utf8");
		await put(files.rewritten, text.replaceAll("text write-2", "TEXT write-2"));
	},
	"replaced by another file": async (files) => {
		await put(`${files.replaced}.tmp`, lines(S(6), "other", 0, 6));
		await rename(`${files.replaced}.tmp`, files.replaced);
	},
	"one of two files of a session deleted": (files) => rm(files.mixed),
};

for (const compressed of [false, true])
	test(`the same records and positions as 0.3.48 after every kind of change${compressed ? ", with each file compressed before it is read" : ""}`, (t) =>
		assertEquivalence(t, compressed));

async function assertEquivalence(
	t: TestContext,
	compressed: boolean,
): Promise<void> {
	const history = await makeHistory("claude-equivalence-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	const seen: Record<string, unknown> = {};
	let state: State | undefined;
	for (const [name, change] of Object.entries(CHANGES)) {
		for (const path of await transcripts(history.home, ".zst"))
			await unpack(path);
		await change(history.files);
		if (compressed) await compressAll(history.home);
		// So that the next run may trust the change times this one saves.
		await delay(SETTLE_MS);
		const before = state;
		const result = await run(history, state);
		state = result.state;
		assert.deepEqual(
			result.skips.filter((skip) => skip.includes("shape_check")),
			[],
		);
		seen[name] = {
			position: position(history, state),
			records: sorted(result.records),
			skips: result.skips,
		};
		if (name === "new lines and a new file" && before) {
			// A run that was stopped saved nothing: the next one sends the same.
			const again = await run(history, before);
			assert.deepEqual(again.records, result.records);
		}
	}
	if (process.env.RECORD_SCAN_FIXTURE && !compressed) {
		await writeFile(FIXTURE, `${JSON.stringify(seen, null, "\t")}\n`);
		return;
	}
	assert.deepEqual(seen, JSON.parse(await readFile(FIXTURE, "utf8")));
}

test("files compressed after they were read send nothing, and are unpacked once", async (t) => {
	const history = await makeHistory("claude-compressed-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	await delay(SETTLE_MS);
	const plain = await run(history);
	await compressAll(history.home);
	await delay(SETTLE_MS);
	const first = await run(history, plain.state);
	assert.deepEqual(first.sent, []);
	assert.deepEqual(first.skips, plain.skips);
	assert.ok(first.telemetry.prefix_bytes_hashed);
	assert.deepEqual(
		position(history, first.state),
		position(history, plain.state),
	);
	const second = await run(history, first.state);
	assert.deepEqual(second.sent, []);
	assert.equal(second.telemetry.prefix_bytes_hashed, 0);
	assert.equal(second.telemetry.tail_bytes_parsed, 0);

	// Claude Code unpacks a session to go on with it.
	await unpack(history.files.shared);
	await appendFile(history.files.shared, line(S(3), "shared-later", 30));
	const resumed = await run(history, second.state);
	const [key] = resumed.sent.filter((sent) => sent.startsWith("messages:"));
	assert.equal(key, `messages:${uuidOf("shared-later")}`);
	const full = await run(history);
	for (const sent of resumed.sent)
		assert.equal(resumed.records[sent], full.records[sent]);
	assert.equal(resumed.sent.length, 2, "the message and its session");
});

test("sessions that an older version dropped when they were compressed come back whole", async (t) => {
	const history = await makeHistory("claude-dropped-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	const { mixed, quiet } = history.files;
	await delay(SETTLE_MS);
	const plain = await run(history);

	// An older version does not list a compressed file: to it, the file is gone.
	const away = join(history.home, "away");
	await mkdir(away);
	for (const path of [mixed, quiet]) {
		await compress(path);
		await rename(`${path}.zst`, join(away, basename(path)));
	}
	const dropped = await run(history, plain.state);
	const positions = (state: State, stream: string) =>
		(state[stream] as unknown as SavedPosition).file_cursors;
	for (const path of [mixed, quiet]) {
		assert.equal(positions(dropped.state, "sessions")[path], undefined);
		assert.equal(positions(dropped.state, "messages")[path], undefined);
		await rename(join(away, basename(path)), `${path}.zst`);
	}
	await delay(SETTLE_MS);

	const back = await run(history, dropped.state);
	// Session 3 also has lines in a file that stayed plain.
	for (const session of [S(3), S(4), S(7)])
		assert.equal(
			back.records[`sessions:${session}`],
			plain.records[`sessions:${session}`],
		);
	assert.equal(
		back.sent.filter((key) => key.startsWith("messages:")).length,
		48,
		"40 messages of one file and 8 of the other",
	);
	for (const key of back.sent)
		assert.equal(back.records[key], plain.records[key]);
	assert.deepEqual(
		position(history, back.state),
		position(history, plain.state),
	);
	const next = await run(history, back.state);
	assert.deepEqual(next.sent, []);
	assert.equal(next.telemetry.prefix_bytes_hashed, 0);
	assert.equal(next.telemetry.tail_bytes_parsed, 0);
});

test("a compressed history is read in parts, by its plain size", async (t) => {
	const history = await makeHistory("claude-compressed-parts-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	await compressAll(history.home);
	await delay(SETTLE_MS);
	const whole = await run(history);
	let bytes = 0;
	for (const path of await transcripts(history.home, ".zst"))
		bytes += (await stat(`${path}.zst`)).size;
	const collected: Record<string, string> = {};
	let state: State | undefined;
	let runs = 0;
	for (let more = true; more; runs += 1) {
		assert.ok(runs < 20, "every run must get further");
		const part = await run(history, state, { bytes });
		Object.assign(collected, part.records);
		state = part.state;
		more = part.deferred.size > 0;
	}
	assert.ok(runs > 1, "the compressed sizes together are within the limit");
	assert.deepEqual(sorted(collected), sorted(whole.records));
	assert.deepEqual((await run(history, state)).sent, []);
});

test("a cut-off compressed file is reported, and changes nothing until it is whole", async (t) => {
	const history = await makeHistory("claude-cut-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	// More than one block, and hardly compressible: a part of it has whole lines.
	const { quiet } = history.files;
	const text = Array.from({ length: 60 }, (_, i) =>
		line(S(7), `long-${i}`, i, {
			message: { role: "user", content: randomBytes(4_000).toString("hex") },
		}),
	).join("");
	await put(quiet, text);
	const never = await makeHistory("claude-cut-never-");
	t.after(() => rm(never.home, { recursive: true, force: true }));
	await put(never.files.quiet, text);
	await delay(SETTLE_MS);
	const plain = await run(history);

	const readError = ["attachments", "messages", "sessions"].map(
		(stream) => `${stream}:source_read_error`,
	);
	const errorsOf = (skips: string[]) =>
		skips.filter((skip) => skip.endsWith(":source_read_error"));
	for (const [{ files, home }, before] of [
		[history, plain.state],
		[never, undefined],
	] as const) {
		const current = { files, home };
		await compress(files.quiet);
		const whole = await readFile(`${files.quiet}.zst`);
		await writeFile(
			`${files.quiet}.zst`,
			whole.subarray(0, Math.floor(whole.length / 2)),
		);
		await delay(SETTLE_MS);
		const cut = await run(current, before);
		assert.deepEqual(errorsOf(cut.skips), readError);
		assert.equal(cut.records[`sessions:${S(7)}`], undefined);
		assert.equal(cut.records[`messages:${uuidOf("long-0")}`], undefined);
		if (before) {
			const saved = (state: State) =>
				(state.messages as unknown as SavedPosition).file_cursors[files.quiet];
			assert.deepEqual(cut.sent, []);
			assert.deepEqual(saved(cut.state), saved(before));
		}
		const again = await run(current, cut.state);
		assert.deepEqual(again.sent, []);

		await writeFile(`${files.quiet}.zst`, whole);
		await utimes(`${files.quiet}.zst`, FIXED_TIME, FIXED_TIME);
		const healed = await run(current, again.state);
		assert.deepEqual(errorsOf(healed.skips), []);
		if (before) assert.deepEqual(healed.sent, []);
		for (const key of [`sessions:${S(7)}`, `messages:${uuidOf("long-59")}`])
			assert.equal(
				before ? undefined : plain.records[key],
				healed.records[key],
			);
	}
});

test("the plain file wins beside a compressed one, and a link hides neither", async (t) => {
	const history = await makeHistory("claude-both-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	const { agent, grows, quiet } = history.files;
	await delay(SETTLE_MS);
	const plain = await run(history);
	for (const path of [agent, grows])
		await writeFile(
			`${path}.zst`,
			zstdCompressSync(line(S(1), "left-over", 50)),
		);
	assert.deepEqual((await run(history, plain.state)).sent, []);

	for (const path of [
		join(dirname(quiet), "linked.jsonl"),
		join(dirname(agent), "linked.jsonl"),
	]) {
		await symlink(quiet, path);
		await writeFile(
			`${path}.zst`,
			zstdCompressSync(line(S(9), "beside-a-link", 50)),
		);
	}
	const linked = await run(history, plain.state);
	assert.deepEqual(linked.sent, []);
	assert.ok(linked.skips.length > plain.skips.length, "the links are reported");
});

test("without zstd in Node.js the notice says so, and plain files are read", async (t) => {
	const history = await makeHistory("claude-old-node-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	await compress(history.files.quiet);
	// The reader of compressed files gets a `node:zlib` with nothing in it.
	const withoutZstd = encodeURIComponent(`
		import { registerHooks } from "node:module";
		registerHooks({
			resolve: (name, context, next) =>
				name === "node:zlib" && context.parentURL?.includes("/zstd-file.ts")
					? { shortCircuit: true, url: "data:text/javascript,export{}" }
					: next(name, context),
		});
	`);
	const old = await run(
		history,
		undefined,
		{},
		{ NODE_OPTIONS: `--import=data:text/javascript,${withoutZstd}` },
	);
	assert.ok(old.records[`sessions:${S(1)}`]);
	assert.equal(old.records[`sessions:${S(7)}`], undefined);
	assert.deepEqual(old.notices, [
		"A compressed Claude Code session was not read, because that needs Node.js 22.15 or newer; other sessions continue",
	]);
	const later = await run(history, old.state);
	assert.ok(later.records[`sessions:${S(7)}`]);
	assert.deepEqual(later.notices, []);
});

test("unchanged files are not read, and a grown file is proven once", async (t) => {
	const history = await makeHistory("claude-unread-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	await delay(SETTLE_MS);
	const first = await run(history);
	const unchanged = await run(history, first.state);
	assert.deepEqual(unchanged.records, {});
	assert.equal(unchanged.telemetry.prefix_bytes_hashed, 0);
	assert.equal(unchanged.telemetry.tail_bytes_parsed, 0);

	const size = (await readFile(history.files.grows)).length;
	const tail = lines(S(1), "grows", 9, 10);
	await appendFile(history.files.grows, tail);
	await delay(SETTLE_MS);
	const grown = await run(history, unchanged.state);
	assert.equal(grown.telemetry.tail_bytes_parsed, 2 * tail.length);
	assert.equal(grown.telemetry.prefix_bytes_hashed, 2 * size);
});

test("a deleted file makes only its own sessions again", async (t) => {
	const history = await makeHistory("claude-deleted-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	await delay(SETTLE_MS);
	const first = await run(history);
	const shared = (await readFile(history.files.shared)).length;
	await rm(history.files.mixed);
	const second = await run(history, first.state);
	assert.deepEqual(Object.keys(second.records), [`sessions:${S(3)}`]);
	assert.equal(second.telemetry.tail_bytes_parsed, shared);
});

test("a file deleted before it was read does not cause full reads for ever", async (t) => {
	const history = await makeHistory("claude-vanished-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	await delay(SETTLE_MS);
	const { state } = await run(history);
	const path = join(history.home, "projects", "-work-alpha", "gone.jsonl");
	const gap = {
		[path]: { error_code: "ENOENT", path, reason: "source_read_error" },
	};
	const sessions = state.sessions as Record<string, unknown>;
	const saved: State = {
		...state,
		messages: { ...(state.messages as object), source_gaps: gap },
		// As a version without `stale_session_ids` leaves it.
		sessions: {
			...sessions,
			session_rebuild_required: true,
			source_gaps: gap,
			stale_session_ids: undefined,
		},
	};
	const healed = await run(history, saved);
	assert.deepEqual(healed.records, {});
	assert.ok(!healed.skips.some((skip) => skip.endsWith("source_read_error")));
	const after = healed.state.sessions as Record<string, unknown>;
	assert.deepEqual(after.source_gaps, {});
	assert.equal(after.session_rebuild_required, false);
	assert.equal(
		(await run(history, healed.state)).telemetry.tail_bytes_parsed,
		0,
	);
});

test("a deleted damaged file holds back only the sessions with lines in it", async (t) => {
	const history = await makeHistory("claude-damaged-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	// The damaged file holds session 3; `mixed` holds sessions 3 and 4.
	await appendFile(history.files.shared, "{not json}\n");
	const first = await run(history);
	await rm(history.files.shared);
	await put(history.files.mixed, lines(S(4), "mixed-again", 0, 2));
	const second = await run(history, first.state);
	const saved = second.state.sessions as {
		session_aggregates: Record<string, { message_count: number }>;
		stale_session_ids: string[];
	};
	assert.equal(saved.session_aggregates[S(4)]?.message_count, 2);
	assert.equal(saved.session_aggregates[S(3)]?.message_count, 10);
	assert.deepEqual(saved.stale_session_ids, [S(3)]);
	const third = await run(history, second.state);
	assert.deepEqual(third.records, {});
	assert.equal(third.telemetry.tail_bytes_parsed, 0);

	// Its total goes on, also after another file was deleted. In 0.3.48 it then
	// stayed as it was for ever.
	await rm(history.files.quiet);
	await appendFile(history.files.mixed, line(S(3), "mixed-later", 40));
	const fourth = await run(history, third.state);
	const totals = fourth.state.sessions as typeof saved;
	assert.equal(totals.session_aggregates[S(3)]?.message_count, 11);
});

test("a damaged file that was moved is counted once", async (t) => {
	const history = await makeHistory("claude-moved-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	await delay(SETTLE_MS);
	const summaries = (result: { state: State }) =>
		(result.state.sessions as { session_aggregates: Record<string, unknown> })
			.session_aggregates;
	const first = await run(history);
	// The whole folder, with the damaged file among sound ones.
	const beta = dirname(history.files.broken);
	const moved = join(dirname(beta), "-work-gamma");
	await rename(beta, moved);
	const inFolder = await run(history, first.state);
	assert.deepEqual(summaries(inFolder), summaries(await run(history)));

	// The same in parts. The first reads the whole folder, and ends before the
	// session of the damaged file is made again.
	let bytes = 0;
	for (const name of await readdir(moved))
		bytes += (await stat(join(moved, name))).size;
	let part = await run(history, first.state, { bytes });
	const { file_cursors: read } = part.state
		.sessions as unknown as SavedPosition;
	assert.ok(read[join(moved, `${S(8)}.jsonl`)]);
	assert.notDeepEqual(summaries(part), summaries(inFolder));
	for (let parts = 1; part.deferred.size > 0; parts += 1) {
		assert.ok(parts < 20, "every run must get further");
		part = await run(history, part.state, { bytes });
	}
	assert.deepEqual(summaries(part), summaries(inFolder));

	// Only the damaged file, under a new name, with new lines.
	const renamed = join(moved, "renamed.jsonl");
	await rename(join(moved, `${S(8)}.jsonl`), renamed);
	await appendFile(renamed, line(S(8), "broken-later", 5));
	const alone = await run(history, inFolder.state);
	assert.deepEqual(summaries(alone), summaries(await run(history)));
	assert.deepEqual((await run(history, alone.state)).sent, []);

	// Renamed again. It was read too soon after the write to save its inode.
	const { file_cursors } = alone.state.sessions as unknown as SavedPosition;
	assert.ok(file_cursors[renamed]);
	assert.equal(file_cursors[renamed].observed_ino, undefined);
	await rename(renamed, join(moved, "renamed-again.jsonl"));
	assert.deepEqual(
		summaries(await run(history, alone.state)),
		summaries(await run(history)),
	);
});

test("a damaged file that was moved and compressed is counted once", async (t) => {
	const history = await makeHistory("claude-moved-compressed-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	const { broken } = history.files;
	const summaries = (result: { state: State }) =>
		(result.state.sessions as { session_aggregates: Record<string, unknown> })
			.session_aggregates;
	await delay(SETTLE_MS);
	const first = await run(history);

	// Its saved gap stays with it, and is reported on every run.
	await compress(broken);
	const inPlace = await run(history, first.state);
	assert.deepEqual(inPlace.sent, []);
	assert.deepEqual(inPlace.skips, first.skips);

	const beta = dirname(broken);
	await rename(beta, join(dirname(beta), "-work-gamma"));
	await compressAll(history.home);
	for (const { state } of [first, inPlace]) {
		const moved = await run(history, state);
		assert.deepEqual(summaries(moved), summaries(await run(history)));
		assert.deepEqual(
			(moved.state.sessions as { stale_session_ids: string[] })
				.stale_session_ids,
			[],
		);
		assert.deepEqual((await run(history, moved.state)).sent, []);
	}
});

test("a copy does not repair a damaged file in a folder that cannot be read", {
	skip: process.getuid?.() === 0,
}, async (t) => {
	const history = await makeHistory("claude-closed-");
	const beta = dirname(history.files.broken);
	t.after(async () => {
		await chmod(beta, 0o755);
		await rm(history.home, { recursive: true, force: true });
	});
	await delay(SETTLE_MS);
	const first = await run(history);
	await cp(
		history.files.broken,
		join(dirname(beta), "-work-gamma", `${S(8)}.jsonl`),
	);
	const gapsOf = (state: State) =>
		(state.sessions as unknown as SavedPosition).file_cursors[
			history.files.broken
		]?.jsonl_gaps;
	assert.equal((gapsOf(first.state) as unknown[]).length, 1);
	await chmod(beta, 0);
	const closed = await run(history, first.state);
	assert.deepEqual(gapsOf(closed.state), gapsOf(first.state));
});

test("the summary of a session in several files is the one a full read gives", async (t) => {
	const history = await makeHistory("claude-several-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	await delay(SETTLE_MS);
	const key = `sessions:${S(3)}`;
	const versionOf = (state: State): unknown =>
		(
			state.sessions as {
				session_aggregates: Record<string, { version: string }>;
			}
		).session_aggregates[S(3)]?.version;
	let { state } = await run(history);
	// `shared` is read before `mixed`, whose lines name version 2.0.0.
	const more = line(S(3), "shared-later", 30);
	await appendFile(history.files.shared, more);
	const grown = await run(history, state);
	assert.equal(versionOf(grown.state), "2.0.0");
	assert.equal(grown.telemetry.tail_bytes_parsed, 2 * more.length);
	assert.equal(grown.records[key], (await run(history)).records[key]);

	state = grown.state;
	for (const [file, text] of [
		[history.files.shared, nameLine(S(3), "a given name")],
		[
			join(dirname(history.files.shared), "0-first.jsonl"),
			line(S(3), "before-all", 50, { cwd: "/work/elsewhere" }),
		],
		[
			join(dirname(history.files.shared), "z-last.jsonl"),
			line(S(3), "after-all", 51, { cwd: "/work/last" }),
		],
	] as const) {
		await appendFile(file, text);
		const result = await run(history, state);
		assert.equal(result.records[key], (await run(history)).records[key]);
		assert.deepEqual(
			(result.state.sessions as { stale_session_ids: string[] })
				.stale_session_ids,
			[],
		);
		state = result.state;
	}
});

interface SavedPosition {
	file_cursors: Record<string, Record<string, unknown>>;
	local_jsonl_cursor_version: number;
}

/** What an unchanged file can still owe, and what must be sent for it. */
const DEBTS: Record<
	string,
	{
		owe: (messages: SavedPosition, sessions: SavedPosition) => void;
		sends: (key: string) => boolean;
	}
> = {
	"the typed messages": {
		// As 0.3.41 to 0.3.46 saved it.
		owe: (messages) => {
			messages.local_jsonl_cursor_version = 3;
		},
		sends: (key) =>
			["copied-typed", `typed-${ORIGINAL}`, `typed-${COPY}`].some(
				(name) => key === `messages:${uuidOf(name)}`,
			),
	},
	"all messages": {
		owe: (messages) => {
			for (const cursor of Object.values(messages.file_cursors))
				cursor.unemitted_streams = ["messages"];
		},
		sends: (key) => key.startsWith("messages:"),
	},
	"everything, after positions of version 1,": {
		owe: (messages, sessions) => {
			messages.local_jsonl_cursor_version = 1;
			sessions.local_jsonl_cursor_version = 1;
		},
		sends: (key) => !key.includes("one.txt"),
	},
	attachments: {
		owe: (messages) => {
			for (const cursor of Object.values(messages.file_cursors))
				cursor.attachments_owed_from_bytes = 0;
		},
		sends: (key) => key.startsWith("attachments:") && !key.includes("one.txt"),
	},
};

for (const [name, debt] of Object.entries(DEBTS)) {
	test(`unchanged files that owe ${name} are read once more, also in parts`, async (t) => {
		const history = await makeHistory("claude-owed-");
		t.after(() => rm(history.home, { recursive: true, force: true }));
		await delay(SETTLE_MS);
		const whole = await run(history);
		const owing = structuredClone(whole.state);
		debt.owe(owing.messages as SavedPosition, owing.sessions as SavedPosition);
		const due = (await run(history, owing)).sent;
		assert.ok(due.length > 0);
		assert.deepEqual(
			due,
			whole.sent.filter((key) => due.includes(key)),
		);
		assert.ok(due.every(debt.sends));

		const sent: string[] = [];
		let state: State = owing;
		let runs = 0;
		for (let more = true; more; runs += 1) {
			assert.ok(runs < 30, "every run must get further");
			const part = await run(history, state, { bytes: 1 });
			if (runs === 2) {
				// Had this run been stopped, it would have saved nothing, and the
				// next one sends the same.
				const again = await run(history, state, { bytes: 1 });
				assert.deepEqual(again.sent, part.sent);
			}
			sent.push(...part.sent);
			state = part.state;
			more = part.deferred.size > 0;
		}
		assert.ok(runs > 5);
		assert.deepEqual([...sent].sort(), [...due].sort(), "each once");
		// Only the order of the messages decides which of two copies stays.
		const lines = (keys: string[]) =>
			keys.filter((key) => !key.startsWith("sessions:"));
		assert.deepEqual(lines(sent), lines(due), "in the order of one whole run");
		assert.deepEqual((await run(history, state)).sent, []);
	});
}

test("a long history is read in parts, and no part is lost or sent twice", async (t) => {
	const history = await makeHistory("claude-parts-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	await delay(SETTLE_MS);
	const whole = await run(history);
	assert.equal(whole.deferred.size, 0);

	const sent: string[] = [];
	const collected: Record<string, string> = {};
	let state: State | undefined;
	let runs = 0;
	for (let more = true; more; runs += 1) {
		assert.ok(runs < 20, "every run must get further");
		const part = await run(history, state, { bytes: 1 });
		sent.push(...part.sent);
		// As the server does, keep the last record of each key.
		Object.assign(collected, part.records);
		state = part.state;
		more = part.deferred.size > 0;
		// The command line of the local collector shows nothing else of this.
		assert.equal(
			part.progress.filter((text) => text.includes("not copied yet")).length,
			more ? 1 : 0,
		);
	}
	assert.ok(runs > 5);
	assert.deepEqual(sorted(collected), sorted(whole.records));
	const ofFiles = (keys: string[]) =>
		keys.filter((key) => key.startsWith("messages:"));
	assert.deepEqual(ofFiles(sent), ofFiles(whole.sent));
	assert.deepEqual((await run(history, state)).records, {});

	// Finding the rewritten file already reaches the limit.
	await put(history.files.rewritten, lines(S(5), "again", 0, 2));
	const again = await run(history, state, { bytes: 1 });
	assert.ok(again.records[`sessions:${S(5)}`]);
	assert.equal(again.deferred.size, 0);

	// Two unfinished lines are read again each time, and hold up nothing.
	await appendFile(history.files.grows, '{"type":');
	await appendFile(history.files.quiet, '{"type":');
	state = (await run(history, again.state)).state;
	assert.equal((await run(history, state, { bytes: 1 })).deferred.size, 0);
});

test("a part stays under the limit on records of all streams together", async (t) => {
	const history = await makeHistory("claude-records-");
	t.after(() => rm(history.home, { recursive: true, force: true }));
	await delay(SETTLE_MS);
	const whole = await run(history);
	const limit = 30;
	// `quiet`, the largest file, gives 40 messages and 14 attachments.
	const largestFile = 54;
	assert.ok(whole.sent.length > limit + largestFile);
	const collected: Record<string, string> = {};
	let state: State | undefined;
	let runs = 0;
	for (let more = true; more; runs += 1) {
		assert.ok(runs < 20, "every run must get further");
		const part = await run(history, state, { records: limit });
		assert.ok(part.sent.length < limit + largestFile);
		Object.assign(collected, part.records);
		state = part.state;
		more = part.deferred.size > 0;
	}
	assert.ok(runs > 2);
	assert.deepEqual(sorted(collected), sorted(whole.records));
	assert.deepEqual((await run(history, state)).sent, []);
});
