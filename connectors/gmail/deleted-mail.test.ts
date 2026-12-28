// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { FetchMessageObject, ListResponse } from "imapflow";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	deletedMailFolders,
	readDeletedMailPositions,
} from "./deleted-mail.ts";
import { makeEmitDelete, makeEmitRecord, syncMail } from "./index.ts";
import { decodeBodystructureForAttachments } from "./parsers.ts";
import type { StreamRequest } from "./types.ts";

const ALL = "[Gmail]/All Mail";
const TRASH = "[Gmail]/Papelera";
const SPAM = "[Gmail]/Spam";
const NOW = "2026-02-01T12:00:00.000Z";
const TEXT = { type: "text/plain", part: "1", encoding: "7bit", size: 9 };
const WITH_FILE = {
	type: "multipart/mixed",
	childNodes: [
		TEXT,
		{
			type: "application/pdf",
			part: "2",
			encoding: "base64",
			size: 30,
			disposition: "attachment",
			dispositionParameters: { filename: "invented.pdf" },
		},
	],
};

const WITH_FILE_IN_FORWARD = {
	type: "multipart/mixed",
	part: "2",
	childNodes: [
		{ ...TEXT, part: "2.1" },
		{ ...WITH_FILE.childNodes[1], part: "2.2" },
	],
};

type Mail = { id: string; thread: string; structure: object };
type Folder = { epoch: bigint; next: number; rows: Map<number, Mail> };
type Fault = (
	folder: string,
	command: "open" | "search" | "fetch",
	query: Record<string, unknown>,
) => "refuse" | "drop" | "repeat" | "cut" | undefined;

/** One Gmail account in memory: a move gives the message a new UID in the other folder. */
class Account {
	folders = new Map<string, Folder>(
		[ALL, TRASH, SPAM].map((path) => [
			path,
			{ epoch: 7n, next: 1, rows: new Map() },
		]),
	);
	hidden = new Set<string>();
	fault: Fault = () => undefined;
	/** The connection is gone, so a refused command is not Gmail's answer. */
	lost = false;
	/** A server that marks this folder as Trash. */
	trashIs = TRASH;
	/** Runs once, when All Mail is opened. */
	onAllMail: (() => void) | undefined;
	commands: string[] = [];

	add(id: string, thread: string, path = ALL, structure: object = TEXT) {
		const folder = this.folders.get(path)!;
		folder.rows.set(folder.next++, { id, thread, structure });
	}
	move(id: string, to: string | null) {
		for (const folder of this.folders.values()) {
			for (const [uid, mail] of folder.rows) {
				if (mail.id !== id) continue;
				folder.rows.delete(uid);
				if (to) this.add(mail.id, mail.thread, to, mail.structure);
				return;
			}
		}
	}
	ids(path = ALL) {
		return [...this.folders.get(path)!.rows.values()]
			.map((mail) => mail.id)
			.sort();
	}
	threads() {
		return [
			...new Set(
				[...this.folders.get(ALL)!.rows.values()].map((mail) => mail.thread),
			),
		].sort();
	}

	client() {
		let open = "";
		const at = () => this.folders.get(open)!;
		/** The messages a UID range names, in UID order. */
		const named = (range: string): [number, Mail][] => {
			const { next, rows } = at();
			return [
				...new Set(
					range.split(",").flatMap((part) => {
						const [from, to = from] = part
							.split(":")
							.map((end) => (end === "*" ? next - 1 : Number(end)));
						return Array.from(
							{ length: Math.max(0, Math.min(to!, next - 1) - from! + 1) },
							(_, i) => from! + i,
						);
					}),
				),
			]
				.sort((a, b) => a - b)
				.flatMap((uid) =>
					rows.has(uid) ? [[uid, rows.get(uid)!] as [number, Mail]] : [],
				);
		};
		const row = (uid: number, mail: Mail): FetchMessageObject =>
			({
				seq: uid,
				uid,
				emailId: mail.id,
				threadId: mail.thread,
				flags: new Set<string>(),
				labels: new Set(["synthetic"]),
				internalDate: new Date("2026-01-10T12:00:00.000Z"),
				size: 20,
				headers: Buffer.from(""),
				envelope: {
					subject: `Synthetic ${at().rows.size}`,
					from: [{ address: "fixture@example.invalid" }],
				},
				bodyStructure: mail.structure,
			}) as FetchMessageObject;
		const account = this;
		return {
			get usable() {
				return !account.lost;
			},
			close() {},
			get mailbox() {
				const { epoch, next, rows } = at();
				return {
					path: open,
					delimiter: "/",
					exists: rows.size,
					flags: new Set<string>(),
					uidNext: next,
					uidValidity: epoch,
				};
			},
			async list() {
				const use = {
					[ALL]: "\\All",
					[account.trashIs]: "\\Trash",
					[SPAM]: "\\Junk",
				} as Record<string, string>;
				return [...account.folders.keys()]
					.filter((path) => !account.hidden.has(path))
					.map((path) => ({
						path,
						specialUse: use[path],
						specialUseSource: "extension",
					})) as ListResponse[];
			},
			async getMailboxLock(path: string) {
				if (account.fault(path, "open", {}) === "refuse")
					throw new Error("Command failed");
				open = path;
				if (path === ALL) {
					account.onAllMail?.();
					account.onAllMail = undefined;
				}
				return { path, release() {} };
			},
			async search(query: {
				uid?: string;
				threadId?: string;
				or?: { threadId: string }[];
			}) {
				account.commands.push(`search ${open}`);
				const fault = account.fault(open, "search", query);
				if (fault === "refuse") return false;
				const found = (query.uid === undefined ? [...at().rows] : named(query.uid))
					.filter(
						([, mail]) =>
							(query.threadId === undefined ||
								mail.thread === query.threadId) &&
							(query.or === undefined ||
								query.or.some((clause) => clause.threadId === mail.thread)),
					)
					.map(([uid]) => uid);
				// A list cut off in one answer: the rest is simply not there.
				return fault === "cut" ? found.slice(0, 1) : found;
			},
			async fetchOne(uid: string | number) {
				const mail = at().rows.get(Number(uid));
				return mail
					? {
							...row(Number(uid), mail),
							bodyParts: new Map([["1", Buffer.from("invented")]]),
						}
					: false;
			},
			async *fetch(range: string, query: Record<string, unknown>) {
				if (query.changedSince !== undefined) return;
				account.commands.push(`fetch ${open}`);
				const fault = account.fault(open, "fetch", query);
				if (fault === "refuse") throw new Error("Command failed");
				const found = named(range);
				for (const [uid, mail] of fault === "repeat"
					? found.map(() => found[0]!)
					: found) {
					yield fault === "drop"
						? ({ seq: uid, uid } as FetchMessageObject)
						: row(uid, mail);
				}
			},
		} as unknown as Parameters<typeof syncMail>[0];
	}
}

const EVERY = ["messages", "threads", "message_bodies"];

/** The app's side: rows by stream, and the position of the last run that ended well. */
class App {
	state: Record<string, unknown> = {};
	rows = new Map<string, Map<string, unknown>>();
	events: EmittedMessage[] = [];

	stream(name: string) {
		if (!this.rows.has(name)) this.rows.set(name, new Map());
		return this.rows.get(name)!;
	}
	keys(name: string) {
		return [...this.stream(name).keys()].sort();
	}
	deletes() {
		return this.events.filter((e) => e.type === "RECORD" && e.op === "delete")
			.length;
	}
	said(pattern: RegExp) {
		return this.events.filter(
			(e) => e.type === "PROGRESS" && pattern.test(e.message),
		).length;
	}

	async sync(
		account: Account,
		options: {
			streams?: string[];
			only?: Record<string, string[]>;
			ranges?: Record<string, { since?: string; until?: string }>;
			stopAfter?: number;
			recoveryOnly?: boolean;
		} = {},
	) {
		const requested = new Map(
			(options.streams ?? EVERY).map((name) => [
				name,
				{
					name,
					...(options.only?.[name] ? { resources: options.only[name] } : {}),
					...(options.ranges?.[name]
						? { time_range: options.ranges[name] }
						: {}),
				} as StreamRequest,
			]),
		);
		const only = new Map(
			[...requested.keys()].map((name) => [
				name,
				options.only?.[name] ? new Set(options.only[name]) : null,
			]),
		);
		this.events = [];
		let writes = 0;
		const write = async (event: EmittedMessage) => {
			if (options.stopAfter !== undefined && writes++ >= options.stopAfter)
				throw new Error("Synthetic stop");
			this.events.push(event);
			if (event.type !== "RECORD") return;
			if (event.op === "delete")
				this.stream(event.stream).delete(String(event.key));
			else this.stream(event.stream).set(String(event.key), event.data);
		};
		const states: Record<string, unknown> = {};
		const stdout = process.stdout.write;
		process.stdout.write = ((data: string) => {
			try {
				const event = JSON.parse(data) as EmittedMessage;
				if (event.type === "STATE") states[event.stream] = event.cursor;
				this.events.push(event);
			} catch {
				/* not a protocol line */
			}
			return true;
		}) as typeof process.stdout.write;
		let stopped = false;
		try {
			await syncMail(account.client(), structuredClone(this.state), {
				emitRecord: makeEmitRecord(only, NOW, () => {}, write),
				emitDelete: makeEmitDelete(only, NOW, () => {}, write),
				emittedAt: NOW,
				requested,
				...(options.recoveryOnly ? { recoveryOnly: true } : {}),
			});
		} catch (error) {
			if (!/Synthetic stop/.test(String(error))) throw error;
			stopped = true;
		} finally {
			process.stdout.write = stdout;
		}
		if (!stopped) Object.assign(this.state, JSON.parse(JSON.stringify(states)));
		return stopped;
	}
	matches(account: Account) {
		assert.deepEqual(this.keys("messages"), account.ids());
		assert.deepEqual(this.keys("message_bodies"), account.ids());
		assert.deepEqual(this.keys("threads"), account.threads());
		for (const [id, row] of this.stream("threads")) {
			const count = [...account.folders.get(ALL)!.rows.values()].filter(
				(mail) => mail.thread === id,
			).length;
			assert.equal(
				(row as { message_count: number }).message_count,
				count,
				`messages in ${id}`,
			);
		}
	}
}

async function synced() {
	const account = new Account();
	for (const [id, thread] of [
		["a1", "10"],
		["a2", "10"],
		["b1", "20"],
		["c1", "30"],
	] as const)
		account.add(id, thread);
	const app = new App();
	await app.sync(account);
	app.matches(account);
	return { account, app };
}
const positions = (app: App) => readDeletedMailPositions(app.state);

test("mail moved to Trash or Spam leaves messages, bodies and conversations", async () => {
	const { account, app } = await synced();
	account.move("a1", TRASH);
	account.move("b1", TRASH);
	account.move("c1", SPAM);
	await app.sync(account);
	assert.deepEqual(app.keys("messages"), ["a2"]);
	app.matches(account);
	await app.sync(account);
	assert.equal(app.deletes(), 0, "a quiet run repeats nothing");
	assert.equal(app.said(/Trash|Spam/), 0);
	app.matches(account);
});

test("restored mail and its conversation come back", async () => {
	const { account, app } = await synced();
	account.move("a1", TRASH);
	account.move("b1", TRASH);
	await app.sync(account);
	account.move("a1", ALL);
	account.move("b1", ALL);
	await app.sync(account);
	assert.equal(app.keys("messages").length, 4);
	app.matches(account);
});

test("mail restored while the run is between the two reads stays", async () => {
	const { account, app } = await synced();
	account.move("a1", TRASH);
	account.move("b1", TRASH);
	account.onAllMail = () => {
		account.move("a1", ALL);
		account.move("b1", ALL);
	};
	await app.sync(account);
	app.matches(account);
});

test("mail that is only missing from All Mail is never removed", async () => {
	const { account, app } = await synced();
	account.move("a1", null);
	account.move("b1", null);
	await app.sync(account);
	assert.equal(app.deletes(), 0);
	assert.equal(app.keys("messages").length, 4);
	assert.deepEqual(app.keys("threads"), ["10", "20", "30"]);
});

test("a hidden folder, or one that refuses, removes nothing and is read later", async () => {
	for (const how of ["hidden", "open", "search", "fetch", "drop"] as const) {
		const { account, app } = await synced();
		account.move("b1", TRASH);
		account.add("d1", "40");
		if (how === "hidden") account.hidden.add(TRASH);
		else
			account.fault = (folder, command) =>
				folder !== TRASH
					? undefined
					: how === "drop"
						? "drop"
						: command === how
							? "refuse"
							: undefined;
		const before = positions(app).trash;
		await app.sync(account);
		assert.equal(app.deletes(), 0, how);
		assert.ok(
			app.keys("messages").includes("b1") &&
				app.keys("messages").includes("d1"),
			how,
		);
		assert.equal(
			app.said(/did not let this sync read all of Trash/),
			how === "hidden" || how === "drop" ? 0 : 1,
			how,
		);
		assert.equal(
			app.said(/no complete answer for 1 message in Trash/),
			how === "drop" ? 1 : 0,
			how,
		);
		if (how === "drop") continue;
		assert.deepEqual(positions(app).trash, before, how);
		account.hidden.clear();
		account.fault = () => undefined;
		await app.sync(account);
		app.matches(account);
	}
});

test("a folder that is both All Mail and Trash removes nothing", async () => {
	const { account, app } = await synced();
	account.trashIs = ALL;
	delete (app.state.messages as Record<string, unknown>).deleted_mail;
	await app.sync(account);
	assert.equal(app.deletes(), 0);
	app.matches(account);
});

test("one member named twice does not stand for another", async () => {
	const { account, app } = await synced();
	account.add("b2", "20");
	await app.sync(account);
	account.move("b1", TRASH);
	account.move("a1", TRASH);
	account.fault = (folder, command, query) =>
		folder === ALL && command === "fetch" && !("bodyStructure" in query)
			? "repeat"
			: undefined;
	await app.sync(account);
	app.matches(account);
});

test("an item left out of one answer is asked for again", async () => {
	const { account, app } = await synced();
	account.move("b1", TRASH);
	let first = true;
	account.fault = (folder, command) => {
		if (folder !== TRASH || command !== "fetch" || !first) return undefined;
		first = false;
		return "drop";
	};
	await app.sync(account);
	app.matches(account);
	assert.equal(app.said(/no complete answer/), 0);
});

test("a lost connection ends the run and keeps the position", async () => {
	const { account, app } = await synced();
	account.move("b1", TRASH);
	const before = structuredClone(app.state);
	account.lost = true;
	account.fault = (folder, command) =>
		folder === TRASH && command === "fetch" ? "refuse" : undefined;
	await assert.rejects(app.sync(account), /Command failed/);
	assert.deepEqual(app.state, before);
});

test("a conversation is kept until All Mail answers", async () => {
	for (const how of ["search", "fetch"] as const) {
		const { account, app } = await synced();
		account.move("b1", TRASH);
		account.move("a1", TRASH);
		account.fault = (folder, command, query) =>
			folder === ALL &&
			command === how &&
			(how === "search"
				? "or" in query || "threadId" in query
				: !("bodyStructure" in query))
				? "refuse"
				: undefined;
		await app.sync(account);
		assert.deepEqual(app.keys("messages"), ["a2", "c1"], how);
		assert.deepEqual(app.keys("threads"), ["10", "20", "30"], how);
		account.fault = () => undefined;
		await app.sync(account);
		app.matches(account);
	}
});

test("a member that names no conversation does not empty one", async () => {
	const { account, app } = await synced();
	account.move("b1", TRASH);
	account.move("a1", TRASH);
	account.fault = (folder, command, query) =>
		folder === ALL && command === "fetch" && !("bodyStructure" in query)
			? "drop"
			: undefined;
	await app.sync(account);
	app.matches(account);
});

test("a run that stops after any write leaves the rest for the next one", async () => {
	for (let stopAfter = 0; ; stopAfter++) {
		const { account, app } = await synced();
		account.move("a1", TRASH);
		account.move("b1", SPAM);
		account.add("d1", "40");
		const stopped = await app.sync(account, { stopAfter });
		if (!stopped) {
			assert.ok(stopAfter > 5);
			app.matches(account);
			return;
		}
		await app.sync(account);
		app.matches(account);
	}
});

test("20,000 messages in Trash are worked off in parts, and the position stays small", async () => {
	const { account, app } = await synced();
	for (let i = 0; i < 20_000; i++)
		account.add((0x10000 + i).toString(16), (0x90000 + i).toString(16), TRASH);
	account.move("b1", TRASH);
	for (let run = 1; run <= 5; run++) {
		await app.sync(account);
		assert.ok(JSON.stringify(positions(app)).length < 400);
		assert.equal(app.keys("messages").includes("b1"), run < 5, `run ${run}`);
	}
	app.matches(account);
	account.commands = [];
	await app.sync(account);
	assert.ok(
		!account.commands.some((command) => command.endsWith(TRASH)),
		"a quiet run reads nothing in Trash",
	);
});

test("new numbering in Trash starts that folder again and only that one", async () => {
	const { account, app } = await synced();
	account.move("b1", TRASH);
	await app.sync(account);
	const spam = positions(app).spam;
	account.folders.set(TRASH, { epoch: 8n, next: 1, rows: new Map() });
	account.move("c1", TRASH);
	await app.sync(account);
	app.matches(account);
	assert.deepEqual(positions(app).spam, spam);
	assert.equal(positions(app).trash?.uidvalidity, 8);
});

test("each stream keeps its own position", async () => {
	const { account, app } = await synced();
	account.move("b1", TRASH);
	await app.sync(account, { streams: ["messages"] });
	assert.ok(!app.keys("messages").includes("b1"));
	assert.ok(app.keys("message_bodies").includes("b1"));
	assert.ok(app.keys("threads").includes("20"));
	await app.sync(account);
	assert.equal(
		app.deletes(),
		2,
		"the body and the conversation, not the message again",
	);
	app.matches(account);
});

test("a run for named records removes only those", async () => {
	const { account, app } = await synced();
	account.move("a1", TRASH);
	account.move("b1", TRASH);
	await app.sync(account, {
		streams: ["messages"],
		only: { messages: ["b1"] },
	});
	assert.deepEqual(app.keys("messages"), ["a1", "a2", "c1"]);
	const named = positions(app).trash;
	await app.sync(account, {
		streams: ["messages"],
		only: { messages: ["b1"] },
	});
	assert.equal(app.deletes(), 0, "the same names go on from their place");
	await app.sync(account, { streams: ["threads"] });
	assert.deepEqual(positions(app).trash?.names, named?.names);
	await app.sync(account, {
		streams: ["messages"],
		only: { messages: ["a1"] },
	});
	assert.deepEqual(
		app.keys("messages"),
		["a2", "c1"],
		"other names start over",
	);
	await app.sync(account);
	app.matches(account);
	assert.equal(positions(app).trash?.names, undefined);
	await app.sync(account);
	assert.equal(app.deletes(), 0);
});

test("a run for one conversation leaves the others for a full run", async () => {
	const { account, app } = await synced();
	account.move("b1", TRASH);
	account.move("c1", TRASH);
	await app.sync(account, { only: { threads: ["20"] } });
	assert.deepEqual(app.keys("threads"), ["10", "30"]);
	await app.sync(account);
	app.matches(account);
});

test("a run that only repairs gaps leaves Trash alone", async () => {
	const { account, app } = await synced();
	account.move("b1", TRASH);
	const before = structuredClone(app.state);
	await app.sync(account, { recoveryOnly: true });
	assert.equal(app.deletes(), 0);
	assert.deepEqual(app.state, before);
	await app.sync(account);
	app.matches(account);
});

test("the attachments of deleted mail go too, and no replacement waits for them", async () => {
	const { account, app } = await synced();
	account.add("e1", "50", TRASH, WITH_FILE);
	app.stream("attachments").set("e1:2", {});
	app.stream("attachments").set("a1:2", {});
	const messages = app.state.messages as Record<string, unknown>;
	const date = "2026-01-10T12:00:00.000Z";
	messages.attachment_replacements = [
		["e1:1.2", date, ["e1:2"]],
		["a1:1.2", date, ["a1:2"]],
	];
	await app.sync(account, { streams: ["messages", "attachments"] });
	assert.deepEqual(app.keys("attachments"), ["a1:2"]);
	const left = (app.state.messages as { attachment_replacements: string[][] })
		.attachment_replacements;
	assert.deepEqual(
		left.map((pair) => pair[0]),
		["a1:1.2"],
	);
});

test("attachments stored under an old part number go too", async () => {
	const { account, app } = await synced();
	const forwarded = {
		type: "multipart/mixed",
		childNodes: [
			TEXT,
			{
				type: "message/rfc822",
				part: "2",
				encoding: "7bit",
				size: 90,
				childNodes: [WITH_FILE_IN_FORWARD],
			},
		],
	};
	const ids = (old: boolean) =>
		decodeBodystructureForAttachments(forwarded as never, "f1", NOW, old).map(
			(part) => part.id,
		);
	assert.notDeepEqual(ids(true), ids(false));
	account.add("f1", "60", TRASH, forwarded);
	for (const id of [...ids(true), ...ids(false)])
		app.stream("attachments").set(id, {});
	await app.sync(account, { streams: ["attachments"] });
	assert.deepEqual(app.keys("attachments"), []);
});

test("a state from before this change starts at the oldest mail in Trash", async () => {
	const { account, app } = await synced();
	account.move("b1", TRASH);
	delete (app.state.messages as Record<string, unknown>).deleted_mail;
	await app.sync(account);
	app.matches(account);
	for (const bad of [
		null,
		5,
		{ trash: null },
		{ trash: { uidvalidity: "7" } },
		{ trash: { uidvalidity: 7, next: { messages: -1 } } },
	]) {
		assert.deepEqual(
			readDeletedMailPositions({ messages: { deleted_mail: bad } }).trash
				?.next ?? {},
			{},
		);
	}
});

test("only a folder that Gmail itself marks counts, not a label with its name", () => {
	const box = (path: string, specialUse: string, specialUseSource: string) =>
		({ path, specialUse, specialUseSource }) as ListResponse;
	assert.deepEqual(
		deletedMailFolders([
			box("Trash", "\\Trash", "name"),
			box("Junk", "\\Junk", "name"),
		]),
		[],
	);
	assert.deepEqual(
		deletedMailFolders([
			box("Trash", "\\Trash", "name"),
			box(TRASH, "\\Trash", "extension"),
		]).map((f) => f.path),
		[TRASH],
	);
});

test("300 random histories end with exactly the mail in All Mail", {
	timeout: 120_000,
}, async () => {
	for (let seed = 1; seed <= 300; seed++) {
		let n = seed;
		const pick = (max: number) => {
			n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
			return (n >>> 8) % max;
		};
		const { account, app } = await synced();
		let made = 0;
		// A run for named records passes new mail that it does not name, so
		// after one only the removals are compared.
		const named = seed % 3 === 0;
		const change = () => {
			for (let i = pick(4); i >= 0; i--) {
				const all = [ALL, TRASH, SPAM].flatMap((path) => account.ids(path));
				if (pick(3) === 0)
					account.add(
						(0xf00 + made++).toString(16),
						String(10 * (1 + pick(5))),
					);
				else account.move(all[pick(all.length)]!, [ALL, TRASH, SPAM][pick(3)]!);
			}
		};
		for (let step = 0; step < 6; step++) {
			change();
			if (pick(3) === 0) account.onAllMail = change;
			const kind = pick(5);
			const bad = pick(6);
			let command = 0;
			account.fault = (folder, name) =>
				kind === 1 && (folder !== ALL || name === "search") && command++ === bad
					? "refuse"
					: undefined;
			await app.sync(account, {
				...(kind === 2 ? { stopAfter: pick(12) } : {}),
				...(kind === 3 ? { streams: [EVERY[pick(3)]!] } : {}),
				...(kind === 4 && named
					? { only: { messages: ["a1", "c1"], threads: ["20"] } }
					: {}),
			});
			account.fault = () => undefined;
		}
		await app.sync(account);
		await app.sync(account);
		try {
			if (named) {
				const gone = (kept: string[], live: string[]) =>
					kept.filter((id) => !live.includes(id));
				assert.deepEqual(gone(app.keys("messages"), account.ids()), []);
				assert.deepEqual(gone(app.keys("message_bodies"), account.ids()), []);
				assert.deepEqual(gone(app.keys("threads"), account.threads()), []);
			} else app.matches(account);
		} catch (error) {
			throw new Error(`seed ${seed}: ${String(error)}`);
		}
	}
});

test("a cut-off conversation list does not empty a conversation", async () => {
	const { account, app } = await synced();
	account.add("b2", "20");
	await app.sync(account);
	app.matches(account);
	account.move("a1", TRASH);
	account.move("b1", TRASH);
	// All Mail still holds a2 and b2, but the one answer naming both
	// conversations is cut off after a2. Nothing in it says b2 is gone.
	account.fault = (folder, command, query) =>
		folder === ALL && command === "search" && "or" in query
			? "cut"
			: undefined;
	await app.sync(account);
	assert.deepEqual(app.keys("messages"), ["a2", "b2", "c1"]);
	assert.deepEqual(
		app.keys("threads"),
		["10", "20", "30"],
		"b2 is still in All Mail, so its conversation stays",
	);
	account.fault = () => undefined;
	await app.sync(account);
	app.matches(account);
});

test("a date limit moved later and back does not lose restored mail", async () => {
	const { account, app } = await synced();
	account.move("b1", TRASH);
	await app.sync(account);
	assert.ok(!app.keys("messages").includes("b1"));
	account.move("b1", ALL);
	// Every invented message is dated 2026-01-10, before this limit, so the
	// restored mail is outside the run and stays out for that run only.
	const ranges = Object.fromEntries(
		EVERY.map((stream) => [stream, { since: "2026-02-01T00:00:00.000Z" }]),
	);
	await app.sync(account, { ranges });
	assert.ok(!app.keys("messages").includes("b1"), "outside the limit");
	await app.sync(account);
	app.matches(account);
});

test("mail put in the bin, then in spam, then back, ends where it started", async () => {
	const { account, app } = await synced();
	account.move("b1", TRASH);
	await app.sync(account);
	app.matches(account);
	account.move("b1", SPAM);
	await app.sync(account);
	app.matches(account);
	account.move("b1", ALL);
	await app.sync(account);
	app.matches(account);
});

test("a second account with its own place does not touch the first", async () => {
	const { account, app } = await synced();
	const other = new Account();
	for (const [id, thread] of [
		["a1", "10"],
		["a2", "10"],
		["b1", "20"],
		["c1", "30"],
	] as const)
		other.add(id, thread);
	const otherApp = new App();
	await otherApp.sync(other);
	other.move("b1", TRASH);
	await otherApp.sync(other);
	assert.ok(!otherApp.keys("messages").includes("b1"));
	await app.sync(account);
	assert.equal(app.deletes(), 0);
	app.matches(account);
});
