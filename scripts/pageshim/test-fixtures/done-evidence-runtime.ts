// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Built with the youtube manifest: watch_history is incremental, the others
// are declared full refresh (incremental: false).
import { buildFullScanCoverageMessage } from "../../../packages/polyfill-connectors/src/connector-runtime.ts";
import { definePageShimEntry } from "../runtime.ts";

const STREAMS = [
	"watch_history",
	"likes",
	"playlist_items",
	"playlists",
	"subscriptions",
	"watch_later",
];

definePageShimEntry(() => ({
	platform: "youtube",
	scopes: STREAMS.map((stream) => `youtube.${stream}`),
	version: "1.0.0",
	loginUrl: "https://chatgpt.test/",
	loginMessage: "Sign in",
	validateRecord: (_stream, data) => ({ ok: true, data }) as never,
	probe: async () => true,
	collect: async ({ emit, emitRecord }) => {
		// (a) Rows and a checkpoint, no whole-stream report.
		await emitRecord("watch_history", { id: "w1" });
		await emit({
			type: "STATE",
			stream: "watch_history",
			cursor: { after: "w1" },
		});
		// A complete, checkpointed, empty stream with no whole-stream report of
		// its own: the runtime infers nothing from the checkpoint.
		await emit({
			type: "STATE",
			stream: "likes",
			cursor: { verified_empty: true },
		});
		// (b) Read to its end, found empty, and reported as read in full.
		await emit({
			type: "STATE",
			stream: "watch_later",
			cursor: { verified_empty: true },
		});
		await emit(buildFullScanCoverageMessage("watch_later", 0));
		// The connector's own report that it read the whole stream.
		await emitRecord("playlist_items", { id: "p1" });
		await emitRecord("playlist_items", { id: "p2" });
		await emit(buildFullScanCoverageMessage("playlist_items", 2));
		// (c) Rows, but the end of the list was not proven.
		await emitRecord("playlists", { id: "l1" });
		await emit({
			type: "SKIP_RESULT",
			stream: "playlists",
			reason: "inventory_not_proven_complete",
			message: "the list did not prove its end",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
		// (d) Skipped.
		await emit({
			type: "SKIP_RESULT",
			stream: "subscriptions",
			reason: "not_available",
			message: "not available",
			recovery_hint: { action: "not_retriable", retryable: false },
		});
	},
	toScope: (_stream, records) => ({ records }),
	summarize: () => ({ count: 0, label: "records", details: {} }),
}));
