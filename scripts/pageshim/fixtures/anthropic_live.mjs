// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Serves synthetic claude.ai session-API responses for the PageShim harness.
const json = (body, status = 200) => ({
	status,
	contentType: "application/json",
	body: JSON.stringify(body),
});
const html = (body = "") => ({
	status: 200,
	contentType: "text/html; charset=utf-8",
	body: `<!doctype html><html><body>${body}</body></html>`,
});

const ORG = "00000000-0000-4000-8000-0000000000f1";
const CONVERSATION = "00000000-0000-4000-8000-0000000000c1";
const ACCOUNT = "00000000-0000-4000-8000-0000000000e1";
const PROJECT = "00000000-0000-4000-8000-0000000000b1";
const PROJECT_DOC = "00000000-0000-4000-8000-0000000000d1";
const O = `/api/organizations/${ORG}`;

let loggedIn = true;
export const setLoggedIn = (value) => {
	loggedIn = value;
};

// More than one conversation: a synthetic list longer than one run lists,
// newest first, one second apart. Reset to 1 after use so the gate case
// below is unchanged.
let conversationCount = 1;
export const setConversationCount = (value) => {
	conversationCount = value;
};
const generatedId = (index) =>
	`00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
function generatedConversation(index) {
	const updated = new Date(loadedAt - index * 1000).toISOString();
	return {
		uuid: generatedId(index),
		name: `Synthetic conversation ${index + 1}`,
		summary: "",
		model: "claude-sonnet-4-6",
		created_at: new Date(loadedAt - index * 1000 - 60_000).toISOString(),
		updated_at: updated,
		is_starred: false,
		project_uuid: null,
	};
}

// Inside the harness's default 30-day window; fixed for the process so two
// runs return identical records.
const loadedAt = Date.now();
const minutesAgo = (minutes) =>
	new Date(loadedAt - minutes * 60_000).toISOString();

function conversation() {
	return {
		uuid: CONVERSATION,
		name: "Synthetic conversation",
		summary: "",
		model: "claude-sonnet-4-6",
		created_at: minutesAgo(60),
		updated_at: minutesAgo(30),
		is_starred: false,
		project_uuid: null,
	};
}

function messages() {
	return [
		{
			uuid: "00000000-0000-4000-8000-0000000000a1",
			text: "",
			content: [{ type: "text", text: "Synthetic question" }],
			sender: "human",
			created_at: minutesAgo(60),
			updated_at: minutesAgo(60),
			attachments: [],
			parent_message_uuid: "00000000-0000-4000-8000-000000000000",
		},
		{
			uuid: "00000000-0000-4000-8000-0000000000a2",
			text: "",
			content: [{ type: "text", text: "Synthetic answer" }],
			sender: "assistant",
			created_at: minutesAgo(30),
			updated_at: minutesAgo(30),
			attachments: [],
			parent_message_uuid: "00000000-0000-4000-8000-0000000000a1",
		},
	];
}

function project() {
	return {
		uuid: PROJECT,
		name: "Synthetic project",
		description: "A synthetic project.",
		is_private: true,
		is_starter_project: false,
		creator: { uuid: ACCOUNT, full_name: "Synthetic Person" },
		created_at: "2026-01-01T00:00:00.000000Z",
		updated_at: "2026-01-02T00:00:00.000000Z",
		archived_at: null,
	};
}

export function resolveFixture(raw) {
	const url = new URL(raw);
	const p = url.pathname;
	if (p === "/login") return html('<form><input name="email"></form>');
	if (!p.startsWith("/api/")) return html();
	if (!loggedIn) return json({ error: "unauthorized" }, 401);
	if (p === "/api/organizations") {
		return json([
			{
				uuid: ORG,
				capabilities: ["claude_max", "chat"],
				rate_limit_tier: "default_claude_max_20x",
				billing_type: "stripe_subscription",
				created_at: "2025-03-01T12:00:00.000000Z",
			},
		]);
	}
	if (p === `${O}/subscription_details`) {
		return json({
			status: "active",
			billing_interval: "monthly",
			next_charge_at: "2026-12-01T12:00:00Z",
			plan_ending_at: null,
		});
	}
	if (p === `${O}/usage`) {
		return json({
			limits: [
				{
					kind: "session",
					group: "session",
					percent: 2,
					severity: "normal",
					resets_at: "2026-12-01T12:00:00Z",
					scope: null,
					is_active: false,
				},
			],
		});
	}
	if (p === `${O}/chat_conversations`) {
		if (conversationCount > 1) {
			const offset = Number(url.searchParams.get("offset") ?? 0);
			const limit = Number(url.searchParams.get("limit") ?? 50);
			const page = [];
			for (
				let index = offset;
				index < Math.min(offset + limit, conversationCount);
				index++
			) {
				page.push(generatedConversation(index));
			}
			return json(page);
		}
		return json(url.searchParams.get("offset") === "0" ? [conversation()] : []);
	}
	if (p === `${O}/chat_conversations/${CONVERSATION}`) {
		return json({ ...conversation(), chat_messages: messages() });
	}
	if (conversationCount > 1 && p.startsWith(`${O}/chat_conversations/`)) {
		const index = Number(p.slice(-12)) - 1;
		if (index >= 0 && index < conversationCount) {
			return json({
				...generatedConversation(index),
				chat_messages: messages(),
			});
		}
	}
	if (p === "/api/account") {
		return json({
			uuid: ACCOUNT,
			email_address: "person@example.invalid",
			full_name: "Synthetic Person",
			display_name: "Synthetic",
			created_at: "2025-03-01T12:00:00.000000Z",
			updated_at: "2025-03-01T12:00:00.000000Z",
			memberships: [{ organization: { uuid: ORG } }],
		});
	}
	if (p === `${O}/projects`) {
		return json([project()]);
	}
	if (p === `${O}/projects/${PROJECT}`) {
		return json({
			...project(),
			prompt_template: "Synthetic project instructions.",
		});
	}
	if (p === `${O}/projects/${PROJECT}/docs`) {
		return json([
			{
				uuid: PROJECT_DOC,
				file_name: "synthetic-notes.md",
				content: "Synthetic document body.",
				created_at: "2026-01-01T01:00:00.000000Z",
			},
		]);
	}
	return json({ error: "not found" }, 404);
}

export const anthropicLiveFixtures = {
	hosts: /^https:\/\/claude\.ai\//,
	resolve: resolveFixture,
	setLoggedIn,
	setConversationCount,
	loginUrl: "https://claude.ai/login",
	homeUrl: "https://claude.ai/new",
};

export const pageshimCase = {
	fixtures: anthropicLiveFixtures,
	scopes: [
		"claude.conversations",
		"claude.messages",
		"claude.account_plan",
		"claude.usage_limits",
		"claude.account_profile",
		"claude.projects",
		"claude.project_documents",
	],
	exportSummary: {
		count: 1,
		label: "conversation",
		details: { conversations: 1, messages: 2 },
	},
	emptyExportSummary: {
		count: 0,
		label: "conversations",
		details: { conversations: 0, messages: 0 },
	},
};
