// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The phone, reached through Messages for web. Every request goes through one
 * governor, one at a time, and every way it can fail becomes a PhoneFailure.
 */

import { RetryExhaustedError } from "@pdpp/connector-protocol/http-retry";
import {
	ConnectorRateLimitedError,
	createConnectorHttpGovernor,
} from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import type { ProviderPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import type {
	Downloaded,
	PageFailure,
	PageResult,
	PageTimings,
} from "./page-client.ts";
import { WireError } from "./protobuf.ts";
import {
	APP_URL,
	callClient,
	type MessagesPage,
	openQuietPage,
	readPairing,
} from "./session.ts";
import {
	type Folder,
	type MessagePage,
	type Original,
	type Phone,
	PhoneFailure,
	type SourceConversation,
} from "./types.ts";
import {
	ACTION,
	decodeConversations,
	decodeMessages,
	decodeOriginal,
	listConversationsPayload,
	listMessagesPayload,
	originalPayload,
} from "./wire.ts";

/**
 * The phone takes 0.3 to 1.5 seconds for one request and no less for several,
 * so a ceiling of five a second never slows a healthy sync.
 */
export function googleMessagesPacingProfile(): ProviderPacingProfile {
	return { pacingMinIntervalMs: 200 };
}

const PACING_INITIAL_INTERVAL_MS = 500;
const MAX_ATTEMPTS = 3;
/** A token with less than this left is renewed before the sync starts. */
const TOKEN_MARGIN_MS = 60 * 60 * 1000;
const RENEW_POLL_MS = 1000;
/** The phone uploads a file when asked, and often has it only a moment later. */
const ORIGINAL_ASKS = 12;
const ORIGINAL_WAIT_MS = 1000;
const SLICE_BYTES = 1 << 20;

export interface PhoneTimings extends PageTimings {
	/** How long the loaded web app may take to renew the token. */
	readonly renewWaitMs: number;
}

const DEFAULT_TIMINGS: PhoneTimings = {
	ackEveryMs: 5000,
	reconnectMs: 1000,
	renewWaitMs: 60_000,
	// Under the 30 s that the phone host gives one call into the page. A slower
	// answer is taken by the ask that follows.
	requestTimeoutMs: 25_000,
};

export interface PhoneOptions {
	readonly now?: () => number;
	/** 0 turns pacing off. */
	readonly pacingInitialIntervalMs?: number;
	readonly sleep?: (ms: number) => Promise<void>;
	readonly timings?: Partial<PhoneTimings>;
}

const sleepFor = (ms: number) =>
	new Promise<void>((done) => setTimeout(done, ms));

/**
 * Starts a session with the phone on `page`, which it takes to the quiet page.
 * Throws PhoneFailure.
 */
export async function openPhone(
	page: MessagesPage,
	options: PhoneOptions = {},
): Promise<Phone> {
	const phone = new WebPhone(page, options);
	try {
		await phone.guard(() => phone.open());
	} catch (error) {
		await phone.close();
		throw error;
	}
	return phone;
}

class WebPhone implements Phone {
	readonly #page: MessagesPage;
	readonly #now: () => number;
	readonly #sleep: (ms: number) => Promise<void>;
	readonly #timings: PhoneTimings;
	readonly #governor: ReturnType<typeof createConnectorHttpGovernor>;
	/** The first list of conversations of a session is asked differently. */
	#listed = false;
	/** The file host refused a token that was just renewed. */
	#isTokenRefused = false;
	#phoneId = "";

	get phoneId(): string {
		return this.#phoneId;
	}

	constructor(page: MessagesPage, options: PhoneOptions) {
		this.#page = page;
		this.#now = options.now ?? Date.now;
		this.#sleep = options.sleep ?? sleepFor;
		this.#timings = { ...DEFAULT_TIMINGS, ...options.timings };
		this.#governor = createConnectorHttpGovernor({
			maxAttempts: MAX_ATTEMPTS,
			name: "google-messages",
			now: this.#now,
			pacingInitialIntervalMs:
				options.pacingInitialIntervalMs ?? PACING_INITIAL_INTERVAL_MS,
			profile: googleMessagesPacingProfile(),
			sleep: this.#sleep,
		});
	}

	async open(): Promise<void> {
		await openQuietPage(this.#page);
		const pairing = await readPairing(this.#page);
		if (!(pairing?.paired && pairing.signedIn && pairing.phoneId))
			throw signInRequired();
		this.#phoneId = pairing.phoneId;
		if ((pairing.expiresAtMs ?? 0) - this.#now() < TOKEN_MARGIN_MS) {
			await this.#renew();
		}
		let started = await this.#governed(() => this.#start());
		if (isUnauthorized(started)) {
			await this.#renew();
			started = await this.#governed(() => this.#start());
		}
		unwrap(started);
	}

	listConversations(folder: Folder) {
		return this.guard(async () => {
			const conversations: SourceConversation[] = [];
			const cursors = new Set<string>();
			let unreadable = 0;
			let cursor: Uint8Array | null = null;
			do {
				const data = await this.#request(
					ACTION.listConversations,
					listConversationsPayload(folder, cursor),
				);
				this.#listed = true;
				const answer = decodeConversations(data, folder);
				conversations.push(...answer.conversations);
				unreadable += answer.unreadable;
				cursor = answer.cursor;
				if (cursor) {
					const seen = toBase64(cursor);
					if (cursors.has(seen)) {
						throw new PhoneFailure(
							"source_unreadable",
							"the list of conversations does not end",
						);
					}
					cursors.add(seen);
				}
			} while (cursor);
			return { conversations, unreadable };
		});
	}

	listMessages(
		conversationRowId: string,
		beforeMs: number | null,
	): Promise<MessagePage> {
		return this.guard(async () =>
			decodeMessages(
				await this.#request(
					ACTION.listMessages,
					listMessagesPayload(conversationRowId, beforeMs),
				),
				beforeMs,
			),
		);
	}

	async prepareOriginals(
		files: Parameters<Phone["prepareOriginals"]>[0],
	): Promise<void> {
		try {
			for (const { messageRowId, partRowId } of files)
				await this.#request(
					ACTION.original,
					originalPayload(messageRowId, partRowId),
				);
		} catch {
			// The fetch that follows meets the same and says it.
		}
	}

	fetchOriginal(
		messageRowId: string,
		partRowId: string | null,
		maxBytes: number,
	): Promise<Original> {
		return this.guard(async () => {
			const payload = originalPayload(messageRowId, partRowId);
			for (let asked = 0; asked < ORIGINAL_ASKS; asked++) {
				if (asked > 0) await this.#sleep(ORIGINAL_WAIT_MS);
				const answer = decodeOriginal(
					await this.#request(ACTION.original, payload),
					partRowId,
				);
				if (answer.kind === "gone") return { kind: "missing" };
				if (answer.sizeBytes !== null && answer.sizeBytes > maxBytes) {
					return { kind: "too_large", sizeBytes: answer.sizeBytes };
				}
				if (answer.kind === "ready") {
					return this.#download(answer.mediaId, answer.key, maxBytes);
				}
			}
			return { kind: "not_ready" };
		});
	}

	async close(): Promise<void> {
		try {
			await callClient(this.#page, "close");
		} catch {
			// The page is gone, and its listening with it.
		}
	}

	/** Lets nothing but a PhoneFailure out. */
	async guard<T>(work: () => Promise<T>): Promise<T> {
		try {
			return await work();
		} catch (error) {
			throw asPhoneFailure(error);
		}
	}

	async #download(
		mediaId: string,
		key: Uint8Array,
		maxBytes: number,
	): Promise<Original> {
		const download = () =>
			callClient(this.#page, "download", {
				key: toBase64(key),
				maxBytes,
				mediaId,
			});
		// Renewing did not help once: loading the app for each file would not.
		const got: PageResult<Downloaded> = this.#isTokenRefused
			? await this.#governed<Downloaded>(download)
			: await this.#authorized<Downloaded>(download);
		if (!got.ok && got.failure.kind === "http") {
			// The phone just gave the media id: the file is not there yet.
			if (got.failure.status === 404) return { kind: "not_ready" };
			// A new token was refused too: this file, not the sign-in.
			if (got.failure.status === 401) {
				this.#isTokenRefused = true;
				throw new PhoneFailure(
					"source_unavailable",
					"the file host refuses the token",
				);
			}
		}
		const file = unwrap(got);
		if (file.tooLarge) {
			return { kind: "too_large", sizeBytes: file.sizeBytes };
		}
		return {
			kind: "found",
			pieces: this.#pieces(file.handle, file.sizeBytes),
			sizeBytes: file.sizeBytes,
		};
	}

	async *#pieces(
		handle: string,
		sizeBytes: number,
	): AsyncGenerator<Uint8Array> {
		try {
			for (let offset = 0; offset < sizeBytes; offset += SLICE_BYTES) {
				const slice = await this.guard(async () =>
					unwrap(
						answered(
							await callClient(this.#page, "slice", {
								handle,
								length: SLICE_BYTES,
								offset,
							}),
						),
					),
				);
				yield fromBase64(slice.data);
			}
		} finally {
			await callClient(this.#page, "release", handle).catch(() => null);
		}
	}

	async #request(action: number, payload: Uint8Array): Promise<Uint8Array> {
		const result = await this.#authorized(() =>
			callClient(this.#page, "request", {
				action,
				firstList: action === ACTION.listConversations && !this.#listed,
				payload: toBase64(payload),
			}),
		);
		return fromBase64(unwrap(result).data);
	}

	#start() {
		this.#listed = false;
		return callClient(this.#page, "start", this.#timings);
	}

	/** On a 401 the token is renewed once and the call made again. */
	async #authorized<T>(
		call: () => Promise<PageResult<T> | null>,
	): Promise<PageResult<T>> {
		const first = await this.#governed(call);
		if (!isUnauthorized(first)) return first;
		await this.#renew();
		unwrap(await this.#governed(() => this.#start()));
		return this.#governed(call);
	}

	/** A page that was loaded again has no client: it gets one, once. */
	async #onPage<T>(
		call: () => Promise<PageResult<T> | null>,
	): Promise<PageResult<T> | null> {
		const result = await call();
		if (result !== null) return result;
		await openQuietPage(this.#page);
		const started = await this.#start();
		if (started && !started.ok) return started;
		return call();
	}

	/** Paced, and retried on a time-out, a 429 and a 5xx. */
	async #governed<T>(
		call: () => Promise<PageResult<T> | null>,
	): Promise<PageResult<T>> {
		const response = await this.#governor.request(
			async () => {
				const result = answered(await this.#onPage(call));
				if (!result.ok && result.failure.kind === "network") {
					throw new Error("Google could not be reached");
				}
				return result;
			},
			(result) => ({ status: statusOf(result), value: result }),
		);
		return response.value;
	}

	/**
	 * Loading the web app once makes it renew the token. It is done when the
	 * token's end moved on; then the quiet page is taken up again.
	 */
	async #renew(): Promise<void> {
		await this.close();
		await openQuietPage(this.#page);
		const before = (await readPairing(this.#page))?.expiresAtMs ?? 0;
		try {
			await this.#page.goto(APP_URL, { waitUntil: "domcontentloaded" });
			for (
				let waited = 0;
				waited < this.#timings.renewWaitMs;
				waited += RENEW_POLL_MS
			) {
				const now = (await readPairing(this.#page))?.expiresAtMs ?? 0;
				if (now > before) break;
				await this.#sleep(RENEW_POLL_MS);
			}
		} finally {
			await openQuietPage(this.#page);
		}
		const pairing = await readPairing(this.#page);
		if (!(pairing?.paired && pairing.signedIn)) throw signInRequired();
	}
}

// `atob` and `btoa`, not `Buffer`: the phone host has no `Buffer`.
function toBase64(bytes: Uint8Array): string {
	return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
}

function fromBase64(text: string): Uint8Array {
	const binary = atob(text);
	const bytes = new Uint8Array(binary.length);
	for (let at = 0; at < binary.length; at++) bytes[at] = binary.charCodeAt(at);
	return bytes;
}

function answered<T>(result: T | null): T {
	if (result === null) throw new Error("the page lost its client");
	return result;
}

function isUnauthorized(result: PageResult<unknown>): boolean {
	return (
		!result.ok &&
		(result.failure.kind === "not_paired" ||
			(result.failure.kind === "http" && result.failure.status === 401))
	);
}

function statusOf(result: PageResult<unknown>): number {
	if (result.ok) return 200;
	if (result.failure.kind === "http") return result.failure.status;
	// A time-out is retried; the rest is not.
	return result.failure.kind === "timeout" ? 408 : 422;
}

function unwrap<R extends PageResult<object>>(
	result: R | null,
): Extract<R, { ok: true }> {
	const value = answered<PageResult<object>>(result);
	if (value.ok) return value as Extract<R, { ok: true }>;
	throw failureOf(value.failure);
}

function failureOf(failure: PageFailure): PhoneFailure {
	if (isUnauthorized({ ok: false, failure })) return signInRequired();
	if (
		failure.kind === "bad_answer" ||
		(failure.kind === "http" && failure.status === 400)
	) {
		return new PhoneFailure(
			"source_unreadable",
			"Google answered in a form this connector does not know",
		);
	}
	return new PhoneFailure("source_unavailable", "Google refused the request");
}

function signInRequired(): PhoneFailure {
	return new PhoneFailure(
		"sign_in_required",
		"this browser is no longer signed in and paired with the phone",
	);
}

function asPhoneFailure(error: unknown): PhoneFailure {
	if (error instanceof PhoneFailure) return error;
	if (error instanceof ConnectorRateLimitedError) {
		return new PhoneFailure("rate_limited", "Google asks to slow down");
	}
	if (error instanceof WireError) {
		return new PhoneFailure(
			"source_unreadable",
			"the phone's answer could not be read",
		);
	}
	const cause =
		error instanceof RetryExhaustedError ? error.originalCause : null;
	if ((cause as { status?: number } | null)?.status === 408) {
		return new PhoneFailure("phone_not_answering", "the phone does not answer");
	}
	return new PhoneFailure("source_unavailable", "Google could not be reached");
}
