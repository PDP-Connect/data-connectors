// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
	collectPolarFlow,
	type PolarCollectContext,
	probeOnPage,
} from "../../../connectors/polar_flow/index.ts";
import { validateRecord } from "../../../connectors/polar_flow/schemas.ts";
import { applyRequestedScopeEntries } from "../requested-scope-entries.ts";
import { definePageShimEntry, type ShimPage } from "../runtime.ts";

definePageShimEntry((page) => ({
	platform: "polar_flow",
	scopes: ["polar_flow.training_sessions"],
	version: "test",
	loginUrl: "https://flow.polar.com/login",
	loginMessage: "Sign in to Polar Flow.",
	probe: (pw) => probeOnPage(pw as never),
	validateRecord: validateRecord as never,
	prepareRequested: (requested) =>
		applyRequestedScopeEntries(
			requested,
			(
				page as ShimPage & { requestedScopeEntries?: () => unknown }
			).requestedScopeEntries?.(),
			"polar_flow",
		),
	collect: (ctx) =>
		collectPolarFlow(ctx as unknown as PolarCollectContext, {
			heartRateBudgetMs: ctx.state.training_sessions ? 240_000 : 0,
			sleep: async () => undefined,
		}),
	toScope: (_stream, records) => ({ records }),
	emptyScopeFromCheckpoint: true,
	summarize: (scopes) => ({
		count:
			(
				scopes["polar_flow.training_sessions"] as
					| { records?: unknown[] }
					| undefined
			)?.records?.length ?? 0,
		label: "records",
		details: {},
	}),
}));
