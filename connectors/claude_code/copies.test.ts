// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Messages that stand in two transcripts. All names and texts are made up. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	appendFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { connectorEntrypoint } from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

type State = Record<string, unknown>;
type Row = Record<string, unknown>;
/** What a server keeps: a record with the same key replaces the one before. */
type Store = Map<string, Row>;

const homes: string[] = [];
after(() =>
	Promise.all(homes.map((home) => rm(home, { recursive: true, force: true }))),
);

const uuidOf = (name: string): string => {
	const hex = createHash("sha256").update(name).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
/** Session names in rising order. */
const session = (n: number): string =>
	`${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const at = (minute: number): string =>
	new Date(Date.UTC(2026, 6, 1, 0, minute)).toISOString();

function line(
	sessionId: string,
	name: string,
	minute: number,
	extra: Row = {},
): string {
	return `${JSON.stringify({
		isSidechain: false,
		message: { role: "user", content: `text of ${name}` },
		sessionId,
		timestamp: at(minute),
		type: "user",
		uuid: uuidOf(name),
		...extra,
	})}\n`;
}

const toolLine = (sessionId: string, name: string, minute: number): string =>
	line(sessionId, name, minute, {
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: `text of ${name}` },
				{ id: `tool-${name}`, input: { name }, name: "Read", type: "tool_use" },
			],
		},
		type: "assistant",
	});

/** `names` from `minute` on, one a minute; those that end in 2 use a tool. */
const talk = (sessionId: string, names: string[], minute: number): string =>
	names
		.map((name, i) =>
			(name.endsWith("2") ? toolLine : line)(sessionId, name, minute + i),
		)
		.join("");

const names = (prefix: string, count: number): string[] =>
	Array.from({ length: count }, (_, i) => `${prefix}${i}`);

class Home {
	readonly store: Store = new Map();
	state: State = {};
	readonly root: string;

	constructor(root: string) {
		this.root = root;
	}

	static async make(): Promise<Home> {
		const root = await mkdtemp(join(tmpdir(), "claude-copies-"));
		homes.push(root);
		return new Home(root);
	}

	main(sessionId: string): string {
		return join(this.root, "projects", "-work", `${sessionId}.jsonl`);
	}

	agent(sessionId: string, name: string): string {
		return join(
			this.root,
			"projects",
			"-work",
			sessionId,
			"subagents",
			`${name}.jsonl`,
		);
	}

	async sync(
		options: { env?: Record<string, string>; streams?: string[] } = {},
	) {
		const streams = options.streams ?? ["sessions", "messages", "attachments"];
		const result = await runConnectorProtocolSubprocess({
			cwd: join(import.meta.dirname, "../.."),
			entrypoint: connectorEntrypoint("claude_code"),
			env: {
				CLAUDE_CODE_HOME: this.root,
				CLAUDE_CODE_PROJECTS_DIR: join(this.root, "projects"),
				...options.env,
			},
			start: {
				scope: { streams: streams.map((name) => ({ name })) },
				state: this.state,
				type: "START",
			},
		});
		assert.equal(result.code, 0, result.stderr);
		const sent: string[] = [];
		let more = false;
		for (const message of result.messages) {
			if (message.type === "RECORD") {
				const key = `${message.stream}:${String(message.key)}`;
				sent.push(key);
				this.store.set(key, message.data);
			} else if (message.type === "STATE") {
				this.state = { ...this.state, [message.stream]: message.cursor };
			} else if (message.type === "SKIP_RESULT") {
				assert.ok(
					"continuation" in message && message.continuation,
					JSON.stringify(message),
				);
				more = true;
			}
		}
		const telemetry = JSON.parse(
			/local_jsonl_telemetry (\{.*\})/.exec(result.stderr)?.[1] ?? "{}",
		) as Record<string, number>;
		return { more, sent, telemetry };
	}

	/** The texts of one conversation, in the order of time. */
	read(sessionId: string, agent: string | null = null): string[] {
		return [...this.store]
			.filter(
				([key, row]) =>
					key.startsWith("messages:") &&
					row.session_id === sessionId &&
					row.subagent_session_id === agent,
			)
			.map(([, row]) => row)
			.sort((a, b) =>
				String(a.timestamp).localeCompare(String(b.timestamp), "en"),
			)
			.map((row) => String(row.content).split("\n")[0]?.slice(8) ?? "");
	}

	keysOf(sessionId: string): string[] {
		return [...this.store]
			.filter(
				([key, row]) =>
					key.startsWith("messages:") && row.session_id === sessionId,
			)
			.map(([key]) => key);
	}

	/** Each session says as many messages as the store has for it. */
	checkCounts(): void {
		for (const [key, row] of this.store) {
			if (!key.startsWith("sessions:")) continue;
			const agent = row.kind === "subagent";
			const stored = agent
				? this.read(String(row.parent_session_id), String(row.id))
				: this.read(String(row.id));
			assert.equal(stored.length, row.message_count, `count of ${key}`);
		}
	}
}

async function put(path: string, text: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, text);
}

/** The records a server has after one sync of the same files. */
async function atOnce(home: Home): Promise<Store> {
	const fresh = new Home(home.root);
	await fresh.sync();
	return fresh.store;
}

const plain = (name: string): string => `messages:${uuidOf(name)}`;
const [A, B, C] = [session(1), session(2), session(3)];
const OLD = names("old", 6);

for (const [first, second, order] of [
	[A, B, "after"],
	[B, A, "before"],
] as const)
	test(`a continued session named ${order} the first one leaves both complete`, async () => {
		const home = await Home.make();
		const [own, later] = [names("own", 3), names("later", 4)];
		await put(home.main(first), talk(first, [...OLD, ...own], 0));
		await put(
			home.main(second),
			talk(second, OLD, 0) + talk(second, later, 100),
		);
		await home.sync();
		assert.deepEqual(home.read(first), [...OLD, ...own]);
		assert.deepEqual(home.read(second), [...OLD, ...later]);
		// Every message has its plain key in one place, and ordinary ones there.
		for (const name of OLD) assert.ok(home.store.has(plain(name)), name);
		for (const name of own)
			assert.equal(home.store.get(plain(name))?.session_id, first);
		for (const name of later)
			assert.equal(home.store.get(plain(name))?.session_id, second);
		// A tool block belongs to the message of its own session.
		const blocks = [...home.store.values()].filter(
			(row) => row.tool_use_id === "tool-old2",
		);
		assert.deepEqual(blocks.map((row) => row.session_id).sort(), [A, B]);
		for (const block of blocks)
			assert.equal(
				home.store.get(`messages:${block.parent_uuid}`)?.session_id,
				block.session_id,
			);
		home.checkCounts();
		assert.deepEqual((await home.sync()).sent, [], "nothing is sent again");
	});

test("when the times tell which session is the first, it keeps the plain keys", async () => {
	const home = await Home.make();
	const own = names("start", 3);
	// The new file has a line of its own, then only the later old messages.
	await put(home.main(A), talk(A, [...own, ...OLD], 0));
	await put(
		home.main(B),
		line(B, "hook", 500) + talk(B, OLD, 3) + talk(B, ["next"], 501),
	);
	await home.sync();
	for (const name of OLD)
		assert.equal(home.store.get(plain(name))?.session_id, A);
	assert.deepEqual(home.read(A), [...own, ...OLD]);
	assert.deepEqual(home.read(B), [...OLD, "hook", "next"]);
	home.checkCounts();
});

test("a message in a main transcript and in its sub-agent stays in both", async () => {
	const home = await Home.make();
	const main = [...names("main", 4), ...OLD, ...names("end", 2)];
	await put(home.main(A), talk(A, main, 0));
	await put(
		home.agent(A, "agent-x1"),
		talk(A, OLD, 4) + talk(A, names("work", 3), 10),
	);
	await home.sync();
	assert.deepEqual(home.read(A), main);
	assert.deepEqual(home.read(A, "agent-x1"), [...OLD, ...names("work", 3)]);
	for (const name of OLD)
		assert.equal(home.store.get(plain(name))?.subagent_session_id, null);
	home.checkCounts();
	assert.deepEqual((await home.sync()).sent, []);
});

test("a copy with changed times and one that starts in the middle are found later too", async () => {
	const home = await Home.make();
	const long = names("long", 40);
	const filler = { padding: "x".repeat(9_000) };
	await put(
		home.main(B),
		long.map((name, i) => line(B, name, i, filler)).join(""),
	);
	await home.sync();
	// From the middle, but not up to the end.
	await put(
		home.main(A),
		talk(A, long.slice(20, 30), 20) + talk(A, ["fork"], 300),
	);
	// From the start, with the time of the continuation.
	await put(home.main(C), talk(C, [...long.slice(0, 5), "again"], 400));
	const next = await home.sync();
	assert.deepEqual(home.read(B), long);
	assert.deepEqual(home.read(A), [...long.slice(20, 30), "fork"]);
	assert.deepEqual(home.read(C), [...long.slice(0, 5), "again"]);
	for (const name of long)
		assert.equal(home.store.get(plain(name))?.session_id, B);
	assert.ok(!next.sent.some((key) => key === plain("long10")));
	home.checkCounts();
	assert.deepEqual((await home.sync()).sent, []);
});

test("a copy that comes after the first file is gone does not take its messages", async () => {
	for (const again of [false, true]) {
		const home = await Home.make();
		await put(home.main(A), talk(A, OLD, 0));
		if (again) await put(home.main(B), talk(B, [...OLD, "b"], 0));
		await home.sync();
		await rm(home.main(A));
		await put(home.main(B), talk(B, [...OLD, "b"], 0));
		await home.sync();
		await put(home.main(C), talk(C, [...OLD, "c"], 0));
		await home.sync();
		assert.deepEqual(home.read(A), OLD);
		assert.deepEqual(home.read(B), [...OLD, "b"]);
		assert.deepEqual(home.read(C), [...OLD, "c"]);
		// Written anew, the copy has no saved lines any more.
		await put(
			home.main(B),
			line(B, "new-start", 0) + talk(B, [...OLD, "b"], 0),
		);
		await home.sync();
		assert.deepEqual(home.read(A), OLD);
		assert.deepEqual(home.read(C), [...OLD, "c"]);
		assert.deepEqual((await home.sync()).sent, []);
	}
});

test("messages alone, attachments alone and both give the same records", async () => {
	const home = await Home.make();
	await put(home.main(A), talk(A, [...OLD, "a"], 0));
	await home.sync();
	// This name is greater, so it takes the plain keys, also of attachments that
	// the next sync does not ask for.
	await put(home.main(B), talk(B, [...OLD, "b"], 0));
	await home.sync({ streams: ["messages"] });
	assert.deepEqual(home.read(A), [...OLD, "a"]);
	assert.deepEqual(home.read(B), [...OLD, "b"]);
	await home.sync({ streams: ["attachments"] });
	await home.sync();
	assert.deepEqual(home.store, await atOnce(home));

	const other = new Home(home.root);
	await other.sync({ streams: ["attachments"] });
	await other.sync({ streams: ["sessions", "messages"] });
	await other.sync();
	assert.deepEqual(other.store, home.store);
});

/** A place in the form that versions 0.3.54 to 0.3.58 saved it. */
function savedBefore(state: State, version: 54 | 58): State {
	const old = structuredClone(state) as Record<
		string,
		{
			file_cursors: Record<string, Row>;
			file_mtimes: Record<string, number>;
			gone_marks?: unknown;
		}
	>;
	delete old.messages?.gone_marks;
	for (const cursor of Object.values(old.messages?.file_cursors ?? {})) {
		delete cursor.copies;
		delete cursor.mark;
		delete cursor.owed_lines;
	}
	// Up to 0.3.57 both lists repeated the change time of every position.
	if (version < 58)
		for (const saved of [old.messages, old.sessions])
			for (const [path, cursor] of Object.entries(saved?.file_cursors ?? {}))
				if (saved) saved.file_mtimes[path] = Number(cursor.observed_mtime_ms);
	return old;
}

for (const version of [54, 58] as const)
	test(`from a place of 0.3.${version}, only the transcripts with copies are read again`, async () => {
		const home = await Home.make();
		const padding = "x".repeat(5_000);
		const quiet = (id: string, prefix: string) =>
			names(prefix, 300)
				.map((name, i) => line(id, name, i, { padding }))
				.join("");
		// Large files that ran at the same time, and share nothing.
		for (const n of [5, 6, 7])
			await put(home.main(session(n)), quiet(session(n), `quiet${n}-`));
		await put(home.agent(session(5), "agent-q"), talk(session(5), ["q"], 50));
		await put(home.main(A), talk(A, [...OLD, "a"], 0));
		await put(home.main(B), talk(B, [...OLD, "b"], 0));
		// A sub-agent that repeats messages from the middle of a large main file.
		await put(
			home.agent(session(6), "agent-m"),
			talk(session(6), names("quiet6-", 60).slice(50), 50),
		);
		await home.sync();
		const right = new Map(home.store);

		// Up to 0.3.58 the file read last kept the message, under its plain key.
		const shared = [...OLD, ...names("quiet6-", 60).slice(50)];
		const copyKeys = [...home.store.keys()].filter((key) => {
			const row = home.store.get(key);
			return (
				key.startsWith("messages:") &&
				!shared.some((name) => plain(name) === key) &&
				shared.some((name) =>
					String(row?.content).startsWith(`text of ${name}`),
				)
			);
		});
		assert.equal(copyKeys.length, shared.length);
		for (const key of copyKeys) home.store.delete(key);
		home.state = savedBefore(home.state, version);

		const update = await home.sync();
		assert.deepEqual(home.store, right);
		assert.ok(
			update.sent.every((key) => {
				const text = String(home.store.get(key)?.content ?? "");
				return (
					key.startsWith("attachments:") ||
					shared.some((name) => text.startsWith(`text of ${name}`))
				);
			}),
			"no ordinary message and no session is sent",
		);
		assert.equal(update.telemetry.copy_check_files_read_again, 4);
		const everything = 3 * Buffer.byteLength(quiet(session(5), "quiet5-"));
		// The one large file with copies, and a small part of the others.
		assert.ok((update.telemetry.copy_check_bytes_read ?? 0) < everything * 0.7);
		home.checkCounts();
		const steady = await home.sync();
		assert.deepEqual(steady.sent, []);
		assert.equal(steady.telemetry.copy_check_bytes_read, 0);
	});

test("the saved place has the same size for few and for many messages", async () => {
	const sizeWith = async (count: number): Promise<number> => {
		const home = await Home.make();
		const many = names("m", count);
		await put(home.main(A), talk(A, [...many, "a"], 0));
		await put(home.main(B), talk(B, [...many, "b"], 0));
		await home.sync();
		assert.equal(home.read(A).length, count + 1);
		return JSON.stringify(home.state).length;
	};
	const [few, lots] = [await sizeWith(10), await sizeWith(2_000)];
	assert.ok(Math.abs(lots - few) < 100, `${few} and ${lots} characters`);
});

test("counts stay right when another session takes over the plain keys", async () => {
	const home = await Home.make();
	await put(home.main(A), talk(A, [...OLD, "a"], 0));
	await home.sync();
	await put(home.main(B), talk(B, [...OLD, "b"], 0));
	await home.sync();
	home.checkCounts();
	assert.equal(home.keysOf(A).length, OLD.length + 1);
	assert.equal(home.keysOf(B).length, OLD.length + 1);
	assert.equal(
		[...home.store.keys()].filter((key) => key.startsWith("messages:")).length,
		2 * (OLD.length + 1),
	);
});

/** Small numbers that are the same in every run of the test. */
function dice(seed: number): (sides: number) => number {
	let state = seed;
	return (sides) => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return (state >>> 8) % sides;
	};
}

/**
 * New sessions, continued ones and sub-agents come and grow, files are
 * compressed, syncs end early, or ask for less. In the end the server has what
 * one sync of all files gives.
 */
async function anyOrder(seed: number): Promise<void> {
	const roll = dice(seed);
	const home = await Home.make();
	const files: { agent: string | null; id: string; names: string[] }[] = [];
	const pathOf = (file: (typeof files)[number]) =>
		file.agent ? home.agent(file.id, file.agent) : home.main(file.id);
	const minutes = new Map<string, number>();
	let clock = 0;
	const text = (file: (typeof files)[number], from = 0) =>
		file.names
			.slice(from)
			.map((name) =>
				(name.endsWith("2") ? toolLine : line)(
					file.id,
					name,
					minutes.get(name) ?? 0,
				),
			)
			.join("");
	const newSession = (): string => {
		let id = session(1 + roll(997));
		while (files.some((file) => file.id === id)) id = session(1 + roll(997));
		return id;
	};
	const speak = (count: number): string[] =>
		Array.from({ length: count }, () => {
			clock += 1;
			minutes.set(`n${clock}`, clock);
			return `n${clock}`;
		});
	for (let step = 0; step < 6; step += 1) {
		for (let change = 0; change < 2; change += 1) {
			const file = files[roll(Math.max(1, files.length))];
			const kind = file ? roll(4) : 0;
			if (kind === 0 || !file) {
				const id = newSession();
				files.push({ agent: null, id, names: speak(1 + roll(5)) });
			} else if (kind === 3) {
				const more = speak(1 + roll(3));
				const path = pathOf(file);
				if (existsSync(`${path}.zst`)) {
					await put(
						path,
						zstdDecompressSync(await readFile(`${path}.zst`)).toString(),
					);
					await rm(`${path}.zst`);
				}
				file.names.push(...more);
				if (existsSync(path))
					await appendFile(path, text(file, file.names.length - more.length));
			} else {
				const from = roll(3) === 0 ? roll(file.names.length) : 0;
				const copied = file.names.slice(from);
				const before = roll(3) === 0 ? speak(1) : [];
				files.push({
					agent: kind === 2 ? `agent-${files.length}` : null,
					id: kind === 2 ? file.id : newSession(),
					names: [...before, ...copied, ...speak(1 + roll(3))],
				});
			}
		}
		for (const file of files) {
			const path = pathOf(file);
			if (existsSync(path) || existsSync(`${path}.zst`)) continue;
			await put(path, text(file));
		}
		const packed = files[roll(files.length)];
		if (packed && roll(3) === 0 && existsSync(pathOf(packed))) {
			const path = pathOf(packed);
			await writeFile(`${path}.zst`, zstdCompressSync(await readFile(path)));
			await rm(path);
		}
		const streams = [
			undefined,
			undefined,
			["sessions", "messages"],
			["messages"],
			["attachments"],
		][roll(5)];
		await home.sync({
			...(streams ? { streams } : {}),
			...(roll(2) === 0
				? {
						env: { PDPP_CLAUDE_CODE_RUN_LIMIT_BYTES: String(300 + roll(3000)) },
					}
				: {}),
		});
	}
	for (let syncs = 0; ; syncs += 1) {
		const { more } = await home.sync();
		if (!more) break;
		assert.ok(syncs < 20, "it comes to an end");
	}
	for (const file of files)
		assert.deepEqual(
			home.read(file.id, file.agent).sort(),
			[...file.names].sort(),
			`seed ${seed}`,
		);
	assert.deepEqual(
		Object.fromEntries([...home.store].sort()),
		Object.fromEntries([...(await atOnce(home))].sort()),
		`seed ${seed}`,
	);
	home.checkCounts();
	assert.deepEqual((await home.sync()).sent, [], `seed ${seed}`);
}

const FIRST_SEED = Number(process.env.COPIES_SEED ?? 1);
const SEEDS = Number(process.env.COPIES_SEEDS ?? 12);
test("any order of files, growth, stops and streams gives the same records", async () => {
	for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed += 1)
		await anyOrder(seed);
});
