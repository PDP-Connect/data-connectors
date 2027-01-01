// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomBytes, randomUUID, webcrypto } from "node:crypto";
import vm from "node:vm";
import {
	conversationBytes,
	describe,
	encryptFile,
	type FakeAction,
	type FakeConversation,
	type FakeFile,
	type FakeMessage,
	type FakeRequest,
	type Fault,
	fakeIndexedDb,
	messageBytes,
	partOf,
	seal,
	unseal,
} from "./fake-phone.ts";
import type { PhoneOptions } from "./phone.ts";
import { encode, Message, type Outgoing } from "./protobuf.ts";
import { APP_URL, type MessagesPage, SIGN_IN_URL } from "./session.ts";

/**
 * A test double for a browser `page`, Google's relay and a phone, all in Node.
 *
 * THE INTERFACE (all else is private; the data types are in fake-phone.ts and
 * are exported again from here):
 *
 *   const fake = createFakeMessagesWeb({ conversations });
 *   const phone = await openPhone(fake.page, fake.phoneOptions);
 *
 *   fake.page            goto(url), url(), evaluate(fn | string, arg): page
 *                        functions run in their own realm, from their source.
 *   fake.phoneOptions    no pacing, short time-outs, a sleep that only counts.
 *   fake.conversations   FakeConversation[], live: add or edit between syncs.
 *   fake.requests        every request the phone got: { action, conversationRowId,
 *                        folder, beforeMs, messageRowId, partRowId }.
 *                        action: "list_conversations" | "list_messages" |
 *                        "original" | "session_start". `firstList` marks the
 *                        list request a session opens with.
 *   fake.acked           ids acknowledged so far.
 *   fake.slept           milliseconds asked of phoneOptions.sleep, in order.
 *   fake.appLoads        how often the web app itself was loaded.
 *   fake.fail(fault, { times?, action?, conversationRowId? })
 *                        fault: "timeout" (never answers) | "late" (answers only
 *                        with the next request) | "stream_end" | "401" | "429" |
 *                        "500" (refuses the send) | "forged" (an answer whose
 *                        signature is wrong). times defaults to 1; Infinity stays.
 *   fake.secrets()       the token and keys as base64, to show none left the page.
 *   fake.push(count)     messages nobody asked for, as the phone sends them.
 *   fake.unpair()        the pairing rows go away; requests get 401.
 *   fake.pair()          and come back.
 *   fake.signOut()       the Google cookies go away.
 *   fake.expireToken(ms) the token now ends `ms` from now.
 *   fake.renews          false: loading the app does not renew the token.
 *   fake.settle()        closes what is still open (for afterEach).
 *   fake.listens         how often a listening stream was opened.
 *   fake.briefStreams    every stream ends after its first element.
 *   fake.deliverLate()   sends the answers a "late" fault held back.
 *   fake.reload()        the page loads again and loses what was put in it.
 *   fake.appFails        loading the web app fails.
 *   fake.fileStatus      the file host answers with this status.
 *   fake.fileBytesSent   bytes of file bodies that were read.
 *
 * A file of a message has `bytes`; `bytes: null` is a file the phone no longer
 * has (it answers without ever handing it over). By default a file is ready
 * only at the second ask (`asksBeforeReady` 1).
 *
 * All data a test puts in is made up (555 numbers).
 */
export type {
	FakeAction,
	FakeConversation,
	FakeFile,
	FakeMessage,
	FakeParticipant,
	FakeRequest,
	Fault,
} from "./fake-phone.ts";

export interface FakeMessagesWeb {
	readonly acked: string[];
	appFails: boolean;
	readonly appLoads: number;
	briefStreams: boolean;
	deliverLate(): void;
	readonly fileBytesSent: number;
	fileStatus: number | null;
	readonly listens: number;
	reload(): void;
	readonly conversations: FakeConversation[];
	expireToken(msFromNow: number): void;
	fail(
		fault: Fault,
		when?: {
			action?: FakeAction;
			conversationRowId?: string;
			times?: number;
		},
	): void;
	readonly page: MessagesPage & { url(): string };
	pair(): void;
	readonly phoneOptions: PhoneOptions;
	push(count?: number): void;
	renews: boolean;
	readonly requests: FakeRequest[];
	secrets(): string[];
	settle(): void;
	signOut(): void;
	readonly slept: number[];
	unpair(): void;
}

export function createFakeMessagesWeb(options: {
	conversations?: FakeConversation[];
	conversationPageSize?: number;
	messagePageSize?: number;
}): FakeMessagesWeb {
	return new Fake(options);
}

const ORIGIN = "https://messages.google.com";
const RPC =
	"https://instantmessaging-pa.clients6.google.com/$rpc/google.internal.communications.instantmessaging.v1.";
const UPLOAD = "https://instantmessaging-pa.googleapis.com/upload";
const DB = `${"0123456789abcdef".repeat(2)}_androidmessagescommon.storage.IndexedDbStorage`;
const DEVICE = [16, "person@example.com", "GDitto"];
const REGISTRATION = "0a1b2c3d-0000-4000-8000-000000000001";
const DAY_MS = 24 * 60 * 60 * 1000;
const COOKIES = {
	SAPISID: "cookie-a",
	"__Secure-1PAPISID": "cookie-b",
	"__Secure-3PAPISID": "cookie-c",
};

interface Rule {
	action: FakeAction | undefined;
	conversationRowId: string | undefined;
	fault: Fault;
	times: number;
}

class Fake implements FakeMessagesWeb {
	readonly acked: string[] = [];
	appLoads = 0;
	readonly conversations: FakeConversation[];
	readonly requests: FakeRequest[] = [];
	readonly slept: number[] = [];
	renews = true;
	appFails = false;
	briefStreams = false;
	fileBytesSent = 0;
	fileStatus: number | null = null;
	listens = 0;

	readonly #conversationPageSize: number;
	readonly #messagePageSize: number;
	readonly #encKey = randomBytes(32);
	readonly #hmacKey = randomBytes(32);
	#token = randomBytes(24);
	#expiresAt = Date.now() + DAY_MS;
	#paired = true;
	#signedIn = true;
	#rules: Rule[] = [];
	/** Elements that wait for a listening stream, as the relay keeps them. */
	#mailbox: unknown[] = [];
	#late: unknown[] = [];
	#stream: ReadableStreamDefaultController<Uint8Array> | undefined;
	#media = new Map<string, { bytes: Uint8Array; key: Uint8Array }>();
	#asks = new Map<FakeFile, number>();
	#timers = new Set<ReturnType<typeof setTimeout>>();
	#url = "about:blank";
	#realm = this.#newRealm();

	constructor(options: {
		conversations?: FakeConversation[];
		conversationPageSize?: number;
		messagePageSize?: number;
	}) {
		this.conversations = options.conversations ?? [];
		this.#conversationPageSize = options.conversationPageSize ?? 200;
		this.#messagePageSize = options.messagePageSize ?? 100;
	}

	readonly phoneOptions: PhoneOptions = {
		pacingInitialIntervalMs: 0,
		sleep: (ms) => {
			this.slept.push(ms);
			return Promise.resolve();
		},
		timings: {
			ackEveryMs: 20,
			reconnectMs: 5,
			renewWaitMs: 3000,
			requestTimeoutMs: 400,
		},
	};

	readonly page = {
		evaluate: async (script: unknown, arg?: unknown) => {
			const source =
				typeof script === "function"
					? `(${script.toString()})(${JSON.stringify(arg) ?? ""})`
					: String(script);
			const value: unknown = await vm.runInContext(source, this.#realm);
			// A function or nothing comes back as undefined, as from a browser.
			const json = JSON.stringify(value);
			return json === undefined ? undefined : JSON.parse(json);
		},
		goto: (url: string) => {
			this.#unload();
			this.#url = url;
			if (url === APP_URL) this.#loadApp();
			this.#realm = this.#newRealm();
			return this.appFails && url === APP_URL
				? Promise.reject(new Error("the app did not load"))
				: Promise.resolve(null);
		},
		url: () => this.#url,
	} as unknown as FakeMessagesWeb["page"];

	fail(
		fault: Fault,
		when: {
			action?: FakeAction;
			conversationRowId?: string;
			times?: number;
		} = {},
	): void {
		this.#rules.push({
			action: when.action,
			conversationRowId: when.conversationRowId,
			fault,
			times: when.times ?? 1,
		});
	}

	push(count = 1): void {
		for (let at = 0; at < count; at++) {
			this.#mailbox.push(this.#element(randomUUID(), 1, encode({ 1: "new" })));
		}
		this.#flush();
	}

	deliverLate(): void {
		this.#mailbox.push(...this.#late.splice(0));
		this.#flush();
	}

	reload(): void {
		this.#unload();
		this.#realm = this.#newRealm();
	}

	unpair(): void {
		this.#paired = false;
	}

	pair(): void {
		this.#paired = true;
		this.#signedIn = true;
		this.#expiresAt = Date.now() + DAY_MS;
	}

	signOut(): void {
		this.#signedIn = false;
	}

	expireToken(msFromNow: number): void {
		this.#expiresAt = Date.now() + msFromNow;
	}

	secrets(): string[] {
		return [this.#token, this.#encKey, this.#hmacKey].map((each) =>
			each.toString("base64"),
		);
	}

	settle(): void {
		this.#unload();
	}

	// ─── the browser ──────────────────────────────────────────────────────

	#loadApp(): void {
		this.appLoads++;
		if (!(this.#paired && this.#signedIn)) {
			this.#url = SIGN_IN_URL;
		} else if (this.renews) {
			this.#token = randomBytes(24);
			this.#expiresAt = Date.now() + DAY_MS;
		}
	}

	#unload(): void {
		for (const timer of this.#timers) clearTimeout(timer);
		this.#timers.clear();
		this.#endStream();
	}

	#newRealm(): vm.Context {
		const timer =
			(start: typeof setTimeout | typeof setInterval) =>
			(run: () => void, ms: number) => {
				const handle = start(run, ms);
				this.#timers.add(handle);
				return handle;
			};
		const url = this.#url;
		const fake = this;
		const realm: vm.Context = vm.createContext({
			AbortController,
			AbortSignal,
			TextDecoder,
			TextEncoder,
			atob,
			btoa,
			clearInterval,
			clearTimeout,
			crypto: webcrypto,
			document: {
				get cookie() {
					return fake.#signedIn
						? Object.entries(COOKIES)
								.map((pair) => pair.join("="))
								.join("; ")
						: "";
				},
			},
			// A page that was left runs no more: its client must not go on
			// listening beside the client of the next page.
			fetch: (input: string, init: RequestInit = {}) =>
				realm === this.#realm
					? this.#fetch(input, init)
					: new Promise<Response>(() => undefined),
			indexedDB: fakeIndexedDb((name) =>
				name === DB && this.#paired ? this.#rows() : {},
			),
			location: {
				href: url,
				origin: url.startsWith("http") ? new URL(url).origin : "null",
			},
			setInterval: timer(setInterval),
			setTimeout: timer(setTimeout),
		});
		return realm;
	}

	#rows(): Record<string, unknown> {
		return {
			bg_tachyon_auth_device_id: encode({ 1: 3, 2: "messages-web-1" }),
			bg_tachyon_auth_token: new Uint8Array(this.#token),
			bg_tachyon_auth_token_expiration_time: new Date(this.#expiresAt),
			bg_tachyon_dest_registration_id: REGISTRATION,
			g_crypto_msg_enc_key: new Uint8Array(this.#encKey),
			g_crypto_msg_hmac: new Uint8Array(this.#hmacKey),
		};
	}

	// ─── Google ───────────────────────────────────────────────────────────

	#fetch(input: string, init: RequestInit): Promise<Response> {
		const headers = new Headers(init.headers);
		if (input === UPLOAD) return Promise.resolve(this.#file(headers, init));
		if (!(input.startsWith(RPC) && this.#authorized(headers, init))) {
			return Promise.resolve(new Response("", { status: 401 }));
		}
		const method = input.slice(RPC.length);
		const body = JSON.parse(String(init.body));
		if (method === "Registration/SignInGaia") {
			return Promise.resolve(Response.json([null, null, [[DEVICE]]]));
		}
		const auth = method === "Messaging/SendMessage" ? body[2] : body[0];
		if (auth?.[5] !== this.#token.toString("base64")) {
			return Promise.resolve(new Response("", { status: 401 }));
		}
		if (method === "Messaging/ReceiveMessages") {
			return Promise.resolve(this.#listen(init.signal ?? undefined));
		}
		if (method === "Messaging/AckMessages") {
			for (const [id] of body[3]) this.acked.push(id);
			return Promise.resolve(Response.json([]));
		}
		return Promise.resolve(this.#receive(body));
	}

	#authorized(headers: Headers, init: RequestInit): boolean {
		if (!(this.#paired && this.#signedIn)) return false;
		if (init.credentials !== "include") return false;
		if (headers.get("content-type") !== "application/json+protobuf") {
			return false;
		}
		const given = headers.get("authorization")?.split(" ") ?? [];
		return ["SAPISIDHASH", "SAPISID1PHASH", "SAPISID3PHASH"].every(
			(label, at) => {
				const time = given[at * 2 + 1]?.split("_")[0];
				const hash = createHash("sha1")
					.update(`${time} ${Object.values(COOKIES)[at]} ${ORIGIN}`)
					.digest("hex");
				return (
					given[at * 2] === label && given[at * 2 + 1] === `${time}_${hash}`
				);
			},
		);
	}

	#listen(signal: AbortSignal | undefined): Response {
		this.#endStream();
		const stream = new ReadableStream<Uint8Array>({
			start: (controller) => {
				this.#stream = controller;
				signal?.addEventListener("abort", () => {
					if (this.#stream === controller) this.#stream = undefined;
					controller.error(new Error("aborted"));
				});
				// A heartbeat whose text holds brackets and quotes.
				this.#write('[[[null,null,"]] [ \\" ["]');
				this.#flush();
				this.listens++;
				// Ends for good after a while, so that a busy loop can be seen.
				if (this.briefStreams && this.listens <= 50) this.#endStream();
			},
		});
		return new Response(stream);
	}

	#write(text: string): void {
		const bytes = new TextEncoder().encode(text);
		for (let at = 0; at < bytes.length; at += 37) {
			this.#stream?.enqueue(bytes.slice(at, at + 37));
		}
	}

	#flush(): void {
		if (!this.#stream) return;
		for (const element of this.#mailbox.splice(0)) {
			this.#write(`,${JSON.stringify(element)}`);
		}
	}

	#endStream(): void {
		const stream = this.#stream;
		this.#stream = undefined;
		try {
			stream?.close();
		} catch {
			// It was aborted already.
		}
	}

	#element(requestId: string, action: number, sealed?: Uint8Array) {
		const data = new Array<unknown>(12).fill(null);
		data[0] = randomUUID();
		data[1] = 19;
		data[11] = Buffer.from(
			encode({ 1: requestId, 4: action, 8: sealed }),
		).toString("base64");
		return [null, data];
	}

	// ─── the phone ────────────────────────────────────────────────────────

	#receive(body: unknown[]): Response {
		const [device, envelope, auth, , ttl, , , , registration] = body as [
			unknown,
			unknown[],
			unknown[],
			null,
			number | null,
			null,
			null,
			null,
			string[],
		];
		const out = Message.decode(Buffer.from(String(envelope[11]), "base64"));
		const id = out.text(1) ?? "";
		const action = out.int(2);
		if (
			JSON.stringify(device) !== JSON.stringify(DEVICE) ||
			envelope.length !== 23 ||
			envelope[0] !== id ||
			auth[0] !== id ||
			envelope[1] !== 19 ||
			registration[0] !== btoa(REGISTRATION)
		) {
			return new Response("", { status: 400 });
		}
		const sealed = out.bytes(5);
		const asked = Message.decode(
			sealed ? unseal(sealed, this.#encKey, this.#hmacKey) : new Uint8Array(),
		);
		const request = describe(action, asked);
		const type = (envelope[22] as unknown[])[1];
		if (request.action === "list_conversations" && type === 16) {
			request.firstList = true;
		}
		this.requests.push(request);
		const rule = this.#ruleFor(request);
		if (rule === "401" || rule === "429" || rule === "500") {
			return new Response("", { status: Number(rule) });
		}
		if (action === 16) {
			if (ttl !== null || sealed) return new Response("", { status: 400 });
			return Response.json([]);
		}
		if (rule === "timeout") {
			this.deliverLate();
			return Response.json([]);
		}
		const plain = this.#answer(request, asked);
		// An empty answer comes without its field.
		const answer = plain.length
			? seal(plain, this.#encKey, this.#hmacKey)
			: undefined;
		if (rule === "forged" && answer) answer[0] = (answer[0] ?? 0) ^ 1;
		const element = this.#element(id, action, answer);
		if (rule === "late") {
			this.#late.push(element);
			return Response.json([]);
		}
		if (rule === "stream_end") this.#endStream();
		this.#mailbox.push(...this.#late.splice(0), element);
		this.#flush();
		return Response.json([]);
	}

	#ruleFor(request: FakeRequest): Fault | undefined {
		const rule = this.#rules.find(
			(each) =>
				each.times > 0 &&
				(each.action
					? each.action === request.action
					: request.action !== "session_start") &&
				(each.conversationRowId === undefined ||
					each.conversationRowId === request.conversationRowId),
		);
		if (rule) rule.times--;
		return rule?.fault;
	}

	#answer(request: FakeRequest, asked: Message): Uint8Array {
		if (request.action === "list_conversations") {
			const from = asked.message(5).int(1);
			const size = Math.min(asked.int(2), this.#conversationPageSize);
			const all = this.conversations.filter(
				(each) => (each.folder ?? "inbox") === request.folder,
			);
			return encode({
				2: all.slice(from, from + size).map(conversationBytes),
				5: from + size < all.length ? { 1: from + size } : undefined,
			});
		}
		if (request.action === "list_messages") {
			const conversation = this.conversations.find(
				(each) => each.rowId === request.conversationRowId,
			);
			const before = request.beforeMs ?? Number.POSITIVE_INFINITY;
			const older = [...(conversation?.messages ?? [])]
				.filter((each) => each.timeMs < before)
				.sort((a, b) => b.timeMs - a.timeMs);
			const size = Math.min(asked.int(3), this.#messagePageSize);
			const page = older.slice(0, size);
			const last = page.at(-1);
			return encode({
				2: page.map((each) =>
					messageBytes(each, conversation?.participants ?? []),
				),
				5:
					last && older.length > size
						? { 1: last.rowId, 2: last.timeMs }
						: undefined,
			});
		}
		for (const conversation of this.conversations) {
			const message = conversation.messages.find(
				(each) => each.rowId === request.messageRowId,
			);
			if (message) return encode({ 1: this.#original(message, request) });
		}
		return new Uint8Array();
	}

	/** The message again; a part gets its media id once the phone uploaded it. */
	#original(message: FakeMessage, request: FakeRequest): Outgoing {
		const file = message.files?.find(
			(each) => each.partRowId === request.partRowId,
		);
		const asks = file ? (this.#asks.get(file) ?? 0) + 1 : 0;
		if (file) this.#asks.set(file, asks);
		let ready: { mediaId: string; key: Uint8Array } | undefined;
		if (file?.bytes && asks > (file.asksBeforeReady ?? 1)) {
			ready = { mediaId: randomUUID(), key: randomBytes(32) };
			this.#media.set(ready.mediaId, { bytes: file.bytes, key: ready.key });
		}
		return {
			10: (message.files ?? []).map((each) =>
				partOf(each, each === file ? ready : undefined),
			),
		};
	}

	/** An original, encrypted in chunks of 1 KiB. */
	#file(headers: Headers, init: RequestInit): Response {
		const metadata = Message.decode(
			Buffer.from(headers.get("x-goog-download-metadata") ?? "", "base64"),
		);
		const auth = metadata.message(2);
		if (
			init.credentials !== "omit" ||
			auth.text(3) !== "GDitto" ||
			!this.#token.equals(auth.bytes(6) ?? new Uint8Array()) ||
			metadata.message(1).int(2) !== 1 ||
			auth.message(7).int(3) !== 2026
		) {
			return new Response("", { status: 401 });
		}
		const media = this.#media.get(metadata.message(1).text(1) ?? "");
		if (this.fileStatus) {
			return new Response("", { status: this.fileStatus });
		}
		if (!media) return new Response("", { status: 404 });
		const sealed = encryptFile(media.bytes, media.key);
		let at = 0;
		const body = new ReadableStream<Uint8Array>(
			{
				pull: (controller) => {
					const piece = sealed.subarray(at, at + (1 << 16));
					at += piece.length;
					this.fileBytesSent += piece.length;
					if (piece.length) controller.enqueue(new Uint8Array(piece));
					else controller.close();
				},
			},
			{ highWaterMark: 0 },
		);
		return new Response(body, {
			headers: { "content-length": String(sealed.length) },
		});
	}
}
