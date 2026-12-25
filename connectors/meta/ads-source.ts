// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The Accounts Center ads pages render whole lists that Instagram sends in one
 * answer. In the page's own queries these fields are plain lists: they take no
 * limit or cursor and carry no page info. "See more" and "View all" only show
 * rows the page already holds. So the answer proves a list whole, which the
 * dialog alone cannot do (it has no total). The answer comes in a GraphQL
 * response, or in the document's own preloaded data after a direct open.
 *
 * Ad topics are the exception: the first screen has its own short list, and
 * offers "View and manage topics" when it shows more than two. Only the list
 * behind that button is the whole one then.
 */

export type AdsSourceRow = { description: string | null; name: string };

const FIELDS = {
	ad_topics: "data_driven_unified_ad_topics_with_options",
	advertisers: "dfca_business_list",
	targeting_categories: "profile_info_categories_associated_with_you_data",
} as const;
const HOME_TOPICS = "ad_topics_control_ddt_section_topics";
const HOME_TOPICS_WHOLE_UP_TO = 2;
export const ADS_SOURCE_FIELDS: readonly string[] = [...Object.values(FIELDS), HOME_TOPICS];

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
const text = (value: unknown): string =>
	typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

/** The object that holds the ads settings of one complete, error-free answer. */
function settingsNode(payload: unknown): Json | null {
	const root = object(payload);
	if (!root || root.errors !== undefined || root.error !== undefined) return null;
	if (object(root.extensions)?.is_final === false) return null;
	return object(object(object(root.data)?.fxcal_settings)?.node);
}

/** Rows of a plain list, or null when any part of it is not as expected. */
function wholeList(holder: Json | null, field: string, read: (row: Json) => AdsSourceRow | "off" | null): AdsSourceRow[] | null {
	const list = holder?.[field];
	if (!holder || !Array.isArray(list)) return null;
	// Paging beside the list would mean that this is one page of it.
	if (Object.keys(holder).some((key) => /page_info|cursor|has_(?:next|more)/i.test(key))) return null;
	const rows: AdsSourceRow[] = [];
	for (const item of list) {
		const source = object(item);
		const row = source && read(source);
		if (!row) return null;
		if (row !== "off") rows.push(row);
	}
	return rows;
}

const named = (value: unknown): AdsSourceRow | null => {
	const name = text(value);
	return name ? { description: null, name } : null;
};

function homeTopicsHolder(node: Json): Json | null {
	return object(object(node.ad_topics_control_content)?.ad_topics_control_ddt_section_content);
}

export interface AdsSourceList {
	/** Set when the page keeps the rest of the list behind this button. */
	moreBehind?: string;
	rows: AdsSourceRow[];
}

/** The latest whole list of a section among the answers, or null. */
export function readAdsSourceList(
	surface: keyof typeof FIELDS, payloads: readonly unknown[],
): AdsSourceList | null {
	let found: AdsSourceList | null = null;
	for (const payload of payloads) {
		const node = settingsNode(payload);
		if (!node) continue;
		if (surface === "advertisers" && FIELDS.advertisers in node) {
			// The row on the page reads "<title> <subtitle>", and that is the saved name.
			const rows = wholeList(node, FIELDS.advertisers, (row) =>
				text(row.title) ? named(`${text(row.title)} ${text(row.subtitle)}`) : null);
			found = rows && { rows };
		} else if (surface === "targeting_categories" && FIELDS.targeting_categories in node) {
			// A category the person removed stays in the list, switched off.
			const rows = wholeList(node, FIELDS.targeting_categories, (row) => {
				if (typeof row.is_enabled !== "boolean") return null;
				if (!row.is_enabled) return "off";
				const base = named(row.name);
				return base && { ...base, description: text(row.description) || null };
			});
			found = rows && { rows };
		} else if (surface === "ad_topics") {
			if (FIELDS.ad_topics in node) {
				const rows = wholeList(node, FIELDS.ad_topics, (row) => named(row.unified_ad_topic_string));
				found = rows && { rows };
				continue;
			}
			const holder = homeTopicsHolder(node);
			const rows = wholeList(holder, HOME_TOPICS, (row) => named(row.topic_name));
			if (!rows) continue;
			const label = text(holder?.ad_topics_control_ddt_section_primary_button_text);
			found = rows.length > HOME_TOPICS_WHOLE_UP_TO ? { moreBehind: label, rows } : { rows };
		}
	}
	return found;
}

/** One answer per line: Instagram streams a query as separate JSON lines. */
export function adsPayloadsOf(body: string): unknown[] {
	if (!ADS_SOURCE_FIELDS.some((field) => body.includes(`"${field}"`))) return [];
	return body.split("\n").flatMap((line) => {
		try {
			return [JSON.parse(line.replace(/^for \(;;\);/, "")) as unknown];
		} catch {
			return [];
		}
	});
}

/** Runs in the page: complete answers that the document was served with. */
export function readPreloadedAdsPayloadsInPage(fields: readonly string[]): unknown[] {
	const found: unknown[] = [];
	for (const script of Array.from(document.querySelectorAll('script[type="application/json"]'))) {
		const source = script.textContent ?? "";
		if (!fields.some((field) => source.includes(`"${field}"`))) continue;
		let queue: unknown[] = [];
		try {
			queue = [JSON.parse(source)];
		} catch {
			continue;
		}
		while (queue.length > 0) {
			const value = queue.shift();
			if (typeof value !== "object" || value === null) continue;
			const box = (value as { __bbox?: { complete?: unknown; result?: unknown } }).__bbox;
			if (box && box.result !== undefined) {
				if (box.complete === true) found.push(box.result);
				continue;
			}
			queue.push(...Object.values(value));
		}
	}
	return found;
}
