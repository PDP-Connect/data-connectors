// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { stripForbiddenControlChars } from "@pdpp/connector-protocol/safe-text-preview";

export const SLACK_DISPLAY_TEXT_LIMIT = 4000;
// Keep one extra character to know whether the last word is complete.
const PREVIEW_INPUT_LIMIT = SLACK_DISPLAY_TEXT_LIMIT + 1;
const MAX_RICH_TEXT_DEPTH = 8;
const SLACK_LINK = /<((?:https?:\/\/|mailto:)[^<>|\s]+)(?:\|([^<>]+))?>/giu;
const READABLE_URL = /^(?:https?:\/\/|mailto:)\S+$/iu;
const URL_ONLY =
	/^(?:(?:https?:\/\/|mailto:)\S+)(?:\s+(?:https?:\/\/|mailto:)\S+)*$/iu;
const WHITESPACE = /\s+/gu;
const SPACE_CHAR = /\s/u;
const LAST_WORD = /\S+$/u;
// With the Unicode flag this matches unpaired surrogate units only.
const SLACK_DECORATION =
	/(^|[\s(])([*_~\u0060])([^*_~\u0060\n]{1,4096})\2(?=$|[\s.,!?;:)])/gu;
const SLACK_MENTION_ID = /^[A-Z][A-Z0-9]+$/u;
const LONE_SURROGATE = /[\uD800-\uDFFF]/gu;
// Slack's fallback for an attachment whose content is all in its blocks.
const NO_PREVIEW = "[no preview available]";

function object(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function str(value: unknown): string {
	return typeof value === "string" ? wordBoundedPreview(value) : "";
}

function readableSlackText(value: string): string {
	return value.replace(
		SLACK_LINK,
		(_raw, url: string, label?: string) => label ?? url,
	);
}

function safeLine(value: string): string {
	return stripForbiddenControlChars(readableSlackText(value))
		.replace(LONE_SURROGATE, "\uFFFD")
		.trim();
}

function keyFor(value: string): string {
	return value.replace(SLACK_DECORATION, "$1$3").replace(WHITESPACE, " ");
}

function rich(value: unknown, depth = 0): string {
	const node = object(value);
	if (!node || depth > MAX_RICH_TEXT_DEPTH) return "";
	switch (node.type) {
		case "text":
			return str(node.text);
		case "link": {
			const url = str(node.url);
			return str(node.text).trim() || (READABLE_URL.test(url) ? url : "");
		}
		case "user": {
			const id = str(node.user_id);
			return SLACK_MENTION_ID.test(id) ? `<@${id}>` : "";
		}
		case "channel": {
			const id = str(node.channel_id);
			return SLACK_MENTION_ID.test(id) ? `<#${id}>` : "";
		}
		case "emoji": {
			const name = str(node.name);
			return name ? `:${name}:` : "";
		}
		case "rich_text":
		case "rich_text_list":
		case "rich_text_section":
		case "rich_text_quote":
		case "rich_text_preformatted": {
			const between =
				node.type === "rich_text" || node.type === "rich_text_list" ? "\n" : "";
			let out = "";
			for (const child of Array.isArray(node.elements) ? node.elements : []) {
				const rendered = rich(child, depth + 1);
				if (!rendered) continue;
				out += (out ? between : "") + rendered;
				if (out.length >= PREVIEW_INPUT_LIMIT) return wordBoundedPreview(out);
			}
			return out;
		}
		default:
			return "";
	}
}

function textObject(value: unknown): string {
	const node = object(value);
	return node?.type === "plain_text" || node?.type === "mrkdwn"
		? str(node.text)
		: "";
}

function tableCell(value: unknown): string {
	const node = object(value);
	return node?.type === "raw_text"
		? str(node.text)
		: rich(node).replace(WHITESPACE, " ");
}

function* attachmentLines(
	attachment: Record<string, unknown>,
): Generator<string> {
	yield str(attachment.pretext);
	yield str(attachment.title);
	yield str(attachment.text);
	for (const raw of Array.isArray(attachment.fields) ? attachment.fields : []) {
		const field = object(raw);
		yield str(field?.title);
		yield str(field?.value);
	}
	for (const block of Array.isArray(attachment.blocks) ? attachment.blocks : [])
		yield* blockLines(block);
}

function* blockLines(value: unknown): Generator<string> {
	const node = object(value);
	if (!node) return;
	switch (node.type) {
		case "rich_text":
			yield* rich(node).split("\n");
			return;
		case "header":
			yield textObject(node.text);
			return;
		case "section":
			yield textObject(node.text);
			for (const field of Array.isArray(node.fields) ? node.fields : [])
				yield textObject(field);
			return;
		case "context":
			for (const child of Array.isArray(node.elements) ? node.elements : [])
				yield textObject(child);
			return;
		case "markdown":
			yield* str(node.text).split("\n");
			return;
		case "table":
			for (const row of Array.isArray(node.rows) ? node.rows : [])
				yield (Array.isArray(row) ? row : [])
					.map((cell) => tableCell(cell).trim())
					.filter(Boolean)
					.join(" | ");
			return;
		default:
			// No image alt text, interactive controls, or layout as message prose.
			return;
	}
}

function wordBoundedPreview(value: string): string {
	if (value.length <= SLACK_DISPLAY_TEXT_LIMIT) return value;
	const prefix = value.slice(0, SLACK_DISPLAY_TEXT_LIMIT);
	const tail = prefix.search(LAST_WORD);
	return (
		tail > 0 && !SPACE_CHAR.test(value[SLACK_DISPLAY_TEXT_LIMIT] ?? "")
			? prefix.slice(0, tail)
			: prefix
	)
		.trimEnd()
		.replace(LONE_SURROGATE, "\uFFFD");
}

/** Displayable message prose not already carried in Slack's top-level text. */
export function slackDisplayText(
	text: string | null,
	blocks: unknown,
	attachments: readonly unknown[],
): string | null {
	if (
		(!Array.isArray(blocks) || blocks.length === 0) &&
		attachments.length === 0
	)
		return null;
	const base = ` ${keyFor(safeLine(text ?? ""))} `;
	const seen = new Set<string>();
	let merged = "";
	const append = (line: string) => {
		if (!line) return;
		const key = keyFor(line);
		if (seen.has(key) || base.includes(` ${key} `)) return;
		seen.add(key);
		merged += merged ? `\n${line}` : line;
	};
	const done = () => merged.length >= PREVIEW_INPUT_LIMIT;

	// Preserve block order (including rich section list entries), then the
	// attachment order Slack stored in DATA.
	for (const block of Array.isArray(blocks) ? blocks : []) {
		for (const line of blockLines(block)) {
			append(safeLine(line));
			if (done()) return wordBoundedPreview(merged);
		}
	}
	for (const raw of attachments) {
		const attachment = object(raw);
		if (!attachment) continue;
		let readable = false;
		for (const part of attachmentLines(attachment)) {
			const line = safeLine(part);
			if (!line || URL_ONLY.test(line)) continue;
			readable = true;
			append(line);
			if (done()) return wordBoundedPreview(merged);
		}
		const fallback = safeLine(str(attachment.fallback));
		if (!readable && fallback !== NO_PREVIEW && !URL_ONLY.test(fallback)) {
			append(fallback);
			if (done()) return wordBoundedPreview(merged);
		}
	}
	return merged || null;
}
