// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// GENERATED FILE — do not hand-edit. Produced by
// scripts/generate-consent-time-fields.ts from connectors/steam/manifest.json
// alone. A built steam artifact resolves the consent-time-field table to
// this file, so editing another connector's consent fields never changes it.
// Regenerate with `node --experimental-strip-types
// scripts/generate-consent-time-fields.ts` from packages/polyfill-connectors.

import type { ConsentTimeField } from "../../time-range.ts";

export const CONSENT_BOUND_CONNECTOR: string | null = "steam";

export const CONSENT_TIME_FIELDS: Readonly<
	Record<string, Readonly<Record<string, ConsentTimeField | null>>>
> = {
	steam: {
		friends: { field: "friend_since_at", format: "date-time" },
		owned_games: { field: "last_played_at", format: "date-time" },
		profile: null,
		recently_played_games: null,
		steam_level: null,
	},
};

export const STREAM_PARENTS: Readonly<
	Record<string, Readonly<Record<string, readonly string[]>>>
> = {};
