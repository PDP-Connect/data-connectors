// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Importing a chat again must upload only the media that is new or changed. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collectWhatsApp } from "./index.ts";
import { makeStoredZip } from "./test-support.ts";

type Media = Record<string, string>;
interface Import {
	readonly mode?: CollectContext["collectionMode"];
	readonly selected?: boolean;
	/** The run ended without its position being kept. */
	readonly unsaved?: boolean;
}

/** One WhatsApp source with its upload server. `run` imports the given chats and
 *  tells which files were uploaded and which records were sent. */
async function source(t: TestContext) {
	const uploaded: string[] = [];
	const server = { refuses: "" };
	const http = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = Buffer.concat(chunks);
		uploaded.push(body.toString());
		const sha256 = createHash("sha256").update(body).digest("hex");
		const refused = body.toString() === server.refuses;
		response.writeHead(refused ? 500 : 200, {
			"Content-Type": "application/json",
		});
		response.end(
			JSON.stringify(
				refused
					? { error: "synthetic refusal" }
					: {
							blob_id: `blob_sha256_${sha256}`,
							mime_type: new URL(
								request.url ?? "",
								"http://rs.local",
							).searchParams.get("mime_type"),
							object: "blob",
							sha256,
							size_bytes: body.byteLength,
						},
			),
		);
	});
	await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
	const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
	const env = { PDPP_BLOB_UPLOAD_TOKEN: "synthetic", PDPP_RS_URL: url };
	const before = Object.fromEntries(
		Object.keys(env).map((key) => [key, process.env[key]]),
	);
	Object.assign(process.env, env);
	t.after(() => {
		http.close();
		for (const [key, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	let state: Record<string, unknown> = {};
	const run = async (
		chats: Record<string, Media>,
		{ mode = "incremental", selected = true, unsaved = false }: Import = {},
	) => {
		const dir = await mkdtemp(join(tmpdir(), "whatsapp-repeat-"));
		uploaded.length = 0;
		const sent: RecordData[] = [];
		const next = { ...state };
		try {
			await Promise.all(
				Object.entries(chats).map(([name, media]) =>
					writeFile(
						join(dir, `${name}.zip`),
						makeStoredZip([
							{ name: `WhatsApp Chat - ${name}.txt`, data: chatText(name) },
							...Object.entries(media).map(([file, data]) => ({
								name: file,
								data,
							})),
						]),
					),
				),
			);
			await collectWhatsApp(dir, {
				collectionMode: mode,
				emit: async (message: EmittedMessage) => {
					if (message.type === "STATE") next[message.stream] = message.cursor;
				},
				emitRecord: async (stream: string, data: RecordData) => {
					if (stream === "attachments") sent.push(data);
				},
				isRecordSelected: (stream) => stream !== "attachments" || selected,
				progress: async () => {},
				requested: new Map(
					["chats", "messages", "attachments"].map((name) => [name, { name }]),
				) as CollectContext["requested"],
				state,
			});
		} finally {
			await rm(dir, { force: true, recursive: true });
		}
		if (!unsaved) state = JSON.parse(JSON.stringify(next));
		return { sent, uploaded: [...uploaded].sort() };
	};
	return {
		edit: (change: (state: Record<string, unknown>) => void) => change(state),
		run,
		server,
	};
}

function chatText(name: string): string {
	return Array.from(
		{ length: 6 },
		(_, i) =>
			`[6/15/24, 9:1${i}:22 AM] ${i % 2 ? name : "Fictional me"}: ${
				i < 2 ? `<attached: ${i + 1}.jpg>` : `fictional ${name} line ${i}`
			}`,
	).join("\n");
}

const A = { "1.jpg": "a one", "2.jpg": "a two" };
const B = { "1.jpg": "b one" };

test("an unchanged import uploads and sends no media again", async (t) => {
	const { run } = await source(t);
	assert.deepEqual((await run({ Alice: A })).uploaded, ["a one", "a two"]);
	assert.deepEqual(await run({ Alice: A }), { sent: [], uploaded: [] });
	assert.deepEqual(await run({ Alice: A }), { sent: [], uploaded: [] });
});

test("of two files in one chat only the changed one is uploaded", async (t) => {
	const { run } = await source(t);
	await run({ Alice: A });
	const changed = { ...A, "2.jpg": "a two, edited" };
	const { sent, uploaded } = await run({ Alice: changed });
	assert.deepEqual(uploaded, ["a two, edited"]);
	assert.equal(sent.length, 1);
	assert.deepEqual((await run({ Alice: changed })).uploaded, []);
});

test("a file that one export of the chat lacks does not make the others upload again", async (t) => {
	const { run } = await source(t);
	await run({ Alice: A });
	assert.deepEqual((await run({ Alice: { "1.jpg": "a one" } })).uploaded, []);
	assert.deepEqual((await run({ Alice: A })).uploaded, []);
});

test("a chat that is not in one import is still known in the next", async (t) => {
	const { run } = await source(t);
	await run({ Alice: A });
	assert.deepEqual((await run({ Bob: B })).uploaded, ["b one"]);
	assert.deepEqual((await run({ Alice: A })).uploaded, []);
	assert.deepEqual((await run({ Alice: A, Bob: B })).uploaded, []);
});

test("the same file in two chats belongs to each of them", async (t) => {
	const { run } = await source(t);
	assert.deepEqual((await run({ Alice: B, Bob: B })).uploaded, [
		"b one",
		"b one",
	]);
	await run({ Alice: B });
	assert.deepEqual((await run({ Alice: B, Bob: B })).uploaded, []);
});

test("a file whose upload was refused is tried again, and its stored record stays", async (t) => {
	const { run, server } = await source(t);
	server.refuses = "a two";
	await run({ Alice: A });
	assert.deepEqual((await run({ Alice: A })).uploaded, ["a two"]);
	server.refuses = "";
	const { sent, uploaded } = await run({ Alice: A });
	assert.deepEqual(uploaded, ["a two"]);
	assert.deepEqual(
		sent.map((record) => record.hydration_status),
		["hydrated"],
	);
	server.refuses = "a one";
	const again = await run({ Alice: A }, { mode: "full_refresh" });
	assert.deepEqual(again.uploaded, ["a one", "a two"]);
	assert.deepEqual(
		again.sent,
		[],
		"a record without its file replaces nothing",
	);
	server.refuses = "";
	assert.deepEqual((await run({ Alice: A })).uploaded, ["a one"]);
});

test("without an upload address nothing counts as stored", async (t) => {
	const { run } = await source(t);
	const token = process.env.PDPP_BLOB_UPLOAD_TOKEN;
	process.env.PDPP_BLOB_UPLOAD_TOKEN = "";
	await run({ Alice: A });
	process.env.PDPP_BLOB_UPLOAD_TOKEN = token;
	assert.deepEqual((await run({ Alice: A })).uploaded, ["a one", "a two"]);
});

test("a full refresh uploads everything, and so does a run after one that was not kept", async (t) => {
	const { run } = await source(t);
	await run({ Alice: A }, { unsaved: true });
	assert.deepEqual((await run({ Alice: A })).uploaded, ["a one", "a two"]);
	const full = await run({ Alice: A }, { mode: "full_refresh" });
	assert.deepEqual(full.uploaded, ["a one", "a two"]);
	assert.deepEqual((await run({ Alice: A })).uploaded, []);
});

test("media that the person's choice left out is uploaded once it is chosen", async (t) => {
	const { run } = await source(t);
	await run({ Alice: A }, { selected: false });
	const { sent, uploaded } = await run({ Alice: A });
	assert.deepEqual(uploaded, ["a one", "a two"]);
	assert.equal(sent.length, 2);
});

test("a position from before this version uploads once more and sends nothing twice", async (t) => {
	const { edit, run } = await source(t);
	await run({ Alice: A });
	edit((state) => {
		delete (state.attachments as { uploads?: unknown }).uploads;
	});
	assert.deepEqual(await run({ Alice: A }), {
		sent: [],
		uploaded: ["a one", "a two"],
	});
	assert.deepEqual((await run({ Alice: A })).uploaded, []);
});
