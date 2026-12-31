// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Synthetic only: the made-up phone of connectors/google_messages, served to a
// real browser. The pairing is written into the page's IndexedDB as the web app
// leaves it. The harness answers a request whole, so a listening stream ends at
// once, with what has been asked of the phone since the last one. A phone host
// stores no files here, so no original is asked for.

import { randomBytes, randomUUID } from "node:crypto";
import {
	conversationBytes,
	describe,
	messageBytes,
	seal,
	unseal,
} from "../../../connectors/google_messages/fake-phone.ts";
import {
	encode,
	Message,
} from "../../../connectors/google_messages/protobuf.ts";

const ORIGIN = "https://messages.google.com";
const HOME = `${ORIGIN}/web/conversations`;
const DB = `${"0123456789abcdef".repeat(2)}_androidmessagescommon.storage.IndexedDbStorage`;
const T = Date.UTC(2024, 0, 1);

const encKey = randomBytes(32);
const hmacKey = randomBytes(32);
const PAIRING = {
	bg_tachyon_auth_device_id: [...encode({ 1: 3, 2: "messages-web-1" })],
	bg_tachyon_auth_token: [...randomBytes(24)],
	bg_tachyon_dest_registration_id: "0a1b2c3d-0000-4000-8000-000000000001",
	g_crypto_msg_enc_key: [...encKey],
	g_crypto_msg_hmac: [...hmacKey],
};
const EXPIRES_AT = Date.now() + 24 * 60 * 60_000;

const me = { rowId: "1", address: "+15555550100", isMe: true };
const ana = { rowId: "2", address: "+15555550101", fullName: "Ana Example" };
const CONVERSATION = {
	rowId: "7",
	participants: [me, ana],
	messages: [
		{ rowId: "70", timeMs: T, senderRowId: "2", text: "A made-up hello" },
		{
			rowId: "71",
			timeMs: T + 1000,
			senderRowId: "2",
			transport: 2,
			files: [{ partRowId: "p1", bytes: new Uint8Array(3), filename: "a.jpg" }],
		},
	],
};

/** Runs in the page: writes the pairing as the web app keeps it, or removes it. */
async function store([signedIn, name, rows, expiresAt]) {
	document.cookie = `SAPISID=made-up; path=/; secure${signedIn ? "" : "; max-age=0"}`;
	const open = indexedDB.open(name);
	open.onupgradeneeded = () => open.result.createObjectStore("objectstore");
	const db = await new Promise((resolve) => {
		open.onsuccess = () => resolve(open.result);
	});
	const transaction = db.transaction("objectstore", "readwrite");
	const table = transaction.objectStore("objectstore");
	table.clear();
	if (signedIn) {
		for (const [key, value] of Object.entries(rows)) {
			const bytes = Array.isArray(value) ? new Uint8Array(value) : value;
			table.put({ value: bytes }, key);
		}
		table.put(
			{ value: new Date(expiresAt) },
			"bg_tachyon_auth_token_expiration_time",
		);
	}
	await new Promise((resolve) => {
		transaction.oncomplete = resolve;
	});
	db.close();
}

let loggedIn = true;
export async function setLoggedIn(value, page) {
	loggedIn = value;
	if (page) await page.evaluate(store, [value, DB, PAIRING, EXPIRES_AT]);
}

/** Elements that wait for a listening stream. */
const mailbox = [];

function element(requestId, action, sealed) {
	const data = new Array(12).fill(null);
	data[0] = randomUUID();
	data[1] = 19;
	data[11] = Buffer.from(
		encode({ 1: requestId, 4: action, 8: sealed }),
	).toString("base64");
	return [null, data];
}

function answer(request) {
	if (request.action === "list_conversations")
		return request.folder === "inbox"
			? encode({ 2: [conversationBytes(CONVERSATION)] })
			: new Uint8Array();
	const before = request.beforeMs ?? Number.POSITIVE_INFINITY;
	return encode({
		2: CONVERSATION.messages
			.filter((one) => one.timeMs < before)
			.map((one) => messageBytes(one, CONVERSATION.participants)),
	});
}

function sent(envelope) {
	const out = Message.decode(Buffer.from(String(envelope[11]), "base64"));
	const sealed = out.bytes(5);
	if (!sealed) return;
	const action = out.int(2);
	const asked = Message.decode(unseal(sealed, encKey, hmacKey));
	const plain = answer(describe(action, asked));
	mailbox.push(
		element(
			out.text(1),
			action,
			plain.length ? seal(plain, encKey, hmacKey) : undefined,
		),
	);
}

const json = (body) => ({
	status: 200,
	contentType: "application/json+protobuf",
	body: JSON.stringify(body),
});

const html = () => ({
	status: 200,
	contentType: "text/html; charset=utf-8",
	// A page the person reaches after signing in stores the pairing itself.
	body: `<!doctype html><html><head><title>Messages</title></head><body><script>
(${store})(${JSON.stringify([loggedIn, DB, PAIRING, EXPIRES_AT])});
</script></body></html>`,
});

export function resolveFixture(raw, request = {}) {
	const url = new URL(raw);
	if (url.origin === ORIGIN) {
		return url.pathname === "/web/timesource"
			? { status: 200, contentType: "text/plain", body: "0" }
			: html();
	}
	const method = url.pathname.split(".v1.")[1];
	if (method === "Registration/SignInGaia")
		return json([null, null, [[[16, "person@example.com", "GDitto"]]]]);
	if (method === "Messaging/SendMessage") {
		sent(JSON.parse(request.postData)[1]);
		return json([]);
	}
	if (method === "Messaging/ReceiveMessages")
		// The elements the page reads lie two arrays deep.
		return json([[[null, null], ...mailbox.splice(0)]]);
	return json([]);
}

export const googleMessagesFixtures = {
	hosts:
		/^https:\/\/(messages\.google\.com|instantmessaging-pa\.clients6\.google\.com)\//,
	resolve: resolveFixture,
	setLoggedIn,
	loginUrl: `${ORIGIN}/web/authentication`,
	homeUrl: HOME,
};

// Without attachments, which a phone host cannot store.
const STREAMS = [
	"account_profile",
	"participants",
	"conversations",
	"messages",
];

export const pageshimCase = {
	fixtures: googleMessagesFixtures,
	scopes: STREAMS.map((stream) => `google_messages.${stream}`),
	exportSummary: {
		count: 2,
		label: "messages",
		details: {
			account_profile: 1,
			participants: 2,
			conversations: 1,
			messages: 2,
			attachments: 0,
		},
	},
	emptyExportSummary: {
		count: 0,
		label: "messages",
		details: Object.fromEntries(
			[...STREAMS, "attachments"].map((stream) => [stream, 0]),
		),
	},
};
