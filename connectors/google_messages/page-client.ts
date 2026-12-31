// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The code that runs inside messages.google.com. It holds the keys and the
 * sign-in token, which never leave the page: Node hands in plain requests and
 * gets plain answers back, as base64.
 *
 * `installPageClient` is serialized and run in the page, so it can use nothing
 * from this module or any other; what it needs from wire.ts arrives as its
 * argument, and its tools from page-kit.ts and page-download.ts, installed
 * before it. It puts one client on `globalThis`; `callPageClient` calls it. No
 * method throws: a failure is a value, because not every host carries a page's
 * exception to Node.
 */

import type { FetchFile } from "./page-download.ts";
import type { PageKit } from "./page-kit.ts";
import type { PageWire } from "./wire.ts";

export type PageFailure =
	| { readonly kind: "http"; readonly status: number }
	| {
			readonly kind: "bad_answer" | "network" | "not_paired" | "timeout";
	  };

export type PageResult<T> =
	| ({ readonly ok: true } & T)
	| { readonly ok: false; readonly failure: PageFailure };

export interface Pairing {
	/** When the stored token ends; null when not paired. */
	readonly expiresAtMs: number | null;
	readonly paired: boolean;
	/** A hash of the registration id, which stays in the page. */
	readonly phoneId: string | null;
	readonly signedIn: boolean;
}

export interface PageTimings {
	readonly ackEveryMs: number;
	/** The wait before reopening a listening stream that brought nothing. */
	readonly reconnectMs: number;
	readonly requestTimeoutMs: number;
}

export type Downloaded =
	| { handle: string; sizeBytes: number; tooLarge: false }
	| { sizeBytes: number; tooLarge: true };

export interface PageClient {
	close(): Promise<void>;
	download(arg: {
		key: string;
		maxBytes: number;
		mediaId: string;
	}): Promise<PageResult<Downloaded>>;
	pairing(): Promise<Pairing>;
	release(handle: string): void;
	request(arg: {
		action: number;
		firstList: boolean;
		payload: string;
	}): Promise<PageResult<{ data: string }>>;
	slice(arg: {
		handle: string;
		length: number;
		offset: number;
	}): PageResult<{ data: string }>;
	start(timings: PageTimings): Promise<PageResult<object>>;
}

/** Run once per page load, before anything else: tsx may name inner functions. */
export const NAME_HELPER = "globalThis.__name ??= (f) => f";

export function installPageClient(wire: PageWire): void {
	const symbol = Symbol.for("pdpp.google_messages");
	const host = globalThis as unknown as Record<symbol, PageClient | undefined>;
	if (host[symbol]) return;
	const shared = globalThis as unknown as Record<symbol, unknown>;
	const {
		cookie,
		elementCutter,
		fieldsOf,
		fromBase64,
		protobuf,
		readStored,
		seal,
		toBase64,
		unseal,
	} = shared[Symbol.for("pdpp.google_messages.kit")] as PageKit;
	const fetchFile = shared[
		Symbol.for("pdpp.google_messages.download")
	] as FetchFile;

	interface Session {
		ackTimer: ReturnType<typeof setInterval> | undefined;
		acks: string[];
		closed: boolean;
		device: unknown;
		encKey: CryptoKey;
		/** Elements the listening streams brought. */
		heard: number;
		hmacKey: CryptoKey;
		/** The status the listening stream was last refused with. */
		listenStatus: number | null;
		registrationId: string;
		sessionId: string;
		stream: AbortController | undefined;
		timings: PageTimings;
		token: string;
	}

	let session: Session | undefined;
	let file: { handle: string; bytes: Uint8Array } | undefined;
	type Answer = PageResult<{ data: string }>;
	/** One request, under the ids of all the times it was asked. */
	interface Asked {
		readonly ids: Set<string>;
		/** An answer that came while nobody waited, before the next ask. */
		arrived?: Answer;
		wake?: ((result: Answer) => void) | undefined;
	}
	/** By action and payload: the answer to any ask of an equal request does. */
	const asked = new Map<string, Asked>();

	const failed = (failure: PageFailure) => ({ ok: false as const, failure });
	const http = (status: number) => failed({ kind: "http", status });
	const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
	const utf8 = (text: string) => new TextEncoder().encode(text);
	// ─── calls to Google ──────────────────────────────────────────────────

	const authorization = async (): Promise<string> => {
		const time = Math.floor(Date.now() / 1000);
		const parts: string[] = [];
		for (const [label, name] of [
			["SAPISIDHASH", "SAPISID"],
			["SAPISID1PHASH", "__Secure-1PAPISID"],
			["SAPISID3PHASH", "__Secure-3PAPISID"],
		] as const) {
			const value = cookie(name);
			if (!value) continue;
			const digest = await crypto.subtle.digest(
				"SHA-1",
				utf8(`${time} ${value} ${location.origin}`),
			);
			const hex = [...new Uint8Array(digest)]
				.map((byte) => byte.toString(16).padStart(2, "0"))
				.join("");
			parts.push(`${label} ${time}_${hex}`);
		}
		return parts.join(" ");
	};

	const rpc = async (
		method: string,
		body: unknown,
		signal: AbortSignal,
	): Promise<Response> =>
		fetch(`${wire.rpc}.${method}`, {
			body: JSON.stringify(body),
			credentials: "include",
			headers: {
				authorization: await authorization(),
				"content-type": "application/json+protobuf",
				"x-goog-api-key": wire.apiKey,
				"x-goog-authuser": "0",
				"x-user-agent": "grpc-web-javascript/0.1",
			},
			method: "POST",
			signal,
		});

	const auth = (current: Session, id: string) => [
		id,
		null,
		wire.app,
		null,
		null,
		current.token,
		wire.config,
	];

	/** Puts one request on its way to the phone; its answer comes by the stream. */
	const send = async (
		current: Session,
		id: string,
		action: number,
		sealed: Uint8Array | undefined,
		type: number,
		ttl: number | null,
	): Promise<Response> => {
		const envelope: unknown[] = Array.from(
			{ length: wire.send.length },
			() => null,
		);
		envelope[wire.send.id] = id;
		envelope[wire.send.kind] = wire.send.kindValue;
		envelope[wire.send.body] = toBase64(
			protobuf([
				[wire.out.id, id],
				[wire.out.action, action],
				[wire.out.payload, sealed],
				[wire.out.session, current.sessionId],
			]),
		);
		envelope[wire.send.type] = [null, type];
		return rpc(
			"Messaging/SendMessage",
			[
				current.device,
				envelope,
				auth(current, id),
				null,
				ttl,
				null,
				null,
				null,
				[btoa(current.registrationId)],
			],
			AbortSignal.timeout(current.timings.requestTimeoutMs),
		);
	};

	// ─── the listening stream ─────────────────────────────────────────────

	const wakeAll = (result: Answer) => {
		for (const one of asked.values()) one.wake?.(result);
	};

	/** One element of the stream. What nobody waits for is only acknowledged. */
	const deliver = async (current: Session, element: unknown) => {
		const data = (element as unknown[])[wire.incoming.data];
		if (!Array.isArray(data)) return;
		const ackId = data[wire.incoming.id];
		if (typeof ackId === "string") current.acks.push(ackId);
		const body = data[wire.incoming.body];
		if (typeof body !== "string") return;
		let one: Asked | undefined;
		let answer: Answer;
		try {
			const fields = fieldsOf(fromBase64(body));
			const id = new TextDecoder().decode(fields.get(wire.incoming.requestId));
			const sealed = fields.get(wire.incoming.payload);
			one = [...asked.values()].find((each) => each.ids.has(id));
			if (!one) return;
			// An empty answer, such as a folder with nothing, has no payload.
			const plain = sealed ? await unseal(current, sealed) : new Uint8Array();
			answer = { ok: true, data: toBase64(plain) };
		} catch {
			answer = failed({ kind: "bad_answer" });
		}
		if (one?.wake) one.wake(answer);
		else if (one) one.arrived = answer;
	};

	/** Reads one stream to its end. */
	const readStream = async (
		current: Session,
		stream: AbortController,
	): Promise<void> => {
		const response = await rpc(
			"Messaging/ReceiveMessages",
			[auth(current, crypto.randomUUID()), null, null, []],
			stream.signal,
		);
		if (!(response.ok && response.body)) {
			current.listenStatus = response.status;
			return;
		}
		current.listenStatus = null;
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		const cut = elementCutter();
		for (;;) {
			const { done: ended, value } = await reader.read();
			if (ended) return;
			for (const element of cut(decoder.decode(value, { stream: true }))) {
				current.heard++;
				await deliver(current, element);
			}
		}
	};

	/** Keeps a stream open. The relay ends one after some minutes. */
	const listen = async (current: Session) => {
		while (!current.closed) {
			const stream = new AbortController();
			current.stream = stream;
			const opened = Date.now();
			try {
				await readStream(current, stream);
			} catch {
				// A broken stream is opened again.
			}
			const status = current.listenStatus;
			if (status === 401 || status === 403) {
				wakeAll(http(status));
				return;
			}
			// After the usual end of some minutes the next one opens at once.
			const { reconnectMs } = current.timings;
			if (!current.closed && Date.now() - opened < reconnectMs) {
				await sleep(reconnectMs);
			}
		}
	};

	const acknowledge = async (current: Session) => {
		const ids = current.acks.splice(0);
		if (ids.length === 0) return;
		try {
			const response = await rpc(
				"Messaging/AckMessages",
				[
					auth(current, crypto.randomUUID()),
					[],
					null,
					ids.map((id) => [id, current.device]),
				],
				AbortSignal.timeout(current.timings.requestTimeoutMs),
			);
			if (!response.ok) current.acks.push(...ids);
		} catch {
			current.acks.push(...ids);
		}
	};

	const stop = async () => {
		const current = session;
		session = undefined;
		file = undefined;
		if (!current) return;
		current.closed = true;
		clearInterval(current.ackTimer);
		current.stream?.abort();
		wakeAll(failed({ kind: "network" }));
		asked.clear();
		await acknowledge(current);
	};

	// ─── the client ───────────────────────────────────────────────────────

	const importKey = (
		bytes: Uint8Array,
		algorithm: "AES-CTR" | { name: "HMAC"; hash: "SHA-256" },
		usages: KeyUsage[],
	) =>
		crypto.subtle.importKey(
			"raw",
			new Uint8Array(bytes),
			algorithm,
			false,
			usages,
		);

	host[symbol] = {
		async pairing() {
			const stored = await readStored().catch(() => null);
			return {
				expiresAtMs: stored?.expiresAtMs ?? null,
				paired: stored !== null,
				phoneId: stored
					? [
							...new Uint8Array(
								await crypto.subtle.digest(
									"SHA-256",
									utf8(stored.registrationId),
								),
							),
						]
							.slice(0, 8)
							.map((byte) => byte.toString(16).padStart(2, "0"))
							.join("")
					: null,
				signedIn: cookie("SAPISID") !== undefined,
			};
		},

		async start(timings) {
			await stop();
			try {
				const stored = await readStored();
				if (!(stored && cookie("SAPISID"))) {
					return failed({ kind: "not_paired" });
				}
				const id = crypto.randomUUID();
				const deviceName = fieldsOf(new Uint8Array(stored.deviceId)).get(
					wire.deviceId.field,
				);
				const signIn = await rpc(
					"Registration/SignInGaia",
					[
						[id, null, wire.app, null, null, null, wire.config],
						[[wire.signIn.idType, new TextDecoder().decode(deviceName)]],
						1,
						wire.app,
					],
					AbortSignal.timeout(timings.requestTimeoutMs),
				);
				if (!signIn.ok) return http(signIn.status);
				let device: unknown = await signIn.json();
				for (const position of wire.signIn.device) {
					device = (device as unknown[] | undefined)?.[position];
				}
				if (!Array.isArray(device)) return failed({ kind: "bad_answer" });
				const current: Session = {
					ackTimer: undefined,
					acks: [],
					closed: false,
					device,
					encKey: await importKey(stored.encKey, "AES-CTR", [
						"encrypt",
						"decrypt",
					]),
					heard: 0,
					hmacKey: await importKey(
						stored.hmacKey,
						{ name: "HMAC", hash: "SHA-256" },
						["sign", "verify"],
					),
					listenStatus: null,
					registrationId: stored.registrationId,
					sessionId: crypto.randomUUID(),
					stream: undefined,
					timings,
					token: toBase64(new Uint8Array(stored.token)),
				};
				session = current;
				current.ackTimer = setInterval(
					() => void acknowledge(current),
					timings.ackEveryMs,
				);
				void listen(current);
				const started = await send(
					current,
					current.sessionId,
					wire.sessionAction,
					undefined,
					wire.send.typeNormal,
					null,
				);
				return started.ok ? { ok: true } : http(started.status);
			} catch {
				return failed({ kind: "network" });
			}
		},

		async request({ action, firstList, payload }) {
			const current = session;
			if (!current) return failed({ kind: "network" });
			const refused = current.listenStatus;
			if (refused === 401 || refused === 403) return http(refused);
			const key = `${action}:${payload}`;
			const one: Asked = asked.get(key) ?? { ids: new Set() };
			asked.set(key, one);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const answer = new Promise<Answer>((resolve) => {
				one.wake = resolve;
				if (one.arrived) resolve(one.arrived);
			});
			if (!one.arrived) {
				const id = crypto.randomUUID();
				one.ids.add(id);
				const heard = current.heard;
				timer = setTimeout(() => {
					const status = current.listenStatus;
					one.wake?.(status ? http(status) : failed({ kind: "timeout" }));
					// A stream that brought nothing since the ask is replaced.
					if (current.heard === heard) current.stream?.abort();
				}, current.timings.requestTimeoutMs);
				try {
					const response = await send(
						current,
						id,
						action,
						await seal(current, fromBase64(payload)),
						firstList ? wire.send.typeFirstList : wire.send.typeNormal,
						wire.send.ttlMicros,
					);
					if (!response.ok) one.wake?.(http(response.status));
				} catch {
					one.wake?.(failed({ kind: "network" }));
				}
			}
			try {
				const result = await answer;
				if (result.ok || result.failure.kind === "bad_answer") {
					asked.delete(key);
				}
				return result;
			} finally {
				one.wake = undefined;
				clearTimeout(timer);
			}
		},

		async download(arg) {
			const current = session;
			if (!current) return failed({ kind: "network" });
			file = undefined;
			const got = await fetchFile(wire, current.token, {
				...arg,
				timeoutMs: current.timings.requestTimeoutMs * 6,
			});
			if (!got.ok) return got;
			if (!got.bytes) {
				return { ok: true, sizeBytes: got.sizeBytes, tooLarge: true };
			}
			const handle = crypto.randomUUID();
			file = { bytes: got.bytes, handle };
			return { ok: true, handle, sizeBytes: got.sizeBytes, tooLarge: false };
		},

		slice({ handle, length, offset }) {
			if (file?.handle !== handle) return failed({ kind: "bad_answer" });
			return {
				ok: true,
				data: toBase64(file.bytes.subarray(offset, offset + length)),
			};
		},

		release(handle) {
			if (file?.handle === handle) file = undefined;
		},

		close: stop,
	};
}

/**
 * Runs in the page: calls one method of the installed client. Null when the page
 * has no client, as after it was loaded again.
 */
export async function callPageClient({
	arg,
	method,
}: {
	arg?: unknown;
	method: keyof PageClient;
}): Promise<unknown> {
	const client = (
		globalThis as unknown as Record<
			symbol,
			Record<string, (value: unknown) => unknown> | undefined
		>
	)[Symbol.for("pdpp.google_messages")];
	return client ? ((await client[method]?.(arg)) ?? null) : null;
}
