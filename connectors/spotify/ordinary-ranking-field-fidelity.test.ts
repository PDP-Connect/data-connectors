// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTopRows } from "./index.ts";

const track = {
	data: {
		uri: "spotify:track:inventedTrackA",
		name: "Bench Sample A",
		artists: {
			items: [
				{ profile: { name: "Invented Performer A" } },
				{ name: "Invented Performer B" },
			],
		},
		albumOfTrack: { name: "Invented Collection Q" },
		trackDuration: { totalMilliseconds: 187_654 },
	},
};

const trackPage = {
	data: { me: { profile: { topTracks: { items: [track], totalCount: 1 } } } },
};

test("Spotify top tracks preserve the album name separately from the track title", () => {
	const result = parseTopRows([trackPage], "top_tracks", "long_term");
	assert.equal(result.rows.length, 1);
	assert.equal(result.rows[0]?.name, "Bench Sample A");
	assert.equal(result.rows[0]?.album_name, "Invented Collection Q");
});

test("Spotify top tracks preserve all credited performers in provider order", () => {
	const result = parseTopRows([trackPage], "top_tracks", "short_term");
	assert.equal(result.rows.length, 1);
	assert.deepEqual(result.rows[0]?.artist_names, [
		"Invented Performer A",
		"Invented Performer B",
	]);
});

test("Spotify top artists preserve follower counts distinct from popularity scores", () => {
	const result = parseTopRows(
		[{
			data: {
				me: {
					profile: {
						topArtists: {
							totalCount: 2,
							items: [
								{ data: {
									uri: "spotify:artist:inventedArtistA", name: "Invented Performer A",
									genres: ["invented-style"], stats: { followers: 43_210 }, popularity: 17,
								} },
								{ data: {
									uri: "spotify:artist:inventedArtistB", name: "Invented Performer B",
									genres: [], stats: { followers: 0 }, popularity: 0,
								} },
							],
						},
					},
				},
			},
		}],
		"top_artists",
		"long_term",
	);
	assert.deepEqual(result.rows.map(({ id, followers, popularity }) => ({ id, followers, popularity })), [
		{ id: "inventedArtistA", followers: 43_210, popularity: 17 },
		{ id: "inventedArtistB", followers: 0, popularity: 0 },
	]);
});
