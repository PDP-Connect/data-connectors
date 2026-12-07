// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readConversation } from "../anthropic_live/api.ts";
import { harness, O } from "../anthropic_live/test-support.ts";
import { readProjectHistory } from "./api-history.ts";
import { parseConversation, parseProject } from "./parsers.ts";

test("Claude API conversation and messages retain export IDs and field values", async () => {
	const [fixture] = JSON.parse(
		readFileSync(
			new URL(
				"./__fixtures__/split-export/conversations-000/conversations.json",
				import.meta.url,
			),
			"utf8",
		),
	);
	const exported = parseConversation(fixture);
	assert.ok(exported);
	assert.equal(exported.messages.length, 2);

	const { account: _account, chat_messages, ...fields } = fixture;
	const path = `${O}/chat_conversations/${fields.uuid}`;
	const apiBody = {
		...fields,
		model: "claude-sonnet-4-6",
		chat_messages: chat_messages.map(
			({ files: _files, ...message }: Record<string, unknown>) => ({
				...message,
				text: "",
			}),
		),
	};
	const { ctx } = harness([], {
		route: (url) =>
			url.pathname === path ? { status: 200, body: apiBody } : undefined,
	});
	const api = await readConversation(ctx.page, path);
	assert.equal(api.status, 200);
	assert.deepEqual(parseConversation(api.json), exported);
});

test("Claude API project and document keep the export IDs and field values", async () => {
	const fixture = JSON.parse(
		readFileSync(
			new URL(
				"./__fixtures__/split-export/projects-000/projects/00000000-0000-4000-8000-0000000000d1.json",
				import.meta.url,
			),
			"utf8",
		),
	);
	const exported = parseProject(fixture);
	assert.ok(exported);
	assert.equal(exported.documents.length, 1);
	const { docs, ...project } = fixture;
	const apiDocs = docs.map(({ filename, ...doc }: Record<string, unknown>) => ({
		...doc,
		file_name: filename,
	}));
	const { ctx } = harness([], {
		route: (url) => {
			if (url.pathname === `${O}/projects`) {
				return {
					status: 200,
					body: url.searchParams.get("offset") === "0" ? [project] : [],
				};
			}
			if (url.pathname === `${O}/projects/${project.uuid}`)
				return { status: 200, body: project };
			if (url.pathname === `${O}/projects/${project.uuid}/docs`)
				return { status: 200, body: apiDocs };
			return undefined;
		},
	});
	const history = readProjectHistory(ctx.page, O, () => {});
	const { value: api } = await history.next();
	assert.ok(api);
	// The web API omits archived_at for active projects.
	const { archived_at: _archivedAt, ...exportedProject } = exported.project;
	assert.deepEqual(api.project, exportedProject);
	assert.deepEqual(api.documents, exported.documents);
	assert.equal((await history.next()).done, true);
});
