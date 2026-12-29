// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {
	assertUserFacingProgress,
	DIAGNOSTIC_LINE_MAX_CHARS,
	setConnectorDiagnosticSink,
} from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type {
	EmittedMessage,
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import type { EnsureSessionArgs } from "../../packages/polyfill-connectors/src/session-establish.ts";
import { savedState } from "../../packages/polyfill-connectors/src/save-rule-test-helper.ts";
import { desktop } from "../_conformance/host-model/hosts.ts";
import { runSyncs } from "../_conformance/host-model/run-syncs.ts";
import {
	APP_URL,
	collectDiscordBrowser,
	type DiscordCollectContext,
	type DiscordCollectOptions,
	ensureDiscordSession,
	LOGIN_URL,
	MAX_MESSAGES_PER_RUN,
	MAX_SERVERS_PER_RUN,
	probeDiscordBrowserSession,
	REQUEST_PAUSE_MAX_MS,
	REQUEST_PAUSE_MIN_MS,
} from "./index.ts";
import { apiGetExpression, WATCH_EXPRESSION } from "./page-script.ts";
import { validateRecord } from "./schemas.ts";

const ORIGIN = "https://discord.com";
const DAY_MS = 86_400_000;
const NOW = Date.parse("2026-10-01T00:00:00Z");
/** Invented. The tests assert it never leaves the fake page. */
const TOKEN = "synthetic-session-token.unit-test.0123456789abcdef";
const SUPER_PROPERTIES = "c3ludGhldGljLXVuaXQtdGVzdC1zdXBlci1wcm9wZXJ0aWVz";
const OWNER = "552071489126400001";
const OTHER = "735204448665600002";
const SERVER_A = "797751587635200003";
const SERVER_B = "970693646745600004";
const SERVER_C = "1175889484185600005";
const ALL = ["profile", "servers", "connections", "messages"];
/** Discord's fixed results per search page. */
const SEARCH_PAGE = 25;

const fixture = (name: string): unknown =>
	JSON.parse(
		readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"),
	);
const USER = fixture("user-me.json");
const CONNECTIONS = fixture("connections.json");

const flake = (ms: number, sequence = 0): string =>
	String(((BigInt(ms) - 1_420_070_400_000n) << 22n) | BigInt(sequence));

/** The saved resume bound for a cut at `message`: the first id of the next millisecond. */
const bucketEnd = (message: RawMessage | undefined): string =>
	flake(Date.parse(message?.timestamp ?? "") + 1);

interface RawMessage {
	author: { id: string };
	channel_id: string;
	content: string;
	hit: true;
	id: string;
	timestamp: string;
}

/** `count` messages, newest first, one minute apart, ending at `newestMs`. */
function messagesBy(
	author: string,
	count: number,
	newestMs = NOW - DAY_MS,
	stepMs = 60_000,
): RawMessage[] {
	return Array.from({ length: count }, (_, index) => {
		const ms = newestMs - index * stepMs;
		return {
			id: flake(ms, index % 4096),
			author: { id: author },
			channel_id: "797751839293440006",
			content: `Synthetic message ${index}`,
			hit: true,
			timestamp: new Date(ms).toISOString(),
		};
	});
}

interface Answer {
	body: unknown;
	status: number;
}
type Responder = (path: string, call: number) => Answer;
const ok = (body: unknown): Answer => ({ status: 200, body });

/** discord.com's API over a set of servers and their search listings. */
function discordApi(
	servers: Record<string, RawMessage[]>,
	override?: (path: string, call: number) => Answer | undefined,
	/** Discord does not document whether search max_id is inclusive. */
	maxIdMode: "exclusive" | "inclusive" = "inclusive",
): Responder {
	return (path, call) => {
		const custom = override?.(path, call);
		if (custom) return custom;
		if (path === "/users/@me") return ok(USER);
		if (path === "/users/@me/guilds") {
			return ok(
				Object.keys(servers).map((id) => ({ id, name: `Synthetic ${id}` })),
			);
		}
		if (path === "/users/@me/connections") return ok(CONNECTIONS);
		const url = new URL(path, ORIGIN);
		const match = /^\/guilds\/(\d+)\/messages\/search$/.exec(url.pathname);
		if (match?.[1]) {
			assert.equal(url.searchParams.get("author_id"), OWNER);
			assert.equal(url.searchParams.get("sort_by"), "timestamp");
			assert.equal(url.searchParams.get("sort_order"), "desc");
			const maxId = url.searchParams.get("max_id");
			const minId = url.searchParams.get("min_id");
			const all = (servers[match[1]] ?? []).filter(
				(message) =>
					(maxId === null ||
						(maxIdMode === "inclusive"
							? BigInt(message.id) <= BigInt(maxId)
							: BigInt(message.id) < BigInt(maxId))) &&
					(minId === null || BigInt(message.id) > BigInt(minId)),
			);
			const offset = Number(url.searchParams.get("offset"));
			return ok({
				total_results: all.length,
				messages: all.slice(offset, offset + 25).map((message) => [message]),
			});
		}
		return { status: 404, body: { message: "404: Not Found", code: 0 } };
	};
}

interface ApiCall {
	credentials: string;
	headers: Record<string, string>;
	method: string;
	path: string;
	version: string;
}

interface FakeOptions {
	/** The API version in the client's own request path. */
	apiVersion?: string;
	/** When the stand-in client sends its own authorized request. */
	clientRequestAt?: "nudge" | "watch";
	respond?: Responder;
	signedIn?: () => boolean;
	startUrl?: string;
	/** How the stand-in client sends its own request, or "none": it stays idle. */
	transport?: "fetch" | "none" | "xhr";
}

/**
 * A stand-in discord.com page. The page expressions run unchanged in a
 * separate JavaScript realm that has its own XMLHttpRequest and fetch, and a
 * client that sends an authorized request only when the owner moves around
 * the app. `returned` holds every value an evaluation handed back.
 */
function fakeDiscord(options: FakeOptions = {}) {
	const signedIn = options.signedIn ?? (() => true);
	const respond = options.respond ?? discordApi({});
	const version = options.apiVersion ?? "v9";
	const calls: ApiCall[] = [];
	const visits: string[] = [];
	const returned: string[] = [];
	let clientRequests = 0;
	let watchClientRequestSent = false;
	let context: vm.Context;

	const hostFetch = async (
		input: unknown,
		init?: { credentials?: string; headers?: unknown; method?: string },
	): Promise<Response> => {
		const url = new URL(String(input), ORIGIN);
		// The stand-in client's own requests.
		if (/\/(collectibles-categories|experiments)$/.test(url.pathname)) {
			clientRequests += 1;
			return new Response("[]");
		}
		const match = /^\/api\/(v\d+)(\/.*)$/.exec(url.pathname);
		assert.ok(match, `not an API path: ${url.pathname}`);
		const headers: Record<string, string> = {};
		for (const [name, value] of (init?.headers ?? []) as [string, string][]) {
			headers[name] = value;
		}
		calls.push({
			path: `${match[2]}${url.search}`,
			version: String(match[1]),
			headers,
			method: init?.method ?? "GET",
			credentials: init?.credentials ?? "",
		});
		const answer = respond(`${match[2]}${url.search}`, calls.length);
		return new Response(
			typeof answer.body === "string"
				? answer.body
				: JSON.stringify(answer.body),
			{ status: answer.status },
		);
	};

	const load = (target: string): void => {
		const url = new URL(target);
		// Signed out, the app sends every page to the sign-in form.
		if (url.origin === ORIGIN && !signedIn()) url.pathname = "/login";
		const location = {
			origin: url.origin,
			pathname: url.pathname,
			get href() {
				return `${this.origin}${this.pathname}`;
			},
		};
		const onApp = () => location.origin === ORIGIN && signedIn();
		const link = (path: string) => ({
			click: () => {
				location.pathname = path;
				vm.runInContext("__clientRequest()", context);
			},
		});
		const document = {
			querySelector: (selector: string) => {
				if (!onApp()) return null;
				if (selector.includes('aria-label="User area"')) return {};
				if (selector === 'a[href="/shop"]') return link("/shop");
				if (selector === 'a[href="/channels/@me"]') {
					return link("/channels/@me");
				}
				return null;
			},
		};
		context = vm.createContext({
			AbortController,
			clearTimeout,
			dispatchEvent: () => true,
			document,
			fetch: hostFetch,
			Headers,
			history: {
				pushState: (_state: unknown, _title: string, path: string) => {
					location.pathname = path;
				},
			},
			location,
			Request,
			setTimeout,
			URL,
		});
		const headers = JSON.stringify({
			Authorization: TOKEN,
			"X-Super-Properties": SUPER_PROPERTIES,
			"X-Installation-ID": "synthetic-installation-id",
			"X-Discord-Locale": "en-US",
			"Content-Type": "application/json",
		});
		const own = `/api/${version}/collectibles-categories`;
		vm.runInContext(
			`
			globalThis.XMLHttpRequest = class { open() {} setRequestHeader() {} send() {} };
			globalThis.PopStateEvent = class {};
			globalThis.__nativeOpen = XMLHttpRequest.prototype.open;
			globalThis.__nativeFetch = fetch;
			globalThis.__clientRequest = () => {
				const transport = ${JSON.stringify(options.transport ?? "xhr")};
				if (transport === "none") return;
				if (transport === "fetch") {
					fetch("https://discord.com/api/${version}/experiments");
					fetch(${JSON.stringify(ORIGIN + own)}, { headers: ${headers} });
					return;
				}
				// A request with no Authorization comes first and must be ignored.
				const anonymous = new XMLHttpRequest();
				anonymous.open("GET", "/api/${version}/experiments");
				anonymous.setRequestHeader("X-Super-Properties", "anonymous");
				anonymous.send();
				const request = new XMLHttpRequest();
				request.open("GET", ${JSON.stringify(own)});
				for (const [name, value] of Object.entries(${headers}))
					request.setRequestHeader(name, value);
				request.send();
			};`,
			context,
		);
	};

	const page = {
		goto: async (url: string) => {
			visits.push(url);
			load(url);
			return null;
		},
		evaluate: async (
			expression: unknown,
			_arg: unknown,
			_options: unknown,
			isolatedContext: unknown,
		) => {
			assert.equal(typeof expression, "string");
			assert.equal(isolatedContext, false, "evaluate in the page's own world");
			const value = await vm.runInContext(String(expression), context);
			// The client can send its own request as soon as the watch installed
			// its hooks, with no navigation from the connector.
			if (
				options.clientRequestAt === "watch" &&
				!watchClientRequestSent &&
				String(expression) === WATCH_EXPRESSION
			) {
				watchClientRequestSent = true;
				vm.runInContext("__clientRequest()", context);
			}
			// A result crosses to the host as JSON, as on PageShim.
			const text = JSON.stringify(value) ?? "null";
			returned.push(text);
			return JSON.parse(text);
		},
	} as unknown as DiscordCollectContext["page"];

	load(options.startUrl ?? "about:blank");
	return {
		page,
		calls,
		visits,
		returned,
		clientRequests: () => clientRequests,
		/** A navigation the owner or the site makes, not the connector. */
		ownerOpens: load,
		inPage: (expression: string): unknown =>
			vm.runInContext(expression, context),
	};
}

function harness(
	fake: ReturnType<typeof fakeDiscord>,
	names: string[] = ALL,
	state: Record<string, unknown> = {},
	extra: {
		collectionMode?: "full_refresh" | "incremental";
		timeRange?: { since?: string; until?: string };
	} = {},
) {
	const messages: EmittedMessage[] = [];
	const observe = watchConnectorRun();
	const records: Array<{ stream: string; data: RecordData }> = [];
	const ctx: DiscordCollectContext = {
		collectionMode: extra.collectionMode,
		page: fake.page,
		state,
		requested: new Map(
			names.map((name) => [
				name,
				{
					name,
					...(extra.timeRange && name === "messages"
						? { time_range: extra.timeRange }
						: {}),
				} as StreamScope,
			]),
		),
		emit: async (message: EmittedMessage) => {
			observe(message);
			messages.push(message);
		},
		emitRecord: async (stream: string, data: RecordData) => {
			const parsed = validateRecord(stream, data);
			assert.equal(parsed.ok, true, JSON.stringify(parsed));
			records.push({ stream, data });
		},
	};
	const of = (stream: string) =>
		records.filter((r) => r.stream === stream).map((r) => r.data);
	const cursor = (stream: string) =>
		(
			messages.find((m) => m.type === "STATE" && m.stream === stream) as
				| { cursor: unknown }
				| undefined
		)?.cursor;
	const skips = () =>
		messages.filter((m) => m.type === "SKIP_RESULT") as Array<{
			message: string;
			reason: string;
			recovery_hint?: unknown;
			stream: string;
		}>;
	return { ctx, messages, records, of, cursor, skips };
}

/**
 * Collection with no real waiting, as the phone host runs it; `pauses`
 * receives every delay asked for.
 */
function fast(
	pauses: number[] = [],
	extra: DiscordCollectOptions = {},
): DiscordCollectOptions {
	return {
		delay: async (ms) => {
			pauses.push(ms);
		},
		now: () => NOW,
		random: () => 0.5,
		...extra,
	};
}

/** What DataConnect saves: any skip of a stream drops that stream's new STATE. */
const savedByDataConnect = (
	h: ReturnType<typeof harness>,
	before: Record<string, unknown>,
): Record<string, unknown> =>
	h.skips().some((skip) => skip.stream === "messages")
		? before
		: { messages: h.cursor("messages") };

/** The pauses between API requests, apart from the half-second page polls. */
const requestPauses = (pauses: number[]) =>
	pauses.filter((ms) => ms >= REQUEST_PAUSE_MIN_MS);

async function captureDiagnostics(fn: () => Promise<void>): Promise<string[]> {
	const lines: string[] = [];
	setConnectorDiagnosticSink((line) => lines.push(line));
	try {
		await fn();
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	return lines;
}

/** The records an earlier run had not stored yet. */
const unseen = (h: ReturnType<typeof harness>, known: RawMessage[]) => {
	const ids = new Set(known.map((message) => message.id));
	return h.of("messages").filter((record) => !ids.has(String(record.id)));
};

const searches = (fake: ReturnType<typeof fakeDiscord>) =>
	fake.calls.filter((call) => call.path.includes("/messages/search"));

test("the probe reads the page and nothing else", async () => {
	const signedIn = fakeDiscord({ startUrl: APP_URL });
	assert.equal(await probeDiscordBrowserSession(signedIn.page), true);
	assert.deepEqual(signedIn.visits, []);
	assert.deepEqual(signedIn.calls, []);
	// It leaves the page's own request functions alone.
	assert.equal(
		signedIn.inPage("XMLHttpRequest.prototype.open === __nativeOpen"),
		true,
	);
	assert.equal(signedIn.inPage("fetch === __nativeFetch"), true);

	const signedOut = fakeDiscord({ startUrl: APP_URL, signedIn: () => false });
	assert.equal(await probeDiscordBrowserSession(signedOut.page), false);
	const elsewhere = fakeDiscord({ startUrl: "https://example.com/" });
	assert.equal(await probeDiscordBrowserSession(elsewhere.page), false);
	assert.equal(await probeDiscordBrowserSession(fakeDiscord().page), false);
});

test("a live session needs no sign-in", async () => {
	const fake = fakeDiscord({ startUrl: APP_URL });
	await ensureDiscordSession(
		Object.assign(Object.create(null) as EnsureSessionArgs, {
			page: fake.page,
			assist: async () => {
				throw new Error("unexpected assistance");
			},
		}),
	);
	assert.deepEqual(fake.visits, []);
});

test("without a session, the owner signs in on the login page", async () => {
	let signedIn = false;
	const fake = fakeDiscord({ signedIn: () => signedIn });
	const statuses: string[] = [];
	await ensureDiscordSession(
		Object.assign(Object.create(null) as EnsureSessionArgs, {
			page: fake.page,
			assist: async () => {
				// The owner signs in, and Discord moves them into the app.
				signedIn = true;
				fake.ownerOpens(APP_URL);
				return "assist-1";
			},
			completeAssistance: async (_id: string, status: string) => {
				statuses.push(status);
			},
		}),
	);
	// The check opens the app and the handoff opens the sign-in page. After
	// that the connector only watches: it never navigates or fills a form.
	assert.deepEqual(fake.visits, [APP_URL, LOGIN_URL]);
	assert.deepEqual(statuses, ["resolved"]);
	assert.deepEqual(fake.calls, []);
});

test("a run reads the four streams with the client's own headers", async () => {
	const fake = fakeDiscord({
		apiVersion: "v10",
		respond: discordApi({
			[SERVER_A]: [
				...messagesBy(OWNER, 2),
				...messagesBy(OTHER, 1, NOW - 2 * DAY_MS),
			],
			[SERVER_B]: [],
		}),
	});
	const h = harness(fake);
	const pauses: number[] = [];
	await collectDiscordBrowser(h.ctx, fast(pauses));

	assert.deepEqual(fake.visits, [APP_URL]);
	assert.deepEqual(
		fake.calls.map((call) => call.path),
		[
			"/users/@me",
			"/users/@me/guilds",
			"/users/@me/connections",
			`/guilds/${SERVER_A}/messages/search?author_id=${OWNER}&sort_by=timestamp&sort_order=desc&include_nsfw=true&offset=0`,
			`/guilds/${SERVER_B}/messages/search?author_id=${OWNER}&sort_by=timestamp&sort_order=desc&include_nsfw=true&offset=0`,
		],
	);
	for (const call of fake.calls) {
		// The version comes from the client's own request path.
		assert.equal(call.version, "v10");
		assert.equal(call.method, "GET");
		assert.equal(call.credentials, "include");
		assert.deepEqual(call.headers, {
			authorization: TOKEN,
			"x-super-properties": SUPER_PROPERTIES,
			"x-installation-id": "synthetic-installation-id",
			"x-discord-locale": "en-US",
		});
	}
	// One request at a time, each after a 3-5 s pause.
	assert.equal(requestPauses(pauses).length, fake.calls.length - 1);
	for (const pause of requestPauses(pauses)) {
		assert.ok(pause >= REQUEST_PAUSE_MIN_MS && pause <= REQUEST_PAUSE_MAX_MS);
	}

	assert.equal(h.of("profile").length, 1);
	assert.equal(h.of("profile")[0]?.id, OWNER);
	assert.deepEqual(
		h.of("servers").map((record) => record.id),
		[SERVER_A, SERVER_B],
	);
	assert.equal(h.of("connections").length, 2);
	// The other author's hit is not kept.
	assert.equal(h.of("messages").length, 2);
	assert.ok(h.of("messages").every((record) => record.server_id === SERVER_A));
	// The search answer does not name the server; the record does.
	assert.equal(h.of("messages")[0]?.server_name, `Synthetic ${SERVER_A}`);
	assert.deepEqual(h.skips(), []);
	assert.deepEqual(h.cursor("messages"), {
		owner_id: OWNER,
		queue: [SERVER_A, SERVER_B],
		servers: {
			[SERVER_A]: {
				newest_id: h.of("messages")[0]?.id,
				age_restricted: true,
				floor_ms: 0,
				until_ms: null,
			},
			[SERVER_B]: {
				newest_id: null,
				age_restricted: true,
				floor_ms: 0,
				until_ms: null,
			},
		},
		place: { limits: { items: null, since: null, until: null } },
	});
	assertUserFacingProgress(h.messages);
});

test("the version before this one goes on from the new place", async () => {
	const listing = messagesBy(OWNER, 70);
	const servers = { [SERVER_A]: listing, [SERVER_B]: [] };
	const h = harness(fakeDiscord({ respond: discordApi(servers) }), ["messages"]);
	await collectDiscordBrowser(h.ctx, fast([], { maxMessages: 40 }));
	// It reads these three fields and no other; their form did not change.
	const { place, round, ...older } = h.cursor("messages") as Record<
		string,
		unknown
	>;
	assert.ok(place && round);
	assert.deepEqual(Object.keys(older).sort(), ["owner_id", "queue", "servers"]);
	const next = harness(
		fakeDiscord({ respond: discordApi(servers) }),
		["messages"],
		{ messages: older },
	);
	await collectDiscordBrowser(next.ctx, fast());
	assert.deepEqual(
		[...h.of("messages"), ...next.of("messages")].map((row) => row.id).sort(),
		listing.map((message) => message.id).sort(),
	);
});

test("the client's headers never leave the page", async () => {
	const echo = `{"id":"${OWNER}","username":"sample.user","bio":"${TOKEN}","token":"${TOKEN}"}`;
	const fake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: messagesBy(OWNER, 3) }, (path) =>
			path === "/users/@me" ? { status: 200, body: echo } : undefined,
		),
	});
	const h = harness(fake);
	const lines = await captureDiagnostics(() =>
		collectDiscordBrowser(h.ctx, fast()),
	);
	assert.equal(h.of("messages").length, 3);
	const outside = JSON.stringify([
		fake.returned,
		h.messages,
		h.records,
		lines,
		h.ctx.state,
	]);
	for (const secret of [TOKEN, SUPER_PROPERTIES]) {
		assert.equal(outside.includes(secret), false);
	}
	// A response that repeats the token is redacted before it is returned.
	assert.equal(h.of("profile")[0]?.bio, "[redacted]");
	// A linked account's access token is dropped in the page.
	assert.equal(outside.includes("synthetic-third-party-token"), false);
	assert.equal(outside.includes("access_token"), false);
	// Once a request was seen, the page has its own functions back.
	assert.equal(
		fake.inPage("XMLHttpRequest.prototype.open === __nativeOpen"),
		true,
	);
	assert.equal(fake.inPage("fetch === __nativeFetch"), true);
});

test("an escaped token is redacted once the JSON is decoded", async () => {
	const escaped = TOKEN.replaceAll(".", "\\u002e");
	// The credential is JSON-escaped in the raw body, so it only appears
	// after decoding; a check on the undecoded text would let it cross.
	const echo = `{"id":"${OWNER}","username":"sample.user","bio":"${escaped}","${escaped}":"x"}`;
	const fake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: messagesBy(OWNER, 1) }, (path) =>
			path === "/users/@me" ? { status: 200, body: echo } : undefined,
		),
	});
	const h = harness(fake);
	const lines = await captureDiagnostics(() =>
		collectDiscordBrowser(h.ctx, fast()),
	);
	const outside = JSON.stringify([
		fake.returned,
		h.messages,
		h.records,
		lines,
		h.ctx.state,
	]);
	assert.equal(outside.includes(TOKEN), false);
	assert.equal(h.of("profile")[0]?.bio, "[redacted]");
});

test("a client that uses fetch is read the same way", async () => {
	const fake = fakeDiscord({
		transport: "fetch",
		respond: discordApi({ [SERVER_A]: messagesBy(OWNER, 1) }),
	});
	const h = harness(fake);
	const lines = await captureDiagnostics(() =>
		collectDiscordBrowser(h.ctx, fast()),
	);
	assert.equal(h.of("messages").length, 1);
	assert.equal(fake.calls[0]?.headers.authorization, TOKEN);
	// Two client requests on the way to Shop, two on the way back to Friends.
	assert.equal(fake.clientRequests(), 4);
	assert.equal(fake.inPage("location.pathname"), "/channels/@me");
	assert.ok(lines.some((line) => line.includes('"ct":"fetch"')));
	// The one coverage line fits the phone host's budget with every field.
	const coverage = lines.find((line) =>
		line.startsWith("[discord_browser-diagnostic] coverage "),
	);
	assert.ok(coverage);
	assert.ok(
		coverage.length <= DIAGNOSTIC_LINE_MAX_CHARS,
		`${coverage.length} chars: ${coverage}`,
	);
});

test("an idle client is captured after the nudge, and reported", async () => {
	const fake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: messagesBy(OWNER, 1) }),
	});
	const h = harness(fake, ["messages"]);
	const lines = await captureDiagnostics(() =>
		collectDiscordBrowser(h.ctx, fast()),
	);
	const line = lines.find((entry) => entry.includes("header_capture"));
	assert.ok(line);
	// Six polls before the nudge, then one more for the captured headers.
	assert.ok(line.includes('"n":"nudged"'), line);
	assert.ok(line.includes('"v":9'), line);
	assert.ok(line.includes('"ct":"xhr"'), line);
	assert.ok(line.includes('"ms":3500'), line);
	assert.ok(line.length <= DIAGNOSTIC_LINE_MAX_CHARS, String(line.length));
	// The line names no header or value.
	for (const secret of [TOKEN, SUPER_PROPERTIES, "authorization"])
		assert.equal(line.includes(secret), false);
});

test("a client request sent while watching is captured passively, and reported", async () => {
	const fake = fakeDiscord({
		clientRequestAt: "watch",
		respond: discordApi({ [SERVER_A]: messagesBy(OWNER, 1) }),
	});
	const h = harness(fake, ["messages"]);
	const lines = await captureDiagnostics(() =>
		collectDiscordBrowser(h.ctx, fast()),
	);
	const line = lines.find((entry) => entry.includes("header_capture"));
	assert.ok(line);
	assert.ok(line.includes('"n":"passive"'), line);
	assert.ok(line.includes('"ms":500'), line);
	assert.equal(fake.inPage("location.pathname"), "/channels/@me");
});

test("an idle client ends the run with nothing read", async () => {
	const fake = fakeDiscord({ transport: "none" });
	const h = harness(fake);
	const pauses: number[] = [];
	await collectDiscordBrowser(h.ctx, fast(pauses));
	assert.deepEqual(fake.calls, []);
	assert.deepEqual(h.records, []);
	assert.deepEqual(
		h.skips().map((skip) => [skip.stream, skip.reason]),
		ALL.map((stream) => [stream, "discord_client_request_not_seen"]),
	);
	assert.equal(
		h.messages.some((m) => m.type === "STATE"),
		false,
	);
	// It waited its 30 s, in half-second steps, and no longer.
	assert.equal(
		pauses.filter((ms) => ms === 500).length <= 30 + 60,
		true,
		String(pauses.length),
	);
	assert.equal(requestPauses(pauses).length, 0);
});

test("the page reader refuses every other path", async () => {
	const fake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: [] }),
	});
	await collectDiscordBrowser(harness(fake).ctx, fast());
	const before = fake.calls.length;
	for (const path of [
		"/users/@me/channels",
		"/users/@me/relationships",
		"/users/@me/settings",
		`/channels/${SERVER_A}/messages`,
		`/guilds/${SERVER_A}/messages/search?author_id=${OTHER}&content=x`,
		`/guilds/${SERVER_A}/members`,
		"/users/@me?x=1",
	]) {
		assert.deepEqual(
			await (fake.page.evaluate as never as (...a: unknown[]) => unknown)(
				apiGetExpression(path, 1000),
				undefined,
				undefined,
				false,
			),
			{ kind: "refused" },
			path,
		);
	}
	assert.equal(fake.calls.length, before);
});

test("a signed-out app ends the run before any request", async () => {
	const fake = fakeDiscord({ signedIn: () => false });
	const h = harness(fake);
	await collectDiscordBrowser(h.ctx, fast());
	assert.deepEqual(fake.calls, []);
	assert.deepEqual(
		h.skips().map((skip) => skip.reason),
		ALL.map(() => "discord_sign_in_required"),
	);
});

test("a 401 part way ends the run at once and keeps what was read", async () => {
	const fake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: messagesBy(OWNER, 3) }, (path) =>
			path === "/users/@me/guilds"
				? { status: 401, body: fixture("unauthorized.json") }
				: undefined,
		),
	});
	const h = harness(fake);
	await collectDiscordBrowser(h.ctx, fast());
	assert.deepEqual(
		fake.calls.map((call) => call.path),
		["/users/@me", "/users/@me/guilds"],
	);
	assert.equal(h.of("profile").length, 1);
	assert.deepEqual(
		h.skips().map((skip) => [skip.stream, skip.reason]),
		["servers", "connections", "messages"].map((stream) => [
			stream,
			"discord_sign_in_required",
		]),
	);
	assert.ok(h.skips().every((skip) => skip.recovery_hint !== undefined));
});

test("a captcha or account check ends the run without a retry", async () => {
	for (const answer of [
		{ status: 400, body: fixture("captcha-required.json") },
		{ status: 403, body: { message: "Verify your account", code: 40_002 } },
		{ status: 403, body: fixture("missing-access.json") },
	]) {
		const fake = fakeDiscord({
			respond: discordApi({ [SERVER_A]: messagesBy(OWNER, 3) }, (path) =>
				path === "/users/@me/connections" ? answer : undefined,
			),
		});
		const h = harness(fake);
		await collectDiscordBrowser(h.ctx, fast());
		assert.equal(fake.calls.at(-1)?.path, "/users/@me/connections");
		assert.equal(fake.calls.length, 3);
		assert.deepEqual(
			h.skips().map((skip) => [skip.stream, skip.reason]),
			[
				["connections", "discord_verification_required"],
				["messages", "discord_verification_required"],
			],
		);
	}
});

test("a captcha on a server search ends the run too", async () => {
	const fake = fakeDiscord({
		respond: discordApi(
			{ [SERVER_A]: messagesBy(OWNER, 3), [SERVER_B]: [] },
			(path) =>
				path.startsWith(`/guilds/${SERVER_A}/`)
					? { status: 403, body: fixture("captcha-required.json") }
					: undefined,
		),
	});
	const h = harness(fake);
	await collectDiscordBrowser(h.ctx, fast());
	assert.equal(searches(fake).length, 1);
	// The place is kept, so that server B comes first next time. The phone keeps
	// it only beside such a reason; the message still says what to do.
	assert.deepEqual(
		h.skips().map((skip) => skip.reason),
		["discord_run_limit_deferred"],
	);
	assert.match(h.skips()[0]?.message ?? "", /captcha.*Open Discord/);
	assert.deepEqual((h.cursor("messages") as { queue: string[] }).queue, [
		SERVER_B,
		SERVER_A,
	]);
});

test("one short 429 is waited out once; a second ends the run", async () => {
	let limited = 0;
	const fake = fakeDiscord({
		respond: discordApi(
			{ [SERVER_A]: messagesBy(OWNER, 30), [SERVER_B]: messagesBy(OWNER, 2) },
			(path, call) => {
				// The connections request, then the second page of server A.
				if (
					(path === "/users/@me/connections" && call === 3) ||
					path.endsWith("offset=25")
				) {
					limited += 1;
					return { status: 429, body: fixture("rate-limited.json") };
				}
				return undefined;
			},
		),
	});
	const h = harness(fake);
	const pauses: number[] = [];
	await collectDiscordBrowser(h.ctx, fast(pauses));
	assert.equal(limited, 2);
	// The first 429 was retried after its 1.5 s on top of the usual pause.
	assert.equal(
		fake.calls.filter((call) => call.path === "/users/@me/connections").length,
		2,
	);
	assert.equal(pauses.filter((ms) => ms === 4000 + 1500).length, 1);
	assert.equal(h.of("connections").length, 2);
	// The second 429 ended the run: server B was never searched.
	assert.equal(fake.calls.at(-1)?.path.endsWith("offset=25"), true);
	assert.deepEqual(
		h.skips().map((skip) => [skip.stream, skip.reason]),
		[["messages", "discord_run_limit_deferred"]],
	);
	// The next run goes on below the first page. The server that stopped part
	// way moves behind the one that never ran.
	assert.equal(h.of("messages").length, 25);
	const state = h.cursor("messages") as {
		queue: string[];
		servers: Record<string, unknown>;
	};
	assert.deepEqual(state.queue, [SERVER_B, SERVER_A]);
	assert.ok(state.servers[SERVER_A]);
	assert.equal(state.servers[SERVER_B], undefined);
});

/** Syncs in a row on DataConnect, where Discord ends each one in the same way. */
async function endedEarly(
	servers: Record<string, RawMessage[]>,
	cut: (path: string, call: number) => Answer | undefined,
	syncs: number,
) {
	const options = fast();
	let state: Record<string, unknown> = {};
	const stored = new Set<string>();
	let sent = 0;
	for (let sync = 0; sync < syncs; sync += 1) {
		const fake = fakeDiscord({ respond: discordApi(servers, cut) });
		const h = harness(fake, ["messages"], state, {
			collectionMode: "incremental",
		});
		await collectDiscordBrowser(h.ctx, options);
		for (const { id } of h.of("messages")) stored.add(String(id));
		sent += h.of("messages").length;
		state = savedByDataConnect(h, state);
		// Nothing here may start the next sync at once.
		assert.ok(!h.messages.some((message) => "continuation" in message));
	}
	return { sent, stored, state };
}

for (const [name, cut] of Object.entries({
	"slowed down": { status: 429, body: fixture("rate-limited.json") },
	"cut off by a server error": { status: 503, body: {} },
}))
	test(`when every sync is ${name} at the same request, all servers are read in the end`, async () => {
		const servers = {
			[SERVER_A]: messagesBy(OWNER, 200),
			[SERVER_B]: messagesBy(OWNER, 3, NOW - 300 * DAY_MS),
			[SERVER_C]: messagesBy(OWNER, 3, NOW - 600 * DAY_MS),
		};
		const { sent, stored } = await endedEarly(
			servers,
			(_path, call) => (call >= 6 ? cut : undefined),
			12,
		);
		assert.equal(stored.size, 206);
		assert.ok(sent <= stored.size + 12 * 25, "no sync starts from the top");
	});

test("a server that always fails does not hide the servers behind it", async () => {
	const { stored } = await endedEarly(
		{
			[SERVER_A]: messagesBy(OWNER, 30),
			[SERVER_B]: messagesBy(OWNER, 3, NOW - 300 * DAY_MS),
			[SERVER_C]: messagesBy(OWNER, 3, NOW - 600 * DAY_MS),
		},
		(path) =>
			path.startsWith(`/guilds/${SERVER_A}/`)
				? { status: 503, body: {} }
				: undefined,
		3,
	);
	assert.equal(stored.size, 6);
});

test("a long or account-wide 429 ends the run without a retry", async () => {
	for (const body of [
		{ message: "You are being rate limited.", retry_after: 60, global: false },
		{ message: "You are being rate limited.", retry_after: 1, global: true },
		"<html>rate limited</html>",
	]) {
		const fake = fakeDiscord({
			respond: discordApi({ [SERVER_A]: [] }, (path) =>
				path === "/users/@me" ? { status: 429, body } : undefined,
			),
		});
		const h = harness(fake);
		await collectDiscordBrowser(h.ctx, fast());
		assert.equal(fake.calls.length, 1);
		assert.deepEqual(
			h.skips().map((skip) => skip.reason),
			ALL.map(() => "discord_rate_limited"),
		);
	}
});

test("a search index that is not ready is waited for once, then skipped", async () => {
	const fake = fakeDiscord({
		respond: discordApi(
			{ [SERVER_A]: messagesBy(OWNER, 2), [SERVER_B]: messagesBy(OWNER, 2) },
			(path) =>
				path.startsWith(`/guilds/${SERVER_A}/`)
					? { status: 202, body: fixture("search-index-not-ready.json") }
					: undefined,
		),
	});
	const h = harness(fake);
	const pauses: number[] = [];
	await collectDiscordBrowser(h.ctx, fast(pauses));
	assert.deepEqual(
		searches(fake).map((call) => call.path.split("/")[2]),
		[SERVER_A, SERVER_A, SERVER_B],
	);
	assert.equal(pauses.filter((ms) => ms === 4000 + 2000).length, 1);
	assert.equal(h.of("messages").length, 2);
	assert.deepEqual(
		h.skips().map((skip) => [skip.stream, skip.reason]),
		[["messages", "discord_run_limit_deferred"]],
	);
	// The skipped server has no coverage, so it still counts as waiting.
	assert.equal(
		(h.cursor("messages") as { servers: Record<string, unknown> }).servers[
			SERVER_A
		],
		undefined,
	);
	// The skipped server goes to the back of the queue with the others.
	assert.deepEqual((h.cursor("messages") as { queue: string[] }).queue, [
		SERVER_A,
		SERVER_B,
	]);
});

test("a server that refuses the search is skipped; three in a row end the run", async () => {
	const refuse = (ids: string[]) => (path: string) =>
		ids.some((id) => path.startsWith(`/guilds/${id}/`))
			? { status: 403, body: fixture("missing-access.json") }
			: undefined;
	const one = fakeDiscord({
		respond: discordApi(
			{ [SERVER_A]: messagesBy(OWNER, 1), [SERVER_B]: messagesBy(OWNER, 2) },
			refuse([SERVER_A]),
		),
	});
	const first = harness(one);
	await collectDiscordBrowser(first.ctx, fast());
	assert.equal(first.of("messages").length, 2);
	assert.deepEqual(
		first.skips().map((skip) => skip.reason),
		["discord_run_limit_deferred"],
	);

	const ids = [SERVER_A, SERVER_B, SERVER_C, "1300000000000000006"];
	const all = fakeDiscord({
		respond: discordApi(
			Object.fromEntries(ids.map((id) => [id, messagesBy(OWNER, 1)])),
			refuse(ids),
		),
	});
	const second = harness(all);
	await collectDiscordBrowser(second.ctx, fast());
	assert.equal(searches(all).length, 3);
	assert.deepEqual(
		second.skips().map((skip) => skip.reason),
		["discord_run_limit_deferred"],
	);
	assert.match(second.skips()[0]?.message ?? "", /captcha.*Open Discord/);
	assert.equal(
		(second.cursor("messages") as { queue: string[] }).queue[0],
		ids[3],
		"the server that was not reached comes first",
	);
});

for (const [label, answer, reason] of [
	[
		"HTTP failure",
		{ status: 503, body: "upstream" },
		"discord_collection_interrupted",
	],
	["unreadable payload", ok({ unexpected: [] }), "discord_source_unreadable"],
] as const) {
	test(`guild inventory ${label} does not stop linked accounts`, async () => {
		const fake = fakeDiscord({
			respond: discordApi({ [SERVER_A]: [] }, (path) =>
				path === "/users/@me/guilds" ? answer : undefined,
			),
		});
		const h = harness(fake);
		await collectDiscordBrowser(h.ctx, fast());
		assert.equal(h.of("connections").length, 2);
		assert.ok(h.cursor("connections"));
		assert.equal(searches(fake).length, 0);
		assert.deepEqual(
			h.skips().map((skip) => [skip.stream, skip.reason]),
			[
				["servers", reason],
				["messages", reason],
			],
		);
		for (const stream of ["servers", "messages"])
			assert.equal(h.cursor(stream), undefined);
		assert.ok(
			h
				.skips()
				.every(
					(skip) => (skip.recovery_hint as { retryable?: boolean })?.retryable,
				),
		);
	});

	test(`linked accounts ${label} does not stop messages`, async () => {
		const fake = fakeDiscord({
			respond: discordApi({ [SERVER_A]: messagesBy(OWNER, 1) }, (path) =>
				path === "/users/@me/connections" ? answer : undefined,
			),
		});
		const h = harness(fake);
		await collectDiscordBrowser(h.ctx, fast());
		assert.equal(h.of("messages").length, 1);
		assert.ok(h.cursor("messages"));
		assert.ok(h.cursor("profile"));
		assert.ok(h.cursor("servers"));
		assert.equal(h.cursor("connections"), undefined);
		assert.deepEqual(
			h.skips().map((skip) => [skip.stream, skip.reason]),
			[["connections", reason]],
		);
		assert.ok(
			(h.skips()[0]?.recovery_hint as { retryable?: boolean })?.retryable,
		);
	});
}

test("messages older than 90 days are read on a first run", async () => {
	const edge = NOW - 90 * DAY_MS;
	const fake = fakeDiscord({
		respond: discordApi({
			[SERVER_A]: [
				...messagesBy(OWNER, 30, edge + 30 * 60_000),
				...messagesBy(OWNER, 60, edge - 60_000),
			],
		}),
	});
	const h = harness(fake, ["messages"]);
	await collectDiscordBrowser(h.ctx, fast());
	// Full history: the 60 messages below the old 90-day edge are read too.
	assert.equal(h.of("messages").length, 90);
	assert.deepEqual(h.skips(), []);
});

test("a requested since earlier than 90 days is honoured", async () => {
	const listing = messagesBy(OWNER, 150, NOW - DAY_MS, DAY_MS);
	const since = new Date(NOW - 120 * DAY_MS).toISOString();
	const fake = fakeDiscord({ respond: discordApi({ [SERVER_A]: listing }) });
	const h = harness(fake, ["messages"], {}, { timeRange: { since } });
	await collectDiscordBrowser(h.ctx, fast());
	// Days 1..120 are inside the requested bound; the old 90-day floor must
	// not override the earlier since date.
	assert.equal(h.of("messages").length, 120);
	assert.deepEqual(h.skips(), []);
	const state = h.cursor("messages") as {
		servers: Record<string, { floor_ms: number }>;
	};
	assert.equal(state.servers[SERVER_A]?.floor_ms, NOW - 120 * DAY_MS);
});

test("a malformed hit does not stop pagination", async () => {
	const all = messagesBy(OWNER, 50);
	const groupsAt = (offset: number) =>
		all
			.slice(offset, offset + SEARCH_PAGE)
			.map((message, index) =>
				offset + index === 3
					? [{ author: { id: OWNER }, hit: true }]
					: [message],
			);
	const fake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: all }, (path) => {
			const url = new URL(path, ORIGIN);
			if (!url.pathname.endsWith("/messages/search")) return undefined;
			const offset = Number(url.searchParams.get("offset"));
			return {
				status: 200,
				body: { total_results: all.length, messages: groupsAt(offset) },
			};
		}),
	});
	const h = harness(fake, ["messages"]);
	const lines = await captureDiagnostics(() =>
		collectDiscordBrowser(h.ctx, fast()),
	);
	// The unreadable group is not counted, but the raw position still advances
	// the listing, so the second page is read.
	assert.equal(h.of("messages").length, 49);
	assert.deepEqual(
		searches(fake).map((call) => call.path.split("offset=")[1]),
		["0", "25"],
	);
	const unreadable = lines.find((line) =>
		line.includes("search_hits_unreadable"),
	);
	assert.ok(unreadable);
	assert.ok(unreadable.includes('"positions":"3"'), unreadable);
});

test("the unreadable-position report fits the line budget at a full page", async () => {
	const all = messagesBy(OWNER, 10_000);
	const lastOffset = 9_975;
	const fake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: all }, (path) => {
			const url = new URL(path, ORIGIN);
			if (!url.pathname.endsWith("/messages/search")) return undefined;
			const offset = Number(url.searchParams.get("offset"));
			if (offset !== lastOffset) return undefined;
			// A full page with every other group unreadable: 13 four-digit
			// positions that do not collapse into one range.
			return {
				status: 200,
				body: {
					total_results: all.length,
					messages: all
						.slice(offset, offset + SEARCH_PAGE)
						.map((message, index) =>
							index % 2 === 0
								? [{ author: { id: OWNER }, hit: true }]
								: [message],
						),
				},
			};
		}),
	});
	const h = harness(fake, ["messages"]);
	const lines = await captureDiagnostics(() =>
		collectDiscordBrowser(
			h.ctx,
			fast([], { maxMessages: 20_000, maxRequests: 500 }),
		),
	);
	const unreadable = lines.filter((line) =>
		line.includes("search_hits_unreadable"),
	);
	assert.ok(unreadable.length >= 2, String(unreadable.length));
	for (const line of unreadable) {
		assert.ok(
			line.length <= DIAGNOSTIC_LINE_MAX_CHARS,
			`${line.length}: ${line}`,
		);
	}
});

test("a requested time range narrows the window", async () => {
	const fake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: messagesBy(OWNER, 10, NOW, DAY_MS) }),
	});
	const h = harness(
		fake,
		["messages"],
		{},
		{
			timeRange: {
				since: new Date(NOW - 5 * DAY_MS).toISOString(),
				until: new Date(NOW - 2 * DAY_MS).toISOString(),
			},
		},
	);
	await collectDiscordBrowser(h.ctx, fast());
	assert.deepEqual(
		h.of("messages").map((record) => record.timestamp),
		[3, 4, 5].map((days) => new Date(NOW - days * DAY_MS).toISOString()),
	);
});

test("a wider later range reads below the stored floor", async () => {
	const listing = messagesBy(OWNER, 30, NOW - DAY_MS, DAY_MS);
	const servers = { [SERVER_A]: listing };
	const since = new Date(NOW - 7 * DAY_MS).toISOString();

	const one = fakeDiscord({ respond: discordApi(servers) });
	const first = harness(one, ["messages"], {}, { timeRange: { since } });
	await collectDiscordBrowser(first.ctx, fast());
	// Days 1..7 are inside the since bound; the walk stops at day 8.
	assert.equal(first.of("messages").length, 7);
	const afterFirst = first.cursor("messages") as {
		servers: Record<string, { floor_ms: number }>;
	};
	assert.equal(afterFirst.servers[SERVER_A]?.floor_ms, NOW - 7 * DAY_MS);

	// The next run asks for the full history (no since bound). It reads days 8..30 and
	// does not emit any of the seven already collected.
	const two = fakeDiscord({ respond: discordApi(servers) });
	const second = harness(two, ["messages"], { messages: afterFirst });
	await collectDiscordBrowser(second.ctx, fast());
	assert.deepEqual(
		second.of("messages").map((record) => record.id),
		listing.slice(7).map((message) => message.id),
	);
});

test("an interrupted expansion does not claim a floor it never reached", async () => {
	const listing = messagesBy(OWNER, 30, NOW - DAY_MS, DAY_MS);
	const servers = { [SERVER_A]: listing };
	const since = new Date(NOW - 7 * DAY_MS).toISOString();

	// The first run reads the newest seven days and records their floor.
	const one = fakeDiscord({ respond: discordApi(servers) });
	const first = harness(one, ["messages"], {}, { timeRange: { since } });
	await collectDiscordBrowser(first.ctx, fast());
	assert.equal(first.of("messages").length, 7);

	// The unrestricted run is refused before it reads below that floor.
	const two = fakeDiscord({
		respond: discordApi(servers, (path) =>
			path.includes("/messages/search")
				? { status: 403, body: fixture("missing-access.json") }
				: undefined,
		),
	});
	const second = harness(two, ["messages"], {
		messages: first.cursor("messages"),
	});
	await collectDiscordBrowser(second.ctx, fast());
	assert.equal(second.of("messages").length, 0);

	// The next healthy run must still read days 8..30, all 23 of them.
	const three = fakeDiscord({ respond: discordApi(servers) });
	const third = harness(three, ["messages"], {
		messages: second.cursor("messages"),
	});
	await collectDiscordBrowser(third.ctx, fast());
	const collected = new Set([
		...first.of("messages").map((record) => String(record.id)),
		...third.of("messages").map((record) => String(record.id)),
	]);
	assert.equal(collected.size, 30);
});

test("an expansion cut off in the new head still reaches the older floor", async () => {
	const listing = messagesBy(OWNER, 30, NOW - DAY_MS, DAY_MS);
	const since = new Date(NOW - 7 * DAY_MS).toISOString();

	const one = fakeDiscord({ respond: discordApi({ [SERVER_A]: listing }) });
	const first = harness(one, ["messages"], {}, { timeRange: { since } });
	await collectDiscordBrowser(first.ctx, fast());

	// A new message arrives, then the unrestricted run is cut to one message:
	// it ends while still collecting the new head, before the old floor.
	const withNew = {
		[SERVER_A]: [...messagesBy(OWNER, 1, NOW - 60_000), ...listing],
	};
	const two = fakeDiscord({ respond: discordApi(withNew) });
	const second = harness(two, ["messages"], {
		messages: first.cursor("messages"),
	});
	await collectDiscordBrowser(second.ctx, fast([], { maxMessages: 1 }));
	assert.equal(second.of("messages").length, 1);

	// The next run must read below the head, including days 8..30.
	const three = fakeDiscord({ respond: discordApi(withNew) });
	const third = harness(three, ["messages"], {
		messages: second.cursor("messages"),
	});
	await collectDiscordBrowser(third.ctx, fast());
	const collected = new Set([
		...first.of("messages").map((record) => String(record.id)),
		...second.of("messages").map((record) => String(record.id)),
		...third.of("messages").map((record) => String(record.id)),
	]);
	assert.equal(collected.size, 31);
});

test("disjoint ranges do not merge into one covered interval", async () => {
	const listing = messagesBy(OWNER, 90, NOW - DAY_MS, DAY_MS);
	const servers = { [SERVER_A]: listing };
	const until = new Date(NOW - 30 * DAY_MS).toISOString();
	const since = new Date(NOW - 7 * DAY_MS).toISOString();

	// Days 31..90 are collected with an until bound.
	const one = fakeDiscord({ respond: discordApi(servers) });
	const first = harness(one, ["messages"], {}, { timeRange: { until } });
	await collectDiscordBrowser(first.ctx, fast());
	const firstIds = first.of("messages").map((record) => String(record.id));
	assert.equal(firstIds.length, 60);

	// Days 1..7 are collected with a since bound. The two ranges are disjoint.
	const two = fakeDiscord({ respond: discordApi(servers) });
	const second = harness(
		two,
		["messages"],
		{ messages: first.cursor("messages") },
		{ timeRange: { since } },
	);
	await collectDiscordBrowser(second.ctx, fast());
	assert.equal(second.of("messages").length, 7);

	// The full-history run must read days 8..30 rather than treat them as covered.
	const three = fakeDiscord({ respond: discordApi(servers) });
	const third = harness(three, ["messages"], {
		messages: second.cursor("messages"),
	});
	await collectDiscordBrowser(third.ctx, fast());
	const collected = new Set([
		...firstIds,
		...second.of("messages").map((record) => String(record.id)),
		...third.of("messages").map((record) => String(record.id)),
	]);
	assert.equal(collected.size, 90);
});

test("an unreadable group keeps a repair range so the next run recovers it", async () => {
	const all = messagesBy(OWNER, 50);
	const groupsAt = (offset: number) =>
		all
			.slice(offset, offset + SEARCH_PAGE)
			.map((message, index) =>
				offset + index === 3
					? [{ author: { id: OWNER }, hit: true }]
					: [message],
			);
	const broken = fakeDiscord({
		respond: discordApi({ [SERVER_A]: all }, (path) => {
			const url = new URL(path, ORIGIN);
			if (!url.pathname.endsWith("/messages/search")) return undefined;
			const offset = Number(url.searchParams.get("offset"));
			return {
				status: 200,
				body: { total_results: all.length, messages: groupsAt(offset) },
			};
		}),
	});
	const first = harness(broken, ["messages"]);
	const lines = await captureDiagnostics(() =>
		collectDiscordBrowser(first.ctx, fast()),
	);
	// Pagination still advances, so the second page is read, but the 49 records
	// do not prove a complete walk.
	assert.equal(first.of("messages").length, 49);
	assert.deepEqual(
		searches(broken).map((call) => call.path.split("offset=")[1]),
		["0", "25"],
	);
	const unreadable = lines.find((line) =>
		line.includes("search_hits_unreadable"),
	);
	assert.ok(unreadable);
	// The bounded failed range is still owed, not full coverage.
	const afterFirst = first.cursor("messages") as {
		servers: Record<string, { repair?: unknown[] }>;
	};
	assert.equal(afterFirst.servers[SERVER_A]?.repair?.length, 1);

	// A healthy second run re-reads the range and recovers the missing message.
	const healthy = fakeDiscord({ respond: discordApi({ [SERVER_A]: all }) });
	const second = harness(healthy, ["messages"], { messages: afterFirst });
	await collectDiscordBrowser(second.ctx, fast());
	assert.equal(second.of("messages").length, 3);
	assert.ok(
		second.of("messages").some((record) => String(record.id) === all[3]?.id),
	);
});

type RepairState = { servers: Record<string, { repair?: unknown[] }> };

/** Discord with `all` messages, of which the one with id `broken` cannot be read. */
const discordWithBroken = (all: ReturnType<typeof messagesBy>, broken: string | undefined) => {
	const source = discordApi({ [SERVER_A]: all });
	return fakeDiscord({ respond: (path, call) => {
		const answer = source(path, call);
		if (!path.includes("/messages/search")) return answer;
		const body = answer.body as { total_results: number; messages: RawMessage[][] };
		return ok({ ...body, messages: body.messages.map((group) =>
			group[0]?.id === broken ? [{ hit: true }] : group) });
	} });
};

for (const at of [0, 24, 25, 49]) {
	test(`an unreadable message at the edge of a page does not hold the server back: number ${at}`, async () => {
		const all = messagesBy(OWNER, 50);
		const broken = all[at]?.id;
		const first = harness(discordWithBroken(all, broken), ["messages"], {}, { collectionMode: "incremental" });
		await collectDiscordBrowser(first.ctx, fast());
		assert.equal(first.of("messages").length, 49);
		const saved = first.cursor("messages") as RepairState;
		assert.equal(saved.servers[SERVER_A]?.repair?.length, 1);

		const second = harness(discordWithBroken(all, undefined), ["messages"], { messages: saved }, { collectionMode: "incremental" });
		await collectDiscordBrowser(second.ctx, fast());
		const ids = second.of("messages").map((record) => String(record.id));
		assert.ok(broken && ids.includes(broken));
		assert.ok(ids.length <= 3, "only the small range is read again");
		assert.equal((second.cursor("messages") as RepairState).servers[SERVER_A]?.repair, undefined);
	});
}

test("an unreadable message that is deleted later is looked for on three days, then no more", async () => {
	const all = messagesBy(OWNER, 50);
	const first = harness(discordWithBroken(all, all[3]?.id), ["messages"], {}, { collectionMode: "incremental" });
	await collectDiscordBrowser(first.ctx, fast());
	let messages = first.cursor("messages") as RepairState;
	const left = all.filter((_, index) => index !== 3);
	const owed: number[] = [];
	// Two syncs on the first day count as one.
	for (const hours of [0, 1, 24, 48]) {
		const next = harness(discordWithBroken(left, undefined), ["messages"], { messages }, { collectionMode: "incremental" });
		await collectDiscordBrowser(next.ctx, fast([], { now: () => NOW + hours * 3_600_000 }));
		messages = next.cursor("messages") as RepairState;
		owed.push(messages.servers[SERVER_A]?.repair?.length ?? 0);
	}
	assert.deepEqual(owed, [1, 1, 1, 0]);
});

test("2500 messages with one unreadable group deliver all readable messages across bounded runs", async () => {
	const all = messagesBy(OWNER, 2500);
	const missing = all[3]?.id;
	const source = discordApi({ [SERVER_A]: all });
	let state: Record<string, unknown> = {};
	const seen = new Set<string>();
	for (let run = 0; run < 4; run += 1) {
		const fake = fakeDiscord({ respond: (path, call) => {
			const answer = source(path, call);
			if (!path.includes("/messages/search")) return answer;
			const body = answer.body as { total_results: number; messages: RawMessage[][] };
			return ok({ ...body, messages: body.messages.map((group) =>
				group[0]?.id === missing ? [{ hit: true }] : group) });
		} });
		const h = harness(fake, ["messages"], state, {
			collectionMode: "incremental",
		});
		await collectDiscordBrowser(h.ctx, fast());
		assert.ok(h.of("messages").length <= MAX_MESSAGES_PER_RUN);
		for (const record of h.of("messages")) seen.add(String(record.id));
		state = { messages: h.cursor("messages") };
		const cursor = h.cursor("messages") as { servers: Record<string, { repair?: unknown[] }> };
		assert.equal(cursor.servers[SERVER_A]?.repair?.length, 1);
	}
	assert.deepEqual(seen, new Set(all.filter((message) => message.id !== missing).map((message) => message.id)));
});

test("a hit whose author id is unusable keeps a repair range for its server", async () => {
	// Each malformed author makes its group unreadable: the walk cannot prove
	// the message is someone else's, so it must not claim coverage.
	const variants: Array<[string, unknown]> = [
		["author missing", undefined],
		["author null", null],
		["author empty", {}],
		["id malformed", { id: "bad" }],
		["id numeric", { id: 5 }],
		["id null", { id: null }],
		["author string", "sample.user"],
	];
	for (const [name, author] of variants) {
		const all = messagesBy(OWNER, 50);
		const groupsAt = (offset: number) =>
			all.slice(offset, offset + SEARCH_PAGE).map((message, index) => {
				if (offset + index !== 3) return [message];
				return author === undefined
					? [{ hit: true, id: message.id, timestamp: message.timestamp }]
					: [{ ...message, author }];
			});
		const broken = fakeDiscord({
			respond: discordApi({ [SERVER_A]: all }, (path) => {
				const url = new URL(path, ORIGIN);
				if (!url.pathname.endsWith("/messages/search")) return undefined;
				const offset = Number(url.searchParams.get("offset"));
				return {
					status: 200,
					body: { total_results: all.length, messages: groupsAt(offset) },
				};
			}),
		});
		const first = harness(broken, ["messages"]);
		await collectDiscordBrowser(first.ctx, fast());
		assert.equal(first.of("messages").length, 49, name);
		// The unreadable author is a debt, not a complete server.
		const state = first.cursor("messages") as {
			servers: Record<string, { repair?: unknown[] }>;
		};
		assert.equal(state.servers[SERVER_A]?.repair?.length, 1, name);

		// A healthy run over the same state recovers the missing message.
		const healthy = fakeDiscord({ respond: discordApi({ [SERVER_A]: all }) });
		const second = harness(healthy, ["messages"], {
			messages: first.cursor("messages"),
		});
		await collectDiscordBrowser(second.ctx, fast());
		assert.equal(second.of("messages").length, 3, name);
		assert.ok(
			second.of("messages").some((record) => String(record.id) === all[3]?.id),
			name,
		);
	}
});

test("an interrupted disjoint expansion cannot omit the uncovered interval", async () => {
	const listing = messagesBy(OWNER, 90, NOW - DAY_MS, DAY_MS);
	const servers = { [SERVER_A]: listing };
	const since = new Date(NOW - 7 * DAY_MS).toISOString();
	const until = new Date(NOW - 30 * DAY_MS).toISOString();

	// Run 1 collects days 1..7 with a since bound.
	const one = fakeDiscord({ respond: discordApi(servers) });
	const first = harness(one, ["messages"], {}, { timeRange: { since } });
	await collectDiscordBrowser(first.ctx, fast());
	assert.equal(first.of("messages").length, 7);

	// Run 2 asks for days 31..90 and is refused at offset 50 after days 31..50.
	const two = fakeDiscord({
		respond: discordApi(servers, (path) => {
			if (!path.includes("/messages/search")) return undefined;
			const url = new URL(path, ORIGIN);
			return url.searchParams.get("offset") === "50"
				? { status: 403, body: fixture("missing-access.json") }
				: undefined;
		}),
	});
	const second = harness(
		two,
		["messages"],
		{ messages: first.cursor("messages") },
		{ timeRange: { until } },
	);
	await collectDiscordBrowser(second.ctx, fast());
	// The request is bounded to the until window, so every page is in range.
	assert.equal(second.of("messages").length, 50);

	// Run 3 asks for the whole window. Days 8..30 were never read and must not
	// be treated as covered by the failed run's resume marker.
	const three = fakeDiscord({ respond: discordApi(servers) });
	const third = harness(three, ["messages"], {
		messages: second.cursor("messages"),
	});
	await collectDiscordBrowser(third.ctx, fast());
	const collected = new Set([
		...first.of("messages").map((record) => String(record.id)),
		...second.of("messages").map((record) => String(record.id)),
		...third.of("messages").map((record) => String(record.id)),
	]);
	assert.equal(collected.size, 90);
});

test("past the 9,975 offset ceiling the walk slices by max_id and completes", async () => {
	const all = messagesBy(OWNER, 10_500);
	const fake = fakeDiscord({ respond: discordApi({ [SERVER_A]: all }) });
	const h = harness(fake, ["messages"]);
	await collectDiscordBrowser(
		h.ctx,
		fast([], { maxMessages: 20_000, maxRequests: 450 }),
	);
	assert.ok(searches(fake).length > 400);
	assert.ok(
		searches(fake).some((call) => call.path.includes("max_id=")),
		"expected a max_id-sliced search past the offset ceiling",
	);
	assert.equal(h.of("messages").length, 10_500);
	assert.deepEqual(h.skips(), []);
	const state = h.cursor("messages") as {
		servers: Record<
			string,
			{ floor_ms: number; newest_id: string; until_ms: number | null }
		>;
	};
	assert.equal(state.servers[SERVER_A]?.newest_id, all[0]?.id);
	assert.equal(state.servers[SERVER_A]?.floor_ms, 0);
	assert.equal(state.servers[SERVER_A]?.until_ms, null);
});

test("the default request budget stops a 10,500-message server before the search offset ceiling", async () => {
	// The newest 2,000 hits belong to someone else: scanning them consumes
	// requests but not the message budget.
	const others = messagesBy(OTHER, 2_000);
	const all = [
		...others,
		...messagesBy(OWNER, 8_500, NOW - DAY_MS - 2_000 * 60_000),
	];
	const fake = fakeDiscord({ respond: discordApi({ [SERVER_A]: all }) });
	const h = harness(fake, ["messages"]);
	await collectDiscordBrowser(h.ctx, fast());
	assert.equal(fake.calls.length, 100);
	assert.equal(searches(fake).length, 98);
	assert.ok(h.of("messages").length > 0);
	assert.ok(h.of("messages").length < MAX_MESSAGES_PER_RUN);
	assert.deepEqual(
		h.skips().map((skip) => skip.reason),
		["discord_run_limit_deferred"],
	);
	// Coverage stays incomplete: a partial cursor records the resume gap
	// instead of claiming the whole range, so the next run continues there.
	const state = h.cursor("messages") as {
		servers: Record<
			string,
			{
				floor_ms: number;
				newest_id: string;
				resume?: { after_id: string | null; max_id: string }[];
				until_ms: number | null;
			}
		>;
	};
	assert.equal(state.servers[SERVER_A]?.floor_ms, 0);
	// Someone else's 2,000 newest hits are never collected.
	assert.equal(state.servers[SERVER_A]?.newest_id, all[2000]?.id);
	assert.equal(state.servers[SERVER_A]?.resume?.length, 1);
	assert.equal(state.servers[SERVER_A]?.resume?.[0]?.after_id, null);
	assert.ok(state.servers[SERVER_A]?.resume?.[0]?.max_id);
});

test("a 300-message server still writes complete coverage", async () => {
	const all = messagesBy(OWNER, 300);
	const fake = fakeDiscord({ respond: discordApi({ [SERVER_A]: all }) });
	const h = harness(fake, ["messages"]);
	await collectDiscordBrowser(h.ctx, fast());
	assert.equal(h.of("messages").length, 300);
	assert.deepEqual(h.skips(), []);
	const state = h.cursor("messages") as {
		servers: Record<
			string,
			{ floor_ms: number; newest_id: string; until_ms: number | null }
		>;
	};
	assert.equal(state.servers[SERVER_A]?.newest_id, all[0]?.id);
	assert.equal(state.servers[SERVER_A]?.floor_ms, 0);
	assert.equal(state.servers[SERVER_A]?.until_ms, null);
});

test("a legacy cursor without recorded bounds is not trusted", async () => {
	const listing = messagesBy(OWNER, 5);
	const legacy = {
		owner_id: OWNER,
		queue: [SERVER_A],
		servers: {
			[SERVER_A]: {
				age_restricted: true,
				newest_id: listing[0]?.id,
				floor_ms: 0,
			},
		},
	};
	const fake = fakeDiscord({ respond: discordApi({ [SERVER_A]: listing }) });
	const h = harness(fake, ["messages"], { messages: legacy });
	await collectDiscordBrowser(h.ctx, fast());
	// The missing until_ms makes the cursor untrusted, so the range is re-read.
	assert.deepEqual(
		h.of("messages").map((record) => String(record.id)),
		listing.map((message) => message.id),
	);
});

test("a stored resume marker is dropped rather than trusted", async () => {
	const listing = messagesBy(OWNER, 30, NOW - DAY_MS, DAY_MS);
	// An old cursor could carry a valid-looking range plus a resume offset that
	// skipped an uncovered interval. It must not be trusted.
	const legacy = {
		owner_id: OWNER,
		queue: [SERVER_A],
		servers: {
			[SERVER_A]: {
				age_restricted: true,
				newest_id: listing[0]?.id,
				floor_ms: NOW - 7 * DAY_MS,
				until_ms: null,
				backfill: { before_id: listing[15]?.id, offset: 16 },
			},
		},
	};
	const fake = fakeDiscord({ respond: discordApi({ [SERVER_A]: listing }) });
	const h = harness(fake, ["messages"], { messages: legacy });
	await collectDiscordBrowser(h.ctx, fast());
	// The resume marker makes the cursor untrusted, so the range is re-read.
	assert.deepEqual(
		h.of("messages").map((record) => String(record.id)),
		listing.map((message) => message.id),
	);
});

test("an unchanged request still stops at the known head", async () => {
	const listing = messagesBy(OWNER, 5);
	const one = fakeDiscord({ respond: discordApi({ [SERVER_A]: listing }) });
	const first = harness(one, ["messages"]);
	await collectDiscordBrowser(first.ctx, fast());
	assert.equal(first.of("messages").length, 5);

	const two = fakeDiscord({ respond: discordApi({ [SERVER_A]: listing }) });
	const second = harness(two, ["messages"], {
		messages: first.cursor("messages"),
	});
	await collectDiscordBrowser(second.ctx, fast());
	assert.deepEqual(unseen(second, listing), []);
	// One search reaches the known head and stops there.
	assert.equal(searches(two).length, 1);
});

test("an interrupted walk resumes where it stopped and completes across runs", async () => {
	const listing = messagesBy(OWNER, 70);
	const servers = { [SERVER_A]: listing };

	// The first run hits the message limit before reaching the end. It writes
	// a partial cursor with a resume gap (coverage incomplete), not coverage
	// of the whole range.
	const one = fakeDiscord({ respond: discordApi(servers) });
	const first = harness(one, ["messages"]);
	await collectDiscordBrowser(first.ctx, fast([], { maxMessages: 40 }));
	assert.equal(first.of("messages").length, 40);
	assert.deepEqual(
		first.skips().map((skip) => skip.reason),
		["discord_run_limit_deferred"],
	);
	const afterFirst = first.cursor("messages") as {
		servers: Record<
			string,
			{ resume?: { after_id: string | null; max_id: string }[] }
		>;
	};
	assert.deepEqual(afterFirst.servers[SERVER_A]?.resume, [
		{ after_id: null, max_id: bucketEnd(listing[40]) },
	]);

	// The next run continues at the resume gap and completes the channel;
	// together the two runs emit every message exactly once.
	const two = fakeDiscord({ respond: discordApi(servers) });
	const second = harness(two, ["messages"], {
		messages: first.cursor("messages"),
	});
	await collectDiscordBrowser(second.ctx, fast([], { maxMessages: 30 }));
	assert.deepEqual(
		second.of("messages").map((record) => record.id),
		listing.slice(40).map((message) => message.id),
	);
	assert.deepEqual(second.skips(), []);
	const afterSecond = second.cursor("messages") as {
		servers: Record<
			string,
			{ floor_ms: number; resume?: unknown; until_ms: number | null }
		>;
	};
	assert.equal(afterSecond.servers[SERVER_A]?.floor_ms, 0);
	assert.equal(afterSecond.servers[SERVER_A]?.until_ms, null);
	assert.equal(afterSecond.servers[SERVER_A]?.resume, undefined);

	// A further run finds nothing new and stops at the known head.
	const three = fakeDiscord({ respond: discordApi(servers) });
	const third = harness(three, ["messages"], {
		messages: second.cursor("messages"),
	});
	await collectDiscordBrowser(third.ctx, fast());
	assert.deepEqual(unseen(third, listing), []);
});

test("the message limit leaves a resume gap; a later run completes it", async () => {
	const listing = messagesBy(OWNER, 70);
	const servers = {
		[SERVER_A]: listing,
		[SERVER_B]: messagesBy(OWNER, 3, NOW - 3 * DAY_MS),
	};

	// The first run hits the message limit inside server A and records a
	// partial resume cursor for it, claiming no complete coverage.
	const one = fakeDiscord({ respond: discordApi(servers) });
	const first = harness(one, ["messages"]);
	await collectDiscordBrowser(first.ctx, fast([], { maxMessages: 40 }));
	assert.equal(first.of("messages").length, 40);
	assert.deepEqual(
		first.skips().map((skip) => [skip.reason, skip.recovery_hint]),
		[
			[
				"discord_run_limit_deferred",
				{ action: "retry_by_runtime", retryable: true },
			],
		],
	);
	assert.deepEqual(first.cursor("messages"), {
		owner_id: OWNER,
		queue: [SERVER_B, SERVER_A],
		round: { had: [SERVER_A], missed: [] },
		servers: {
			[SERVER_A]: {
				age_restricted: true,
				newest_id: listing[0]?.id,
				floor_ms: 0,
				until_ms: null,
				resume: [{ after_id: null, max_id: bucketEnd(listing[40]) }],
			},
		},
		place: {
			limits: { items: null, since: null, until: null },
			reading: true,
		},
	});

	// A later healthy run reads server B and resumes server A at its gap,
	// reaching the end of both and recording full coverage.
	const two = fakeDiscord({ respond: discordApi(servers) });
	const second = harness(two, ["messages"], {
		messages: first.cursor("messages"),
	});
	await collectDiscordBrowser(second.ctx, fast());
	// Server B's 3 messages plus server A's 30-message remainder.
	assert.equal(second.of("messages").length, 33);
	const afterSecond = second.cursor("messages");
	assert.deepEqual(afterSecond, {
		owner_id: OWNER,
		queue: [SERVER_B, SERVER_A],
		servers: {
			[SERVER_A]: {
				age_restricted: true,
				newest_id: servers[SERVER_A]?.[0]?.id,
				floor_ms: 0,
				until_ms: null,
			},
			[SERVER_B]: {
				age_restricted: true,
				newest_id: servers[SERVER_B]?.[0]?.id,
				floor_ms: 0,
				until_ms: null,
			},
		},
		place: { limits: { items: null, since: null, until: null } },
	});
	assert.deepEqual(second.skips(), []);

	// Nothing new: A's 70 messages of the last week take three pages to check
	// for edits, B's three take one.
	const three = fakeDiscord({ respond: discordApi(servers) });
	const third = harness(three, ["messages"], { messages: afterSecond });
	await collectDiscordBrowser(third.ctx, fast());
	assert.deepEqual(unseen(third, Object.values(servers).flat()), []);
	assert.equal(searches(three).length, 4);
	assert.deepEqual(third.skips(), []);

	// A full refresh ignores the cursor.
	const four = fakeDiscord({ respond: discordApi(servers) });
	const fourth = harness(
		four,
		["messages"],
		{ messages: afterSecond },
		{ collectionMode: "full_refresh" },
	);
	await collectDiscordBrowser(fourth.ctx, fast());
	assert.equal(fourth.of("messages").length, 73);
});

test("an interrupted walk resumes past deletions without missing the remainder", async () => {
	const listing = messagesBy(OWNER, 70);
	const one = fakeDiscord({ respond: discordApi({ [SERVER_A]: listing }) });
	const first = harness(one, ["messages"]);
	await collectDiscordBrowser(first.ctx, fast([], { maxMessages: 40 }));
	// Five collected messages are deleted, so the listing shifts up by five.
	const shifted = [...listing.slice(0, 10), ...listing.slice(15)];
	const two = fakeDiscord({ respond: discordApi({ [SERVER_A]: shifted }) });
	const second = harness(two, ["messages"], {
		messages: first.cursor("messages"),
	});
	await collectDiscordBrowser(second.ctx, fast());
	// The resume gap is keyed by message id, so deletions above it do not
	// shift the walk: exactly the unread remainder is emitted, none missing.
	assert.deepEqual(
		second.of("messages").map((record) => String(record.id)),
		listing.slice(40).map((message) => message.id),
	);
	assert.deepEqual(second.skips(), []);
});

test("at most 25 servers are searched in a run; the queue carries the rest", async () => {
	const ids = Array.from({ length: 30 }, (_, index) =>
		flake(Date.parse("2022-01-01T00:00:00Z") + index * DAY_MS, index),
	);
	const servers = Object.fromEntries(
		ids.map((id) => [id, messagesBy(OWNER, 1)]),
	);
	const one = fakeDiscord({ respond: discordApi(servers) });
	const first = harness(one, ["messages"]);
	const pauses: number[] = [];
	await collectDiscordBrowser(first.ctx, fast(pauses));
	assert.equal(searches(one).length, MAX_SERVERS_PER_RUN);
	assert.equal(first.of("messages").length, MAX_SERVERS_PER_RUN);
	assert.deepEqual(
		first.skips().map((skip) => skip.reason),
		["discord_run_limit_deferred"],
	);
	const state = first.cursor("messages") as { queue: string[] };
	assert.deepEqual(state.queue, [...ids.slice(25), ...ids.slice(0, 25)]);
	assert.equal(requestPauses(pauses).length, one.calls.length - 1);

	// The next run starts with the five servers never searched.
	const two = fakeDiscord({ respond: discordApi(servers) });
	const second = harness(two, ["messages"], { messages: state });
	await collectDiscordBrowser(second.ctx, fast());
	assert.deepEqual(
		searches(two)
			.slice(0, 5)
			.map((call) => call.path.split("/")[2]),
		ids.slice(25),
	);
	assert.deepEqual(
		second
			.of("messages")
			.slice(0, 5)
			.map((record) => record.server_id),
		ids.slice(25),
	);
	// Every server had its turn, so the round is over and none is left. The five
	// that this run did not reach come first in the next round.
	assert.deepEqual(second.skips(), []);
	assert.deepEqual(
		(second.cursor("messages") as { queue: string[] }).queue.slice(0, 5),
		ids.slice(20, 25),
	);
});

/** Syncs from the saved state each time, on a day of its own. */
async function dailySyncs(
	count: number,
	respond: ReturnType<typeof discordApi>,
	start: Record<string, unknown> = {},
) {
	const runs = [];
	let state = start;
	for (let run = 0; run < count; run += 1) {
		const fake = fakeDiscord({ respond });
		const h = harness(fake, ["messages"], state, {
			collectionMode: "incremental",
		});
		await collectDiscordBrowser(
			h.ctx,
			fast([], { now: () => NOW + run * DAY_MS }),
		);
		state = savedState("discord_browser", {
			messages: h.messages,
			prior: state,
			requested: ["messages"],
		});
		runs.push({
			searched: new Set(
				searches(fake).map((call) => call.path.split("/")[2] ?? ""),
			),
			saved: h.of("messages").map((record) => String(record.server_id)),
			left: [
				...h.skips().map((skip) => skip.message),
				...h.messages.flatMap((m) =>
					m.type === "PROGRESS" && /left for the next run/u.test(m.message)
						? [m.message]
						: [],
				),
			],
			lines: h.messages.flatMap((m) =>
				m.type === "PROGRESS" || m.type === "SKIP_RESULT" ? [m.message] : [],
			),
			round: (state.messages as { round?: unknown }).round,
		});
	}
	return { runs, state };
}
const manyServers = (count: number): string[] =>
	Array.from({ length: count }, (_, index) =>
		flake(Date.parse("2022-01-01T00:00:00Z") + index * DAY_MS, index),
	);

test("with 60 servers, every third sync ends a round and says nothing of servers left", async () => {
	const ids = manyServers(60);
	const { runs } = await dailySyncs(
		6,
		discordApi(Object.fromEntries(ids.map((id) => [id, messagesBy(OWNER, 1)]))),
	);
	assert.deepEqual(
		runs.map(({ left }) => left.length > 0),
		[true, true, false, true, true, false],
	);
	assert.deepEqual(
		runs.map(({ round }) => round === undefined),
		[false, false, true, false, false, true],
	);
	for (const at of [0, 3]) {
		const round = runs.slice(at, at + 3).flatMap(({ searched }) => [...searched]);
		assert.deepEqual([...new Set(round)].sort(), [...ids].sort());
	}
	assert.equal(new Set(runs.flatMap(({ saved }) => saved)).size, 60);
});

test("a server that always refuses is named when the round ends, and the next round begins", async () => {
	const ids = manyServers(30);
	const refused = ids[3];
	const { runs } = await dailySyncs(
		4,
		discordApi(
			Object.fromEntries(ids.map((id) => [id, messagesBy(OWNER, 1)])),
			(path) =>
				path.startsWith(`/guilds/${refused}/`)
					? { status: 403, body: fixture("missing-access.json") }
					: undefined,
		),
	);
	assert.deepEqual(
		runs.map(({ left }) => left.length > 0),
		[true, false, true, false],
	);
	assert.deepEqual(
		runs.map(({ round }) => round === undefined),
		[false, true, false, true],
	);
	for (const { lines } of [runs[1], runs[3]].filter((run) => run !== undefined))
		assert.ok(
			lines.some((line) => /1 server could not be searched this time/u.test(line)),
		);
	const seen = new Set(runs.flatMap(({ searched }) => [...searched]));
	assert.equal(seen.size, 30);
	assert.equal(new Set(runs.flatMap(({ saved }) => saved)).size, 29);
});

test("a saved Discord place from before the rounds is read as it is", async () => {
	const ids = manyServers(30);
	const api = discordApi(
		Object.fromEntries(ids.map((id) => [id, messagesBy(OWNER, 1)])),
	);
	const { state } = await dailySyncs(1, api);
	const { round: _, ...earlier } = state.messages as Record<string, unknown>;
	const { runs } = await dailySyncs(2, api, { messages: earlier });
	assert.deepEqual([...(runs[0]?.searched ?? [])].slice(0, 5), ids.slice(25));
	assert.deepEqual(
		runs.map(({ left }) => left.length > 0),
		[true, false],
	);
});

test("a server over budget moves to the back so every other is read first", async () => {
	const big = messagesBy(OWNER, 3000);
	const smallB = messagesBy(OWNER, 3, NOW - 5 * DAY_MS);
	const smallC = messagesBy(OWNER, 3, NOW - 6 * DAY_MS);
	const servers = {
		[SERVER_A]: big,
		[SERVER_B]: smallB,
		[SERVER_C]: smallC,
	};

	// Run 1: A exhausts the message budget and leaves a partial resume
	// cursor. Its walk did not finish, so it moves behind the servers that
	// never ran.
	const one = fakeDiscord({ respond: discordApi(servers) });
	const first = harness(one, ["messages"]);
	await collectDiscordBrowser(first.ctx, fast());
	assert.deepEqual(
		[...new Set(searches(one).map((call) => call.path.split("/")[2]))],
		[SERVER_A],
	);
	assert.equal(first.of("messages").length, MAX_MESSAGES_PER_RUN);
	assert.deepEqual((first.cursor("messages") as { queue: string[] }).queue, [
		SERVER_B,
		SERVER_C,
		SERVER_A,
	]);

	// Run 2: both small servers are read and completed before A is retried.
	const two = fakeDiscord({ respond: discordApi(servers) });
	const second = harness(two, ["messages"], {
		messages: first.cursor("messages"),
	});
	await collectDiscordBrowser(second.ctx, fast());
	const order = searches(two).map((call) => call.path.split("/")[2]);
	assert.deepEqual(order.slice(0, 2), [SERVER_B, SERVER_C]);
	assert.ok(order.indexOf(SERVER_A) > order.indexOf(SERVER_C));
	const expected: Record<string, number> = {
		[SERVER_B]: smallB.length,
		[SERVER_C]: smallC.length,
	};
	for (const server of [SERVER_B, SERVER_C]) {
		const ids = new Set(
			second
				.of("messages")
				.filter((record) => record.server_id === server)
				.map((record) => String(record.id)),
		);
		assert.equal(ids.size, expected[server], server);
	}
	const afterSecond = second.cursor("messages") as {
		queue: string[];
		servers: Record<string, unknown>;
	};
	assert.deepEqual(afterSecond.queue, [SERVER_B, SERVER_C, SERVER_A]);
	// A progressed through its resume gap in run 2 but is still incomplete.
	const aAfterSecond = afterSecond.servers[SERVER_A] as {
		resume?: { after_id: string | null; max_id: string }[];
	};
	assert.equal(aAfterSecond.resume?.length, 1);
	assert.equal(aAfterSecond.resume?.[0]?.max_id, bucketEnd(big[1994]));
	assert.equal(afterSecond.servers[SERVER_B] !== undefined, true);
	assert.equal(afterSecond.servers[SERVER_C] !== undefined, true);

	// Run 3: A is retried after the small servers again and resumes the next
	// 1,000 messages; the small servers stop at their known heads.
	const three = fakeDiscord({ respond: discordApi(servers) });
	const third = harness(three, ["messages"], { messages: afterSecond });
	await collectDiscordBrowser(third.ctx, fast());
	const thirdOrder = searches(three).map((call) => call.path.split("/")[2]);
	assert.deepEqual(thirdOrder.slice(0, 2), [SERVER_B, SERVER_C]);
	assert.ok(thirdOrder.indexOf(SERVER_A) > thirdOrder.indexOf(SERVER_C));
	const small = [...smallB, ...smallC];
	assert.equal(unseen(third, small).length, MAX_MESSAGES_PER_RUN);
	assert.deepEqual(
		unseen(third, small)
			.map((record) => String(record.id))
			.sort(),
		big
			.slice(1994, 2994)
			.map((message) => message.id)
			.sort(),
	);
	const aAfterThird = (
		third.cursor("messages") as {
			servers: Record<
				string,
				{
					floor_ms: number;
					resume?: { after_id: string | null; max_id: string }[];
					until_ms: number | null;
				}
			>;
		}
	).servers[SERVER_A];
	assert.equal(aAfterThird?.floor_ms, 0);
	assert.equal(aAfterThird?.until_ms, null);
	assert.deepEqual(aAfterThird?.resume, [
		{ after_id: null, max_id: bucketEnd(big[2994]) },
	]);

	// Run 4: the final 6 messages complete A; coverage is now whole.
	const four = fakeDiscord({ respond: discordApi(servers) });
	const fourth = harness(four, ["messages"], {
		messages: third.cursor("messages"),
	});
	await collectDiscordBrowser(fourth.ctx, fast());
	assert.deepEqual(
		unseen(fourth, small).map((record) => String(record.id)),
		big.slice(2994).map((message) => message.id),
	);
	assert.deepEqual(fourth.skips(), []);
	const aAfterFourth = (
		fourth.cursor("messages") as {
			servers: Record<string, { resume?: unknown }>;
		}
	).servers[SERVER_A];
	assert.equal(aAfterFourth?.resume, undefined);
});

test("the message limit is a deferred skip the phone host keeps STATE for", async () => {
	const fake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: messagesBy(OWNER, 30) }),
	});
	const h = harness(fake, ["messages"]);
	await collectDiscordBrowser(h.ctx, fast([], { maxMessages: 10 }));
	assert.equal(h.of("messages").length, 10);
	// PageShim keeps a skipped stream's STATE only for a skip whose reason ends in
	// `_deferred`, hinted retry_by_runtime, with no uncovered-inventory counts.
	assert.deepEqual(
		h.skips().map((skip) => [skip.reason, skip.recovery_hint]),
		[
			[
				"discord_run_limit_deferred",
				{ action: "retry_by_runtime", retryable: true },
			],
		],
	);
	assert.deepEqual(
		h.messages.filter(
			(m) =>
				m.type === "DETAIL_COVERAGE" ||
				(m.type === "SKIP_RESULT" && "diagnostics" in m),
		),
		[],
	);
	assert.ok(h.cursor("messages"));
	assertUserFacingProgress(h.messages);
});

test("on DataConnect a server that never gets ready does not hold back the others", async () => {
	const never = messagesBy(OWNER, 40);
	const small = messagesBy(OWNER, 5, NOW - 3 * DAY_MS);
	const listings = discordApi({ [SERVER_A]: never, [SERVER_B]: small });
	const respond: Responder = (path, call) => {
		const answer = listings(path, call);
		return path.startsWith(`/guilds/${SERVER_A}/`)
			? {
					...answer,
					body: {
						...(answer.body as object),
						doing_deep_historical_index: true,
					},
				}
			: answer;
	};
	let state: Record<string, unknown> = {};
	const sent: string[][] = [];
	for (let run = 0; run < 3; run += 1) {
		const h = harness(fakeDiscord({ respond }), ["messages"], state, {
			collectionMode: "incremental",
		});
		await collectDiscordBrowser(h.ctx, fast([], { maxMessages: 30 }));
		sent.push(h.of("messages").map((record) => String(record.id)));
		const coverage = h.messages.find((m) => m.type === "DETAIL_COVERAGE") as
			| { considered?: number; covered?: number }
			| undefined;
		assert.ok(
			(coverage?.covered ?? 0) < (coverage?.considered ?? 0),
			"the run still reports that something is missing",
		);
		assertUserFacingProgress(h.messages);
		state = savedByDataConnect(h, state);
	}
	const all = new Set(sent.flat());
	assert.deepEqual(
		small.filter((message) => !all.has(message.id)),
		[],
		"the small server is read",
	);
	assert.notDeepEqual(sent[1], sent[0], "the second run does not start over");
});

test("a second Discord account starts its own position", async () => {
	const mine = messagesBy(OWNER, 3);
	const first = harness(
		fakeDiscord({ respond: discordApi({ [SERVER_A]: mine }) }),
		["messages"],
	);
	await collectDiscordBrowser(first.ctx, fast());
	assert.deepEqual(first.skips(), []);

	const theirs = messagesBy(OTHER, 80, NOW - 30 * DAY_MS);
	const second = harness(
		fakeDiscord({
			respond: (path) => {
				if (path === "/users/@me") {
					return ok({ ...(USER as Record<string, unknown>), id: OTHER });
				}
				if (path === "/users/@me/guilds") {
					return ok([{ id: SERVER_A, name: "Synthetic" }]);
				}
				const params = new URL(path, ORIGIN).searchParams;
				const maxId = params.get("max_id");
				const minId = params.get("min_id");
				const offset = Number(params.get("offset"));
				const all = theirs.filter(
					(message) =>
						(maxId === null || BigInt(message.id) <= BigInt(maxId)) &&
						(minId === null || BigInt(message.id) > BigInt(minId)),
				);
				return ok({
					total_results: all.length,
					messages: all.slice(offset, offset + 25).map((message) => [message]),
				});
			},
		}),
		["messages"],
		{ messages: first.cursor("messages") },
	);
	await collectDiscordBrowser(second.ctx, fast());
	assert.equal(second.of("messages").length, 80);
	assert.equal(
		(second.cursor("messages") as { owner_id?: string }).owner_id,
		OTHER,
	);
});

test("the phone host gets refused servers as a deferred skip", async () => {
	const refuse = (path: string) =>
		path.startsWith(`/guilds/${SERVER_A}/`)
			? { status: 403, body: fixture("missing-access.json") }
			: undefined;
	const fake = fakeDiscord({
		respond: discordApi(
			{ [SERVER_A]: messagesBy(OWNER, 1), [SERVER_B]: messagesBy(OWNER, 2) },
			refuse,
		),
	});
	const h = harness(fake, ["messages"]);
	await collectDiscordBrowser(h.ctx, fast());
	assert.equal(h.of("messages").length, 2);
	// The refused server also stays queued, which is the deferred skip's own case.
	assert.deepEqual(
		h.skips().map((skip) => skip.reason),
		["discord_run_limit_deferred"],
	);
	assert.match(h.skips()[0]?.message ?? "", /could not be searched/);
	assert.deepEqual(h.skips()[0]?.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	assert.ok(h.cursor("messages"));
	assertUserFacingProgress(h.messages);
});

test("a known complete server that does not answer keeps a phone run incomplete until it yields its new message", async () => {
	const oldA = messagesBy(OWNER, 1, NOW - 2 * DAY_MS);
	const oldB = messagesBy(OWNER, 1, NOW - 2 * DAY_MS - 60_000);
	const fresh = messagesBy(OWNER, 1, NOW - DAY_MS);
	const phone = fast();
	const firstFake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: oldA, [SERVER_B]: oldB }),
	});
	const first = harness(firstFake, ["messages"]);
	await collectDiscordBrowser(first.ctx, phone);
	assert.deepEqual(first.skips(), []);
	assert.equal(first.of("messages").length, 2);

	// Server A is known and complete, but its search index is not ready; B
	// answers and has nothing new. The run must still end deferred, not
	// complete. It got no further, so it sends no place and A's stays.
	const secondFake = fakeDiscord({
		respond: discordApi(
			{ [SERVER_A]: [...fresh, ...oldA], [SERVER_B]: oldB },
			(path) =>
				path.startsWith(`/guilds/${SERVER_A}/`)
					? { status: 202, body: fixture("search-index-not-ready.json") }
					: undefined,
		),
	});
	const second = harness(secondFake, ["messages"], {
		messages: first.cursor("messages"),
	});
	await collectDiscordBrowser(second.ctx, phone);
	assert.deepEqual(unseen(second, oldB), []);
	assert.deepEqual(
		second.skips().map((skip) => [skip.reason, skip.recovery_hint]),
		[
			[
				"discord_run_limit_deferred",
				{ action: "retry_by_runtime", retryable: true },
			],
		],
	);
	assert.match(second.skips()[0]?.message ?? "", /could not be searched/);
	assert.equal(second.cursor("messages"), undefined);
	assertUserFacingProgress(second.messages);

	const thirdFake = fakeDiscord({
		respond: discordApi({
			[SERVER_A]: [...fresh, ...oldA],
			[SERVER_B]: oldB,
		}),
	});
	const third = harness(thirdFake, ["messages"], {
		messages: first.cursor("messages"),
	});
	await collectDiscordBrowser(third.ctx, phone);
	assert.deepEqual(
		unseen(third, [...oldA, ...oldB]).map((record) => String(record.id)),
		[fresh[0]?.id],
	);
	assert.deepEqual(third.skips(), []);
});

test("the request limit ends a run even when the other limits do not", async () => {
	const fake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: messagesBy(OWNER, 200) }),
	});
	const h = harness(fake, ["messages"]);
	await collectDiscordBrowser(h.ctx, fast([], { maxRequests: 5 }));
	assert.equal(fake.calls.length, 5);
	assert.equal(h.of("messages").length, 75);
	assert.deepEqual(
		h.skips().map((skip) => skip.reason),
		["discord_run_limit_deferred"],
	);
});

test("the default limits are the documented ones", () => {
	assert.equal(MAX_MESSAGES_PER_RUN, 1000);
	assert.equal(MAX_SERVERS_PER_RUN, 25);
	assert.equal(REQUEST_PAUSE_MIN_MS, 3000);
	assert.equal(REQUEST_PAUSE_MAX_MS, 5000);
});

test("the manifest states the manual, non-background posture", () => {
	const manifest = JSON.parse(
		readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
	);
	const policy = manifest.capabilities.refresh_policy;
	assert.equal(policy.recommended_mode, "manual");
	assert.equal(policy.background_safe, false);
	assert.equal(policy.minimum_interval_seconds, 86_400);
	assert.equal(policy.bot_detection_sensitivity, "high");
	assert.equal(policy.rate_limit_sensitivity, "high");
	assert.equal(manifest.capabilities.public_listing.tier, "development");
	assert.deepEqual(
		manifest.streams.map((stream: { name: string }) => stream.name),
		ALL,
	);
	assert.equal(manifest.mobile.pageshim.login_url, LOGIN_URL);
});
test("a short search page with a larger total_results is not the end", async () => {
	const all = messagesBy(OWNER, 3);
	await Promise.all(
		[3, 2].map(async (total) => {
			const fake = fakeDiscord({
				respond: discordApi({ [SERVER_A]: all }, (path) => {
					const url = new URL(path, ORIGIN);
					if (
						!url.pathname.endsWith("/messages/search") ||
						!url.pathname.includes(`/guilds/${SERVER_A}/`)
					)
						return undefined;
					const offset = Number(url.searchParams.get("offset"));
					return {
						status: 200,
						body: {
							total_results: total,
							messages: all
								.slice(offset, Math.min(offset + 2, total))
								.map((row) => [row]),
						},
					};
				}),
			});
			const h = harness(fake, ["messages"]);
			await collectDiscordBrowser(h.ctx, fast());
			assert.equal(h.of("messages").length, total);
			assert.deepEqual(
				searches(fake)
					.filter((call) => call.path.includes(`/guilds/${SERVER_A}/`))
					.map((call) => call.path.split("offset=")[1]),
				total === 3 ? ["0", "2"] : ["0"],
			);
		}),
	);
});

test("a server one message over the run limit finishes next run, reading a new message too", async () => {
	const base = messagesBy(OWNER, MAX_MESSAGES_PER_RUN + 1, NOW - 2 * DAY_MS);
	const one = fakeDiscord({ respond: discordApi({ [SERVER_A]: base }) });
	const first = harness(one, ["messages"]);
	await collectDiscordBrowser(first.ctx, fast());
	assert.equal(first.of("messages").length, MAX_MESSAGES_PER_RUN);
	assert.equal(first.skips().length, 1);

	// A new message arrives before the second run.
	const fresh = messagesBy(OWNER, 1, NOW - 60_000);
	const two = fakeDiscord({
		respond: discordApi({ [SERVER_A]: [...fresh, ...base] }),
	});
	const second = harness(two, ["messages"], {
		messages: first.cursor("messages"),
	});
	await collectDiscordBrowser(second.ctx, fast());
	const ids = second.of("messages").map((record) => String(record.id));
	assert.deepEqual(ids.sort(), [fresh[0]?.id, base.at(-1)?.id].sort());
	assert.deepEqual(second.skips(), []);
});

test("an until-only request reads its older messages instead of reporting them empty", async () => {
	const until = new Date(NOW - 30 * DAY_MS).toISOString();
	const listing = messagesBy(OWNER, 40, NOW - 100 * DAY_MS);
	const fake = fakeDiscord({
		respond: discordApi({
			[SERVER_A]: [...messagesBy(OWNER, 5, NOW - DAY_MS), ...listing],
		}),
	});
	const h = harness(fake, ["messages"], {}, { timeRange: { until } });
	await collectDiscordBrowser(h.ctx, fast());
	assert.equal(h.of("messages").length, 40);
	assert.deepEqual(h.skips(), []);
});

/**
 * `count` messages with consecutive ids, newest first, three to a millisecond
 * (Discord's worker and sequence bits allow at most a few per millisecond in
 * practice), so adjacent ids sit on both sides of every cut.
 */
function adjacentMessages(count: number): RawMessage[] {
	return Array.from({ length: count }, (_, index) => {
		const group = Math.floor(index / 3);
		const ms = NOW - DAY_MS - group * 1000;
		return {
			id: flake(ms, 3 - (index % 3)),
			author: { id: OWNER },
			channel_id: "797751839293440006",
			content: `Synthetic message ${index}`,
			hit: true as const,
			timestamp: new Date(ms).toISOString(),
		};
	});
}

for (const maxIdMode of ["inclusive", "exclusive"] as const) {
	const cuts: Array<[string, number, DiscordCollectOptions]> = [
		["record limit", 200, { maxMessages: 30 }],
		["request limit", 200, { maxRequests: 7 }],
		["offset limit", 10_200, { maxMessages: 20_000, maxRequests: 450 }],
	];
	for (const [cut, count, limits] of cuts) {
		test(`a ${cut} cut loses nothing when search max_id is ${maxIdMode}`, async () => {
			const listing = adjacentMessages(count);
			const servers = { [SERVER_A]: listing };
			const seen: string[] = [];
			let state: Record<string, unknown> = {};
			let done = false;
			for (let run = 0; run < 400 && !done; run += 1) {
				const fake = fakeDiscord({
					respond: discordApi(servers, undefined, maxIdMode),
				});
				const h = harness(fake, ["messages"], state);
				await collectDiscordBrowser(h.ctx, fast([], limits));
				for (const record of h.of("messages")) seen.push(String(record.id));
				state = { messages: h.cursor("messages") };
				const cursor = state.messages as {
					servers: Record<string, { resume?: unknown[] }>;
				};
				done = h.skips().length === 0 && !cursor.servers[SERVER_A]?.resume;
			}
			assert.ok(done, "the walk completes");
			assert.equal(new Set(seen).size, seen.length, "no repeats");
			assert.deepEqual(
				[...seen].sort(),
				listing.map((message) => message.id).sort(),
			);
		});
	}
}

/**
 * `count` messages in groups that share one millisecond, newest group first.
 * Discord sorts by timestamp only, so inside a group the ids may come back in
 * any order: ascending here, or a fixed shuffle.
 */
function tiedMessages(
	count: number,
	groupSize: number,
	order: "ascending" | "shuffled",
): RawMessage[] {
	const out: RawMessage[] = [];
	for (let start = 0; start < count; start += groupSize) {
		const ms = NOW - DAY_MS - (start / groupSize) * 1000;
		const size = Math.min(groupSize, count - start);
		const group = Array.from({ length: size }, (_, index) => ({
			id: flake(ms, index + 1),
			author: { id: OWNER },
			channel_id: "797751839293440006",
			content: `Synthetic message ${start + index}`,
			hit: true as const,
			timestamp: new Date(ms).toISOString(),
		}));
		if (order === "shuffled") {
			group.sort(
				(a, b) =>
					((Number(a.id.slice(-3)) * 7) % 5) -
						((Number(b.id.slice(-3)) * 7) % 5) || (a.id < b.id ? -1 : 1),
			);
		}
		out.push(...group);
	}
	return out;
}

for (const maxIdMode of ["inclusive", "exclusive"] as const) {
	for (const order of ["ascending", "shuffled"] as const) {
		const cuts: Array<[string, number, DiscordCollectOptions]> = [
			["record limit", 200, { maxMessages: 30 }],
			["tie split across pages", 200, { maxRequests: 7 }],
			["offset limit", 10_200, { maxMessages: 20_000, maxRequests: 450 }],
		];
		for (const [cut, count, limits] of cuts) {
			test(`a ${cut} cut in a tied ${order} bucket loses nothing when search max_id is ${maxIdMode}`, async () => {
				const listing = tiedMessages(count, 4, order);
				const servers = { [SERVER_A]: listing };
				const seen: string[] = [];
				let state: Record<string, unknown> = {};
				let done = false;
				for (let run = 0; run < 400 && !done; run += 1) {
					const fake = fakeDiscord({
						respond: discordApi(servers, undefined, maxIdMode),
					});
					const h = harness(fake, ["messages"], state);
					await collectDiscordBrowser(h.ctx, fast([], limits));
					for (const record of h.of("messages")) seen.push(String(record.id));
					state = { messages: h.cursor("messages") };
					const cursor = state.messages as {
						servers: Record<string, { resume?: unknown[] }>;
					};
					done = h.skips().length === 0 && !cursor.servers[SERVER_A]?.resume;
				}
				assert.ok(done, "the walk completes");
				assert.equal(new Set(seen).size, seen.length, "no repeats");
				assert.deepEqual(
					[...seen].sort(),
					listing.map((message) => message.id).sort(),
				);
			});
		}
	}
}

test("a request cut after two skip-only pages retains the whole handled prefix", async () => {
	const ascending = tiedMessages(51, 51, "ascending");
	const listing = [ascending.at(50) as RawMessage, ...ascending.slice(0, 50)];
	const normal = discordApi({ [SERVER_A]: listing });
	const first = harness(fakeDiscord({ respond: normal }), ["messages"]);
	await collectDiscordBrowser(first.ctx, fast([], { maxMessages: 50 }));
	assert.equal(first.of("messages").length, 50);

	// Model an empty head recheck separately from the unchanged gap pages.
	const respond: Responder = (path, call) =>
		path.includes("/messages/search") &&
		!new URL(path, ORIGIN).searchParams.has("max_id")
			? ok({ total_results: 0, messages: [] })
			: normal(path, call);
	const second = harness(fakeDiscord({ respond }), ["messages"], {
		messages: first.cursor("messages"),
	});
	await collectDiscordBrowser(second.ctx, fast([], { maxRequests: 5 }));
	assert.equal(second.of("messages").length, 0);
	const handled = (cursor: unknown) =>
		(
			cursor as {
				servers: Record<string, { resume: Array<{ handled_ids?: string[] }> }>;
			}
		).servers[SERVER_A]?.resume[0]?.handled_ids;
	assert.equal(handled(first.cursor("messages"))?.length, 50);
	assert.deepEqual(
		handled(second.cursor("messages")),
		handled(first.cursor("messages")),
	);

	const third = harness(fakeDiscord({ respond }), ["messages"], {
		messages: second.cursor("messages"),
	});
	await collectDiscordBrowser(third.ctx, fast());
	assert.deepEqual(
		third.of("messages").map((row) => row.id),
		[listing[50]?.id],
	);
	assert.deepEqual(third.skips(), []);
});

test("a lower tied hit on the second page does not hide a higher tied hit", async () => {
	const tied = tiedMessages(3, 3, "ascending");
	const [lower, previous, higher] = tied as [
		RawMessage,
		RawMessage,
		RawMessage,
	];
	const old = messagesBy(OWNER, 1, NOW - 2 * DAY_MS)[0] as RawMessage;
	const first = harness(
		fakeDiscord({
			respond: discordApi({ [SERVER_A]: [previous, lower, old] }),
		}),
		["messages"],
	);
	await collectDiscordBrowser(first.ctx, fast([], { maxMessages: 1 }));
	const fresh = messagesBy(OWNER, 25, NOW - 60_000);
	const listing = [...fresh, lower, higher, previous, old];
	const second = harness(
		fakeDiscord({
			respond: discordApi({ [SERVER_A]: listing }),
		}),
		["messages"],
		{ messages: first.cursor("messages") },
	);
	await collectDiscordBrowser(second.ctx, fast([], { maxRequests: 4 }));
	assert.deepEqual(
		second
			.of("messages")
			.map((row) => String(row.id))
			.sort(),
		[...fresh, higher].map((row) => row.id).sort(),
	);
	const third = harness(
		fakeDiscord({
			respond: discordApi({ [SERVER_A]: listing }),
		}),
		["messages"],
		{ messages: second.cursor("messages") },
	);
	await collectDiscordBrowser(third.ctx, fast());
	assert.deepEqual(
		third
			.of("messages")
			.map((row) => String(row.id))
			.sort(),
		[lower.id, old.id].sort(),
	);
});

test("handled ids outside the saved millisecond force a safe server re-read", async () => {
	const listing = adjacentMessages(3);
	const newest = listing[0] as RawMessage;
	const fake = fakeDiscord({ respond: discordApi({ [SERVER_A]: listing }) });
	const h = harness(fake, ["messages"], {
		messages: {
			servers: {
				[SERVER_A]: {
					newest_id: newest.id,
					age_restricted: true,
					floor_ms: 0,
					until_ms: null,
					resume: [
						{
							max_id: bucketEnd(newest),
							after_id: null,
							handled_ids: [
								(messagesBy(OWNER, 1, NOW - 3 * DAY_MS)[0] as RawMessage).id,
							],
						},
					],
				},
			},
		},
	});
	await collectDiscordBrowser(h.ctx, fast());
	assert.deepEqual(
		h.of("messages").map((row) => row.id),
		listing.map((row) => row.id),
	);
	assert.equal(searches(fake).length, 1);
});

test("the search request itself is bounded to the since and until window", async () => {
	const listing = messagesBy(OWNER, 90, NOW - DAY_MS, DAY_MS);
	const fake = fakeDiscord({ respond: discordApi({ [SERVER_A]: listing }) });
	const since = new Date(NOW - 60 * DAY_MS).toISOString();
	const until = new Date(NOW - 30 * DAY_MS).toISOString();
	const h = harness(fake, ["messages"], {}, { timeRange: { since, until } });
	await collectDiscordBrowser(h.ctx, fast());
	const [first] = searches(fake);
	const query = new URL(first?.path ?? "", ORIGIN).searchParams;
	assert.ok(BigInt(query.get("min_id") ?? "0") > 0n);
	assert.ok(
		BigInt(query.get("min_id") ?? "0") <= BigInt(flake(Date.parse(since))),
	);
	assert.ok(
		BigInt(query.get("max_id") ?? "0") >= BigInt(flake(Date.parse(until))) - 1n,
	);
	assert.ok(
		BigInt(query.get("max_id") ?? "0") <= BigInt(flake(Date.parse(until))),
	);
	for (const record of h.of("messages")) {
		const ms = Date.parse(String(record.timestamp));
		assert.ok(ms >= Date.parse(since) && ms < Date.parse(until));
	}
	assert.ok(h.of("messages").length > 0);
});

type Cursors = {
	servers: Record<string, { newest_id: string; resume?: unknown[] }>;
};
const cursorsOf = (h: ReturnType<typeof harness>) =>
	(h.cursor("messages") as Cursors).servers;

test("messages in age-restricted channels are collected, also below a head an older walk proved without them", async () => {
	const listing = messagesBy(OWNER, 4);
	const restricted = new Set([listing[1]?.id, listing[3]?.id]);
	// Discord leaves age-restricted channels out unless include_nsfw is true.
	const respond: Responder = (path, call) =>
		discordApi({
			[SERVER_A]: path.includes("&include_nsfw=true")
				? listing
				: listing.filter((message) => !restricted.has(message.id)),
		})(path, call);
	const older = {
		owner_id: OWNER,
		queue: [SERVER_A],
		servers: {
			[SERVER_A]: { newest_id: listing[0]?.id, floor_ms: 0, until_ms: null },
		},
	};
	for (const state of [{}, { messages: older }]) {
		const h = harness(fakeDiscord({ respond }), ["messages"], state);
		await collectDiscordBrowser(h.ctx, fast());
		assert.deepEqual(
			h.of("messages").map((record) => record.id),
			listing.map((message) => message.id),
		);
		assert.deepEqual(h.skips(), []);
	}
});

/** A server whose index holds only `indexed` while Discord is building it. */
const indexingApi = (all: RawMessage[], indexed: RawMessage[]): Responder => {
	const respond = discordApi({ [SERVER_A]: indexed });
	return (path, call) => {
		const answer = respond(path, call);
		return path.includes("/messages/search")
			? {
					...answer,
					body: {
						...(answer.body as object),
						doing_deep_historical_index: all.length > indexed.length,
					},
				}
			: answer;
	};
};

test("a server Discord is still indexing is not recorded as complete, and the next run reads the rest", async () => {
	const all = messagesBy(OWNER, 40);
	const first = harness(
		fakeDiscord({ respond: indexingApi(all, all.slice(0, 10)) }),
		["messages"],
	);
	await collectDiscordBrowser(first.ctx, fast());
	assert.equal(first.of("messages").length, 10);
	assert.equal(cursorsOf(first)[SERVER_A], undefined);
	assert.deepEqual(
		first.skips().map((skip) => skip.reason),
		["discord_run_limit_deferred"],
	);
	assert.match(
		first.skips()[0]?.message ?? "",
		/still preparing the search of 1 server, so messages from there may be missing/,
	);
	assertUserFacingProgress(first.messages);

	const second = harness(
		fakeDiscord({ respond: indexingApi(all, all) }),
		["messages"],
		{ messages: first.cursor("messages") },
	);
	await collectDiscordBrowser(second.ctx, fast());
	assert.equal(second.of("messages").length, 40);
	assert.equal(cursorsOf(second)[SERVER_A]?.newest_id, all[0]?.id);
	assert.deepEqual(second.skips(), []);
});

test("a known server that starts indexing again keeps its proven head", async () => {
	const all = messagesBy(OWNER, 6);
	const first = harness(
		fakeDiscord({ respond: discordApi({ [SERVER_A]: all.slice(3) }) }),
		["messages"],
	);
	await collectDiscordBrowser(first.ctx, fast());
	// Of three new messages, the index holds only the newest.
	const partIndexed = [all[0] as RawMessage, ...all.slice(3)];
	const second = harness(
		fakeDiscord({ respond: indexingApi(all, partIndexed) }),
		["messages"],
		{ messages: first.cursor("messages") },
	);
	await collectDiscordBrowser(second.ctx, fast());
	assert.deepEqual(cursorsOf(second), cursorsOf(first));
	const third = harness(
		fakeDiscord({ respond: indexingApi(all, all) }),
		["messages"],
		{ messages: second.cursor("messages") },
	);
	await collectDiscordBrowser(third.ctx, fast());
	assert.deepEqual(
		unseen(third, all.slice(3)).map((record) => record.id),
		all.slice(0, 3).map((message) => message.id),
	);
});

test("a walk over several runs that met an unfinished index is walked again, not recorded as complete", async () => {
	const all = messagesBy(OWNER, 60);
	const first = harness(
		fakeDiscord({
			respond: indexingApi(
				all,
				all.filter((_, index) => index !== 5),
			),
		}),
		["messages"],
	);
	await collectDiscordBrowser(first.ctx, fast([], { maxMessages: 30 }));
	assert.equal(cursorsOf(first)[SERVER_A]?.resume?.length, 1);
	// Indexing ends before the second run, which finishes the older part.
	const second = harness(
		fakeDiscord({ respond: indexingApi(all, all) }),
		["messages"],
		{ messages: first.cursor("messages") },
	);
	await collectDiscordBrowser(second.ctx, fast());
	assert.equal(cursorsOf(second)[SERVER_A], undefined);
	assert.equal(second.skips().length, 1);
	const third = harness(
		fakeDiscord({ respond: indexingApi(all, all) }),
		["messages"],
		{ messages: second.cursor("messages") },
	);
	await collectDiscordBrowser(third.ctx, fast());
	assert.ok(third.of("messages").some((record) => record.id === all[5]?.id));
	assert.deepEqual(third.skips(), []);
});

test("an edit made after collection replaces the stored text", async () => {
	const listing = messagesBy(OWNER, 3);
	const first = harness(
		fakeDiscord({ respond: discordApi({ [SERVER_A]: listing }) }),
		["messages"],
	);
	await collectDiscordBrowser(first.ctx, fast());
	const edited = listing.map((message, index) =>
		index === 1
			? {
					...message,
					content: "Synthetic edit",
					edited_timestamp: "2026-09-30T12:00:00.000Z",
				}
			: message,
	);
	const fake = fakeDiscord({ respond: discordApi({ [SERVER_A]: edited }) });
	const second = harness(fake, ["messages"], {
		messages: first.cursor("messages"),
	});
	await collectDiscordBrowser(second.ctx, fast());
	const stored = second
		.of("messages")
		.find((record) => record.id === listing[1]?.id);
	assert.equal(stored?.content, "Synthetic edit");
	assert.equal(stored?.edited_timestamp, "2026-09-30T12:00:00.000Z");
	assert.equal(searches(fake).length, 1);
	assert.deepEqual(cursorsOf(second), cursorsOf(first));
	// Only new messages are counted as saved.
	assert.ok(
		second.messages.some(
			(message) =>
				message.type === "PROGRESS" &&
				message.message === "Finished reading Discord: 0 messages saved",
		),
	);
});

test("the re-read for edits stops after a week or 100 messages, and never leaves work behind", async () => {
	const rerun = async (
		listing: RawMessage[],
		options: DiscordCollectOptions = {},
		override?: (path: string) => Answer | undefined,
	) => {
		const first = harness(
			fakeDiscord({ respond: discordApi({ [SERVER_A]: listing }) }),
			["messages"],
		);
		await collectDiscordBrowser(first.ctx, fast());
		const fake = fakeDiscord({
			respond: discordApi({ [SERVER_A]: listing }, override),
		});
		const second = harness(fake, ["messages"], {
			messages: first.cursor("messages"),
		});
		await collectDiscordBrowser(second.ctx, fast([], options));
		assert.deepEqual(second.skips(), []);
		assert.deepEqual(cursorsOf(second), cursorsOf(first));
		return searches(fake).length;
	};
	const hour = 60 * 60_000;
	// 300 messages in five hours: the count ends it.
	assert.equal(await rerun(messagesBy(OWNER, 300)), 4);
	// One every four hours: 42 fall in the week, so the second page ends it.
	assert.equal(await rerun(messagesBy(OWNER, 90, NOW, 4 * hour)), 2);
	// One a day: the first page already goes back further than a week.
	assert.equal(await rerun(messagesBy(OWNER, 90, NOW, 24 * hour)), 1);
	// The request limit and a refusal end the re-read, not the server.
	assert.equal(await rerun(messagesBy(OWNER, 300), { maxRequests: 4 }), 2);
	assert.equal(
		await rerun(messagesBy(OWNER, 300), {}, (path) =>
			path.includes("offset=25")
				? { status: 403, body: { message: "Missing Access", code: 50_001 } }
				: undefined,
		),
		2,
	);
});

test("a round that completes as the message budget runs out says no servers are left", async () => {
	// 30 servers of 200 messages each: five servers fill a run's budget, so
	// the sixth run reads the last five and runs out exactly as the round
	// completes, before the repeats behind them in the queue.
	const ids = manyServers(30);
	const api = discordApi(
		Object.fromEntries(ids.map((id) => [id, messagesBy(OWNER, 200)])),
	);
	const { runs } = await dailySyncs(6, api);
	assert.deepEqual(
		runs.map(({ left }) => left.length > 0),
		[true, true, true, true, true, false],
	);
	assert.ok(
		!runs
			.at(-1)
			?.lines.some((line) => /left for the next run|continues where/u.test(line)),
		"the round-ending run does not defer to the next run",
	);
	const searched = new Set(runs.flatMap(({ searched }) => [...searched]));
	assert.deepEqual([...searched].sort(), [...ids].sort());
});

test("a message deleted between two pages does not hide the one after it", async () => {
	const all = messagesBy(OWNER, 50);
	let listed = all;
	const fake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: all }, (path) => {
			const url = new URL(path, ORIGIN);
			if (!url.pathname.endsWith("/messages/search")) return undefined;
			const offset = Number(url.searchParams.get("offset"));
			// One message of the first page is deleted after that page is read.
			if (offset > 0) listed = all.filter((message) => message !== all[3]);
			return {
				status: 200,
				body: {
					total_results: listed.length,
					messages: listed
						.slice(offset, offset + SEARCH_PAGE)
						.map((message) => [message]),
				},
			};
		}),
	});
	const h = harness(fake, ["messages"]);
	await collectDiscordBrowser(h.ctx, fast());
	// The deleted one was already read; every other one is read once.
	assert.equal(h.of("messages").length, 50);
	assert.equal(new Set(h.of("messages").map((record) => record.id)).size, 50);
	assert.deepEqual(
		searches(fake).map((call) => call.path.split("offset=")[1]),
		["0", "25", "24"],
	);
});

// The one that cannot be read ends the first page, alone or before a readable one.
for (const [at, deleted] of [[24, 1], [23, 2]] as const) {
	test(`a message that cannot be read is counted once when a page is read again: number ${at}`, async () => {
		const all = messagesBy(OWNER, 60);
		let listed = all;
		const fake = fakeDiscord({ respond: discordApi({ [SERVER_A]: all }, (path) => {
			const url = new URL(path, ORIGIN);
			if (!url.pathname.endsWith("/messages/search")) return undefined;
			const offset = Number(url.searchParams.get("offset"));
			// Messages not read yet are deleted after the first page.
			if (offset > 0) listed = all.filter((_, index) => index < 40 || index >= 40 + deleted);
			return ok({
				total_results: listed.length,
				messages: listed.slice(offset, offset + SEARCH_PAGE)
					.map((message) => message === all[at] ? [{ hit: true }] : [message]),
			});
		}) });
		const h = harness(fake, ["messages"], {}, { collectionMode: "incremental" });
		const lines = await captureDiagnostics(() => collectDiscordBrowser(h.ctx, fast()));
		assert.equal(lines.filter((line) => line.includes("search_hits_unreadable")).length, 1);
		const saved = h.cursor("messages") as { servers: Record<string, { repair?: { unreadable?: number }[] }> };
		assert.deepEqual(saved.servers[SERVER_A]?.repair?.map((range) => range.unreadable), [1]);
	});
}

test("a server entry that cannot be read keeps the saved places and is said", async () => {
	const servers = {
		[SERVER_A]: messagesBy(OWNER, 3),
		[SERVER_B]: messagesBy(OWNER, 2),
	};
	const first = harness(fakeDiscord({ respond: discordApi(servers) }));
	await collectDiscordBrowser(first.ctx, fast());
	const places = (h: ReturnType<typeof harness>) =>
		(h.cursor("messages") as { servers: Record<string, unknown> }).servers;
	const second = harness(
		fakeDiscord({
			respond: discordApi(servers, (path) =>
				path === "/users/@me/guilds"
					? ok([{ id: SERVER_A, name: "Synthetic" }, { name: "Synthetic" }])
					: undefined,
			),
		}),
		ALL,
		{ messages: first.cursor("messages") },
	);
	await collectDiscordBrowser(second.ctx, fast());
	// With no new position sent, the app keeps the one it has.
	const kept = second.cursor("messages") ? second : first;
	assert.deepEqual(places(kept)[SERVER_B], places(first)[SERVER_B]);
	assert.match(
		JSON.stringify(second.messages),
		/1 server in your Discord list could not be read/,
	);
	assert.ok(
		second
			.skips()
			.some((skip) =>
				String(skip.message).includes(
					"1 Discord server could not be read",
				),
			),
	);
});

test("with a server entry that stays unreadable, a full refresh still reads old messages again", async () => {
	const listing = messagesBy(OWNER, 60, NOW - DAY_MS, DAY_MS);
	const answer = (messages: typeof listing) =>
		fakeDiscord({
			respond: discordApi({ [SERVER_A]: messages }, (path) =>
				path === "/users/@me/guilds"
					? ok([{ id: SERVER_A, name: "Synthetic" }, { name: "Synthetic" }])
					: undefined,
			),
		});
	const refresh = { collectionMode: "full_refresh" } as const;
	const first = harness(answer(listing), ALL, {}, refresh);
	await collectDiscordBrowser(first.ctx, fast());
	const edited = listing.map((message, index) =>
		index === 55
			? { ...message, edited_timestamp: "2026-09-30T12:00:00.000Z" }
			: message,
	);
	const second = harness(
		answer(edited),
		ALL,
		{ messages: first.cursor("messages") },
		refresh,
	);
	await collectDiscordBrowser(second.ctx, fast());
	assert.equal(
		second.of("messages").find((record) => record.id === listing[55]?.id)
			?.edited_timestamp,
		"2026-09-30T12:00:00.000Z",
	);
	const said = second.messages.filter(
		(message) => "stream" in message && message.stream === "messages",
	);
	assert.ok(
		said.some((message) =>
			/1 server in your Discord list could not be read/u.test(
				JSON.stringify(message),
			),
		),
	);
});

test("a full refresh of the desktop app keeps the messages of a server whose entry it cannot read", async () => {
	const inA = messagesBy(OWNER, 3);
	const inB = messagesBy(OWNER, 2, NOW - 2 * DAY_MS);
	const servers = { [SERVER_A]: inA, [SERVER_B]: inB };
	let entryUnreadable = false;
	const notices: EmittedMessage[][] = [];
	const ids = (messages: typeof inA) => messages.map(({ id }) => id).sort();
	const { syncs } = await runSyncs({
		host: desktop,
		manifest: JSON.parse(
			readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
		),
		validateRecord,
		streams: ["messages"],
		collect: async (ctx) => {
			const sent: EmittedMessage[] = [];
			notices.push(sent);
			await collectDiscordBrowser(
				{
					...ctx,
					page: fakeDiscord({
						respond: discordApi(servers, (path) =>
							entryUnreadable && path === "/users/@me/guilds"
								? ok([{ id: SERVER_A, name: "Synthetic" }, { name: "Synthetic" }])
								: undefined,
						),
					}).page,
					emit: async (message: EmittedMessage) => {
						if (message.type === "SKIP_RESULT") sent.push(message);
						await ctx.emit(message);
					},
				} as unknown as DiscordCollectContext,
				fast(),
			);
		},
		fullRefresh: [1, 2, 3],
		changes: {
			2: () => {
				entryUnreadable = true;
			},
			4: () => {
				inA.push(...messagesBy(OWNER, 1, NOW - 1000));
			},
		},
		rows: () => ({ messages: ids([...inA, ...inB]) }),
		maxSyncs: 4,
	});
	assert.deepEqual(notices[0], [], "a healthy account gets no notice");
	for (const sync of [1, 2]) {
		assert.deepEqual(
			syncs[sync]?.keys.messages?.sort(),
			ids([...inA.slice(0, 3), ...inB]),
			`sync ${sync + 1}`,
		);
	}
	assert.deepEqual(syncs[3]?.keys.messages?.sort(), ids([...inA, ...inB]));
});

test("an unreadable server and an unreadable message have separate counts", async () => {
	const all = messagesBy(OWNER, 4);
	const fake = fakeDiscord({
		respond: discordApi({ [SERVER_A]: all }, (path) => {
			if (path === "/users/@me/guilds") return ok([{ id: SERVER_A }, {}]);
			if (!path.includes("/messages/search")) return undefined;
			return ok({
				total_results: all.length,
				messages: all.map((row, index) => index === 1 ? [{ hit: true }] : [row]),
			});
		}),
	});
	const h = harness(fake, ["messages"]);
	await collectDiscordBrowser(h.ctx, fast());
	assert.ok(h.skips().some((skip) =>
		String(skip.message).includes("1 server and 1 message")));
});

test("a stop notice includes unreadable servers and messages still owed", async () => {
	const all = messagesBy(OWNER, 4);
	const run = async (state: Record<string, unknown>, stopped: boolean) => {
		const fake = fakeDiscord({
			respond: discordApi({ [SERVER_A]: all }, (path) => {
				if (path === "/users/@me/guilds") return ok(stopped ? [{ id: SERVER_A }, {}] : [{ id: SERVER_A }, {}, {}]);
				if (!path.includes("/messages/search")) return undefined;
				if (stopped) return { status: 429, body: { retry_after: 60, global: true } };
				return ok({ total_results: all.length,
					messages: all.map((row, i) => i === 1 ? [{ hit: true }] : [row]) });
			}),
		});
		const h = harness(fake, ["messages"], state);
		await collectDiscordBrowser(h.ctx, fast());
		return h;
	};
	const first = await run({}, false);
	assert.ok(first.skips().some((skip) => String(skip.message).includes("2 servers and 1 message")));
	const next = await run({ messages: first.cursor("messages") }, true);
	assert.ok(next.skips().some((skip) => skip.reason === "discord_rate_limited" &&
		String(skip.message).includes("1 server and 1 message")), JSON.stringify(next.skips()));
});
