// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// A conversations stream that fails with no records, reported either as a raw
// portable SKIP_RESULT or through ctx.reportStreamFailure, or whose one item
// was not read (ctx.itemNotRead), optionally next to a memories stream that
// completes.
import { definePageShimEntry } from "../runtime.ts";
declare const PAGESHIM_STREAM_FAILURE_MODE: "item" | "report" | "skip";
declare const PAGESHIM_STREAM_FAILURE_OPTIONS: { retryable?: boolean; recoveryHint?: { action: string; retryable?: boolean } };
const MESSAGE = "The conversations list failed to load.";
definePageShimEntry(() => ({
	platform: "chatgpt",
	scopes: ["chatgpt.conversations", "chatgpt.memories"],
	version: "1.0.0",
	loginUrl: "https://chatgpt.test/",
	loginMessage: "Sign in",
	validateRecord: () => ({ ok: true, data: {} }) as never,
	probe: async () => true,
	collect: async ({ emit, itemNotRead, reportStreamFailure, requested }) => {
		if (requested.has("memories")) {
			await emit({ type: "RECORD", stream: "memories", data: { id: "m1" } });
			await emit({ type: "STATE", stream: "memories", cursor: { done: true } });
		}
		if (PAGESHIM_STREAM_FAILURE_MODE === "report") {
			await reportStreamFailure?.("conversations", MESSAGE, typeof PAGESHIM_STREAM_FAILURE_OPTIONS === "undefined" ? { retryable: true } : PAGESHIM_STREAM_FAILURE_OPTIONS);
			return;
		}
		if (PAGESHIM_STREAM_FAILURE_MODE === "item") {
			await itemNotRead?.({
				stream: "conversations",
				recordKey: "c1",
				message: MESSAGE,
				reason: "source_unrepresentable",
				otherwise: {
					reason: "conversation_unreadable",
					recovery_hint: { action: "retry_by_runtime", retryable: true },
				},
			});
			return;
		}
		await emit({
			type: "SKIP_RESULT",
			stream: "conversations",
			reason: "stream_collection_failed",
			message: MESSAGE,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
	},
	toScope: (_stream, records) => ({ records }),
	summarize: (scopes) => ({
		count: Object.values(scopes).reduce(
			(total: number, scope) =>
				total + ((scope as { records?: unknown[] }).records?.length ?? 0),
			0,
		),
		label: "items",
		details: {},
	}),
}));
