// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { completeSourceFields } from "./__fixtures__/complete-source-fields.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright";
import {
	assertUserFacingProgress,
	setConnectorDiagnosticSink,
} from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type {
	EmittedMessage,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import {
	createSpotifyCycleDetector,
	hasSpotifySession,
	parseRecentContextRows,
	parseTopRows,
	spotifyCollect,
	spotifyPathfinderHash,
	spotifyRetryablePattern,
	spotifyTotp,
} from "./index.ts";
import { playlistItemsSchema } from "./schemas.ts";

test("recent context rows keep covered rows and withhold malformed rows whole", () => {
	const result = parseRecentContextRows([
		{
			playContexts: [
				{
					uri: "spotify:album:album1",
					lastPlayedTime: 1720000000123,
					lastPlayedTrackUri: "spotify:track:track1",
				},
				{
					uri: "spotify:album:album2",
					lastPlayedTime: "malformed",
					lastPlayedTrackUri: null,
				},
				{
					uri: "spotify:album:album3",
					lastPlayedTime: 1720000000124,
				},
			],
		},
	]);
	assert.equal(result.considered, 3);
	assert.equal(result.rows.length, 1);
	assert.equal(result.withheld, 2);
	assert.deepEqual(result.rows[0], {
		id: "spotify:album:album1",
		uri: "spotify:album:album1",
		last_played_time: 1720000000123,
		last_played_track_uri: "spotify:track:track1",
	});
});

test("Liked Songs and the lists below it are collected as recently played contexts", async () => {
	const uris = [
		"spotify:playlist:playlist1",
		"spotify:user:synthetic.user-1:collection",
		"spotify:user:synthetic.user-1:collection:your-episodes",
		"spotify:user:synthetic.user-1:collection:artist:artist1",
	];
	const { ctx, emittedRecords } = makeContext(
		{
			...webFixture,
			recent_context_pages: [
				{
					playContexts: uris.map((uri, index) => ({
						uri,
						lastPlayedTime: 1720000000123 + index,
						lastPlayedTrackUri: "spotify:track:track1",
					})),
				},
			],
			sourceCounts: {},
		},
		["recently_played_contexts"],
	);
	await spotifyCollect(ctx);
	assert.deepEqual(
		emittedRecords
			.filter((r) => r.stream === "recently_played_contexts")
			.map((r) => r.data.id),
		uris,
	);
});

test("top track rows are withheld whole when a mapped artist field is malformed", () => {
	const page = (items: unknown[]) => ({
		data: { me: { profile: { topTracks: { items, totalCount: items.length } } } },
	});
	const good = {
		data: {
			uri: "spotify:track:track1",
			name: "Track One",
			artists: { items: [{ profile: { name: "Artist One" } }] },
			albumOfTrack: { name: "Album One" },
			trackDuration: { totalMilliseconds: 123000 },
		},
	};
	const malformed = {
		data: {
			uri: "spotify:track:track2",
			name: "Track Two",
			artists: { items: [{ profile: {} }] },
			albumOfTrack: { name: "Album Two" },
			trackDuration: { totalMilliseconds: 124000 },
		},
	};
	const result = parseTopRows([page([good, malformed])], "top_tracks", "short_term");
	assert.equal(result.considered, 2);
	assert.equal(result.rows.length, 1);
	assert.equal(result.withheld, 1);
	assert.equal(result.rows[0]?.id, "track1");
});

test("ranked-list coverage counts only inspected rows, not rows outside the cap", () => {
	const page = {
		data: {
			me: {
				profile: {
					topTracks: {
						items: [
							{
								data: {
									uri: "spotify:track:track1",
									name: "Track One",
									artists: { items: [] },
									albumOfTrack: { name: "Album One" },
									trackDuration: { totalMilliseconds: 123000 },
								},
							},
						],
						totalCount: 500,
					},
				},
			},
		},
	};
	const result = parseTopRows([page], "top_tracks", "short_term");
	assert.equal(result.considered, 1);
	assert.equal(result.rows.length, 1);
	assert.equal(result.withheld, 0);
});

test("bounded Spotify streams emit typed gaps and never claim full-scan STATE", async () => {
	const data = {
		...webFixture,
		recent_context_pages: [
			{
				playContexts: [
					{
						uri: "spotify:album:album1",
						lastPlayedTime: 1720000000123,
						lastPlayedTrackUri: null,
					},
				],
			},
		],
		top_artist_pages: [
			{
				timeRange: "SHORT_TERM",
				payload: {
					data: {
						me: {
							profile: {
								topArtists: {
									totalCount: 1,
									items: [{ data: { uri: "spotify:artist:artist1", name: "Artist One", genres: [], stats: { followers: 1 }, popularity: 5 } }],
								},
							},
						},
					},
				},
			},
		],
		top_track_pages: [
			{
				timeRange: "LONG_TERM",
				payload: {
					data: {
						me: {
							profile: {
								topTracks: {
									totalCount: 1,
									items: [{ data: { uri: "spotify:track:track1", name: "Track One", artists: { items: [] }, albumOfTrack: { name: null }, trackDuration: { totalMilliseconds: 1 } } }],
								},
							},
						},
					},
				},
			},
		],
		recently_played_contexts: [
			{
				uri: "spotify:album:album1",
				last_played_time: 1720000000123,
				last_played_track_uri: null,
			},
		],
		sourceCounts: {
			recently_played_contexts: { considered: 1, covered: 1 },
			top_artists: { considered: 1, covered: 1 },
			top_tracks: { considered: 1, covered: 1 },
		},
	};
	const names = ["recently_played_contexts", "top_artists", "top_tracks"];
	const { ctx, emittedRecords, messages } = makeContext(data, names);
	await spotifyCollect(ctx);
	assert.equal(
		emittedRecords.filter((record) => names.includes(record.stream)).length,
		3,
	);
	assert.equal(
		messages.some(
			(message) =>
				message.type === "STATE" && names.includes(message.stream),
		),
		false,
	);
	const gaps = messages.filter((message) => message.type === "SKIP_RESULT");
	assert.deepEqual(
		gaps.map((message) => message.type === "SKIP_RESULT" ? [message.stream, message.reason] : null),
		[
			["recently_played_contexts", "spotify_recent_context_boundary_unverified"],
			["top_artists", "spotify_ranked_list_incomplete"],
			["top_tracks", "spotify_ranked_list_incomplete"],
		],
	);
	assert.deepEqual(
		gaps[0]?.type === "SKIP_RESULT" ? gaps[0].recovery_hint : undefined,
		{ action: "retry_on_connector_upgrade", retryable: false },
	);
	// checkpoint_window streams never attest the whole stream.
	for (const stream of names) {
		assert.deepEqual(selfCoverage(messages, stream), [{ considered: 1, covered: 1, whole: false }]);
	}
});

/** Each self-coverage report for `stream`, and whether it attests the whole stream. */
function selfCoverage(
	messages: EmittedMessage[],
	stream: string,
): Array<{ considered: unknown; covered: unknown; whole: boolean }> {
	return messages.flatMap((message) => {
		const m = message as unknown as Record<string, unknown>;
		return m.type === "DETAIL_COVERAGE" && m.stream === stream
			? [{ considered: m.considered, covered: m.covered, whole: m.whole_stream === true }]
			: [];
	});
}

test("recent contexts request their profile query hash and checkpoint the list Spotify ended", async () => {
	const requestedOperations: string[] = [];
	const result = await collectWithInPageFetch(
		["recently_played_contexts"],
		(operationName) => {
			requestedOperations.push(operationName);
			return { data: { me: { profile: { username: "test-user" } } } };
		},
	);
	assert.deepEqual(requestedOperations, ["profileAttributes"]);
	assert.equal(result.messages.some((message) => message.type === "SKIP_RESULT"), false);
	assert.equal(
		result.messages.some(
			(message) => message.type === "STATE" && message.stream === "recently_played_contexts",
		),
		true,
	);
	const recent = selfCoverage(result.messages, "recently_played_contexts");
	// Checkpointed, but Spotify trims the recent list: a plain count, never a
	// whole-stream claim a host could tombstone aged-out contexts from.
	assert.equal(recent.length, 1);
	assert.equal(recent[0]?.whole, false);
	assert.equal(recent[0]?.considered, recent[0]?.covered);
});

test("ranked-list query hash is discovered, a short page continues to the reported total, and a ranking read to its total is complete", async () => {
	const offsets: number[] = [];
	const result = await collectWithInPageFetch(["top_artists"], (operationName, variables) => {
		assert.equal(operationName, "userTopContent");
		const input = variables.topArtistsInput as { offset: number };
		offsets.push(input.offset);
		const offset = input.offset;
		return {
			data: {
				me: {
					profile: {
						topArtists: {
							items: offset === 0
								? [{ data: { uri: "spotify:artist:artist1", name: "Artist One", genres: [], stats: { followers: 1 }, popularity: 5 } }]
								: [
									{ data: { uri: "spotify:artist:artist2", name: "Artist Two", genres: [], stats: { followers: 2 }, popularity: 6 } },
									{ data: { uri: "spotify:artist:artist3", name: "Artist Three", genres: [], stats: { followers: 3 }, popularity: 7 } },
								],
							totalCount: 3,
						},
					},
				},
			},
		};
	});
	assert.deepEqual(offsets, [0, 1, 0, 1]);
	assert.equal(result.emittedRecords.filter((record) => record.stream === "top_artists").length, 6);
	const state = result.messages.find((message) => message.type === "STATE" && message.stream === "top_artists");
	assert.deepEqual(state?.type === "STATE" ? (state.cursor as { completion: unknown }).completion : undefined, {
		operation: "userTopContent",
		rows: 6,
		total: 6,
		time_ranges: ["short_term", "long_term"],
	});
	assert.equal(result.messages.some((message) => message.type === "SKIP_RESULT"), false);
	// Read to its total and checkpointed, yet a ranking window is not a
	// whole-stream claim.
	assert.deepEqual(selfCoverage(result.messages, "top_artists"), [{ considered: 6, covered: 6, whole: false }]);
});

test("a ranking whose total is above 100 rows is read to its total", async () => {
	const result = await collectWithInPageFetch(["top_artists"], (_operationName, variables) => {
		const { offset, limit } = variables.topArtistsInput as { offset: number; limit: number };
		const items = Array.from({ length: limit }, (_, index) => ({
			data: { uri: `spotify:artist:a${offset + index}`, name: `Artist ${offset + index}`, genres: [], stats: { followers: 1 }, popularity: 1 },
		}));
		return { data: { me: { profile: { topArtists: { items, totalCount: 150 } } } } };
	});
	const state = result.messages.find((message) => message.type === "STATE" && message.stream === "top_artists");
	assert.deepEqual(state?.type === "STATE" ? (state.cursor as { completion: unknown }).completion : undefined, {
		operation: "userTopContent",
		rows: 300,
		total: 300,
		time_ranges: ["short_term", "long_term"],
	});
	assert.equal(result.messages.some((message) => message.type === "SKIP_RESULT"), false);
	assert.deepEqual(selfCoverage(result.messages, "top_artists").map((report) => report.whole), [false]);
});

function makeContext(
	webResult: Record<string, unknown>,
	requestedNames: string[] = ["profile", "playlists", "playlist_items"],
): {
	emittedRecords: Array<{ stream: string; data: Record<string, unknown> }>;
	messages: EmittedMessage[];
	ctx: Parameters<typeof spotifyCollect>[0];
	visited: string[];
} {
	const emittedRecords: Array<{
		stream: string;
		data: Record<string, unknown>;
	}> = [];
	const messages: EmittedMessage[] = [];
	const observe = watchConnectorRun();
	const visited: string[] = [];
	const requested = new Map<string, StreamScope>(
		requestedNames.map((name) => [name, { name }]),
	);
	return {
		emittedRecords,
		messages,
		visited,
		ctx: {
			emit: (message) => {
				observe(message);
				messages.push(message);
				return Promise.resolve();
			},
			emitRecord: (stream, data) => {
				emittedRecords.push({ stream, data });
				return Promise.resolve();
			},
			page: {
				goto: (url: string) => {
					visited.push(url);
					return Promise.resolve(null);
				},
				evaluate: () => Promise.resolve(webResult),
			} as never,
			progress: () => Promise.resolve(),
			requested,
		},
	};
}

const webFixture = {
	profile: {
		id: "spotify_user_id",
		display_name: "Real Person",
		followers: 12,
		uri: "spotify:user:spotify_user_id",
		images: [
			{ url: "https://i.scdn.co/image/ab5678", width: null, height: null },
		],
		following: 7,
	},
	playlists: [
		{
			id: "pl1",
			name: "Playlist One",
			owner_id: "owner1",
			owner_name: "Owner One",
			public: null,
			collaborative: null,
			track_count: 1,
			snapshot_id: null,
			description: "",
			uri: "spotify:playlist:pl1",
			followers: 42,
			images: [
				{ url: "https://i.scdn.co/image/p1", width: null, height: null },
			],
		},
	],
	playlist_items: [
		{
			id: "pl1:0",
			playlist_id: "pl1",
			track_id: "trackA",
			uri: "spotify:local:Artist:Album:Local%20Track:180000",
			position: 0,
			added_at: "2024-01-01T00:00:00Z",
			added_by: "Display Name",
			name: "Track A",
			artist_names: ["Artist A"],
			album_name: "Album A",
			duration_ms: 1000,
		},
	],
	saved_tracks: [],
	playlistUris: ["spotify:playlist:pl1"],
	sourceCounts: {
		playlists: { considered: 1, covered: 1 },
		playlist_items: { considered: 1, covered: 1 },
	},
	completion: {
		playlists: {
			stream: "playlists",
			operation: "libraryV3",
			navigation: "https://open.spotify.com/",
			owner: "spotify:user:me",
			selector: "spotify:user:me:library",
			firstOffset: 0,
			lastOffset: 0,
			responseOffset: 0,
			pageCount: 1,
			rawCount: 1,
			expectedCount: 1,
			discardedCount: 0,
			remaining: false,
			terminal: "total_reached",
		},
		playlist_items: {
			stream: "playlist_items",
			operation: "fetchPlaylist",
			navigation: "https://open.spotify.com/",
			owner: "spotify:user:me",
			selector: "spotify:playlist:pl1",
			firstOffset: 0,
			lastOffset: 0,
			responseOffset: 0,
			pageCount: 1,
			rawCount: 1,
			expectedCount: 1,
			discardedCount: 0,
			remaining: false,
			terminal: "total_reached",
		},
	},
};

test("spotifyTotp preserves the provider's decimal-text XOR secret encoding", () => {
	assert.equal(spotifyTotp(1_700_000_000_000), "371599");
});

test("Spotify readiness checks the shared cookie-backed token endpoint without navigating a page", async () => {
	const requests: string[] = [];
	let navigations = 0;
	const page = {
		context: () => ({
			request: {
				get: async (url: string) => {
					requests.push(url);
					return {
						json: async () =>
							url.endsWith("/api/server-time")
								? { serverTime: 1_700_000_000 }
								: { accessToken: "fixture-token", isAnonymous: false },
						ok: () => true,
						dispose: async () => undefined,
					};
				},
			},
		}),
		goto: async () => {
			navigations += 1;
		},
	} as unknown as Page;

	assert.equal(await hasSpotifySession(page), true);
	assert.equal(requests.length, 2);
	assert.equal(requests[0], "https://open.spotify.com/api/server-time");
	assert.match(
		requests[1] ?? "",
		/^https:\/\/open\.spotify\.com\/api\/token\?/u,
	);
	assert.equal(navigations, 0);
});

test("spotify browser collect emits modern profile, playlists, and playlist_items schemas", async () => {
	const { ctx, emittedRecords, messages, visited } = makeContext(webFixture);

	await spotifyCollect(ctx);

	assert.deepEqual(visited, ["https://open.spotify.com/"]);
	assert.deepEqual(
		emittedRecords.map((record) => record.stream),
		["profile", "playlists", "playlist_items"],
	);
	assert.equal(emittedRecords[2]?.data.added_by, "Display Name");
	assert.equal(
		emittedRecords[2]?.data.uri,
		"spotify:local:Artist:Album:Local%20Track:180000",
	);
	assert.equal(
		messages.filter((message) => message.type === "DETAIL_COVERAGE").length,
		3,
	);
});

test("a skipped playlist row withholds playlist_items' whole-stream attestation even when its counts are full", async () => {
	// Baseline: the same proven read attests both playlist streams whole.
	const baseline = makeContext(webFixture, ["playlists", "playlist_items"]);
	await spotifyCollect(baseline.ctx);
	for (const stream of ["playlists", "playlist_items"]) {
		assert.deepEqual(selfCoverage(baseline.messages, stream).map((report) => report.whole), [true]);
	}
	const skipped = makeContext(
		{ ...webFixture, playlistRowsSkipped: { count: 1, types: { FutureType: 1 } } },
		["playlists", "playlist_items"],
	);
	await spotifyCollect(skipped.ctx);
	assert.deepEqual(selfCoverage(skipped.messages, "playlist_items").map((report) => report.whole), [false]);
	// The playlist list itself was still read whole.
	assert.deepEqual(selfCoverage(skipped.messages, "playlists").map((report) => report.whole), [true]);
	assert.ok(
		skipped.messages.some(
			(m) => m.type === "SKIP_RESULT" && m.stream === "playlist_items" && m.reason === "spotify_playlist_rows_unsupported",
		),
	);
});

test("spotify browser collect skips Web API-only streams during stage 1", async () => {
	const { ctx, messages } = makeContext(
		{ ...webFixture, profile: null, playlists: [], playlist_items: [] },
		["top_artists", "recently_played"],
	);

	await spotifyCollect(ctx);

	assert.deepEqual(
		messages
			.filter((message) => message.type === "SKIP_RESULT")
			.map((message) => message.stream)
			.sort(),
		["top_artists"],
	);
});

test("spotify cycle detector still catches repeated cursor paths", () => {
	const detector = createSpotifyCycleDetector("/me/tracks?limit=50");
	assert.equal(detector.observe("/me/tracks?offset=50"), false);
	assert.equal(detector.observe("/me/tracks?offset=100"), false);
	assert.equal(detector.observe("/me/tracks?offset=50"), true);
	assert.deepEqual(Object.keys(detector.state()).sort(), [
		"lambda",
		"power",
		"tortoise",
	]);
});

test("spotify browser parser paginates library, skips undated saved tracks, and preserves explicit false", async () => {
	const emittedRecords: Array<{
		stream: string;
		data: Record<string, unknown>;
	}> = [];
	const messages: EmittedMessage[] = [];
	const observe = watchConnectorRun();
	const progressMessages: string[] = [];
	const diagnostics: string[] = [];
	setConnectorDiagnosticSink((line) => diagnostics.push(line));
	const operations: Array<{
		operationName: string;
		variables: Record<string, unknown>;
	}> = [];
	const originalFetch = globalThis.fetch;
	const originalWindow = globalThis.window;
	const originalDocument = globalThis.document;
	const originalCaches = globalThis.caches;
	const originalPerformance = globalThis.performance;
	const hashes = {
		fetchLibraryTracks: "a".repeat(64),
		fetchPlaylist: "b".repeat(64),
		libraryV3: "c".repeat(64),
		profileAttributes: "d".repeat(64),
	};
	const bundle = Object.entries(hashes)
		.map(([name, hash]) => `new a.b("${name}","query","${hash}"`)
		.join(";");
	try {
		(globalThis as unknown as { window: unknown }).window = {
			location: {
				href: "https://open.spotify.com/",
				hostname: "open.spotify.com",
			},
		};
		(globalThis as unknown as { document: unknown }).document = {
			querySelectorAll: () => [
				{ src: "https://open.spotifycdn.com/bundle.js" },
			],
		};
		(globalThis as unknown as { caches: unknown }).caches = {
			keys: () => Promise.resolve([]),
		};
		(globalThis as unknown as { performance: unknown }).performance = {
			getEntriesByType: () => [],
		};
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url.startsWith("/api/server-time")) {
				return new Response(JSON.stringify({ serverTime: 1_700_000_000 }), {
					status: 200,
				});
			}
			if (url.startsWith("/api/token")) {
				return new Response(
					JSON.stringify({
						accessToken: "access-token",
						clientId: "client-id",
						isAnonymous: false,
					}),
					{ status: 200 },
				);
			}
			if (url === "https://clienttoken.spotify.com/v1/clienttoken") {
				return new Response(
					JSON.stringify({ granted_token: { token: "client-token" } }),
					{ status: 200 },
				);
			}
			if (url === "https://open.spotifycdn.com/bundle.js") {
				return new Response(bundle, { status: 200 });
			}
			if (url.startsWith("https://spclient.wg.spotify.com/recently-played/")) {
				return new Response(JSON.stringify({ playContexts: [] }), { status: 200 });
			}
			if (url === "https://api-partner.spotify.com/pathfinder/v2/query") {
				const body = JSON.parse(String(init?.body)) as {
					operationName: string;
					variables: Record<string, unknown>;
				};
				operations.push(body);
				if (body.operationName === "libraryV3") {
					const offset = Number(body.variables.offset);
					const playlist = (id: string) => ({
						item: {
							data: { __typename: "Playlist", uri: `spotify:playlist:${id}` },
						},
					});
					const items =
						offset === 0
							? [
									playlist("pl1"),
									...Array.from({ length: 199 }, (_, index) => ({
										item: {
											data: {
												__typename: "Album",
												uri: `spotify:album:album-${offset}-${index}`,
											},
										},
									})),
								]
							: [playlist("pl2")];
					return new Response(
						JSON.stringify({
							data: { me: { libraryV3: { items, totalCount: 201, offset } } },
						}),
						{ status: 200 },
					);
				}
				if (body.operationName === "fetchPlaylist") {
					const id = String(body.variables.uri).split(":").pop();
					return new Response(
						JSON.stringify(
							completeSourceFields(body.operationName, {
							data: {
								playlistV2: {
									uri: `spotify:playlist:${id}`,
									name: `Playlist ${id}`,
									ownerV2: {
										data: { uri: "spotify:user:owner1", name: "Owner" },
									},
									content: {
										totalCount: 0,
										items: [],
										offset: Number(body.variables.offset),
									},
									followers: 1,
									images: { items: [] },
								},
							},
						})),
						{ status: 200 },
					);
				}
				if (body.operationName === "fetchLibraryTracks") {
					return new Response(
						JSON.stringify(
							completeSourceFields(body.operationName, {
							data: {
								me: {
									library: {
										tracks: {
											offset: Number(body.variables.offset),
											totalCount: 3,
											items: [
												{
													addedAt: { isoString: null },
													track: {
														uri: "spotify:track:missingDate",
														data: {
															name: "No Date",
															artists: { items: [] },
															albumOfTrack: { artists: { items: [] } },
														},
													},
												},
												{
													addedAt: { isoString: "2024-02-01T00:00:00Z" },
													track: {
														uri: "spotify:track:goodTrack",
														data: {
															name: "Good Track",
															artists: {
																items: [{ profile: { name: "Artist" } }],
															},
															albumOfTrack: {
																name: "Album",
																artists: { items: [] },
															},
															duration: { totalMilliseconds: 12 },
															contentRating: { label: "NONE" },
														},
													},
												},
												{
													addedAt: { isoString: "2024-02-02T00:00:00Z" },
													track: {
														uri: "spotify:track:unknownExplicit",
														data: {
															name: "Unknown Explicit",
															contentRating: null,
															artists: { items: [] },
															albumOfTrack: { artists: { items: [] } },
														},
													},
												},
											],
										},
									},
								},
							},
						})),
						{ status: 200 },
					);
				}
			}
			throw new Error(`unexpected fetch: ${url}`);
		};
		const requested = new Map<string, StreamScope>([
			["playlists", { name: "playlists" }],
			["saved_tracks", { name: "saved_tracks" }],
		]);
		await spotifyCollect({
			emit: (message) => {
				observe(message);
				messages.push(message);
				return Promise.resolve();
			},
			emitRecord: (stream, data) => {
				emittedRecords.push({ stream, data });
				return Promise.resolve();
			},
			page: {
				goto: () => Promise.resolve(null),
				evaluate: (source: string) =>
					(0, eval)(source) as Promise<unknown>,
			} as never,
			progress: (message) => {
				progressMessages.push(message);
				return Promise.resolve();
			},
			requested,
		});
	} finally {
		setConnectorDiagnosticSink(undefined);
		globalThis.fetch = originalFetch;
		(globalThis as unknown as { window: unknown }).window = originalWindow;
		(globalThis as unknown as { document: unknown }).document =
			originalDocument;
		(globalThis as unknown as { caches: unknown }).caches = originalCaches;
		(globalThis as unknown as { performance: unknown }).performance =
			originalPerformance;
	}

	assert.deepEqual(
		operations
			.filter((op) => op.operationName === "libraryV3")
			.map((op) => op.variables.offset),
		[0, 200],
	);
	assert.deepEqual(
		emittedRecords
			.filter((record) => record.stream === "playlists")
			.map((record) => record.data.id),
		["pl1", "pl2"],
	);
	const saved = emittedRecords.filter(
		(record) => record.stream === "saved_tracks",
	);
	assert.equal(saved.length, 3);
	assert.equal(saved[0]?.data.id, "missingDate");
	assert.equal(saved[0]?.data.added_at, null);
	assert.equal(saved[0]?.data.identity_unresolved, false);
	assert.equal(saved[1]?.data.id, "goodTrack");
	assert.equal(saved[1]?.data.added_at, "2024-02-01T00:00:00Z");
	assert.equal(saved[1]?.data.explicit, false);
	assert.equal(saved[2]?.data.id, "unknownExplicit");
	assert.equal(saved[2]?.data.explicit, null);
	assertUserFacingProgress(
		progressMessages.map((message) => ({ type: "PROGRESS", message })),
	);
	assert.equal(
		diagnostics.some((line) =>
			line.startsWith("[spotify-diagnostic] saved_track_missing_added_at "),
		),
		false,
	);
});

function installSpotifyBrowserGlobals(): () => void {
	const originalWindow = globalThis.window;
	const originalDocument = globalThis.document;
	const originalCaches = globalThis.caches;
	const originalPerformance = globalThis.performance;
	(globalThis as unknown as { window: unknown }).window = {
		location: {
			href: "https://open.spotify.com/",
			hostname: "open.spotify.com",
		},
	};
	(globalThis as unknown as { document: unknown }).document = {
		querySelectorAll: () => [{ src: "https://open.spotifycdn.com/bundle.js" }],
	};
	(globalThis as unknown as { caches: unknown }).caches = {
		keys: () => Promise.resolve([]),
	};
	(globalThis as unknown as { performance: unknown }).performance = {
		getEntriesByType: () => [],
	};
	return () => {
		(globalThis as unknown as { window: unknown }).window = originalWindow;
		(globalThis as unknown as { document: unknown }).document =
			originalDocument;
		(globalThis as unknown as { caches: unknown }).caches = originalCaches;
		(globalThis as unknown as { performance: unknown }).performance =
			originalPerformance;
	};
}

function spotifyWebFixtureBundle(): string {
	return [
		["fetchLibraryTracks", "a".repeat(64)],
		["fetchPlaylist", "b".repeat(64)],
		["libraryV3", "c".repeat(64)],
		["profileAttributes", "d".repeat(64)],
		["userTopContent", "e".repeat(64)],
	]
		.map(([name, hash]) => `new a.b("${name}","query","${hash}"`)
		.join(";");
}

async function collectWithInPageFetch(
	requestedNames: string[],
	graphql: (
		operationName: string,
		variables: Record<string, unknown>,
	) => unknown,
	onFailure?: (result: {
		emittedRecords: Array<{ stream: string; data: Record<string, unknown> }>;
		messages: EmittedMessage[];
	}) => void,
	overrides: {
		/** The bundle body, or one per bundle request (1-based). */
		bundle?: string | ((request: number) => string);
		onGoto?: (url: string, options: unknown) => void;
		recentlyPlayed?: (url: string) => Response;
		reportStreamFailure?: (stream: string, message: string, options?: unknown) => Promise<void>;
		seededHashes?: Record<string, string>;
		/** The player sends this pathfinder operation while the bundles are read. */
		playerRequestDuringScan?: { operationName: string; sha256Hash: string };
	} = {},
): Promise<{
	emittedRecords: Array<{ stream: string; data: Record<string, unknown> }>;
	messages: EmittedMessage[];
}> {
	const restoreGlobals = installSpotifyBrowserGlobals();
	const originalFetch = globalThis.fetch;
	let bundleRequests = 0;
	const emittedRecords: Array<{
		stream: string;
		data: Record<string, unknown>;
	}> = [];
	const messages: EmittedMessage[] = [];
	const observe = watchConnectorRun();
	try {
		globalThis.fetch = async (input, init) => {
			const url = String(input);
			if (url.startsWith("/api/server-time")) {
				return new Response(JSON.stringify({ serverTime: 1_700_000_000 }), {
					status: 200,
				});
			}
			if (url.startsWith("/api/token")) {
				return new Response(
					JSON.stringify({
						accessToken: "access-token",
						clientId: "client-id",
						isAnonymous: false,
					}),
					{ status: 200 },
				);
			}
			if (url === "https://clienttoken.spotify.com/v1/clienttoken") {
				return new Response(
					JSON.stringify({ granted_token: { token: "client-token" } }),
					{ status: 200 },
				);
			}
			if (url === "https://open.spotifycdn.com/bundle.js") {
				if (overrides.playerRequestDuringScan) {
					const { operationName, sha256Hash } = overrides.playerRequestDuringScan;
					// The page's own code calls the global fetch, as the player does.
					await globalThis.fetch("https://api-partner.spotify.com/pathfinder/v2/query", {
						method: "POST",
						body: JSON.stringify({ operationName, variables: {}, extensions: { persistedQuery: { version: 1, sha256Hash } } }),
					});
				}
				bundleRequests += 1;
				const body =
					typeof overrides.bundle === "function"
						? overrides.bundle(bundleRequests)
						: overrides.bundle;
				return new Response(body ?? spotifyWebFixtureBundle(), { status: 200 });
			}
			if (url.startsWith("https://spclient.wg.spotify.com/recently-played/")) {
				if (overrides.recentlyPlayed) return overrides.recentlyPlayed(url);
				return new Response(JSON.stringify({ playContexts: [] }), { status: 200 });
			}
			if (url === "https://api-partner.spotify.com/pathfinder/v2/query") {
				const body = JSON.parse(String(init?.body)) as {
					operationName: string;
					variables: Record<string, unknown>;
				};
				const raw = graphql(body.operationName, body.variables);
				const result =
					raw instanceof Response
						? raw
						: completeSourceFields(body.operationName, raw);
				return result instanceof Response
					? result
					: new Response(JSON.stringify(result), { status: 200 });
			}
			throw new Error(`unexpected fetch: ${url}`);
		};
		try {
			await spotifyCollect({
				emit: (message) => {
					observe(message);
					messages.push(message);
					return Promise.resolve();
				},
				emitRecord: (stream, data) => {
					emittedRecords.push({ stream, data });
					return Promise.resolve();
				},
				page: {
					goto: (url: string, options: unknown) => {
						overrides.onGoto?.(url, options);
						return Promise.resolve(null);
					},
					evaluate: (source: string) =>
						(0, eval)(source) as Promise<unknown>,
					...(overrides.seededHashes
						? {
								on: (_event: string, listener: (request: unknown) => void) => {
									for (const [operationName, sha256Hash] of Object.entries(overrides.seededHashes ?? {})) {
										listener({
											url: () => "https://api-partner.spotify.com/pathfinder/v2/query",
											postData: () =>
												JSON.stringify({ operationName, variables: {}, extensions: { persistedQuery: { version: 1, sha256Hash } } }),
										});
									}
								},
								off: () => undefined,
							}
						: {}),
				} as never,
				progress: () => Promise.resolve(),
				...(overrides.reportStreamFailure
					? { reportStreamFailure: overrides.reportStreamFailure }
					: {}),
				requested: new Map<string, StreamScope>(
					requestedNames.map((name) => [name, { name }]),
				),
			});
		} catch (error) {
			onFailure?.({ emittedRecords, messages });
			throw error;
		}
		return { emittedRecords, messages };
	} finally {
		globalThis.fetch = originalFetch;
		restoreGlobals();
	}
}

async function assertRejectedWithoutCompletionAuthority(
	requestedNames: string[],
	graphql: Parameters<typeof collectWithInPageFetch>[1],
): Promise<void> {
	let failure:
		| {
				emittedRecords: Array<{
					stream: string;
					data: Record<string, unknown>;
				}>;
				messages: EmittedMessage[];
		  }
		| undefined;
	await assert.rejects(() =>
		collectWithInPageFetch(requestedNames, graphql, (result) => {
			failure = result;
		}),
	);
	assert.ok(failure);
	assert.deepEqual(failure.emittedRecords, []);
	assert.equal(
		failure.messages.some(
			(message) =>
				message.type === "STATE" || message.type === "DETAIL_COVERAGE",
		),
		false,
	);
}

test("spotify browser GraphQL retries 429 using Retry-After and classifies exhausted 5xx", async () => {
	const originalSetTimeout = globalThis.setTimeout;
	const retryDelays: number[] = [];
	globalThis.setTimeout = ((
		callback: (...args: unknown[]) => void,
		delay = 0,
	) => {
		retryDelays.push(Number(delay));
		return originalSetTimeout(callback, 0);
	}) as typeof globalThis.setTimeout;
	try {
		let rateLimitAttempts = 0;
		await collectWithInPageFetch(["saved_tracks"], () => {
			rateLimitAttempts += 1;
			if (rateLimitAttempts === 1) {
				return new Response(null, {
					status: 429,
					headers: { "retry-after": "2" },
				});
			}
			return {
				data: {
					me: {
						library: { tracks: { items: [], totalCount: 0, offset: 0 } },
					},
				},
			};
		});
		assert.equal(rateLimitAttempts, 2);
		assert.deepEqual(retryDelays, [2000]);

		let serverErrorAttempts = 0;
		await assert.rejects(() =>
			collectWithInPageFetch(["saved_tracks"], () => {
				serverErrorAttempts += 1;
				return new Response(null, { status: 503 });
			}),
		);
		assert.equal(serverErrorAttempts, 3);
		assert.deepEqual(retryDelays, [2000, 1000, 2000]);
	} finally {
		globalThis.setTimeout = originalSetTimeout;
	}
});

test("spotify browser parser rejects repeated full library pages", async () => {
	const items = Array.from({ length: 200 }, (_, i) => ({
		item: { data: { __typename: "Playlist", uri: `spotify:playlist:pl${i}` } },
	}));
	await assertRejectedWithoutCompletionAuthority(
		["playlists"],
		(operationName, variables) => {
			assert.equal(operationName, "libraryV3");
			return {
				data: {
					me: {
						libraryV3: {
							items,
							totalCount: 500,
							offset: variables.offset,
						},
					},
				},
			};
		},
	);
});

test("spotify browser parser preserves identical playlist pages at distinct offsets", async () => {
	const playlistItem = {
		addedAt: { isoString: "2024-01-01T00:00:00Z" },
		itemV2: {
			data: {
				__typename: "Track",
				uri: "spotify:track:t",
				name: "Track",
				artists: { items: [] },
			},
		},
	};
	const items = Array.from({ length: 100 }, () => playlistItem);
	const { emittedRecords, messages } = await collectWithInPageFetch(
		["playlist_items"],
		(operationName, variables) => {
			if (operationName === "libraryV3") {
				return {
					data: {
						me: {
							libraryV3: {
								items: [
									{
										item: {
											data: {
												__typename: "Playlist",
												uri: "spotify:playlist:pl1",
											},
										},
									},
								],
								offset: 0,
								totalCount: 1,
							},
						},
					},
				};
			}
			assert.equal(operationName, "fetchPlaylist");
			return {
				data: {
					playlistV2: {
						uri: "spotify:playlist:pl1",
						content: { items, totalCount: 500, offset: variables.offset },
					},
				},
			};
		},
	);
	const playlistItems = emittedRecords.filter(
		(record) => record.stream === "playlist_items",
	);
	assert.equal(playlistItems.length, 500);
	assert.equal(playlistItems[0]?.data.id, "pl1:0");
	assert.equal(playlistItems.at(-1)?.data.id, "pl1:499");
	assert.ok(
		messages.some(
			(message) =>
				message.type === "DETAIL_COVERAGE" &&
				message.stream === "playlist_items" &&
				message.considered === 500 &&
				message.covered === 500,
		),
	);
});

test("equal-duration local playlist tracks keep distinct URIs and no catalog track id", async () => {
	const { emittedRecords } = await collectWithInPageFetch(
		["playlist_items"],
		(operationName) => {
			if (operationName === "libraryV3") {
				return {
					data: {
						me: {
							libraryV3: {
								items: [
									{
										item: {
											data: {
												__typename: "Playlist",
												uri: "spotify:playlist:pl1",
											},
										},
									},
								],
								offset: 0,
								totalCount: 1,
							},
						},
					},
				};
			}
			assert.equal(operationName, "fetchPlaylist");
			return {
				data: {
					playlistV2: {
						uri: "spotify:playlist:pl1",
						content: {
							totalCount: 2,
							offset: 0,
							items: [
								{
									itemV2: {
										data: {
											__typename: "Track",
											uri: "spotify:local:Artist:Album:Local%20Track:180000",
											name: "Track",
											artists: { items: [] },
										},
									},
								},
								{
									itemV2: {
										data: {
											__typename: "Track",
											uri: "spotify:local:Artist:Album:Other%20Track:180000",
											name: "Other Track",
											artists: { items: [] },
										},
									},
								},
							],
						},
					},
				},
			};
		},
	);
	const tracks = emittedRecords.filter(
		(record) => record.stream === "playlist_items",
	);
	assert.deepEqual(
		tracks.map((track) => track.data.uri),
		[
			"spotify:local:Artist:Album:Local%20Track:180000",
			"spotify:local:Artist:Album:Other%20Track:180000",
		],
	);
	assert.deepEqual(
		tracks.map((track) => track.data.track_id),
		[null, null],
	);
	assert.ok(
		tracks.every((track) => playlistItemsSchema.safeParse(track.data).success),
	);
});

test("spotify browser parser rejects repeated full saved-track pages", async () => {
	const items = Array.from({ length: 100 }, (_, i) => ({
		track: {
			uri: `spotify:track:t${i}`,
			data: {
				name: `Track ${i}`,
				artists: { items: [] },
				albumOfTrack: { artists: { items: [] } },
			},
		},
	}));
	await assertRejectedWithoutCompletionAuthority(
		["saved_tracks"],
		(operationName, variables) => {
			assert.equal(operationName, "fetchLibraryTracks");
			return {
				data: {
					me: {
						library: {
							tracks: {
								items,
								totalCount: 500,
								offset: variables.offset,
							},
						},
					},
				},
			};
		},
	);
});

test("top rows: a field the operation never carries is null, a malformed one withholds the row", () => {
	const page = (items: unknown[]) => ({
		data: { me: { profile: { topTracks: { items, totalCount: items.length } } } },
	});
	const track = (id: string, extra: Record<string, unknown>) => ({
		data: {
			uri: `spotify:track:${id}`,
			name: `Track ${id}`,
			artists: { items: [{ profile: { name: "Artist" } }] },
			albumOfTrack: { name: "Album" },
			...extra,
		},
	});
	const result = parseTopRows(
		[
			page([
				track("absent", {}),
				track("malformed", { trackDuration: [] }),
				track("present", { trackDuration: { totalMilliseconds: 5 } }),
			]),
		],
		"top_tracks",
		"short_term",
	);
	assert.deepEqual(
		result.rows.map((row) => [row.id, row.duration_ms]),
		[
			["absent", null],
			["present", 5],
		],
	);
	assert.equal(result.withheld, 1);
	const artists = parseTopRows(
		[
			{
				data: {
					me: {
						profile: {
							topArtists: {
								totalCount: 1,
								items: [{ data: { uri: "spotify:artist:a1", profile: { name: "A" } } }],
							},
						},
					},
				},
			},
		],
		"top_artists",
		"short_term",
	);
	assert.equal(artists.rows.length, 1, "an absent genres key still emits the row");
	assert.equal(artists.withheld, 0);
	assert.equal(Object.hasOwn(artists.rows[0] ?? {}, "genres"), false, "genres is omitted, not invented");
	const withGenres = (genres: unknown) =>
		parseTopRows(
			[
				{
					data: {
						me: {
							profile: {
								topArtists: {
									totalCount: 1,
									items: [{ data: { uri: "spotify:artist:a1", profile: { name: "A" }, genres } }],
								},
							},
						},
					},
				},
			],
			"top_artists",
			"short_term",
		);
	assert.deepEqual(withGenres([]).rows[0]?.genres, []);
	assert.equal(withGenres([1]).rows.length, 0, "a malformed genres is a gap");
	assert.equal(withGenres([1]).withheld, 1);
	assert.equal(withGenres("pop").withheld, 1);
});

function profileAndTopFixture(operationName: string): unknown {
	if (operationName === "profileAttributes") {
		return { data: { me: { profile: { username: "secret-user-name", uri: "spotify:user:secret-user-name", name: "Someone" } } } };
	}
	return {
		data: {
			me: {
				profile: {
					topArtists: {
						totalCount: 1,
						items: [{ data: { uri: "spotify:artist:artist1", name: "Artist One", genres: [], stats: { followers: 1 }, popularity: 5 } }],
					},
				},
			},
		},
	};
}

test("a recently-played 403 fails that stream alone, is not retryable, and logs no username", async () => {
	const diagnostics: string[] = [];
	setConnectorDiagnosticSink((line) => diagnostics.push(line));
	const failures: Array<{ stream: string; options: unknown }> = [];
	let recentCalls = 0;
	try {
		const result = await collectWithInPageFetch(
			["recently_played_contexts", "top_artists"],
			profileAndTopFixture,
			undefined,
			{
				recentlyPlayed: () => {
					recentCalls += 1;
					return new Response("<html>Forbidden secret-user-name</html>", {
						status: 403,
						headers: { "content-type": "text/html; charset=utf-8" },
					});
				},
				reportStreamFailure: async (stream, _message, options) => {
					failures.push({ stream, options });
				},
			},
		);
		assert.equal(recentCalls, 1);
		assert.equal(result.emittedRecords.filter((r) => r.stream === "top_artists").length, 2);
		assert.equal(result.emittedRecords.some((r) => r.stream === "recently_played_contexts"), false);
		assert.deepEqual(failures, [
			{
				stream: "recently_played_contexts",
				options: {
					recoveryHint: { action: "retry_on_connector_upgrade", retryable: false },
					diagnostics: {
						original_reason: "spotify_recently_played_status_403",
						status: 403,
						endpoint: "spclient.wg.spotify.com/recently-played/v3/user/{user}/recently-played",
					},
				},
			},
		]);
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	const line = diagnostics.find((entry) => entry.includes("stream_failed"));
	assert.ok(line);
	assert.match(line, /"status":403/);
	assert.match(line, /"contentType":"text\/html"/);
	assert.doesNotMatch(diagnostics.join("\n"), /secret-user-name|access-token|client-token/);
	assert.equal(spotifyRetryablePattern.test("spotify_recently_played_status_404"), false);
	assert.equal(spotifyRetryablePattern.test("spotify_retryable_status_404"), false);
	assert.equal(spotifyRetryablePattern.test("spotify_retryable_status_429"), true);
	assert.equal(spotifyRetryablePattern.test("spotify_retryable_status_503"), true);
	for (const code of [
		"spotify_library_total_changed",
		"spotify_library_identity_repeated",
		"spotify_playlist_total_changed",
		"spotify_saved_tracks_total_changed",
		"spotify_saved_tracks_identity_repeated",
	]) {
		assert.equal(spotifyRetryablePattern.test(code), true, code);
	}
});

test("a player without the userTopContent hash fails only the ranked lists", async () => {
	const bundle = spotifyWebFixtureBundle().split(";").filter((part) => !part.includes("userTopContent")).join(";");
	const failures: string[] = [];
	const result = await withoutTimers(() =>
		collectWithInPageFetch(["recently_played_contexts", "top_artists", "top_tracks"], profileAndTopFixture, undefined, {
			bundle,
			reportStreamFailure: async (stream) => {
				failures.push(stream);
			},
		}),
	);
	assert.deepEqual(failures.sort(), ["top_artists", "top_tracks"]);
	assert.equal(
		result.messages.some((m) => m.type === "STATE" && m.stream === "recently_played_contexts"),
		true,
	);
});

test("hashes the player sent to pathfinder are used when the bundles carry none", async () => {
	const result = await withoutTimers(() =>
		collectWithInPageFetch(["top_artists"], profileAndTopFixture, undefined, {
			bundle: "",
			seededHashes: { userTopContent: "f".repeat(64), home: "0".repeat(64) },
		}),
	);
	assert.equal(result.emittedRecords.filter((r) => r.stream === "top_artists").length, 2);
	assert.deepEqual(
		spotifyPathfinderHash(
			"https://api-partner.spotify.com/pathfinder/v1/query?operationName=libraryV3&variables=%7B%7D&extensions=" +
				encodeURIComponent(JSON.stringify({ persistedQuery: { version: 1, sha256Hash: "c".repeat(64) } })),
			null,
		),
		{ operation: "libraryV3", hash: "c".repeat(64) },
	);
	assert.equal(spotifyPathfinderHash("https://example.com/pathfinder/v2/query", "{}"), null);
});

test("the looser hash pattern reads quoted, spaced and bare-constructor definitions", async () => {
	const bundle = [
		`new Xy("fetchLibraryTracks", 'query', "${"a".repeat(64)}", null)`,
		`new a.b.c("profileAttributes","query","${"d".repeat(64)}")`,
		`{name:"userTopContent",operation:"query",sha256Hash:"${"e".repeat(64)}"}`,
	].join(";");
	const operations: string[] = [];
	await withoutTimers(() =>
		collectWithInPageFetch(["profile", "top_artists"], (operationName) => {
			operations.push(operationName);
			return profileAndTopFixture(operationName);
		}, undefined, { bundle }).catch(() => undefined),
	);
	assert.ok(operations.includes("profileAttributes"));
	assert.ok(operations.includes("userTopContent"));
});

async function withoutTimers<T>(run: () => Promise<T>): Promise<T> {
	const originalSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = ((callback: (...args: unknown[]) => void) => {
		callback();
		return 0 as unknown as NodeJS.Timeout;
	}) as typeof globalThis.setTimeout;
	try {
		return await run();
	} finally {
		globalThis.setTimeout = originalSetTimeout;
	}
}

test("a history that fills its last page ends at Spotify's past-the-end 404 and still exports", async () => {
	// Live probe 8 Nov 2026: offset 0 answered 200, offsets past the end 404
	// with an empty body. A full first page used to page into that 404 and
	// fail the export for every heavy listener.
	const diagnostics: string[] = [];
	setConnectorDiagnosticSink((line) => diagnostics.push(line));
	const offsets: string[] = [];
	const failures: string[] = [];
	try {
		const result = await collectWithInPageFetch(["recently_played_contexts"], profileAndTopFixture, undefined, {
			recentlyPlayed: (url) => {
				const offset = new URL(url).searchParams.get("offset") ?? "";
				offsets.push(offset);
				if (offset !== "0") return new Response("", { status: 404 });
				return new Response(
					JSON.stringify({
						playContexts: Array.from({ length: 50 }, (_, index) => ({
							uri: `spotify:album:album${index}`,
							lastPlayedTime: 1_720_000_000_000 - index,
							lastPlayedTrackUri: null,
						})),
					}),
					{ status: 200 },
				);
			},
			reportStreamFailure: async (stream) => {
				failures.push(stream);
			},
		});
		assert.deepEqual(offsets, ["0", "50"]);
		assert.deepEqual(failures, []);
		assert.equal(result.emittedRecords.filter((r) => r.stream === "recently_played_contexts").length, 50);
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	assert.ok(diagnostics.some((line) => line.includes("recently_played_end") && line.includes("not_found_past_end")));
});

test("a recent list cut off by the 20-page cap neither checkpoints nor attests the whole stream", async () => {
	const offsets: string[] = [];
	const result = await collectWithInPageFetch(["recently_played_contexts"], profileAndTopFixture, undefined, {
		// Every page is full, so Spotify never ends the list.
		recentlyPlayed: (url) => {
			const offset = Number(new URL(url).searchParams.get("offset"));
			offsets.push(String(offset));
			return new Response(
				JSON.stringify({
					playContexts: Array.from({ length: 50 }, (_, index) => ({
						uri: `spotify:album:album${offset + index}`,
						lastPlayedTime: 1_720_000_000_000 - offset - index,
						lastPlayedTrackUri: null,
					})),
				}),
				{ status: 200 },
			);
		},
	});
	assert.equal(offsets.length, 20);
	assert.equal(
		result.messages.some((m) => m.type === "STATE" && m.stream === "recently_played_contexts"),
		false,
	);
	assert.ok(
		result.messages.some(
			(m) =>
				m.type === "SKIP_RESULT" &&
				m.stream === "recently_played_contexts" &&
				m.reason === "spotify_recent_context_boundary_unverified",
		),
	);
	assert.deepEqual(
		selfCoverage(result.messages, "recently_played_contexts").map((report) => report.whole),
		[false],
	);
});

test("a recently-played 404 at offset 0 is an empty history, not a failure", async () => {
	const failures: string[] = [];
	const result = await collectWithInPageFetch(["recently_played_contexts"], profileAndTopFixture, undefined, {
		recentlyPlayed: () => new Response("", { status: 404 }),
		reportStreamFailure: async (stream) => {
			failures.push(stream);
		},
	});
	assert.deepEqual(failures, []);
	assert.equal(result.emittedRecords.some((r) => r.stream === "recently_played_contexts"), false);
	const coverage = result.messages.find((m) => m.type === "DETAIL_COVERAGE" && m.stream === "recently_played_contexts");
	assert.ok(coverage);
});

test("hashes the player sends while the page collector runs are heard in the page and the page fetch is restored", async () => {
	// PageShim (RSS) passes its own evaluator, so there are no host request
	// events; the in-page listener is the only way to hear the player there.
	let fetchDuringRun: unknown = null;
	const result = await withoutTimers(() =>
		collectWithInPageFetch(["top_artists"], (operationName) => {
			fetchDuringRun = globalThis.fetch;
			return profileAndTopFixture(operationName);
		}, undefined, {
			bundle: "",
			playerRequestDuringScan: { operationName: "userTopContent", sha256Hash: "f".repeat(64) },
		}),
	);
	assert.equal(result.emittedRecords.filter((r) => r.stream === "top_artists").length, 2);
	// The gql calls run after the scan: by then the page fetch is the original.
	assert.equal(typeof fetchDuringRun, "function");
	assert.doesNotMatch(String(fetchDuringRun), /notePathfinder/);
});

test("a recently-played 404 that carries a body is not the end of the list and fails the stream", async () => {
	const failures: Array<{ stream: string; options: unknown }> = [];
	const result = await collectWithInPageFetch(["recently_played_contexts", "top_artists"], profileAndTopFixture, undefined, {
		recentlyPlayed: () =>
			new Response(JSON.stringify({ error: { status: 404, message: "Not found" } }), {
				status: 404,
				headers: { "content-type": "application/json" },
			}),
		reportStreamFailure: async (stream, _message, options) => {
			failures.push({ stream, options });
		},
	});
	assert.deepEqual(failures.map((f) => f.stream), ["recently_played_contexts"]);
	assert.deepEqual((failures[0]?.options as { diagnostics?: { original_reason?: string } }).diagnostics?.original_reason, "spotify_recently_played_status_404");
	assert.equal(result.emittedRecords.filter((r) => r.stream === "top_artists").length, 2);
});

async function recentFailureOptions(error: Error): Promise<unknown[]> {
	const failures: unknown[] = [];
	await collectWithInPageFetch(["recently_played_contexts"], profileAndTopFixture, undefined, {
		recentlyPlayed: () => {
			throw error;
		},
		reportStreamFailure: async (_stream, _message, options) => {
			failures.push(options);
		},
	});
	return failures;
}

test("a browser network failure or bridge timeout on recently played is retryable", async () => {
	const expected = [
		{
			recoveryHint: { action: "retry_by_runtime", retryable: true },
			diagnostics: { original_reason: "spotify_retryable_network" },
		},
	];
	assert.deepEqual(await recentFailureOptions(new TypeError("Failed to fetch")), expected);
	assert.deepEqual(
		await recentFailureOptions(Object.assign(new Error("The operation was aborted."), { name: "AbortError" })),
		expected,
	);
});

for (const [name, failure] of [
	["503", () => new Response("", { status: 503 })],
	["429", () => new Response("", { status: 429, headers: { "retry-after": "1" } })],
	["dropped connection", () => { throw new TypeError("Failed to fetch"); }],
] as const) {
	test(`one ${name} on recently played is asked for again`, async () => {
		let calls = 0;
		const result = await withoutTimers(() =>
			collectWithInPageFetch(["recently_played_contexts"], profileAndTopFixture, undefined, {
				recentlyPlayed: () => {
					calls += 1;
					if (calls === 1) return failure();
					return new Response(JSON.stringify({ playContexts: [
						{ uri: "spotify:album:album1", lastPlayedTime: 1_720_000_000_000, lastPlayedTrackUri: null },
					] }), { status: 200 });
				},
			}),
		);
		assert.equal(calls, 2);
		assert.equal(result.emittedRecords.filter((r) => r.stream === "recently_played_contexts").length, 1);
	});
}

test("something played between two pages of recently played repeats a row, which is taken once", async () => {
	const failures: unknown[] = [];
	const context = (index: number) => ({
		uri: `spotify:album:album${index}`,
		lastPlayedTime: 1_720_000_000_000 - index,
		lastPlayedTrackUri: null,
	});
	const before = Array.from({ length: 70 }, (_, index) => context(index));
	// The new context moves every other row one place down, so the last row of
	// page 1 comes again as the first row of page 2.
	const after = [{ ...context(0), uri: "spotify:album:justplayed", lastPlayedTime: 1_720_000_001_000 }, ...before];
	const result = await collectWithInPageFetch(["recently_played_contexts"], profileAndTopFixture, undefined, {
		recentlyPlayed: (url) => {
			const offset = Number(new URL(url).searchParams.get("offset"));
			const list = offset === 0 ? before : after;
			return new Response(JSON.stringify({ playContexts: list.slice(offset, offset + 50) }), { status: 200 });
		},
		reportStreamFailure: async (_stream, _message, options) => {
			failures.push(options);
		},
	});
	assert.deepEqual(failures, []);
	assert.deepEqual(
		result.emittedRecords
			.filter((r) => r.stream === "recently_played_contexts")
			.map((r) => r.data.id),
		before.map(({ uri }) => uri),
	);
	// The repeated row is not a missing one: nothing is reported, and the position is saved.
	assert.equal(result.messages.some((m) => m.type === "SKIP_RESULT"), false);
	assert.ok(result.messages.some((m) => m.type === "STATE" && m.stream === "recently_played_contexts"));
});

/** Recently played from these pages, by offset. A page past them ends the list. */
async function recentFromPages(pages: ReadonlyArray<readonly number[]>) {
	const offsets: number[] = [];
	const failures: unknown[] = [];
	const result = await collectWithInPageFetch(["recently_played_contexts"], profileAndTopFixture, undefined, {
		recentlyPlayed: (url) => {
			const offset = Number(new URL(url).searchParams.get("offset"));
			offsets.push(offset);
			const page = pages[offsets.length - 1];
			if (!page) return new Response("", { status: 404 });
			return new Response(
				JSON.stringify({
					playContexts: page.map((index) => ({
						uri: `spotify:album:album${index}`,
						lastPlayedTime: 1_720_000_000_000 - index,
						lastPlayedTrackUri: null,
					})),
				}),
				{ status: 200 },
			);
		},
		reportStreamFailure: async (_stream, _message, options) => {
			failures.push(options);
		},
	});
	return {
		failures,
		offsets,
		skipped: result.messages.some((m) => m.type === "SKIP_RESULT"),
		uris: result.emittedRecords
			.filter((r) => r.stream === "recently_played_contexts")
			.map((r) => r.data.id),
	};
}

const upTo = (from: number, to: number): number[] =>
	Array.from({ length: to - from }, (_, index) => from + index);
const albums = (count: number): string[] =>
	upTo(0, count).map((index) => `spotify:album:album${index}`);

test("a row that comes twice on one page of recently played is taken once", async () => {
	const read = await recentFromPages([[0, 1, 1, 2]]);
	assert.deepEqual(read.uris, albums(3));
	assert.deepEqual(read.failures, []);
	assert.equal(read.skipped, false);
});

test("a full page of known recently played rows is read past, not dropped", async () => {
	// The same rows in another order, so the page itself is not the same.
	// The older rows after the repeat are still read, and the rows from
	// before it are kept.
	const read = await recentFromPages([upTo(0, 50), upTo(0, 50).reverse(), upTo(50, 60)]);
	assert.deepEqual(read.offsets, [0, 50, 100]);
	assert.deepEqual(read.uris, albums(60));
	assert.deepEqual(read.failures, []);
	assert.equal(read.skipped, false);
});

test("a short last page of known recently played rows is the end of the list", async () => {
	// 50 rows, and something played meanwhile: the last row comes again, alone.
	const read = await recentFromPages([upTo(0, 50), [49]]);
	assert.deepEqual(read.offsets, [0, 50]);
	assert.deepEqual(read.uris, albums(50));
	assert.deepEqual(read.failures, []);
});

test("a repeated full page of recently played does not drop the list", async () => {
	// Fifty contexts played while the list is read move every row a page
	// down, so page 2 repeats page 1 and the older rows follow it. The
	// repeated rows are taken once and reading continues past them; the
	// rows already read are not dropped with the repeat.
	const read = await recentFromPages([
		upTo(0, 50),
		upTo(0, 50),
		upTo(50, 100),
		upTo(100, 110),
	]);
	assert.deepEqual(read.offsets, [0, 50, 100, 150]);
	assert.deepEqual(read.uris, albums(110));
	assert.deepEqual(read.failures, []);
	assert.equal(read.skipped, false);
});

test("a recently played page that never moves stops at the page cap and keeps its rows", async () => {
	// The same full page at every offset: reading stops at the cap, the
	// list is reported unfinished, and the rows read are still exported.
	const read = await recentFromPages(
		Array.from({ length: 25 }, () => upTo(0, 50)),
	);
	assert.equal(read.offsets.length, 20);
	assert.deepEqual(read.uris, albums(50));
	assert.deepEqual(read.failures, []);
	assert.equal(read.skipped, true);
});

test("a player missing only userTopContent is loaded once more before the ranked lists are given up", async () => {
	const gotos: unknown[] = [];
	const failures: string[] = [];
	const without = spotifyWebFixtureBundle().split(";").filter((part) => !part.includes("userTopContent")).join(";");
	const result = await withoutTimers(() =>
		collectWithInPageFetch(["recently_played_contexts", "top_artists"], profileAndTopFixture, undefined, {
			// The first evaluation scans three times without it; the reloaded
			// player has it.
			bundle: (request) => (request <= 3 ? without : spotifyWebFixtureBundle()),
			onGoto: (_url, options) => gotos.push(options),
			reportStreamFailure: async (stream) => {
				failures.push(stream);
			},
		}),
	);
	assert.deepEqual(failures, []);
	assert.deepEqual(gotos.slice(-1), [{ waitUntil: "load" }]);
	assert.equal(result.emittedRecords.filter((r) => r.stream === "top_artists").length, 2);
});

test("a ranking whose total changes between pages omits only that stream", async () => {
	const page = (total: number, id: string) => ({
		timeRange: "SHORT_TERM",
		payload: {
			data: {
				me: {
					profile: {
						topArtists: {
							totalCount: total,
							items: [{ data: { uri: `spotify:artist:${id}`, name: id, genres: [], stats: { followers: 1 }, popularity: 5 } }],
						},
					},
				},
			},
		},
	});
	const data = {
		...webFixture,
		recent_context_pages: [{ playContexts: [{ uri: "spotify:album:album1", lastPlayedTime: 1720000000123, lastPlayedTrackUri: null }] }],
		top_artist_pages: [page(2, "a1"), page(3, "a2")],
		top_track_pages: [],
		sourceCounts: {},
	};
	const failures: unknown[] = [];
	const { ctx, emittedRecords } = makeContext(data, ["recently_played_contexts", "top_artists"]);
	await spotifyCollect({
		...ctx,
		reportStreamFailure: async (stream, _message, options) => {
			failures.push([stream, options?.recoveryHint]);
		},
	});
	// The next sync reads a list that no longer moves, so no new connector is needed.
	assert.deepEqual(failures, [
		["top_artists", { action: "retry_by_runtime", retryable: true }],
	]);
	assert.equal(emittedRecords.filter((r) => r.stream === "recently_played_contexts").length, 1);
	assert.equal(emittedRecords.some((r) => r.stream === "top_artists"), false);
});
