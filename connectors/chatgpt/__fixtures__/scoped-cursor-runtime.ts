// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { runConnector } from "../../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConversationsAndMessagesStreams } from "../index.ts";
import { validateRecord } from "../schemas.ts";
import type { ChatGptApi } from "../types.ts";
import {
	NO_DETAIL_WAITS,
	readConversationDetail,
} from "./empty-conversation-details.ts";
import { makePagingApi } from "./paging-conversation-api.ts";

runConnector({
	name: "chatgpt",
	validateRecord,
	async collect(ctx) {
		// Enough settled records for the collector to checkpoint during the run.
		const newer = Array.from({ length: 25 }, (_, i) => ({
			id: `new-${i}`,
			update_time: "2026-03-03T00:00:00.000Z",
		}));
		const restored = process.env.CHATGPT_FIXTURE_RESTORED_DATE;
		const undated = { id: "later-dated" };
		const paged = process.env.CHATGPT_FIXTURE_PAGED;
		const searchRows =
			paged === "overflow"
				? Array.from({ length: 201 }, (_, i) => ({ id: `undated-${i}` }))
				: paged
					? paged === "first"
						? [undated]
						: []
					: [...newer, { ...undated, update_time: restored || "invalid" }];
		// Three rows per page hit the real 50-page primary slice at offset 150.
		const primaryRows = paged
			? [
					...Array.from({ length: 165 }, (_, i) => ({
						id: `old-${i}`,
						update_time: 1735689600 - i,
					})),
					...(restored ? [{ ...undated, update_time: restored }] : []),
				]
			: [...newer, restored ? { ...undated, update_time: restored } : undated];
		const search = makePagingApi({
			list: () => searchRows,
			detail(id) {
				process.stderr.write(`fixture detail: ${id}\n`);
				return readConversationDetail(`/conversation/${id}`);
			},
		});
		const api: ChatGptApi = {
			...search,
			fetch(path, options) {
				if (!path.startsWith("/conversations?"))
					return search.fetch(path, options);
				const offset = Number(
					new URLSearchParams(path.split("?")[1]).get("offset"),
				);
				return Promise.resolve({
					status: 200,
					json: {
						items: primaryRows.slice(offset, paged ? offset + 3 : undefined),
						total: primaryRows.length,
					},
				});
			},
		};
		await runConversationsAndMessagesStreams(
			{ ...ctx, api, sleep: NO_DETAIL_WAITS.sleep },
			ctx.state,
			{ detailPacing: NO_DETAIL_WAITS },
		);
	},
});
