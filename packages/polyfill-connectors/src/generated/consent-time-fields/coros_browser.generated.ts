// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// GENERATED FILE — do not hand-edit. Produced by
// scripts/generate-consent-time-fields.ts from connectors/coros_browser/manifest.json
// alone. A built coros_browser artifact resolves the consent-time-field table to
// this file, so editing another connector's consent fields never changes it.
// Regenerate with `node --experimental-strip-types
// scripts/generate-consent-time-fields.ts` from packages/polyfill-connectors.

import type { ConsentTimeField } from "../../time-range.ts";

export const CONSENT_BOUND_CONNECTOR: string | null = "coros_browser";

export const CONSENT_TIME_FIELDS: Readonly<
	Record<string, Readonly<Record<string, ConsentTimeField | null>>>
> = {
	coros_browser: {
		activities: { field: "start_at", format: "date-time" },
		daily_metrics: { field: "date", format: "date" },
		planned_workouts: { field: "date", format: "date" },
		profile: null,
	},
};

export const STREAM_PARENTS: Readonly<
	Record<string, Readonly<Record<string, readonly string[]>>>
> = {};
