// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { collectAllStreams, probeICloudNotesSession } from "../../../connectors/icloud_notes/index.ts";
import { validateRecord } from "../../../connectors/icloud_notes/schemas.ts";
import { definePageShimEntry } from "../runtime.ts";

declare const PAGESHIM_CONNECTOR_VERSION: string;
declare const PAGESHIM_CONNECTOR_STREAMS: string[];

definePageShimEntry(() => ({
	platform: "icloud_notes",
	scopes: PAGESHIM_CONNECTOR_STREAMS.map((stream) => `icloud_notes.${stream}`),
	version: PAGESHIM_CONNECTOR_VERSION,
	loginUrl: "https://www.icloud.com/notes",
	loginMessage: "Sign in to iCloud Notes, then return here.",
	prepareProbe: async (pw) => { await pw.goto("https://www.icloud.com/notes"); },
	probe: (pw) => probeICloudNotesSession(pw as never),
	validateRecord,
	// PageShim hands the host plain records and has no way to say "delete".
	collect: (ctx) => collectAllStreams(ctx as never, { sendsDeletes: false }),
	emptyScopeFromCheckpoint: true,
	toScope: (_stream, records) => ({ records }),
	summarize: (scopes) => {
		const count = Object.values(scopes).reduce<number>((total, scope) =>
			total + ((scope as { records?: unknown[] }).records?.length ?? 0), 0);
		return { count, label: count === 1 ? "item" : "items", details: count + " iCloud items" };
	},
}));
