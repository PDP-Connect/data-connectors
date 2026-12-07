// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { BrowserCollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	apiGet,
	readConversation,
	readConversationPage,
} from "../anthropic_live/api.ts";
import { parseConversation, parseProject } from "./parsers.ts";

type Page = BrowserCollectContext["page"];
type ReadPage = (offset: number) => ReturnType<typeof apiGet>;

export class IncompleteClaudeHistory extends Error {}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkRead(read: { status: number }, resource: string): void {
	if (read.status !== 200) {
		throw new IncompleteClaudeHistory(
			`Claude could not send ${resource} (HTTP ${read.status}).`,
		);
	}
}

/** The web lists use offsets and can return fewer rows than requested. Keep
 * reading until an empty page, and fail if the list repeats an identity. */
async function* readPages(
	read: ReadPage,
	resource: string,
	checkBudget: () => void,
) {
	const seen = new Set<string>();
	let offset = 0;
	for (;;) {
		checkBudget();
		const result = await read(offset);
		checkRead(result, resource);
		if (!Array.isArray(result.json)) {
			throw new IncompleteClaudeHistory(
				`Claude sent an unreadable list of ${resource}.`,
			);
		}
		if (result.json.length === 0) return;
		for (const row of result.json) {
			if (
				!object(row) ||
				typeof row.uuid !== "string" ||
				!row.uuid ||
				seen.has(row.uuid)
			) {
				throw new IncompleteClaudeHistory(
					`Claude's list of ${resource} changed or had an unreadable entry.`,
				);
			}
			seen.add(row.uuid);
			yield { ...row, uuid: row.uuid };
		}
		offset += result.json.length;
	}
}

export async function* readConversationHistory(
	page: Page,
	orgPath: string,
	checkBudget: () => void,
) {
	for await (const summary of readPages(
		(offset) => readConversationPage(page, orgPath, offset),
		"conversations",
		checkBudget,
	)) {
		checkBudget();
		const result = await readConversation(
			page,
			`${orgPath}/chat_conversations/${encodeURIComponent(summary.uuid)}`,
		);
		checkRead(result, "a conversation");
		if (result.light) {
			throw new IncompleteClaudeHistory(
				"Claude could not finish sending the full conversation.",
			);
		}
		const detail = result.json;
		if (
			!object(detail) ||
			detail.uuid !== summary.uuid ||
			!Array.isArray(detail.chat_messages)
		) {
			throw new IncompleteClaudeHistory(
				"Claude sent an unreadable conversation.",
			);
		}
		const parsed = parseConversation({ ...summary, ...detail });
		if (!parsed || parsed.messages.length !== detail.chat_messages.length) {
			throw new IncompleteClaudeHistory(
				"Claude sent a conversation with an unreadable message.",
			);
		}
		yield parsed;
	}
}

const PROJECT_PAGE_SIZE = 30;

export async function* readProjectHistory(
	page: Page,
	orgPath: string,
	checkBudget: () => void,
) {
	for await (const summary of readPages(
		(offset) =>
			apiGet(
				page,
				`${orgPath}/projects?include_harmony_projects=true&limit=${PROJECT_PAGE_SIZE}&offset=${offset}`,
			),
		"projects",
		checkBudget,
	)) {
		const path = `${orgPath}/projects/${encodeURIComponent(summary.uuid)}`;
		checkBudget();
		const project = await apiGet(page, path);
		checkRead(project, "a project");
		if (!object(project.json) || project.json.uuid !== summary.uuid) {
			throw new IncompleteClaudeHistory("Claude sent an unreadable project.");
		}
		checkBudget();
		// The docs list returns complete text documents, with no paging.
		const docs = await apiGet(page, `${path}/docs`);
		checkRead(docs, "a project's documents");
		if (!Array.isArray(docs.json)) {
			throw new IncompleteClaudeHistory(
				"Claude sent an unreadable list of project documents.",
			);
		}
		const raw = { ...summary, ...project.json };
		const parsed = parseProject({
			...raw,
			docs: docs.json.map((doc: unknown) =>
				object(doc) && !Object.hasOwn(doc, "filename")
					? { ...doc, filename: doc.file_name }
					: doc,
			),
		});
		if (!parsed || parsed.documents.length !== docs.json.length) {
			throw new IncompleteClaudeHistory(
				"Claude sent an unreadable project document.",
			);
		}
		for (const field of [
			"description",
			"prompt_template",
			"archived_at",
		] as const) {
			if (!Object.hasOwn(raw, field)) delete parsed.project[field];
		}
		yield parsed;
	}
}
