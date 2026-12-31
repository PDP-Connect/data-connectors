// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// GENERATED FILE — do not hand-edit. Produced by
// scripts/generate-consent-time-fields.ts from connectors/google_messages/manifest.json
// alone. A built google_messages artifact resolves the consent-time-field table to
// this file, so editing another connector's consent fields never changes it.
// Regenerate with `node --experimental-strip-types
// scripts/generate-consent-time-fields.ts` from packages/polyfill-connectors.

import type { ConsentTimeField } from "../../time-range.ts";

export const CONSENT_BOUND_CONNECTOR: string | null = "google_messages";

export const CONSENT_TIME_FIELDS: Readonly<
	Record<string, Readonly<Record<string, ConsentTimeField | null>>>
> = {
	google_messages: {
		account_profile: null,
		attachments: { field: "sent_at", format: "date-time" },
		conversations: { field: "last_message_at", format: "date-time" },
		messages: { field: "sent_at", format: "date-time" },
		participants: null,
	},
};

export const STREAM_PARENTS: Readonly<
	Record<string, Readonly<Record<string, readonly string[]>>>
> = {};
