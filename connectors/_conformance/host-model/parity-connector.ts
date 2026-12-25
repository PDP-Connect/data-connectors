// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A connector for runtime-parity.test.ts: each stream ends its sync in its own way. */

import { isMainModule } from "@pdpp/connector-protocol";
import {
	type CollectContext,
	createConnectorFailure,
	type RecordData,
	runConnector,
	type ValidateRecord,
} from "../../../packages/polyfill-connectors/src/connector-runtime.ts";

export const wiring = {
	validateRecord: ((_stream, data) =>
		data.id === "bad-shape"
			? { ok: false, issues: [{ path: "id", message: "bad" }] }
			: { ok: true, data }) as ValidateRecord,
	isTombstone: (_stream: string, data: RecordData) => data.deleted === true,
};

const steps: Record<string, (ctx: CollectContext) => Promise<void>> = {
	plain: async (ctx) => {
		await ctx.emitRecord("plain", { id: "gone", deleted: true });
		await ctx.emitRecord("plain", { id: "bad-shape" });
		await ctx.emitRecord("unrequested", { id: "x" });
	},
	given: (ctx) =>
		ctx.emitRecord("given", {
			id: JSON.stringify([ctx.state, ctx.collectionMode, ctx.recoveryOnly]),
		}),
	failing: async (ctx) =>
		ctx.reportStreamFailure?.("failing", "Not read.", { retryable: true }),
	unproven: (ctx) =>
		ctx.emit({
			type: "SKIP_RESULT",
			stream: "unproven",
			reason: "inventory_not_proven_complete",
			message: "The end was not seen.",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		}),
	throwing: async () => {
		throw createConnectorFailure("source_gone", "The source went away.");
	},
};

export async function collect(ctx: CollectContext): Promise<void> {
	for (const stream of ctx.requested.keys()) {
		await ctx.emitRecord(stream, { id: "early", at: "2026-01-01T00:00:00Z" });
		await ctx.emitRecord(stream, { id: "late", at: "2026-03-01T00:00:00Z" });
		await steps[stream]?.(ctx);
		await ctx.emit({ type: "STATE", stream, cursor: { read: stream } });
	}
}

if (isMainModule(import.meta.url))
	runConnector({
		name: "host_model_parity",
		timeRangeField: "at",
		...wiring,
		collect,
	});
