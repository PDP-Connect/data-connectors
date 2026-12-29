// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A made-up Facebook for the tests that run several syncs in a row: lists that
 * change between syncs, items that cannot be read, and cursors that stop
 * working. Only the network is made up; the connector and the hosts are real.
 */

import { readFileSync } from "node:fs";
import {
	type CollectContext,
	consentTimeFieldResolver,
	type DetailGapStartEntry,
	type RecordData,
	type StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import type { Host } from "../_conformance/host-model/hosts.ts";
import {
	runOnce,
	type SyncPlan,
} from "../_conformance/host-model/run-syncs.ts";
import {
	collectFacebook,
	type FacebookServices,
	type GraphqlCall,
	PAGE_DEADLINES,
	type PageGraphqlResult,
} from "./collect.ts";
import {
	ACTIVITY_CATEGORIES,
	FB_ORIGIN,
	FRIENDS_OPERATION,
	GROUPS_OPERATION,
	type JsonRecord,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

export type PlacedStream =
	"comments" | "friends" | "groups" | "posts" | "reactions";

/** What makes an item unreadable. */
export type Damage =
	/** No time, but the id is there. */
	| "undated"
	/** Neither an id nor a time. */
	| "nameless"
	/** Facebook reports an error on its text. */
	| "errored"
	/** Its text is not text. */
	| "binary";

export interface Item {
	damage?: Damage | undefined;
	id: string;
	/** Where the list shows it; a pinned post stands above newer ones. */
	rank: number;
	text: string;
	/** Epoch seconds. */
	time: number;
}

export interface PageRequest {
	/** The rank to go on below, or null for the top of the list. */
	after: number | null;
	/** The query named an end date. */
	dated: boolean;
	stream: PlacedStream;
}

/** The date variables of a timeline query, in epoch seconds. */
interface Dates {
	after: number | null;
	before: number | null;
}
const NO_DATES: Dates = { after: null, before: null };

/** What Facebook does with a request instead of answering it. */
export type Trouble =
	| "bad_request"
	| "empty_end"
	| "empty_more"
	| "healthy_empty_end"
	| "refused"
	| "server_error"
	| "temporary"
	| "timeout"
	| "top_again";

const HOUR = 3600;
const PER_PAGE: Readonly<Record<PlacedStream, number>> = {
	posts: 3,
	comments: 25,
	friends: 8,
	groups: 20,
	reactions: 25,
};
/** Where an answer holds each list. */
const LIST_PATH: Readonly<Record<PlacedStream, readonly string[]>> = {
	posts: ["node", "timeline_list_feed_units"],
	comments: ["node", "activity_log_stories"],
	friends: ["node", "pageItems"],
	groups: ["viewer", "all_joined_groups", "tab_groups_list"],
	reactions: ["node", "activity_log_stories"],
};

export const manifest = JSON.parse(
	readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
) as SyncPlan["manifest"];

const response = (body: unknown, status = 200): PageGraphqlResult => ({
	kind: "response",
	status,
	url: `${FB_ORIGIN}/api/graphql/`,
	contentType: "application/json",
	mitigated: null,
	text: JSON.stringify(body),
});

function nodeFor(stream: PlacedStream, item: Item, viewer: string): JsonRecord {
	const text = item.damage === "binary" ? "bad\u0000bytes" : item.text;
	const named = item.damage !== "nameless";
	// Friends and groups have no date, so there "undated" is no damage.
	if (stream === "friends")
		return {
			node: named ? { id: item.id } : {},
			title: { text },
			url: `${FB_ORIGIN}/friend.${item.id}`,
			actions_renderer: {
				action: { profile_owner: { friendship_status: "ARE_FRIENDS" } },
			},
		};
	if (stream === "groups")
		return {
			...(named ? { id: item.id } : {}),
			name: text,
			url: `${FB_ORIGIN}/groups/${named ? item.id : "name"}/`,
			viewer_join_state: "MEMBER",
		};
	const dated = named && item.damage !== "undated";
	return {
		...(named ? { id: stream === "posts" ? `unit-${item.id}` : item.id } : {}),
		...(named && stream === "posts" ? { post_id: item.id } : {}),
		creation_time: dated ? item.time : null,
		actors: [{ id: viewer, name: "Ada Example" }],
		message: { text },
		title: { text: "Ada Example" },
	};
}

/** What a dated query adds to its cursors: they are good for that query only. */
const cursorTag = ({ after, before }: Dates): string =>
	after === null && before === null ? "" : `|${before}|${after}`;

/** One person's Facebook. */
export class FakeFacebook {
	readonly account: string;
	private readonly firstId: number;
	/** How many items the page itself shows before the first request. */
	firstPage: number | null = null;
	/** Set when the page of a list cannot be opened. */
	cannotOpen: PlacedStream | null = null;
	/** Whether the timeline applies its date variables, as the real one does. */
	honorsDates = false;
	/** Cursors that were sent with another query than the one they came from. */
	strayCursors = 0;
	/** The time of the running sync. */
	now = Date.UTC(2026, 9, 26);
	readonly items: Record<PlacedStream, Item[]> = {
		comments: [],
		friends: [],
		groups: [],
		posts: [],
		reactions: [],
	};
	requests: PageRequest[] = [];
	trouble: (request: PageRequest) => Trouble | null = () => null;

	constructor(account = "100476", firstId = 5_000_000) {
		this.account = account;
		this.firstId = firstId;
	}

	/** Adds `count` items an hour apart, the newest `newest` hours after the start. */
	fill(stream: PlacedStream, count: number, newest = 0): void {
		for (let n = 0; n < count; n += 1) this.add(stream, newest - n);
	}

	add(stream: PlacedStream, hour: number, patch: Partial<Item> = {}): Item {
		const time = 1_700_000_000 + hour * HOUR;
		const id =
			stream === "comments" || stream === "reactions"
				? `S:_I1:VK:${this.firstId + hour}`
				: String(this.firstId + hour);
		const item: Item = { id, rank: time, text: `text ${id}`, time, ...patch };
		this.items[stream].push(item);
		this.items[stream].sort((a, b) => b.rank - a.rank);
		return item;
	}

	at(stream: PlacedStream, index: number): Item {
		const item = this.items[stream].at(index);
		if (!item) throw new Error(`no ${stream} item ${index}`);
		return item;
	}

	/** The ids a sync can read now. */
	readable(stream: PlacedStream): string[] {
		return this.items[stream]
			.filter((item) => !item.damage)
			.map((item) => item.id);
	}

	private page(
		stream: PlacedStream,
		after: number | null,
		dates = NO_DATES,
		pageInfo?: { end_cursor: string | null; has_next_page: boolean },
	): JsonRecord {
		const below = this.items[stream].filter(
			(item) =>
				(after === null || item.rank < after) &&
				(dates.after === null || item.time >= dates.after) &&
				(dates.before === null || item.time < dates.before),
		);
		const shown = below.slice(
			0,
			(after === null ? this.firstPage : null) ?? PER_PAGE[stream],
		);
		const path = LIST_PATH[stream];
		const errors = shown.flatMap((item, index) =>
			item.damage === "errored"
				? [
						{
							message: "field error",
							path: [
								...path,
								"edges",
								index,
								"node",
								stream === "friends" || stream === "groups"
									? "title"
									: "message",
							],
						},
					]
				: [],
		);
		const list: JsonRecord = {
			edges: shown.map((item) => ({
				node: nodeFor(stream, item, this.account),
			})),
			page_info: pageInfo ?? {
				end_cursor: String(shown.at(-1)?.rank ?? "end") + cursorTag(dates),
				has_next_page: below.length > shown.length,
			},
		};
		const data = path.reduceRight<JsonRecord>(
			(inner, step) => ({
				[step]: step === "node" ? { id: this.account, ...inner } : inner,
			}),
			list,
		);
		return {
			data,
			...(errors.length > 0 ? { errors } : {}),
		};
	}

	private async answer(call: GraphqlCall): Promise<PageGraphqlResult> {
		const variables = JSON.parse(call.variables) as JsonRecord;
		const stream: PlacedStream =
			call.friendlyName === FRIENDS_OPERATION.friendlyName
				? "friends"
				: call.friendlyName === GROUPS_OPERATION.friendlyName
					? "groups"
					: variables.category_key === ACTIVITY_CATEGORIES.comment
						? "comments"
						: variables.category_key === ACTIVITY_CATEGORIES.reaction
							? "reactions"
							: "posts";
		const numberIn = (value: unknown): number | null =>
			typeof value === "number" ? value : null;
		const asked: Dates = {
			after: numberIn(variables.afterTime),
			before: numberIn(variables.beforeTime),
		};
		const dates = this.honorsDates ? asked : NO_DATES;
		const [rank, ...tag] = String(variables.cursor ?? "").split("|");
		const after = typeof variables.cursor === "string" ? Number(rank) : null;
		const request: PageRequest = {
			after,
			dated: asked.before !== null,
			stream,
		};
		this.requests.push(request);
		if (
			after !== null &&
			tag.map((part) => `|${part}`).join("") !== cursorTag(dates)
		) {
			this.strayCursors += 1;
			return response({ data: null, errors: [{ message: "bad cursor" }] });
		}
		switch (this.trouble(request)) {
			case "timeout":
				return new Promise(() => undefined);
			case "bad_request":
				return response({ errors: [{ message: "bad request" }] }, 400);
			case "server_error":
				return response({ errors: [{ message: "try again" }] }, 500);
			case "refused":
				return response({ data: null, errors: [{ message: "bad cursor" }] });
			case "temporary":
				return response({
					data: null,
					errors: [{ message: "Please try again later" }],
				});
			case "empty_end":
				return response(this.page(stream, Number.NEGATIVE_INFINITY));
			case "empty_more":
				return response(
					this.page(stream, Number.NEGATIVE_INFINITY, dates, {
						end_cursor: "unexpected-more",
						has_next_page: true,
					}),
				);
			case "healthy_empty_end":
				return response(
					this.page(stream, Number.NEGATIVE_INFINITY, dates, {
						end_cursor: null,
						has_next_page: false,
					}),
				);
			case "top_again":
				return response(this.page(stream, null, dates));
			default:
				return response(this.page(stream, after, dates));
		}
	}

	services(): FacebookServices {
		const script = (result: unknown): string =>
			JSON.stringify([
				"RelayPrefetchedStreamCache",
				"next",
				[],
				["adp_1", { __bbox: { result } }],
			]);
		return {
			open: async (url) => {
				const { pathname, searchParams } = new URL(url);
				const category = searchParams.get("category_key");
				const stream =
					pathname === "/me/friends_all"
						? "friends"
						: pathname === "/groups/joins/"
							? "groups"
							: category === null
								? "posts"
								: category === ACTIVITY_CATEGORIES.comment
									? "comments"
									: "reactions";
				if (this.cannotOpen === stream && category !== null)
					throw new Error(`page.goto: net::ERR_FAILED at ${url}`);
				return {
					landedUrl: url,
					scripts: [
						JSON.stringify([
							"CurrentUserInitialData",
							[],
							{ USER_ID: this.account, NAME: "Ada Example" },
							270,
						]),
						script(this.page(stream, null)),
					],
				};
			},
			graphql: (call) => this.answer(call),
			resolveModule: async () => ({ docId: "1111111111111", provided: {} }),
			takeCaptured: () => null,
			observesRequests: false,
			scroll: async () => undefined,
			sleep: async () => undefined,
			random: () => 0,
			every: () => () => undefined,
		};
	}

	/** The connector's own collect function on this Facebook. */
	collect(
		maxPages?: Readonly<Record<string, number>>,
	): (ctx: CollectContext) => Promise<void> {
		return (ctx) => {
			const watch = watchConnectorRun();
			return collectFacebook(
				{
					...ctx,
					emit: (message) => {
						watch(message);
						return ctx.emit(message);
					},
					emittedAt: new Date(this.now).toISOString(),
				},
				this.services(),
				{ ...PAGE_DEADLINES, graphql: 20 },
				maxPages,
			);
		};
	}
}

export const everyList = (
	pages: number,
): Readonly<Record<PlacedStream, number>> => ({
	comments: pages,
	friends: pages,
	groups: pages,
	posts: pages,
	reactions: pages,
});

/** One host over several syncs whose scope or limit differs. `runSyncs` keeps those the same. */
export class HostMemory {
	readonly host: Host;
	positions: Record<string, unknown> = {};
	readonly rows = new Map<string, Map<string, RecordData>>();

	constructor(host: Host) {
		this.host = host;
	}

	async sync(
		facebook: FakeFacebook,
		scope: StreamScope,
		options: { fullRefresh?: boolean; maxPages?: number } = {},
	) {
		const run = await runOnce(
			{
				host: this.host,
				manifest,
				streams: [scope],
				validateRecord,
				timeRangeFieldFor: consentTimeFieldResolver("facebook"),
				collect: facebook.collect(
					options.maxPages === undefined
						? undefined
						: everyList(options.maxPages),
				),
			},
			{
				gaps: new Map<string, DetailGapStartEntry>(),
				positions: this.positions,
			},
			options.fullRefresh,
		);
		const kept = this.host.decide(run);
		for (const stream of kept.replaced) this.rows.get(stream)?.clear();
		for (const message of run.messages) {
			if (message.type === "RECORD" && kept.rows) {
				const rows = this.rows.get(message.stream) ?? new Map();
				rows.set(String(message.key), message.data);
				this.rows.set(message.stream, rows);
			}
			if (message.type === "STATE" && kept.positions.includes(message.stream))
				this.positions[message.stream] = message.cursor;
		}
		return {
			...run,
			complete: kept.complete.includes(scope.name),
			notices: run.messages.flatMap((message) =>
				message.type === "SKIP_RESULT" ? [message] : [],
			),
		};
	}
}
