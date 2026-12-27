// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A first import with ten years of mail finishes by itself, whatever stops
// it in between. One invented mailbox (2,100 small messages in five folders,
// 2016-2025; the connector's own page is 500 UIDs, so a clean import needs
// five syncs) is driven through `runAllMailPasses` four ways: stopped only
// by the connector's own page limit, killed mid-sync with no goodbye (only
// records already handed over count, no STATE), network dead for the rest of
// a sync, and Gmail answering "too many requests" for a whole sync. After
// each stop, syncs resume from the last position really handed over until
// nothing is left, and the stored records are compared by id with the
// mailbox. What the person is told in between is asserted too.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { FetchMessageObject, ListResponse } from "imapflow";
import { isImapTransientError } from "./imap-error-classification.ts";
import { normalizeGmailTerminalError, runAllMailPasses } from "./index.ts";
import type { EmittedMessage } from "./types.ts";

const NOW = "2026-10-21T00:00:00.000Z";
const ALL_MAIL = { path: "[Gmail]/All Mail" } as ListResponse;
const TOTAL = 2100;

function message(uid: number): FetchMessageObject {
	return {
		seq: uid,
		uid,
		emailId: uid.toString(16),
		threadId: String(100_000 + uid),
		flags: new Set(["\\Seen"]),
		labels: new Set([`folder-${uid % 5}`]),
		internalDate: new Date(Date.UTC(2016 + (uid % 10), uid % 12, 1 + (uid % 28))),
		size: 20,
		headers: Buffer.from(""),
		envelope: {
			subject: `message ${uid}`,
			from: [{ address: `person-${uid}@example.com` }],
		},
		bodyStructure: { type: "text/plain", part: "1", encoding: "7bit" },
	};
}

interface Mailbox {
	client: Parameters<typeof runAllMailPasses>[0];
	/** Body reads (fetchOne calls) and metadata rows handed to the connector. */
	bodyReads: number;
	metadataRows: number;
	/** When set, every IMAP call from now on throws this error. */
	dead: Error | null;
	/** Body reads allowed before `dead` takes over mid-sync. */
	bodyReadsBeforeDeath: number;
}

function mailbox(): Mailbox {
	const rows = Array.from({ length: TOTAL }, (_, i) => message(i + 1));
	const box = {
		path: ALL_MAIL.path,
		delimiter: "/",
		exists: TOTAL,
		flags: new Set<string>(),
		uidNext: TOTAL + 1,
		uidValidity: 123n,
	};
	const m: Mailbox = {
		client: undefined as never,
		bodyReads: 0,
		metadataRows: 0,
		dead: null,
		bodyReadsBeforeDeath: Number.POSITIVE_INFINITY,
	};
	const inRange = (range: string, uid: number) =>
		range.split(",").some((part) => {
			const [a, b] = part.split(":");
			if (b === undefined) return Number(a) === uid;
			const hi = b === "*" ? box.uidNext - 1 : Number(b);
			return uid >= Number(a) && uid <= hi;
		});
	const client = {
		mailbox: box,
		usable: true,
		close() {},
		download() {
			return Promise.resolve({
				meta: { contentType: "application/pdf" },
				content: (async function* () {
					yield Buffer.from("pdf-bytes");
				})(),
			});
		},
		async search() {
			if (m.dead && m.bodyReads >= m.bodyReadsBeforeDeath) throw m.dead;
			return rows.map((r) => r.uid);
		},
		async fetchOne(uid: string | number) {
			m.bodyReads += 1;
			if (m.dead && m.bodyReads > m.bodyReadsBeforeDeath) {
				client.usable = false;
				throw m.dead;
			}
			const row = rows.find((r) => r.uid === Number(uid));
			if (!row) return false;
			return {
				...row,
				bodyParts: new Map([["1", Buffer.from(`body ${row.uid}`)]]),
			};
		},
		async *fetch(range: string) {
			if (m.dead && m.bodyReads >= m.bodyReadsBeforeDeath) throw m.dead;
			for (const row of rows) {
				if (inRange(range, row.uid)) {
					m.metadataRows += 1;
					yield row;
				}
			}
		},
	};
	m.client = client as unknown as Mailbox["client"];
	return m;
}

interface Person {
	/** What the person has: stored records by id, whole-record replace. */
	store: Map<string, Record<string, unknown>>;
	/** Last position really handed over. */
	state: Record<string, unknown>;
	syncs: number;
	/** Records handed over, duplicates included. */
	emitted: number;
}

const newPerson = (): Person => ({
	store: new Map(),
	state: {},
	syncs: 0,
	emitted: 0,
});

interface SyncResult {
	protocol: EmittedMessage[];
	records: number;
	error: unknown;
}

/**
 * One sync. With `killAfter`, the program is killed once that many records
 * have been handed over: nothing after that point counts, in particular no
 * STATE, exactly as if the process had died without a goodbye.
 */
async function sync(
	m: Mailbox,
	person: Person,
	killAfter = Number.POSITIVE_INFINITY,
	streams: readonly string[] = ["messages"],
): Promise<SyncResult> {
	person.syncs += 1;
	const protocol: EmittedMessage[] = [];
	let records = 0;
	let killed = false;
	const original = process.stdout.write;
	process.stdout.write = ((data: string) => {
		if (!killed) {
			try {
				protocol.push(JSON.parse(data) as EmittedMessage);
			} catch {
				/* not protocol */
			}
		}
		return true;
	}) as typeof process.stdout.write;
	let error: unknown = null;
	try {
		await runAllMailPasses(m.client, ALL_MAIL, person.state, {
			emittedAt: NOW,
			requested: new Map(streams.map((name) => [name, { name }])),
			async emitRecord(stream, data) {
				if (killed) throw new Error("killed");
				if (records >= killAfter) {
					killed = true;
					throw new Error("killed");
				}
				records += 1;
				person.emitted += 1;
				if (stream === "messages") {
					person.store.set(String(data.id), data);
				}
				return true;
			},
		});
	} catch (e) {
		error = e;
	} finally {
		process.stdout.write = original;
	}
	if (!killed) {
		for (const event of protocol) {
			if (event.type === "STATE") person.state = { messages: event.cursor };
		}
	}
	return { protocol, records, error };
}

function progressOf(person: Person) {
	return (
		person.state.messages as {
			progress: {
				streams: Record<string, { through: number; coveredFrom: number }>;
				debt: unknown[];
			};
		}
	).progress;
}

const complete = (person: Person) => {
	if (!person.state.messages) return false;
	const progress = progressOf(person);
	return (
		person.store.size === TOTAL &&
		progress.debt.length === 0 &&
		Object.values(progress.streams).every(
			(s) => s.through + 1 >= s.coveredFrom,
		)
	);
};

/** Resume syncing until nothing is left (bounded, so a stall fails). */
async function syncUntilComplete(
	m: Mailbox,
	person: Person,
	maxSyncs = 20,
): Promise<SyncResult[]> {
	if (complete(person) || maxSyncs === 0) return [];
	const first = await sync(m, person);
	assert.equal(first.error, null, "a healthy resume sync does not throw");
	return [first, ...(await syncUntilComplete(m, person, maxSyncs - 1))];
}

/** The person has exactly what the mailbox has: nothing missing or old. */
function assertStoreMatchesMailbox(person: Person) {
	assert.equal(person.store.size, TOTAL, "every message is stored");
	for (let uid = 1; uid <= TOTAL; uid += 1) {
		const record = person.store.get(uid.toString(16));
		assert.ok(record, `message ${uid} is stored`);
		assert.equal(record.subject, `message ${uid}`);
		assert.equal(record.snippet, `body ${uid}`);
		assert.deepEqual(record.labels, [`folder-${uid % 5}`]);
	}
}

const pendingSkips = (r: SyncResult) =>
	r.protocol.filter(
		(e) => e.type === "SKIP_RESULT" && e.reason === "historical_backfill_pending",
	);
const progressMessages = (r: SyncResult) =>
	r.protocol
		.filter((e) => e.type === "PROGRESS")
		.map((e) => ("message" in e ? String(e.message) : ""));

test("a ten-year first import finishes by itself, however it is stopped", async () => {
	// 1. Only the connector's own page limit stops it: five syncs of 500,
	// each bounded page says more remains, the last one does not.
	{
		const m = mailbox();
		const person = newPerson();
		const runs = await syncUntilComplete(m, person);
		assert.equal(person.syncs, 5, "own limit: five syncs");
		assert.equal(person.emitted, TOTAL, "own limit: nothing read twice");
		assert.equal(m.bodyReads, TOTAL);
		for (const run of runs.slice(0, -1)) {
			assert.equal(pendingSkips(run).length, 1, "more to come is said");
			assert.match(
				JSON.stringify(pendingSkips(run)[0]),
				/more historical work remains/,
			);
		}
		assert.equal(pendingSkips(runs.at(-1) as SyncResult).length, 0);
		assertStoreMatchesMailbox(person);
	}

	// 2. Killed mid-sync, no goodbye: 250 records were handed over, no
	// STATE was, so the next sync redoes the page (250 duplicates) and the
	// import still ends by itself, one sync later than a clean import.
	{
		const m = mailbox();
		const person = newPerson();
		const killed = await sync(m, person, 250);
		assert.equal(person.store.size, 250, "only handed-over records count");
		assert.deepEqual(person.state, {}, "no position was handed over");
		assert.equal(
			killed.protocol.some((e) => e.type === "STATE"),
			false,
			"nothing claims a position or completeness",
		);
		await syncUntilComplete(m, person);
		assert.equal(person.syncs, 6, "killed: the killed sync plus five");
		assert.equal(person.emitted, TOTAL + 250, "killed: one page read again");
		assertStoreMatchesMailbox(person);
	}

	// 3. The network dies ten body reads into the first sync and stays dead
	// for the rest of it. The sync still hands over a position: ten records
	// stored, the next 200 owed as retry debt (the debt cap holds the walk
	// at UID 210), and the page says more remains. Debt is retried 25 per
	// sync, so finishing takes nine syncs in all, with nothing missing.
	{
		const m = mailbox();
		const person = newPerson();
		m.dead = new Error("read ECONNRESET");
		m.bodyReadsBeforeDeath = 10;
		const stopped = await sync(m, person);
		assert.equal(stopped.error, null);
		assert.equal(stopped.records, 10, "only the ten read messages land");
		assert.equal(progressOf(person).streams.messages?.through, 210);
		assert.equal(progressOf(person).debt.length, 200, "the rest is owed");
		assert.equal(pendingSkips(stopped).length, 1, "more to come is said");
		const coverage = stopped.protocol.find(
			(e) => e.type === "DETAIL_COVERAGE",
		) as { considered: number; covered: number } | undefined;
		assert.deepEqual(
			[coverage?.considered, coverage?.covered],
			[210, 10],
			"coverage does not claim the failed page",
		);
		for (const message of progressMessages(stopped)) {
			const fetched = /^Fetched (\d+) messages$/.exec(message);
			assert.ok(
				!fetched || Number(fetched[1]) <= stopped.records,
				`progress must not claim fetched mail that failed: ${message}`,
			);
		}
		m.dead = null;
		(m.client as { usable: boolean }).usable = true;
		await syncUntilComplete(m, person);
		assert.equal(person.syncs, 9, "network: debt drains 25 per sync");
		assertStoreMatchesMailbox(person);
	}

	// 4. Gmail answers "too many requests" for a whole sync. That is the
	// service's limit, not a dead end: the sync must end retryable, the
	// person must be told to slow down, the position must not move, and
	// the next syncs finish the import with nothing read twice.
	{
		const m = mailbox();
		const person = newPerson();
		await sync(m, person);
		assert.equal(person.store.size, 500);
		const stateBefore = person.state;
		m.dead = new Error("Command failed: [THROTTLED] Too many requests");
		m.bodyReadsBeforeDeath = m.bodyReads;
		const throttled = await sync(m, person);
		assert.ok(throttled.error instanceof Error, "the throttled sync stops");
		assert.equal(throttled.records, 0);
		assert.equal(person.state, stateBefore, "the position does not move");
		// Exactly how main() ends a stopped sync.
		const terminal = normalizeGmailTerminalError({
			message: (throttled.error as Error).message,
			retryable: isImapTransientError(throttled.error),
		});
		assert.equal(
			terminal.retryable,
			true,
			"a throttled sync is tried again by the next sync",
		);
		assert.equal(
			terminal.message,
			"Gmail asked DataConnect to slow down, and the next sync will try again.",
			"the person is told about the service limit",
		);
		m.dead = null;
		await syncUntilComplete(m, person);
		assert.equal(person.syncs, 6, "throttled: one lost sync, then four");
		assert.equal(person.emitted, TOTAL, "throttled: nothing read twice");
		assertStoreMatchesMailbox(person);
	}
});

test("the progress line does not count mail whose text did not arrive, also when attachments are asked for", async () => {
	const counted = async (streams: string[], dead: Error | null) => {
		const m = mailbox();
		m.dead = dead;
		if (dead) m.bodyReadsBeforeDeath = 10;
		const run = await sync(m, newPerson(), undefined, streams);
		return progressMessages(run).filter((line) => line.startsWith("Fetched "));
	};
	const streams = ["messages", "message_bodies", "attachments"];
	assert.deepEqual(await counted(streams, null), ["Fetched 500 messages"]);
	const cut = await counted(streams, new Error("read ECONNRESET"));
	assert.ok(cut.length > 0, "the line is shown");
	for (const line of cut) assert.equal(line, "Fetched 10 messages");
});
