// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When a person goes back to an earlier turn, Codex continues the session in a
 * second file. Up to 0.3.28 both files used the session's line numbers as
 * message keys, so their messages replaced each other. Nobody can tell from a
 * saved position whose text such a row holds now, so the repair only adds rows.
 * Only a rewritten file can still replace a row, one of its own; see #910.
 */

import assert from "node:assert/strict";
import {
	mkdir,
	mkdtemp,
	rename,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

const A = "019d922d-c38b-7e11-ae99-9187af386148";
const B = "029d922d-c38b-7e11-ae99-9187af386149";
const FIRST = `sessions/2026/10/15/rollout-2026-10-15T17-34-00-${A}.jsonl`;
const LATER = `sessions/2026/10/15/rollout-2026-10-15T18-00-00-${A}_${B}.jsonl`;
const THIRD = `sessions/2026/10/16/rollout-2026-10-16T09-00-00-${A}_${B.replace("029", "039")}.jsonl`;

const line = (type: string, payload: unknown) =>
	`${JSON.stringify({ type, timestamp: "2026-10-15T17:34:00.000Z", payload })}\n`;
const says = (text: string) =>
	line("response_item", {
		type: "message",
		role: "user",
		content: [{ type: "input_text", text }],
	});
const META = line("session_meta", { id: A, cwd: "/repo" });
const NO_MESSAGE = line("event_msg", {});

interface State {
	file_cursors: Record<string, Record<string, unknown>>;
	file_mtimes: Record<string, number>;
}

async function put(home: string, file: string, text: string): Promise<void> {
	await mkdir(dirname(join(home, file)), { recursive: true });
	await writeFile(join(home, file), text);
}

/** The first file has a message on line 2 only, the later one on 2, 3 and 4. */
async function splitSession(): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-continued-"));
	await put(home, FIRST, META + says("first") + NO_MESSAGE + NO_MESSAGE);
	await put(home, LATER, META + says("a") + says("b") + says("c"));
	return home;
}

async function collect(
	home: string,
	state?: State,
	env: Record<string, string> = {},
	since?: string,
) {
	const { code, messages } = await runConnectorProtocolSubprocess({
		allowFailedDone: true,
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: "connectors/codex/index.ts",
		env: {
			CODEX_HOME: home,
			PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS: "0",
			...env,
		},
		start: {
			type: "START",
			scope: {
				streams: ["sessions", "messages"].map((name) => ({
					name,
					...(since ? { time_range: { since } } : {}),
				})),
			},
			...(state ? { state: { messages: state } } : {}),
		},
	});
	assert.equal(code, 0);
	const next = messages.findLast(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "messages",
	);
	assert.ok(next);
	const records = messages.flatMap((m) => (m.type === "RECORD" ? [m] : []));
	const ofMessages = records.filter((r) => r.stream === "messages");
	const done = messages.find((m) => m.type === "DONE");
	assert.equal(done?.type === "DONE" && done.records_emitted, records.length);
	return {
		counts: records.flatMap((r) =>
			r.stream === "sessions" ? [r.data.message_count] : [],
		),
		deleted: ofMessages.flatMap((r) => (r.op === "delete" ? [r.key] : [])),
		sent: ofMessages.flatMap((r) =>
			r.op === "delete" ? [] : [`${r.data.id} ${r.data.content}`],
		),
		skips: messages.flatMap((m) => (m.type === "SKIP_RESULT" ? [m] : [])),
		state: structuredClone(next.cursor) as State,
	};
}

/** The position 0.3.28 saved: it named a later file by its path. */
async function positionOfOldVersion(home: string): Promise<State> {
	const { state } = await collect(home);
	const cursors = Object.entries(state.file_cursors).map(([key, cursor]) => {
		const { shared_lines: _, old_keys: __, ...old } = cursor;
		const path = Object.keys(state.file_mtimes).find((p) =>
			p.endsWith(`_${key}.jsonl`),
		);
		return [path ?? key, old] as const;
	});
	return { ...state, file_cursors: Object.fromEntries(cursors) };
}

test("a new sync keeps the messages of both files", async () => {
	const home = await splitSession();
	const first = await collect(home);
	assert.deepEqual(
		first.sent.sort(),
		[`${A}:${B}:2 a`, `${A}:${B}:3 b`, `${A}:${B}:4 c`, `${A}:2 first`].sort(),
	);
	assert.deepEqual([first.deleted, first.counts], [[], [4]]);

	await put(home, LATER, META + says("a") + says("b") + says("c") + says("d"));
	const second = await collect(home, first.state);
	assert.deepEqual(second.sent, [`${A}:${B}:5 d`]);
	assert.deepEqual([second.deleted, second.counts], [[], [5]]);

	const archived = `archived_sessions/${LATER.split("/").at(-1)}`;
	await mkdir(join(home, "archived_sessions"));
	await rename(join(home, LATER), join(home, archived));
	assert.deepEqual((await collect(home, second.state)).sent, []);
});

test("a later file with a damaged first line still belongs to its session", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-continued-"));
	await put(home, LATER, `{invalid}\n${says("later")}`);
	assert.deepEqual((await collect(home)).sent, [`${A}:${B}:2 later`]);
});

test("a copied session with a damaged first line leaves the original alone", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-continued-"));
	const copy = FIRST.replace(A, B);
	const call = (type: string) =>
		line("response_item", { type, call_id: "call_1", output: "done" });
	const calls = call("function_call") + call("function_call_output");
	await put(home, FIRST, META + says("one") + says("two") + calls);
	await put(home, copy, `{invalid}\n${META}${says("one")}${calls}`);
	const { messages } = await runConnectorProtocolSubprocess({
		cwd: join(import.meta.dirname, "../.."),
		entrypoint: "connectors/codex/index.ts",
		env: { CODEX_HOME: home, PDPP_CODEX_ACTIVE_ROLLOUT_QUIET_MS: "0" },
		start: {
			type: "START",
			scope: { streams: [{ name: "messages" }, { name: "function_calls" }] },
		},
	});
	assert.deepEqual(
		messages
			.flatMap((m) =>
				m.type === "RECORD" ? [`${m.data.id} of ${m.data.session_id}`] : [],
			)
			.sort(),
		[
			`${A}:2 of ${A}`,
			`${A}:3 of ${A}`,
			`${B}:3 of ${B}`,
			`${B}:call_1 of ${B}`,
			`call_1 of ${A}`,
		],
	);
});

/** What each line after the first says; null is a line without a message. */
type Files = Record<string, (string | null)[]>;

const DAMAGED = "{damaged";
const fileText = (lines: (string | null)[]) =>
	META +
	lines
		.map((text) => {
			if (text === DAMAGED) return `${text}\n`;
			return text === null ? NO_MESSAGE : says(text);
		})
		.join("");

const texts = (files: Files) =>
	Object.values(files)
		.flat()
		.flatMap((text) => (text === null || text === DAMAGED ? [] : [text]));

/** What 0.3.28 left stored after these syncs. It read a grown file from where
 *  it had stopped, any other changed file whole, and used one set of keys. */
function storedByOldVersion(syncs: Files[]): Map<string, string> {
	const held = new Map<string, string>();
	let before: Files = {};
	for (const files of syncs) {
		for (const file of Object.keys(files).sort()) {
			const lines = files[file] ?? [];
			const known = before[file] ?? [];
			const grown = known.every((text, i) => text === lines[i]);
			lines.forEach((text, i) => {
				if (text !== null && text !== DAMAGED && !(grown && i < known.length))
					held.set(`${A}:${i + 2}`, text);
			});
		}
		before = files;
	}
	return held;
}

function receive(
	held: Map<string, string>,
	run: { deleted: unknown[]; sent: string[] },
): void {
	for (const sent of run.sent) {
		const [id = "", text = ""] = sent.split(" ");
		held.set(id, text);
	}
	for (const id of run.deleted) held.delete(String(id));
}

const ALL = ["f1", null, "f3", null, "f5"];
const CONTINUED = ["a1", "a2", "a3", "a4"];
interface Overlap {
	old: Files[];
	now?: Files;
	/** Files that disappeared after the last sync of the old version. */
	gone?: string[];
	/** Files that disappeared before it: only their path is still known. */
	goneBefore?: string[];
}
const OVERLAPS: Record<string, Overlap> = {
	"the later file is longer": {
		old: [
			{ [FIRST]: ["f1", null] },
			{ [FIRST]: ["f1", null], [LATER]: CONTINUED },
		],
	},
	"the first file is longer": {
		old: [{ [FIRST]: ALL }, { [FIRST]: ALL, [LATER]: ["a1", "a2"] }],
	},
	"no line has a message in both": {
		old: [{ [FIRST]: ["f1", null], [LATER]: [null, "a2"] }],
	},
	"three files": {
		old: [
			{ [FIRST]: ALL, [LATER]: CONTINUED },
			{ [FIRST]: ALL, [LATER]: CONTINUED, [THIRD]: ["b1", null, "b3"] },
		],
	},
	"the first file was shortened after the later one was read": {
		old: [
			{ [FIRST]: ["f1"], [LATER]: CONTINUED },
			{ [FIRST]: ["x1", "x2", "x3"], [LATER]: CONTINUED },
			{ [FIRST]: ["x1"], [LATER]: CONTINUED },
		],
	},
	"the first file was replaced by another text": {
		old: [
			{ [FIRST]: ALL, [LATER]: CONTINUED },
			{ [FIRST]: ["y1", "y2", null, "y4", "y5", "y6"], [LATER]: CONTINUED },
			{ [FIRST]: [null, null, "z3"], [LATER]: CONTINUED },
		],
	},
	"the first file is replaced just before the update": {
		old: [{ [FIRST]: ALL, [LATER]: CONTINUED }],
		now: { [FIRST]: ["y1", "y2", "y3", "y4", "y5"], [LATER]: CONTINUED },
	},
	"the later file was rewritten": {
		old: [
			{ [FIRST]: ALL, [LATER]: CONTINUED },
			{ [FIRST]: ALL, [LATER]: [null, "c2", null, null] },
		],
	},
	"the later file was shortened, and then the first file grew": {
		old: [
			{ [FIRST]: ["f1"], [LATER]: CONTINUED },
			{ [FIRST]: ["f1"], [LATER]: ["a1"] },
		],
		now: { [FIRST]: ["f1", "f2", "f3", "f4"], [LATER]: ["a1"] },
	},
	"both files grew just before the update": {
		old: [{ [FIRST]: ["f1"], [LATER]: CONTINUED }],
		now: { [FIRST]: ["f1", "f2", "f3"], [LATER]: [...CONTINUED, "a5", "a6"] },
	},
	"the first file grew after the later one was deleted": {
		old: [{ [FIRST]: ["f1"], [LATER]: CONTINUED }],
		now: { [FIRST]: ["f1", "f2", "f3"] },
		gone: [LATER],
	},
	"the later file was deleted while the old version ran": {
		old: [{ [FIRST]: ALL, [LATER]: CONTINUED }],
		now: { [FIRST]: ALL },
		goneBefore: [LATER],
	},
	"the first file grew after that": {
		old: [{ [FIRST]: ["f1"], [LATER]: CONTINUED }],
		now: { [FIRST]: ["f1", "f2", "f3"] },
		goneBefore: [LATER],
	},
	"the first file is gone": {
		old: [{ [FIRST]: ALL, [LATER]: CONTINUED, [THIRD]: ["b1", "b2"] }],
		now: { [LATER]: CONTINUED, [THIRD]: ["b1", "b2"] },
		gone: [FIRST],
	},
	"a line of the first file is damaged": {
		old: [{ [FIRST]: ["f1", DAMAGED, "f3"], [LATER]: CONTINUED }],
	},
};

for (const [name, { old, now, gone = [], goneBefore = [] }] of Object.entries(
	OVERLAPS,
)) {
	/** Disk, stored rows and saved position just before the first new sync. */
	const setUp = async () => {
		const home = await mkdtemp(join(tmpdir(), "pdpp-codex-continued-"));
		const write = async (files: Files) => {
			for (const [file, lines] of Object.entries(files))
				await put(home, file, fileText(lines));
		};
		const last = old.at(-1) ?? {};
		await write(last);
		const state = await positionOfOldVersion(home);
		await write(now ?? {});
		for (const file of [...gone, ...goneBefore]) await rm(join(home, file));
		for (const file of goneBefore) delete state.file_cursors[join(home, file)];
		const held = storedByOldVersion(old);
		const before = new Map(held);
		return { before, files: now ?? last, held, home, state };
	};
	const assertWhole = (
		held: Map<string, string>,
		{ before, files }: { before: Map<string, string>; files: Files },
	) => {
		for (const [id, text] of before)
			assert.equal(held.get(id), text, `the stored row ${id} was touched`);
		const all = new Set(held.values());
		assert.deepEqual(
			texts(files).filter((text) => !all.has(text)),
			[],
			"a message on disk is not stored",
		);
	};

	test(`nothing stored is lost when ${name}`, async () => {
		const start = await setUp();
		const run = await collect(start.home, start.state);
		receive(start.held, run);
		assertWhole(start.held, start);
		// Then the session is settled, also when its files are touched.
		const next = await collect(start.home, run.state);
		assert.deepEqual([next.sent, next.deleted], [[], []]);
		const settled = new Map(start.held);
		for (const [file, lines] of Object.entries(start.files))
			await put(start.home, file, fileText(lines));
		receive(settled, await collect(start.home, next.state));
		assert.deepEqual(settled, start.held);
	});

	test(`nor when the first sync is cut off or split, and ${name}`, async () => {
		const start = await setUp();
		const whole = await collect(start.home, start.state);
		const uncut = new Map(start.held);
		receive(uncut, whole);
		// Cut off at any record: what was sent is stored, the position is not.
		for (let sent = 0; sent <= whole.sent.length; sent += 1) {
			const held = new Map(start.held);
			receive(held, { deleted: [], sent: whole.sent.slice(0, sent) });
			for (const [id, text] of start.before) assert.equal(held.get(id), text);
			receive(held, whole);
			assert.deepEqual(held, uncut);
		}
		// Split over several runs by the limit of records for one run.
		const held = new Map(start.held);
		let state = start.state;
		for (let runs = 0; runs < 4; runs += 1) {
			const run = await collect(start.home, state, {
				PDPP_CODEX_MAX_RECORDS_PER_RUN: "1",
			});
			receive(held, run);
			for (const [id, text] of start.before) assert.equal(held.get(id), text);
			state = run.state;
		}
		assert.deepEqual(held, uncut);
	});
}

const OLD_TIME = new Date("2026-10-16T12:00:00Z");
for (const [name, forget] of Object.entries({
	"the first sync after the update has": false,
	"syncs of the old version already had": true,
})) {
	test(`replaced messages also return when ${name} a later start date`, async () => {
		const home = await mkdtemp(join(tmpdir(), "pdpp-codex-continued-"));
		const files: Files = { [FIRST]: ALL, [LATER]: CONTINUED };
		await Promise.all(
			Object.entries(files).map(async ([file, lines]) => {
				await put(home, file, fileText(lines));
				await utimes(join(home, file), OLD_TIME, OLD_TIME);
			}),
		);
		const state = await positionOfOldVersion(home);
		// The old version forgot the position in a file that it left out.
		if (forget) state.file_cursors = {};
		const held = storedByOldVersion([files]);
		const bounded = await collect(home, state, {}, "2026-12-01T00:00:00.000Z");
		assert.deepEqual(bounded.sent, []);

		const whole = await collect(home, bounded.state);
		receive(held, whole);
		const all = new Set(held.values());
		assert.deepEqual(
			texts(files).filter((text) => !all.has(text)),
			[],
		);
		assert.deepEqual((await collect(home, whole.state)).sent, []);
	});
}

test("a session that 0.3.30 repaired keeps what only the server has when the first file grows", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-continued-"));
	const files: Files = { [FIRST]: ["f1"], [LATER]: ["a1"] };
	await put(home, FIRST, fileText(["f1"]));
	await put(home, LATER, fileText(["a1"]));
	const { sent, state } = await collect(home);
	// 0.3.28 saw the later file become shorter. 0.3.30 then sent both files again
	// under separate keys, and could not know of the lines that were gone.
	const held = storedByOldVersion([{ ...files, [LATER]: CONTINUED }, files]);
	receive(held, { deleted: [], sent });
	for (const [key, cursor] of Object.entries(state.file_cursors)) {
		delete cursor.shared_lines;
		if (key === B) cursor.old_keys = "moved";
	}
	const before = new Map(held);
	await put(home, FIRST, fileText(["f1", "f2", "f3", "f4"]));
	const run = await collect(home, state);
	receive(held, run);
	for (const [id, text] of before) assert.equal(held.get(id), text, id);
	const all = new Set(held.values());
	for (const text of ["f1", "f2", "f3", "f4", "a1"]) assert.ok(all.has(text));
	assert.deepEqual((await collect(home, run.state)).sent, []);
});

/** What 0.3.29 to 0.3.31 look at before they delete old rows of a session. */
const marks = ({ file_cursors }: State) => [
	file_cursors[A]?.old_keys,
	file_cursors[B]?.old_keys,
];

test("going back to 0.3.31 deletes no message of a file that was cut", async () => {
	const home = await splitSession();
	const first = await collect(home);
	assert.deepEqual(marks(first.state), [undefined, "moved"]);
	await put(home, FIRST, META);
	const cut = await collect(home, first.state);
	assert.deepEqual(marks(cut.state), ["kept", "moved"]);

	// 0.3.31 saw the cut itself.
	const { state } = cut;
	for (const cursor of Object.values(state.file_cursors)) {
		delete cursor.shared_lines;
		delete cursor.old_keys;
		delete cursor.rewritten;
	}
	Object.assign(state.file_cursors[A] ?? {}, { old_keys: "kept" });
	const updated = await collect(home, state);
	assert.deepEqual(marks(updated.state), ["kept", "moved"]);
	const unchanged = await collect(home, updated.state);
	assert.deepEqual(marks(unchanged.state), ["kept", "moved"]);
});

test("messages of a deleted later file stay when the first file is empty for a while", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-continued-"));
	const files: Files = { [FIRST]: ALL, [LATER]: CONTINUED };
	await put(home, FIRST, fileText(ALL));
	await put(home, LATER, fileText(CONTINUED));
	const old = await positionOfOldVersion(home);
	await rm(join(home, LATER));
	delete old.file_cursors[join(home, LATER)];
	const held = storedByOldVersion([files]);
	const before = new Map(held);

	const updated = await collect(home, old);
	await put(home, FIRST, "");
	const emptied = await collect(home, updated.state);
	await put(home, FIRST, fileText(ALL));
	const restored = await collect(home, emptied.state);
	for (const run of [updated, emptied, restored]) receive(held, run);
	for (const [id, text] of before) assert.equal(held.get(id), text);
});

test("a file cut and grown past its old size between two syncs is read whole", async () => {
	const home = await mkdtemp(join(tmpdir(), "pdpp-codex-continued-"));
	const long = (word: string, count: number) =>
		Array.from({ length: count }, (_, i) =>
			says(`${word}${i}#${"x".repeat(2000)}`),
		);
	const old = long("old", 60);
	await put(home, FIRST, META + old.join(""));
	const first = await collect(home);
	// The first 64 KiB stay the same.
	const now = [...old.slice(0, 45), ...long("new", 40)];
	await put(home, FIRST, META + now.join(""));
	const { sent } = await collect(home, first.state);
	const missing = Array.from({ length: 40 }, (_, i) => `new${i}#`).filter(
		(word) => !sent.some((text) => text.includes(` ${word}`)),
	);
	assert.deepEqual(missing, []);
});
