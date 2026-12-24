// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";

const manifest = JSON.parse(
	readFileSync(
		new URL("../../../connectors/chatgpt/manifest.json", import.meta.url),
		"utf8",
	),
);
/** Export-summary details: one count per manifest stream, zero unless given. */
export const chatgptDetails = (counts) => ({
	...Object.fromEntries(manifest.streams.map((stream) => [stream.name, 0])),
	...counts,
});

// The connector's own accounts/check fixture: a real response shape with ids
// and dates replaced by placeholders.
const accountsCheck = readFileSync(
	new URL(
		"../../../connectors/chatgpt/__fixtures__/accounts-check.json",
		import.meta.url,
	),
	"utf8",
);

const conversation = (id, title, updateTime, currentNode) => ({
	id,
	title,
	create_time: updateTime,
	update_time: updateTime,
	is_archived: false,
	is_starred: false,
	workspace_id: null,
	current_node: currentNode,
	gizmo_id: null,
});

const conversations = Array.from({ length: 51 }, (_, index) => {
	const id = `conv-${index + 1}`;
	return conversation(
		id,
		`Mobile fixture ${index + 1}`,
		1780000000 - index,
		`msg-${index + 1}-a`,
	);
});

const detail = (c, content) => ({
	...c,
	mapping: {
		root: {
			id: "root",
			parent: null,
			children: [c.current_node],
			message: null,
		},
		[c.current_node]: {
			id: c.current_node,
			parent: "root",
			children: [],
			message: {
				id: c.current_node,
				author: { role: "user" },
				content: { content_type: "text", parts: [content] },
				create_time: c.create_time,
				end_turn: true,
				metadata: {},
			},
		},
	},
});

const details = Object.fromEntries(
	conversations.map((c, i) => [c.id, detail(c, `fixture message ${i + 1}`)]),
);

const html = (body) => ({
	status: 200,
	contentType: "text/html; charset=utf-8",
	body,
});

const SYNTHETIC_MEMORY_TIMESTAMP = "2026-09-30T12:00:00.000Z";

const json = (value) => ({
	status: 200,
	contentType: "application/json; charset=utf-8",
	body: JSON.stringify(value),
});

let loggedIn = true;
let conversationCount = 2;
let emptySession = false;
let accountsCheckStatus = 200;
export const setLoggedIn = (value) => {
	loggedIn = value;
};
export const useConversationCount = (value) => {
	conversationCount = value;
};
export const setEmptySession = (value) => {
	emptySession = value;
};
export const setAccountsCheckStatus = (value) => {
	accountsCheckStatus = value;
};
// A synthetic shared-link list of this length, newest first, paged by offset.
// Zero keeps the single fixed share the other tests read.
let sharedCount = 0;
export const useSharedCount = (value) => {
	sharedCount = value;
};
export const requestedPaths = [];

export function resolveFixture(raw) {
	const url = new URL(raw);
	const path = url.pathname;
	requestedPaths.push(path);
	if (!loggedIn && path !== "/auth/login") {
		return { status: 401, contentType: "application/json", body: "{}" };
	}
	if (path === "/auth/login") {
		return html("<!doctype html><html><body>login</body></html>");
	}
	if (path === "/" || path === "") {
		return html(
			`<!doctype html><html><body><script id="client-bootstrap" type="application/json">${JSON.stringify({ session: { accessToken: "fixture-token" } })}</script></body></html>`,
		);
	}
	if (path === "/api/auth/session") {
		return json(emptySession ? {} : { accessToken: "fixture-token" });
	}
	if (path === "/backend-api/memories") {
		return json({
			memories: [
				{
					id: "memory-fixture-1",
					content: "Synthetic fixture memory",
					// The API sends epoch seconds here; it has no `created_at`.
					created_timestamp: Date.parse(SYNTHETIC_MEMORY_TIMESTAMP) / 1000,
					updated_at: SYNTHETIC_MEMORY_TIMESTAMP,
				},
			],
		});
	}
	if (path === "/backend-api/gizmos/mine") {
		return json({
			items: [
				{
					resource: {
						gizmo: {
							id: "g-fixture-1",
							display: {
								name: "Fixture planner",
								description: "Plans fixture work",
							},
							tools: [{ type: "browser" }],
							sharing: "private",
						},
					},
				},
			],
		});
	}
	if (path === "/backend-api/user_system_messages") {
		return json({
			about_user_message: "Synthetic fixture user",
			enabled: true,
		});
	}
	if (path === "/backend-api/shared_conversations" && sharedCount > 0) {
		const offset = Number(url.searchParams.get("offset") ?? "0");
		const limit = Number(url.searchParams.get("limit") ?? "100");
		const end = Math.min(sharedCount, offset + limit);
		return json({
			items: Array.from({ length: Math.max(0, end - offset) }, (_, i) => {
				const n = sharedCount - 1 - (offset + i);
				return {
					share_id: `share-${n}`,
					conversation_id: `shared-conv-${n}`,
					title: `Shared ${n}`,
					create_time: 1780000000 + n,
				};
			}),
			total: sharedCount,
		});
	}
	if (path === "/backend-api/shared_conversations") {
		return json({
			items: [
				{
					share_id: "share-fixture-1",
					conversation_id: "conv-1",
					title: "Mobile fixture 1",
					create_time: 1780000000,
				},
			],
		});
	}
	if (path === "/backend-api/accounts/check/v4-2023-04-27") {
		return accountsCheckStatus === 200
			? {
					status: 200,
					contentType: "application/json; charset=utf-8",
					body: accountsCheck,
				}
			: {
					status: accountsCheckStatus,
					contentType: "application/json",
					body: "{}",
				};
	}
	if (
		path === "/backend-api/conversations" ||
		path === "/backend-api/conversations/search"
	) {
		const search = path.endsWith("/search");
		const offset = Number(
			url.searchParams.get(search ? "cursor" : "offset") ?? "0",
		);
		const limit = search ? 30 : Number(url.searchParams.get("limit") ?? "100");
		const visible = conversations.slice(0, conversationCount);
		return json({
			items: visible.slice(offset, offset + limit),
			total: visible.length,
			...(search
				? {
						has_more: offset + limit < visible.length,
						next_cursor:
							offset + limit < visible.length ? offset + limit : null,
					}
				: {}),
		});
	}
	const detailMatch = path.match(/^\/backend-api\/conversation\/([^/]+)$/);
	if (detailMatch) {
		const id = decodeURIComponent(detailMatch[1]);
		return details[id]
			? json(details[id])
			: { status: 404, contentType: "application/json", body: "{}" };
	}
	return { status: 404, contentType: "text/html", body: "<html></html>" };
}

// The connector reads conversation detail only from POST
// /conversations/batch. Answer a batch from the per-conversation responses of
// `resolve`, so a test that rewrites /conversation/{id} responses rewrites the
// batched ones too.
export const withConversationBatch =
	(resolve) =>
	(raw, init = {}) => {
		const url = new URL(raw);
		if (url.pathname !== "/backend-api/conversations/batch")
			return resolve(raw, init);
		if (!loggedIn)
			return { status: 401, contentType: "application/json", body: "{}" };
		let ids = [];
		try {
			ids = JSON.parse(init.postData ?? "{}").conversation_ids ?? [];
		} catch {}
		const items = (Array.isArray(ids) ? ids : [])
			.map((id) =>
				resolve(
					`${url.origin}/backend-api/conversation/${encodeURIComponent(id)}`,
				),
			)
			.filter((response) => response.status === 200)
			.map((response) => JSON.parse(response.body));
		return json(items);
	};

export const chatgptFixtures = {
	hosts: /^https:\/\/chatgpt\.com\//,
	resolve: withConversationBatch(resolveFixture),
	setLoggedIn,
	loginUrl: "https://chatgpt.com/auth/login",
	homeUrl: "https://chatgpt.com/",
};

export const pageshimCase = {
	fixtures: chatgptFixtures,
	scopes: ["chatgpt.conversations", "chatgpt.messages"],
	exportSummary: {
		count: 2,
		label: "conversations",
		details: chatgptDetails({ conversations: 2, messages: 2 }),
	},
	emptyExportSummary: {
		count: 0,
		label: "conversations",
		details: chatgptDetails({}),
	},
};
