// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { test } from "node:test";
import type {
	CollectContext,
	EmittedMessage,
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collect, itemRecord } from "./index.ts";

/** Build a real CollectContext — same protocol shape runConnector() builds. */
function makeContext({
	credentials,
	state = { libraries: {}, items: {} },
	streams,
}: {
	readonly credentials: Record<string, string>;
	readonly state?: Record<string, unknown>;
	readonly streams: readonly StreamScope[];
}): {
	readonly ctx: CollectContext;
	readonly messages: EmittedMessage[];
	readonly records: Array<{ data: RecordData; stream: string }>;
} {
	const messages: EmittedMessage[] = [];
	const records: Array<{ data: RecordData; stream: string }> = [];
	return {
		messages,
		records,
		ctx: {
			assist: () => Promise.resolve("asst_test"),
			capture: null,
			completeAssistance: () => Promise.resolve(),
			credentials,
			detailGaps: [],
			emit: (msg) => {
				messages.push(msg);
				return Promise.resolve();
			},
			emitRecord: (stream, data) => {
				records.push({ data, stream });
				return Promise.resolve();
			},
			emittedAt: "2026-06-11T00:00:00.000Z",
			progress: (message, extra = {}) => {
				messages.push({ type: "PROGRESS", message, ...extra });
				return Promise.resolve();
			},
			requested: new Map(streams.map((stream) => [stream.name, stream])),
			requestDetailGapPage: () => Promise.resolve([]),
			scope: { streams },
			sendInteraction: () =>
				Promise.resolve({
					request_id: "int_test",
					status: "cancelled",
					type: "INTERACTION_RESPONSE",
				}),
			state,
		},
	};
}

// Fake Jellyfin HTTP server for end-to-end testing
class FakeJellyfinServer {
	private server: any;
	private port = 0;
	private readonly requestLog: Array<{
		method: string;
		path: string;
		headers: Record<string, string>;
	}> = [];
	private responseMode:
		| "normal"
		| "missing_total"
		| "malformed_total"
		| "decreasing_total"
		| "oversized"
		| "no_content_length"
		| "impossible_playback_dates"
		| "mixed_playback_dates"
		| "valid_playback_dates"
		| "repeated_page" = "normal";

	start(): Promise<string> {
		return new Promise((resolve, reject) => {
			this.server = createServer(
				(req: IncomingMessage, res: ServerResponse) => {
					const path = req.url || "";
					const headers: Record<string, string> = {};
					for (const [key, value] of Object.entries(req.headers)) {
						if (typeof value === "string") {
							headers[key] = value;
						} else if (Array.isArray(value) && value[0] !== undefined) {
							headers[key] = value[0];
						}
					}

					this.requestLog.push({
						method: req.method || "GET",
						path,
						headers,
					});

					// Assert API key never in query params (should be in header)
					if (path.includes("api_key=")) {
						res.writeHead(400);
						res.end(
							JSON.stringify({ error: "API key must not be in query params" }),
						);
						return;
					}

					// Jellyfin serves its REST API at the root, NOT under /api/ — a request
					// path with that prefix indicates the connector regressed to hitting a
					// URL shape that doesn't exist on a real Jellyfin server (404).
					if (path.startsWith("/api/")) {
						res.writeHead(404);
						res.end("Not found");
						return;
					}

					// Auth probe
					if (path === "/System/Info") {
						if (!headers["x-emby-token"]) {
							res.writeHead(401);
							res.end("Unauthorized");
							return;
						}
						res.writeHead(200);
						res.end(
							JSON.stringify({
								Id: "test-server-id",
								ServerName: "Test Jellyfin",
								Version: "10.11.11",
							}),
						);
						return;
					}

					// User endpoint
					if (path === "/Users") {
						if (!headers["x-emby-token"]) {
							res.writeHead(401);
							res.end("Unauthorized");
							return;
						}
						res.writeHead(200);
						res.end(
							JSON.stringify([
								{
									Id: "test-user-123",
									Name: "TestUser",
								},
							]),
						);
						return;
					}

					// Libraries endpoint
					if (path === "/Users/test-user-123/Views") {
						if (!headers["x-emby-token"]) {
							res.writeHead(401);
							res.end("Unauthorized");
							return;
						}
						res.writeHead(200);
						res.end(
							JSON.stringify({
								Items: [
									{
										Id: "lib1",
										Name: "Movies",
										CollectionType: "movies",
										PrimaryImageTag: "tag1",
									},
								],
							}),
						);
						return;
					}

					// Items endpoints with pagination
					if (path.includes("/Users/test-user-123/Items")) {
						if (!headers["x-emby-token"]) {
							res.writeHead(401);
							res.end("Unauthorized");
							return;
						}

						const url = new URL(path, `http://localhost:${this.port}`);
						const startIndex = Number.parseInt(
							url.searchParams.get("StartIndex") || "0",
							10,
						);

						// Test: missing TotalRecordCount
						if (this.responseMode === "missing_total") {
							res.writeHead(200, { "Content-Type": "application/json" });
							res.end(
								JSON.stringify({ Items: [{ Id: "item-1", Name: "Item 1" }] }),
							);
							return;
						}

						// Test: malformed TotalRecordCount (string instead of number)
						if (this.responseMode === "malformed_total") {
							res.writeHead(200, { "Content-Type": "application/json" });
							res.end(
								JSON.stringify({
									Items: [{ Id: "item-1", Name: "Item 1" }],
									TotalRecordCount: "not_a_number",
								}),
							);
							return;
						}

						// Test: decreasing TotalRecordCount
						if (this.responseMode === "decreasing_total") {
							// Page 1: claim 1000 items total
							// Page 2: decrease to 600 items total (invalid, should fail)
							const total = startIndex === 0 ? 1000 : 600;
							const items = Array.from({ length: 500 }, (_, i) => ({
								Id: `item-${startIndex + i}`,
								Name: `Item ${startIndex + i}`,
							}));
							res.writeHead(200, { "Content-Type": "application/json" });
							res.end(
								JSON.stringify({ Items: items, TotalRecordCount: total }),
							);
							return;
						}

						// Test: oversized response (claim large Content-Length without sending it)
						if (this.responseMode === "oversized") {
							res.writeHead(200, {
								"Content-Length": String(100 * 1024 * 1024 + 1),
							}); // 100MB + 1
							res.end(JSON.stringify({ Items: [] }));
							return;
						}

						// Test: no Content-Length header (client should handle gracefully)
						if (this.responseMode === "no_content_length") {
							// Most servers send Content-Length, but some don't
							res.writeHead(200, { "Content-Type": "application/json" });
							res.end(
								JSON.stringify({
									Items: [{ Id: "item-1", Name: "Item 1" }],
									TotalRecordCount: 1,
								}),
							);
							return;
						}

						// Test: repeated page (same items returned multiple times, huge claimed count)
						if (this.responseMode === "repeated_page") {
							// Always return same 500 items regardless of StartIndex (infinite loop on huge claimed total)
							const items = Array.from({ length: 500 }, () => ({
								Id: "item-1",
								Name: "Item 1",
							}));
							res.writeHead(200, { "Content-Type": "application/json" });
							res.end(
								JSON.stringify({ Items: items, TotalRecordCount: 999_999_999 }),
							); // Claims 1 billion
							return;
						}

						if (
							this.responseMode === "mixed_playback_dates" ||
							this.responseMode === "impossible_playback_dates" ||
							this.responseMode === "valid_playback_dates"
						) {
							const dates = [
								this.responseMode === "impossible_playback_dates"
									? "2026-02-28T12:00:00Z"
									: "2026-06-10T20:00:00.000Z",
								this.responseMode === "mixed_playback_dates"
									? "not-a-date"
									: this.responseMode === "impossible_playback_dates"
										? "2026-02-30T12:00:00Z"
										: "2026-06-11T20:00:00.000Z",
							];
							const items = dates.map((date, i) => ({
								Id: `playback-${i}`,
								Name: `Playback ${i}`,
								UserData: { Played: true, LastPlayedDate: date },
							}));
							res.writeHead(200, { "Content-Type": "application/json" });
							res.end(
								JSON.stringify({
									Items: items,
									TotalRecordCount: items.length,
								}),
							);
							return;
						}

						// Normal mode
						if (startIndex === 0) {
							const items = Array.from({ length: 50 }, (_, i) => ({
								Id: `item-${i}`,
								Name: `Item ${i}`,
								Type: "Movie",
								UserData: { PlayCount: 0, Played: false },
							}));
							res.writeHead(200);
							res.end(JSON.stringify({ Items: items, TotalRecordCount: 100 }));
						} else if (startIndex === 50) {
							const items = Array.from({ length: 50 }, (_, i) => ({
								Id: `item-${50 + i}`,
								Name: `Item ${50 + i}`,
								Type: "Movie",
								UserData: { PlayCount: 0, Played: false },
							}));
							res.writeHead(200);
							res.end(JSON.stringify({ Items: items, TotalRecordCount: 100 }));
						} else {
							res.writeHead(200);
							res.end(JSON.stringify({ Items: [], TotalRecordCount: 100 }));
						}
						return;
					}

					// 404 for unknown endpoints
					res.writeHead(404);
					res.end("Not found");
				},
			);

			this.server.listen(0, "127.0.0.1", () => {
				this.port = (this.server.address() as any).port;
				resolve(`http://127.0.0.1:${this.port}`);
			});

			this.server.on("error", reject);
		});
	}

	stop(): Promise<void> {
		return new Promise((resolve, reject) => {
			if (this.server) {
				this.server.close((err: any) => (err ? reject(err) : resolve()));
			} else {
				resolve();
			}
		});
	}

	getRequestLog() {
		return this.requestLog;
	}

	setResponseMode(mode: typeof this.responseMode) {
		this.responseMode = mode;
	}
}

test("e2e: header auth (X-Emby-Token) and no query param credentials", async () => {
	const server = new FakeJellyfinServer();
	const baseUrl = await server.start();

	try {
		const { ctx, records } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-secret-key-12345" },
			streams: [{ name: "libraries" }],
		});

		await collect(ctx);

		const libraryRecords = records.filter((r) => r.stream === "libraries");
		assert.equal(libraryRecords.length, 1, "Should emit 1 library");

		const requests = server.getRequestLog();

		// Assert no API key in any request URL
		for (const req of requests) {
			assert(
				!req.path.includes("api_key="),
				`Request should not contain api_key query param: ${req.path}`,
			);
			assert(
				!req.path.includes("test-secret-key"),
				`Request should not expose secret: ${req.path}`,
			);
		}

		// Regression guard: Jellyfin serves its REST API at the root, not under
		// /api/. A prior version of this connector prefixed every request path
		// with /api/, which 404s against a real server; the fake server above
		// only serves the real (unprefixed) paths, so this also fails naturally
		// if the prefix regresses — this assertion makes the failure legible.
		for (const req of requests) {
			assert(
				!req.path.startsWith("/api/"),
				`Request path must not be prefixed with /api/: ${req.path}`,
			);
		}

		// Assert X-Emby-Token header is present
		const authHeader = requests.find((r) => r.headers["x-emby-token"]);
		assert.ok(
			authHeader,
			"At least one request should have X-Emby-Token header",
		);
		assert.equal(
			authHeader.headers["x-emby-token"],
			"test-secret-key-12345",
			"Header should contain correct secret",
		);

		// Jellyfin 12 rejects X-Emby-Token (401) and reads the token only from
		// the Authorization header, so every data request carries both forms.
		for (const req of requests) {
			assert.equal(
				req.headers.authorization,
				'MediaBrowser Token="test-secret-key-12345"',
				`Request should carry the MediaBrowser Authorization token: ${req.path}`,
			);
		}
	} finally {
		await server.stop();
	}
});

test("one unreadable last-played date keeps the rest of the page", async () => {
	const server = new FakeJellyfinServer();
	const baseUrl = await server.start();
	try {
		const verifyMode = async (
			mode: "mixed_playback_dates" | "valid_playback_dates",
			expectedLastPlayedDate: string | null,
			expectNotice: boolean,
		) => {
			server.setResponseMode(mode);
			const { ctx, messages, records } = makeContext({
				credentials: { base_url: baseUrl, secret: "test-secret-key-12345" },
				streams: [{ name: "items" }],
			});
			const collectionError = await collect(ctx).then(
				() => null,
				(error: unknown) => error,
			);
			assert.equal(
				collectionError,
				null,
				"a bad playback date must not stop the item list",
			);
			const items = records
				.filter((r) => r.stream === "items")
				.map((r) => r.data);
			assert.deepEqual(
				items.map((item) => item.last_played_date),
				["2026-06-10T20:00:00.000Z", expectedLastPlayedDate],
			);
			assert.deepEqual(
				items.map((item) => item.played),
				[true, true],
			);
			const notice = messages.some(
				(m) => m.type === "PROGRESS" && /1 unreadable playback/.test(m.message),
			);
			assert.equal(notice, expectNotice);
		};
		await verifyMode("mixed_playback_dates", null, true);
		await verifyMode("valid_playback_dates", "2026-06-11T20:00:00.000Z", false);
	} finally {
		await server.stop();
	}
});

test("an impossible last-played date is unreadable, not moved to another day", async () => {
	const server = new FakeJellyfinServer();
	const baseUrl = await server.start();
	try {
		server.setResponseMode("impossible_playback_dates");
		const { ctx, messages, records } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-secret-key-12345" },
			streams: [{ name: "items" }],
		});
		await collect(ctx);
		const items = records.filter((record) => record.stream === "items");
		assert.deepEqual(
			items.map(({ data }) => data.last_played_date),
			["2026-02-28T12:00:00.000Z", null],
		);
		assert.ok(
			messages.some(
				(m) => m.type === "PROGRESS" && /1 unreadable playback/.test(m.message),
			),
		);
	} finally {
		await server.stop();
	}
});

test("e2e: items coverage declares the server-reported TotalRecordCount as the denominator", async () => {
	const server = new FakeJellyfinServer();
	const baseUrl = await server.start();

	try {
		const { ctx, messages, records } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-secret-key-12345" },
			streams: [{ name: "items" }],
		});

		await collect(ctx);

		const coverage = messages.find(
			(
				message,
			): message is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
				message.type === "DETAIL_COVERAGE" && message.stream === "items",
		);
		assert.ok(coverage, "expected items DETAIL_COVERAGE");
		assert.equal(coverage.state_stream, "items");
		// The denominator is the server's own inventory size, not the emit count:
		// the fake server reports 100 and serves 100 across two pages.
		assert.equal(coverage.considered, 100);
		assert.equal(coverage.covered, 100);
		assert.equal(
			coverage.covered,
			records.filter((r) => r.stream === "items").length,
		);
		assert.deepEqual(coverage.required_keys, []);
		assert.deepEqual(coverage.hydrated_keys, []);
	} finally {
		await server.stop();
	}
});

test("e2e: libraries coverage declares enumerated count as full-scan denominator", async () => {
	const server = new FakeJellyfinServer();
	const baseUrl = await server.start();

	try {
		const { ctx, messages, records } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-secret-key-12345" },
			streams: [{ name: "libraries" }],
		});

		await collect(ctx);

		const coverage = messages.find(
			(
				message,
			): message is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
				message.type === "DETAIL_COVERAGE" && message.stream === "libraries",
		);
		assert.ok(coverage, "expected libraries DETAIL_COVERAGE");
		assert.equal(coverage.state_stream, "libraries");
		// The denominator is the count of enumerated libraries from Views API.
		// The fake server returns 1 library, so considered and covered are both 1.
		assert.equal(coverage.considered, 1);
		assert.equal(coverage.covered, 1);
		assert.deepEqual(coverage.required_keys, []);
		assert.deepEqual(coverage.hydrated_keys, []);
		// Verify at least one library record was emitted
		assert.ok(
			records.filter((r) => r.stream === "libraries").length > 0,
			"Should emit at least 1 library",
		);
	} finally {
		await server.stop();
	}
});

test("e2e: libraries coverage with zero enumerated libraries", async () => {
	// Server that returns empty Views array
	const emptyLibraryServer = new (class {
		private server: any;
		private port = 0;

		start(): Promise<string> {
			return new Promise((resolve, reject) => {
				this.server = createServer(
					(req: IncomingMessage, res: ServerResponse) => {
						const path = req.url || "";

						if (path === "/System/Info") {
							res.writeHead(200);
							res.end(
								JSON.stringify({
									Id: "test",
									ServerName: "Test",
									Version: "10.11.11",
								}),
							);
							return;
						}

						if (path === "/Users") {
							res.writeHead(200);
							res.end(JSON.stringify([{ Id: "user-123", Name: "Test" }]));
							return;
						}

						// Empty Views
						if (path === "/Users/user-123/Views") {
							res.writeHead(200);
							res.end(JSON.stringify({ Items: [] }));
							return;
						}

						res.writeHead(404);
						res.end();
					},
				);

				this.server.listen(0, "127.0.0.1", () => {
					this.port = (this.server.address() as any).port;
					resolve(`http://127.0.0.1:${this.port}`);
				});

				this.server.on("error", reject);
			});
		}

		stop(): Promise<void> {
			return new Promise((resolve, reject) => {
				if (this.server) {
					this.server.close((err: any) => (err ? reject(err) : resolve()));
				} else {
					resolve();
				}
			});
		}
	})();

	const baseUrl = await emptyLibraryServer.start();

	try {
		const { ctx, messages, records } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "libraries" }],
		});

		await collect(ctx);

		const coverage = messages.find(
			(
				message,
			): message is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
				message.type === "DETAIL_COVERAGE" && message.stream === "libraries",
		);
		assert.ok(
			coverage,
			"expected libraries DETAIL_COVERAGE for empty enumeration",
		);
		assert.equal(coverage.considered, 0, "Zero libraries = considered 0");
		assert.equal(coverage.covered, 0, "Zero libraries = covered 0");
		// Verify no library records were emitted
		assert.equal(
			records.filter((r) => r.stream === "libraries").length,
			0,
			"Should emit no libraries",
		);
	} finally {
		await emptyLibraryServer.stop();
	}
});

test("e2e: SSRF protection via origin constraint", async () => {
	const server = new FakeJellyfinServer();
	const baseUrl = await server.start();

	try {
		const { ctx, records } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "libraries" }],
		});

		await collect(ctx);

		assert.ok(
			records.length > 0,
			"Should successfully fetch with origin-constrained requests",
		);
	} finally {
		await server.stop();
	}
});

test("adversarial: base URL with userinfo is rejected", async () => {
	const malformedUrl = "http://user:pass@127.0.0.1:8096";

	let threwError = false;

	const { ctx } = makeContext({
		credentials: { base_url: malformedUrl, secret: "test-key" },
		streams: [{ name: "libraries" }],
	});

	try {
		await collect(ctx);
	} catch (e) {
		threwError = true;
		const msg = (e as any).message || String(e);
		assert.ok(msg.includes("userinfo"), `Expected userinfo error, got: ${msg}`);
	}

	assert.ok(threwError, "Should reject base URL with userinfo");
});

test("adversarial: missing TotalRecordCount fails closed", async () => {
	const server = new FakeJellyfinServer();
	server.setResponseMode("missing_total");
	const baseUrl = await server.start();

	try {
		let threwError = false;

		const { ctx } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "items" }],
		});

		await collect(ctx).catch(() => {
			threwError = true;
		});

		assert.ok(threwError, "Should fail closed on missing TotalRecordCount");
	} finally {
		await server.stop();
	}
});

test("adversarial: malformed TotalRecordCount (string) fails closed", async () => {
	const server = new FakeJellyfinServer();
	server.setResponseMode("malformed_total");
	const baseUrl = await server.start();

	try {
		let threwError = false;

		const { ctx } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "items" }],
		});

		await collect(ctx).catch(() => {
			threwError = true;
		});

		assert.ok(threwError, "Should fail closed on malformed TotalRecordCount");
	} finally {
		await server.stop();
	}
});

test("a TotalRecordCount that decreases mid-walk ends the library incomplete and retryable, not a failure", async () => {
	const server = new FakeJellyfinServer();
	server.setResponseMode("decreasing_total");
	const baseUrl = await server.start();

	try {
		const { ctx, messages } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "items" }],
		});

		// 1000 reported, then 600: a lower total cannot prove that every item
		// still listed was read, so no checkpoint is written and the run retries.
		await collect(ctx);
		assert.equal(
			messages.some((m) => m.type === "STATE" && m.stream === "items"),
			false,
			"a lower total never checkpoints items",
		);
		assert.ok(
			messages.some(
				(m) =>
					m.type === "SKIP_RESULT" &&
					m.stream === "items" &&
					typeof m.recovery_hint === "object" &&
					m.recovery_hint.retryable === true,
			),
		);
	} finally {
		await server.stop();
	}
});

test("adversarial: oversized Content-Length is rejected before body read", async () => {
	const server = new FakeJellyfinServer();
	server.setResponseMode("oversized");
	const baseUrl = await server.start();

	try {
		let threwError = false;

		const { ctx } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "items" }],
		});

		await collect(ctx).catch(() => {
			threwError = true;
		});

		assert.ok(threwError, "Should reject oversized Content-Length");
	} finally {
		await server.stop();
	}
});

test("e2e: subpath-hosted server (base URL with a path segment) is reachable", async () => {
	// Jellyfin is commonly reverse-proxied under a subpath (e.g. https://host/jellyfin/).
	// Request paths are joined onto the base with new URL(path, base); a leading-slash
	// path (e.g. "/Users") would resolve against the host root and silently drop
	// the "/jellyfin" prefix. This server only answers under /jellyfin/, so the test
	// fails if that prefix gets dropped during path construction.
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const path = req.url || "";

		if (!path.startsWith("/jellyfin/")) {
			res.writeHead(404);
			res.end("Not found");
			return;
		}

		const subpath = path.slice("/jellyfin".length);

		if (subpath === "/System/Info") {
			res.writeHead(200);
			res.end(
				JSON.stringify({ Id: "test", ServerName: "Test", Version: "10.11.11" }),
			);
			return;
		}
		if (subpath === "/Users") {
			res.writeHead(200);
			res.end(JSON.stringify([{ Id: "user-123", Name: "Test" }]));
			return;
		}
		if (subpath === "/Users/user-123/Views") {
			res.writeHead(200);
			res.end(JSON.stringify({ Items: [{ Id: "lib1", Name: "Movies" }] }));
			return;
		}

		res.writeHead(404);
		res.end("Not found");
	});

	const baseUrl: string = await new Promise((resolve, reject) => {
		server.listen(0, "127.0.0.1", () => {
			const address = server.address() as any;
			resolve(`http://127.0.0.1:${address.port}/jellyfin`);
		});
		server.on("error", reject);
	});

	try {
		const { ctx, records } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "libraries" }],
		});

		await collect(ctx);

		const libraryRecords = records.filter((r) => r.stream === "libraries");
		assert.equal(
			libraryRecords.length,
			1,
			"Should reach the subpath-hosted server and emit 1 library",
		);
	} finally {
		await new Promise((resolve) => server.close(() => resolve(undefined)));
	}
});

// There is no total-page ceiling; see the "old fixed page ceiling" test in
// mutation.test.ts and the non-advancing-page tests for the guards that remain.

test("e2e: genres, outside IDs and the picture of an item are collected", async () => {
	// Like Jellyfin, the server adds Genres and ProviderIds only when Fields
	// names them. ImageTags comes with every item.
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		const reply = (body: unknown) => {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (url.pathname === "/System/Info") {
			reply({ Id: "server", ServerName: "Synthetic", Version: "10.11.11" });
		} else if (url.pathname === "/Users") {
			reply([{ Id: "user-1", Name: "Synthetic User" }]);
		} else if (url.pathname.endsWith("/Views")) {
			reply({ Items: [{ Id: "lib1", Name: "Movies" }] });
		} else {
			const fields = (url.searchParams.get("Fields") ?? "").split(",");
			reply({
				Items: [
					{
						Id: "movie-1",
						Name: "Synthetic Movie",
						ImageTags: { Primary: "tag-1" },
						...(fields.includes("Genres") ? { Genres: ["Drama"] } : {}),
						...(fields.includes("ProviderIds")
							? { ProviderIds: { Imdb: "tt0000001" } }
							: {}),
						...(fields.includes("ParentId") ? { ParentId: "folder-1" } : {}),
					},
				],
				TotalRecordCount: 1,
			});
		}
	});
	const baseUrl = await new Promise<string>((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			resolve(
				`http://127.0.0.1:${(server.address() as { port: number }).port}`,
			);
		});
	});
	try {
		const { ctx, records } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "items" }],
		});
		await collect(ctx);
		const item = records.find((r) => r.stream === "items")?.data;
		assert.deepEqual(item?.genres, ["Drama"]);
		assert.deepEqual(item?.provider_ids, { Imdb: "tt0000001" });
		assert.equal(item?.image_url, "/Items/movie-1/Images/Primary?tag=tag-1");
		assert.equal(item?.parent_id, "folder-1");
	} finally {
		await new Promise((resolve) => server.close(() => resolve(undefined)));
	}
});

test("item projection preserves string provider IDs without coercing other values", () => {
	const item = {
		Id: "fixture-item",
		Name: "Synthetic Movie",
		ProviderIds: { Imdb: "tt0000001", Tmdb: 42, Other: null },
	};
	assert.deepEqual(itemRecord(item, "fixture-library").provider_ids, {
		Imdb: "tt0000001",
	});
	assert.equal(
		itemRecord({ ...item, ProviderIds: { Tmdb: 42 } }, "fixture-library")
			.provider_ids,
		null,
	);
});

test("item projection emits an image path only when a primary tag exists", () => {
	const item = { Id: "fixture-item", Name: "Synthetic Movie" };
	assert.equal(itemRecord(item, "fixture-library").image_url, null);
	assert.equal(
		itemRecord(
			{ ...item, ImageTags: { Primary: "fixture-tag" } },
			"fixture-library",
		).image_url,
		"/Items/fixture-item/Images/Primary?tag=fixture-tag",
	);
});

test("e2e: items copies every episode, season, album and track, once each, across pages", async () => {
	// A TV library holding one series with 2 seasons of 3 episodes, a music
	// library holding a folder with one album of 4 tracks, and a second view
	// of the TV library returning the same series again. The fake server
	// mirrors Jellyfin's Items semantics: without Recursive=true only the
	// direct children of ParentId come back, so a top-level-only read emits
	// just the series and the music folder and this test fails. Pages are
	// capped at 2 items however large Limit is, so every library's results
	// span several StartIndex pages.
	interface FakeItem {
		AlbumId?: string;
		Id: string;
		Name: string;
		ParentId: string;
		SeasonId?: string;
		SeriesId?: string;
		Type: string;
	}
	const episode = (n: number, season: number): FakeItem => ({
		Id: `episode-${n}`,
		Name: `Episode ${n}`,
		ParentId: `season-${season}`,
		SeasonId: `season-${season}`,
		SeriesId: "series-1",
		Type: "Episode",
	});
	const track = (n: number): FakeItem => ({
		AlbumId: "album-1",
		Id: `track-${n}`,
		Name: `Track ${n}`,
		ParentId: "album-1",
		Type: "Audio",
	});
	const items: FakeItem[] = [
		{ Id: "series-1", Name: "Series", ParentId: "lib-tv", Type: "Series" },
		{
			Id: "season-1",
			Name: "Season 1",
			ParentId: "series-1",
			SeriesId: "series-1",
			Type: "Season",
		},
		{
			Id: "season-2",
			Name: "Season 2",
			ParentId: "series-1",
			SeriesId: "series-1",
			Type: "Season",
		},
		episode(1, 1),
		episode(2, 1),
		episode(3, 1),
		episode(4, 2),
		episode(5, 2),
		episode(6, 2),
		{ Id: "folder-1", Name: "Music", ParentId: "lib-music", Type: "Folder" },
		{
			Id: "album-1",
			Name: "Album",
			ParentId: "folder-1",
			Type: "MusicAlbum",
		},
		track(1),
		track(2),
		track(3),
		track(4),
	];
	const childrenOf = (parentId: string): FakeItem[] =>
		parentId === "lib-tv-again"
			? items.filter((item) => item.Id === "series-1")
			: items.filter((item) => item.ParentId === parentId);
	const descendantsOf = (parentId: string): FakeItem[] => {
		const found: FakeItem[] = [];
		const queue = childrenOf(parentId);
		while (queue.length > 0) {
			const item = queue.shift() as FakeItem;
			if (found.some((seen) => seen.Id === item.Id)) {
				continue;
			}
			found.push(item);
			queue.push(...childrenOf(item.Id));
		}
		return found;
	};
	const itemRequests: string[] = [];
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const path = req.url || "";
		const json = (body: unknown) => {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (path === "/System/Info") {
			json({ Id: "test", ServerName: "Test", Version: "10.11.11" });
			return;
		}
		if (path === "/Users") {
			json([{ Id: "test-user-123", Name: "TestUser" }]);
			return;
		}
		if (path === "/Users/test-user-123/Views") {
			json({
				Items: [
					{ Id: "lib-tv", Name: "TV", CollectionType: "tvshows" },
					{ Id: "lib-music", Name: "Music", CollectionType: "music" },
					{ Id: "lib-tv-again", Name: "TV again", CollectionType: "tvshows" },
				],
			});
			return;
		}
		if (path.includes("/Users/test-user-123/Items")) {
			itemRequests.push(path);
			const url = new URL(path, "http://localhost");
			const parentId = url.searchParams.get("ParentId") || "";
			const startIndex = Number.parseInt(
				url.searchParams.get("StartIndex") || "0",
				10,
			);
			const matching =
				url.searchParams.get("Recursive") === "true"
					? descendantsOf(parentId)
					: childrenOf(parentId);
			json({
				Items: matching.slice(startIndex, startIndex + 2),
				TotalRecordCount: matching.length,
			});
			return;
		}
		res.writeHead(404);
		res.end("Not found");
	});
	const baseUrl: string = await new Promise((resolve, reject) => {
		server.listen(0, "127.0.0.1", () => {
			const address = server.address() as { port: number };
			resolve(`http://127.0.0.1:${address.port}`);
		});
		server.on("error", reject);
	});

	try {
		const { ctx, messages, records } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "items" }],
		});
		await collect(ctx);

		const emitted = records
			.filter((r) => r.stream === "items")
			.map((r) => r.data);
		const byId = new Map(emitted.map((item) => [item.id, item]));
		assert.equal(
			emitted.length,
			byId.size,
			"each item is emitted exactly once, even when two views return it",
		);
		assert.deepEqual(
			[...byId.keys()].sort(),
			items.map((item) => item.Id).sort(),
			"every series, season, episode, folder, album and track is copied",
		);
		// Results span pages: 9 TV items + 6 music items + 9 repeated TV items
		// at 2 per page cannot fit in one request per library.
		assert.ok(
			itemRequests.length > 3,
			`expected paged Items requests, got ${itemRequests.length}`,
		);

		assert.equal(byId.get("series-1")?.parent_id, "lib-tv");
		assert.equal(byId.get("season-1")?.series_id, "series-1");
		assert.equal(byId.get("season-1")?.parent_id, "series-1");
		assert.equal(byId.get("season-1")?.season_id, null);
		assert.equal(byId.get("episode-1")?.series_id, "series-1");
		assert.equal(byId.get("episode-1")?.season_id, "season-1");
		assert.equal(byId.get("episode-1")?.parent_id, "season-1");
		assert.equal(byId.get("episode-1")?.album_id, null);
		assert.equal(byId.get("episode-6")?.season_id, "season-2");
		assert.equal(byId.get("album-1")?.parent_id, "folder-1");
		assert.equal(byId.get("track-1")?.album_id, "album-1");
		assert.equal(byId.get("track-1")?.parent_id, "album-1");
		assert.equal(byId.get("track-1")?.series_id, null);
		assert.equal(byId.get("track-4")?.type, "Audio");

		// The repeated view's items are already copied, not missing: coverage
		// still accounts for every item each library reported, and the stream
		// is not left incomplete.
		const coverage = messages.find(
			(
				message,
			): message is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
				message.type === "DETAIL_COVERAGE" && message.stream === "items",
		);
		assert.ok(coverage, "expected items DETAIL_COVERAGE");
		assert.equal(coverage.considered, 24);
		assert.equal(coverage.covered, 24);
		assert.ok(
			!messages.some((m) => m.type === "SKIP_RESULT" && m.stream === "items"),
			"a complete recursive copy is not reported incomplete",
		);
	} finally {
		await new Promise((resolve) => server.close(() => resolve(undefined)));
	}
});

test("e2e: an item two views return keeps the first view's values and fills only what it left empty from a later view", async () => {
	// View A returns the movie with no parent link and no playback data; view B
	// returns the same movie with both, plus a conflicting parent. The saved
	// movie keeps A's library, takes B's playback data where A had none, and
	// does not let B overwrite anything A already knew.
	const viewA = {
		Id: "movie-1",
		Name: "Movie",
		ParentId: "folder-a",
		Type: "Movie",
	};
	const viewB = {
		Id: "movie-1",
		Name: "Movie",
		ParentId: "folder-b",
		SeriesId: "series-b",
		Type: "Movie",
		Genres: ["Fixture genre"],
		UserData: {
			LastPlayedDate: "2026-05-01T10:00:00Z",
			PlayCount: 3,
			Played: true,
		},
	};
	const perLibrary: Record<string, unknown[]> = {
		"lib-a": [viewA],
		"lib-b": [viewB],
	};
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const path = req.url || "";
		const json = (body: unknown) => {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(body));
		};
		if (path === "/System/Info") {
			json({ Id: "test", ServerName: "Test", Version: "10.11.11" });
		} else if (path === "/Users") {
			json([{ Id: "test-user-123", Name: "TestUser" }]);
		} else if (path === "/Users/test-user-123/Views") {
			json({
				Items: [
					{ Id: "lib-a", Name: "A", CollectionType: "movies" },
					{ Id: "lib-b", Name: "B", CollectionType: "movies" },
				],
			});
		} else if (path.includes("/Users/test-user-123/Items")) {
			const parentId =
				new URL(path, "http://localhost").searchParams.get("ParentId") || "";
			const items = perLibrary[parentId] ?? [];
			json({ Items: items, TotalRecordCount: items.length });
		} else {
			res.writeHead(404);
			res.end("Not found");
		}
	});
	const baseUrl: string = await new Promise((resolve, reject) => {
		server.listen(0, "127.0.0.1", () =>
			resolve(
				`http://127.0.0.1:${(server.address() as { port: number }).port}`,
			),
		);
		server.on("error", reject);
	});
	try {
		const { ctx, messages, records } = makeContext({
			credentials: { base_url: baseUrl, secret: "test-key" },
			streams: [{ name: "items" }],
		});
		await collect(ctx);
		const emitted = records
			.filter((r) => r.stream === "items" && r.data.id === "movie-1")
			.map((r) => r.data);
		// The store keeps the last row per id.
		const saved = emitted.at(-1);
		assert.ok(saved);
		assert.equal(saved.library_id, "lib-a", "the first view's library");
		assert.equal(saved.parent_id, "folder-a", "a known value is not replaced");
		assert.equal(saved.series_id, "series-b", "an empty link is filled");
		assert.deepEqual(saved.genres, ["Fixture genre"]);
		assert.equal(saved.played, true);
		assert.equal(saved.play_count, 3);
		assert.equal(saved.last_played_date, "2026-05-01T10:00:00.000Z");
		const coverage = messages.find((m) => m.type === "DETAIL_COVERAGE");
		assert.ok(coverage && coverage.type === "DETAIL_COVERAGE");
		assert.equal(coverage.considered, 2);
		assert.equal(coverage.covered, 2);
	} finally {
		await new Promise((resolve) => server.close(() => resolve(undefined)));
	}
});
