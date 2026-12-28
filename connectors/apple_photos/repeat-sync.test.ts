// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An export folder is read again in full on every sync. A photo that is stored
 * is not uploaded again while nothing about it changed. All data is invented.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmod,
	mkdir,
	mkdtemp,
	rm,
	truncate,
	utimes,
	writeFile,
} from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	connectorEntrypoint,
	packageRoot,
} from "../../packages/polyfill-connectors/src/connector-paths.ts";
import { hostStore } from "../../packages/polyfill-connectors/src/replace-records-test-helper.ts";
import { runConnectorProtocolSubprocess } from "../../packages/polyfill-connectors/src/test-harness.ts";

/** More than the size over which an older version made an id of the path. */
const LARGE = 26 * 1024 * 1024;
const NOON = new Date("2026-12-20T12:00:00.000Z");

interface Options {
	/** Whether the app can delete a record once another one took its place. */
	canReplace?: boolean;
	fullRefresh?: boolean;
	/** The only record ids that the person chose. */
	only?: string[];
}

/** An export folder, and a server that keeps what arrives. */
async function makeLibrary(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-apple-photos-repeat-"));
	let status = 200;
	let uploads = 0;
	const refused = new Set<string>();
	const store = async (req: IncomingMessage) => {
		const hash = createHash("sha256");
		let size = 0;
		for await (const chunk of req) {
			hash.update(chunk as Buffer);
			size += (chunk as Buffer).length;
		}
		const sha256 = hash.digest("hex");
		return {
			blob_id: `blob_sha256_${sha256}`,
			mime_type: "image/jpeg",
			object: "blob",
			sha256,
			size_bytes: size,
		};
	};
	const server = createServer((req, res) => {
		uploads += 1;
		store(req).then((blob) => {
			const answer = refused.has(blob.sha256) ? 403 : status;
			res.writeHead(answer, { "Content-Type": "application/json" });
			res.end(JSON.stringify(answer === 200 ? blob : { error: "invented" }));
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	t.after(async () => {
		server.close();
		await rm(dir, { force: true, recursive: true });
	});
	const { port } = server.address() as AddressInfo;
	const library = {
		records: new Map<string, Record<string, unknown>>(),
		state: {} as Record<string, unknown>,
		answer(next: number) {
			status = next;
		},
		/** The server never takes a file with this content. */
		refuse: (content: string) =>
			refused.add(createHash("sha256").update(content).digest("hex")),
		takeAll: () => refused.clear(),
		chmod: (name: string, mode: number) => chmod(join(dir, name), mode),
		/** An older version stored a large file under this id. */
		formerId: (name: string, size: number) =>
			createHash("sha256")
				.update(JSON.stringify(["photo-path", join(dir, name), size]))
				.digest("hex")
				.slice(0, 24),
		names: () => [...library.records.values()].map((record) => record.filename),
		remove: (name: string) => rm(join(dir, name)),
		/** Returns how many files were uploaded, and the ids that were deleted. */
		async sync({ canReplace = true, fullRefresh = false, only }: Options = {}) {
			uploads = 0;
			const { messages } = await runConnectorProtocolSubprocess({
				cwd: packageRoot,
				entrypoint: connectorEntrypoint("apple_photos"),
				env: {
					APPLE_PHOTOS_EXPORT_DIR: dir,
					PDPP_BLOB_UPLOAD_TOKEN: "invented",
					PDPP_RS_URL: `http://127.0.0.1:${port}`,
					RS_URL: "",
				},
				start: {
					collection_mode: fullRefresh ? "full_refresh" : "incremental",
					protocol_capabilities: canReplace ? ["CONDITIONAL_RECORDS"] : [],
					scope: {
						streams: [{ name: "photos", ...(only ? { resources: only } : {}) }],
					},
					state: { photos: library.state },
					type: "START",
				},
			});
			const sent = messages.flatMap((m) => (m.type === "RECORD" ? [m] : []));
			for (const m of messages) {
				if (m.type === "STATE") {
					library.state = m.cursor as Record<string, unknown>;
				}
			}
			library.records = hostStore(messages, library.records);
			const deleted = sent.filter((m) => m.op === "delete").map((m) => m.key);
			return { deleted, records: sent.length - deleted.length, uploads };
		},
		async write(name: string, content: string, at = NOON) {
			const path = join(dir, name);
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, content);
			await utimes(path, at, at);
		},
		async writeLarge(name: string) {
			await library.write(name, "");
			await truncate(join(dir, name), LARGE);
			await utimes(join(dir, name), NOON, NOON);
		},
	};
	return library;
}

const QUIET = { deleted: [], records: 0, uploads: 0 };
const sent = (count: number) => ({
	deleted: [],
	records: count,
	uploads: count,
});

test("a stored photo is not uploaded again, except by a full refresh", async (t) => {
	const library = await makeLibrary(t);
	await library.write("one.jpg", "one");
	await library.write("two.jpg", "two");
	assert.deepEqual(await library.sync(), sent(2));
	assert.deepEqual(await library.sync(), QUIET);
	assert.deepEqual(await library.sync({ fullRefresh: true }), sent(2));
	assert.deepEqual(await library.sync(), QUIET);
	await library.write("three.jpg", "three");
	assert.deepEqual(await library.sync(), sent(1));
	assert.equal(library.records.size, 3);
});

test("a photo with a new name or date is sent again, with its file", async (t) => {
	const library = await makeLibrary(t);
	await library.write("one.jpg", "one");
	await library.sync();
	await library.write("one.jpg", "one", new Date("2026-12-21T12:00:00.000Z"));
	assert.deepEqual(await library.sync(), sent(1));
	await library.remove("one.jpg");
	await library.write("renamed.jpg", "one");
	assert.deepEqual(await library.sync(), sent(1));
	assert.deepEqual(library.names(), ["renamed.jpg"]);
	assert.ok([...library.records.values()].every((record) => record.blob_ref));
	assert.deepEqual(await library.sync(), QUIET);
});

test("one picture under two names is quiet too, and does not keep a name that is gone", async (t) => {
	const library = await makeLibrary(t);
	await library.write("a.jpg", "same");
	await library.write("album/b.jpg", "same");
	assert.deepEqual(await library.sync(), sent(2));
	assert.equal(library.records.size, 1);
	assert.deepEqual(await library.sync(), QUIET);
	const [last] = library.names();
	await library.remove(last === "a.jpg" ? "a.jpg" : "album/b.jpg");
	await library.sync();
	await library.sync();
	assert.deepEqual(library.names(), [last === "a.jpg" ? "b.jpg" : "a.jpg"]);
	assert.deepEqual(await library.sync(), QUIET);
});

test("a position from an older version uploads once more, and then nothing", async (t) => {
	const library = await makeLibrary(t);
	await library.write("one.jpg", "one");
	await library.sync();
	const { fingerprints, ...older } = library.state;
	assert.ok(fingerprints);
	library.state = older;
	assert.deepEqual(await library.sync(), sent(1));
	assert.deepEqual(library.state, { ...older, fingerprints });
	assert.deepEqual(await library.sync(), QUIET);
});

test("an upload that failed is tried again, and a photo that was left out is sent later", async (t) => {
	const library = await makeLibrary(t);
	await library.write("one.jpg", "one");
	await library.sync({ only: ["another-photo"] });
	assert.equal(library.state.fingerprints, undefined);
	assert.deepEqual(await library.sync(), sent(1));
	const before = structuredClone(library.state);
	await library.write("two.jpg", "two");
	library.answer(403);
	assert.equal((await library.sync()).uploads, 1);
	assert.deepEqual(library.state, before, "the place is held");
	library.answer(200);
	assert.deepEqual(await library.sync(), sent(1));
	assert.deepEqual(await library.sync(), QUIET);
});

test("a large video that is stored still takes the place of its older record", async (t) => {
	const library = await makeLibrary(t);
	await library.writeLarge("clip.mov");
	const former = library.formerId("clip.mov", LARGE);
	library.records.set(former, { filename: "older" });
	// This app cannot replace a record, so the older one stays owed.
	assert.deepEqual(await library.sync({ canReplace: false }), sent(1));
	assert.deepEqual(await library.sync({ canReplace: false }), QUIET);
	assert.deepEqual(library.names().sort(), ["clip.mov", "older"]);
	// Stored, but not chosen this time: that must not delete the older one.
	const narrow = await library.sync({ only: [former] });
	assert.deepEqual(narrow.deleted, []);
	assert.deepEqual(library.names().sort(), ["clip.mov", "older"]);
	assert.deepEqual(await library.sync(), { ...sent(1), deleted: [former] });
	assert.deepEqual(library.names(), ["clip.mov"]);
	assert.deepEqual(await library.sync(), QUIET);
});

test("a name that was sent while another file was refused does not stay after it is gone", async (t) => {
	const library = await makeLibrary(t);
	await library.write("a.jpg", "same");
	await library.sync();
	const place = library.state.last_modified;
	library.refuse("refused");
	const later = new Date("2026-12-22T12:00:00.000Z");
	await library.write("b.jpg", "same", later);
	await library.write("c.jpg", "refused", later);
	assert.equal((await library.sync()).uploads, 2);
	assert.equal(library.state.last_modified, place, "the place is held");
	assert.ok(library.names().includes("b.jpg"));
	await library.remove("b.jpg");
	await library.remove("c.jpg");
	await library.sync();
	await library.sync();
	assert.ok(library.names().includes("a.jpg"));
	assert.ok(!library.names().includes("b.jpg"));
	assert.deepEqual(await library.sync(), QUIET);
});

test("one refused photo does not make the others upload again", async (t) => {
	const library = await makeLibrary(t);
	await library.write("one.jpg", "one");
	await library.write("two.jpg", "two");
	await library.write("three.jpg", "refused");
	library.refuse("refused");
	assert.equal((await library.sync()).uploads, 3);
	assert.equal(library.state.last_modified, undefined);
	assert.equal((await library.sync()).uploads, 1);
	library.takeAll();
	assert.deepEqual(await library.sync(), sent(1));
	assert.equal(library.state.last_modified, NOON.toISOString());
	assert.deepEqual(await library.sync(), QUIET);
});

test("one unreadable photo does not make the others upload again", async (t) => {
	if (process.platform === "win32" || process.getuid?.() === 0) {
		t.skip("file permissions do not stop this user");
		return;
	}
	const library = await makeLibrary(t);
	await library.write("one.jpg", "one");
	await library.write("two.jpg", "two");
	await library.write("three.jpg", "three");
	await library.chmod("three.jpg", 0);
	assert.deepEqual(await library.sync(), sent(2));
	assert.deepEqual(await library.sync(), QUIET);
	await library.chmod("three.jpg", 0o600);
	assert.deepEqual(await library.sync(), sent(1));
	// A stored photo that cannot be read for a while is still known after it.
	await library.chmod("one.jpg", 0);
	assert.deepEqual(await library.sync(), QUIET);
	await library.chmod("one.jpg", 0o600);
	assert.deepEqual(await library.sync(), QUIET);
	// A full refresh owes that photo to the server, so the next sync sends it.
	await library.chmod("one.jpg", 0);
	assert.deepEqual(await library.sync({ fullRefresh: true }), sent(2));
	await library.chmod("one.jpg", 0o600);
	assert.deepEqual(await library.sync(), sent(1));
	assert.deepEqual(await library.sync(), QUIET);
});

test("an older record found while a file was unreadable goes once, after its replacement is stored", async (t) => {
	if (process.platform === "win32" || process.getuid?.() === 0) {
		t.skip("file permissions do not stop this user");
		return;
	}
	const library = await makeLibrary(t);
	await library.writeLarge("clip.mov");
	await library.write("locked.jpg", "locked");
	await library.chmod("locked.jpg", 0);
	const former = library.formerId("clip.mov", LARGE);
	library.records.set(former, { filename: "older" });
	assert.deepEqual(await library.sync(), sent(1));
	assert.deepEqual(library.names().sort(), ["clip.mov", "older"]);
	assert.deepEqual(Object.keys(library.state.replacing ?? {}), [former]);
	await library.chmod("locked.jpg", 0o600);
	assert.deepEqual(await library.sync(), { ...sent(2), deleted: [former] });
	assert.deepEqual(library.names().sort(), ["clip.mov", "locked.jpg"]);
	assert.equal(library.state.replacing, undefined);
	assert.deepEqual(await library.sync(), QUIET);
});

test("a photo stored beside a refused one keeps its file when a full refresh fails", async (t) => {
	const library = await makeLibrary(t);
	await library.write("one.jpg", "one");
	await library.write("two.jpg", "refused");
	library.refuse("refused");
	await library.sync();
	library.answer(500);
	await library.sync({ fullRefresh: true });
	const one = [...library.records.values()].find(
		(record) => record.filename === "one.jpg",
	);
	assert.ok(one?.blob_ref, "the record lost its file");
	library.answer(200);
	assert.equal((await library.sync()).uploads, 2, "both are tried again");
});
