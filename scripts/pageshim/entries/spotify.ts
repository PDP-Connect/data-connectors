// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Spotify on PageShim. The same as the generated entry, plus the cover that
// hides the web player while the first session check runs there.
import { probeSpotifyMobileSession, spotifyMobileCollect } from "../../../connectors/spotify/index.ts";
import { validateRecord } from "../../../connectors/spotify/schemas.ts";
import { applyRequestedScopeEntries } from "../requested-scope-entries.ts";
import { definePageShimEntry, type ShimPage } from "../runtime.ts";
import { installSignInCover } from "../sign-in-cover.ts";

// Defined by build.mjs from connectors/spotify/manifest.json.
declare const PAGESHIM_CONNECTOR_VERSION: string;
declare const PAGESHIM_CONNECTOR_STREAMS: string[];

const STREAMS = PAGESHIM_CONNECTOR_STREAMS;
const LOGIN_URL = "https://accounts.spotify.com/en/login?continue=https%3A%2F%2Fopen.spotify.com%2F";

// Older host Proxies throw when an optional member is absent. Guard only the
// lookup: a present method must still fail closed on invalid scope metadata.
function requestedScopeEntries(page: ShimPage): unknown {
	let method: (() => unknown) | undefined;
	try {
		method = (page as ShimPage & { requestedScopeEntries?: () => unknown }).requestedScopeEntries;
	} catch {
		return undefined;
	}
	return method?.call(page);
}

definePageShimEntry((page) => ({
	platform: "spotify",
	scopes: STREAMS.map((stream) => `spotify.${stream}`),
	version: PAGESHIM_CONNECTOR_VERSION,
	loginUrl: LOGIN_URL,
	loginMessage: "Sign in to Spotify, then return here.",
	validateRecord,
	probe: async (facade) => {
		const signedIn = await probeSpotifyMobileSession(facade as never);
		if (signedIn) await cover.signedIn();
		return signedIn;
	},
	prepareRequested: (requested) =>
		applyRequestedScopeEntries(requested, requestedScopeEntries(page), "spotify"),
	collect: (ctx) => spotifyMobileCollect(ctx as never),
	toScope: (_stream, records) => ({ records }),
	emptyScopeFromCheckpoint: true,
	summarize: (scopes) => {
		const details = Object.fromEntries(STREAMS.map((stream) => [
			stream,
			(scopes[`spotify.${stream}`] as { records?: unknown[] } | undefined)?.records?.length ?? 0,
		]));
		const count = Object.values(details).reduce((sum, value) => sum + value, 0);
		return { count, label: count === 1 ? "record" : "records", details };
	},
}));
const cover = installSignInCover("Opening Spotify\u2026", LOGIN_URL);
