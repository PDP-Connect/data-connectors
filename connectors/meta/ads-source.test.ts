// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Answer shapes observed live 2026-12-24; every name and count is synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import type { Page } from "playwright";
import { ADS_SOURCE_FIELDS, adsPayloadsOf, readAdsSourceList, readPreloadedAdsPayloadsInPage } from "./ads-source.ts";
import { scrapeTargetingCategories, scrapeWithAdsSource } from "./index.ts";

type Row = Record<string, unknown>;
const answer = (node: Row, extra: Row = {}) => ({ data: { fxcal_settings: { node } }, extensions: { is_final: true }, ...extra });
const advertisers = (rows: Row[], extra: Row = {}) => answer({ dfca_business_list: rows, ...extra });
const categories = (rows: Row[]) => answer({ profile_info_categories_associated_with_you_data: rows });
const homeTopics = (names: string[]) => answer({
	ad_topics_control_content: { ad_topics_control_ddt_section_content: {
		ad_topics_control_ddt_section_primary_button_text: "View and manage topics",
		ad_topics_control_ddt_section_topics: names.map((topic_name) => ({ topic_name })),
	} },
});
const allTopics = (names: string[]) => answer({
	data_driven_unified_ad_topics_with_options: names.map((unified_ad_topic_string) => ({ unified_ad_topic_string })),
});
const shop = (title: string, subtitle = "") => ({ title, subtitle, wabam_id: title });

test("advertisers carry the name the dialog row shows", () => {
	assert.deepEqual(readAdsSourceList("advertisers", [advertisers([shop("Acme"), shop("Shop  One", "1 activity")])]), {
		rows: [{ description: null, name: "Acme" }, { description: null, name: "Shop One 1 activity" }],
	});
});

test("an answer that is partial, failed, paged or unreadable proves nothing", () => {
	const good = advertisers([shop("Acme")]);
	for (const bad of [
		{ ...good, errors: [{ message: "x" }] },
		{ ...good, extensions: { is_final: false } },
		advertisers([shop("Acme")], { page_info: { has_next_page: false } }),
		advertisers([shop("Acme"), shop("")]),
		answer({ dfca_business_list: null }),
		answer({}),
		null,
	]) assert.equal(readAdsSourceList("advertisers", [bad]), null);
});

test("categories switched off by the person are not rows", () => {
	assert.deepEqual(readAdsSourceList("targeting_categories", [categories([
		{ name: "Travel", description: "Frequent", is_enabled: true },
		{ name: "Cars", description: "", is_enabled: true },
		{ name: "Old", description: "", is_enabled: false },
	])]), { rows: [{ description: "Frequent", name: "Travel" }, { description: null, name: "Cars" }] });
	assert.equal(readAdsSourceList("targeting_categories", [categories([{ name: "Travel" }])]), null);
});

test("the first ad-topics screen is whole only when it offers no longer list", () => {
	assert.deepEqual(readAdsSourceList("ad_topics", [homeTopics([])]), { rows: [] });
	assert.equal(readAdsSourceList("ad_topics", [homeTopics(["A", "B"])])?.moreBehind, undefined);
	assert.equal(readAdsSourceList("ad_topics", [homeTopics(["A", "B", "C"])])?.moreBehind, "View and manage topics");
	assert.deepEqual(readAdsSourceList("ad_topics", [homeTopics(["A", "B", "C"]), allTopics(["A", "B", "C", "D"])])?.rows.length, 4);
});

test("a body is read line by line, and other bodies are ignored", () => {
	const body = `${JSON.stringify(advertisers([shop("Acme")]))}\n{"label":"x"}\nnot json`;
	assert.equal(readAdsSourceList("advertisers", adsPayloadsOf(body))?.rows.length, 1);
	assert.deepEqual(adsPayloadsOf('{"data":{}}'), []);
});

test("preloaded answers are read from the document, but not unfinished ones", () => {
	const script = (complete: boolean, name: string) =>
		`<script type="application/json">${JSON.stringify({ require: [["Cache", "next", [], ["id", { __bbox: { complete, result: advertisers([shop(name)]) } }]]] })}</script>`;
	const { document } = parseHTML(`<html><body>${script(true, "Acme")}${script(false, "Half")}</body></html>`);
	const found = runInNewContext(`(${String(readPreloadedAdsPayloadsInPage)})(fields)`, { document, fields: ADS_SOURCE_FIELDS }) as unknown[];
	assert.deepEqual(readAdsSourceList("advertisers", JSON.parse(JSON.stringify(found)))?.rows.map((row) => row.name), ["Acme"]);
	assert.equal(found.length, 1);
});

const URL_GRAPHQL = "https://accountscenter.instagram.com/api/graphql/";
/** A page whose dialog read runs while Instagram answers with `payload`. */
async function check(
	surface: "ad_topics" | "advertisers", payload: unknown, read: string[], reached = false, behind?: unknown, lostClicks = 0,
) {
	let clicks = 0;
	let opened = (): void => undefined;
	const listeners = new Set<(response: unknown) => void>();
	const response = (value: unknown) => ({ url: () => URL_GRAPHQL, text: async () => JSON.stringify(value) });
	const send = (value: unknown) => { for (const listener of listeners) listener(response(value)); };
	const button = { click: async () => { clicks += 1; if (clicks > lostClicks) { send(behind); opened(); } }, filter: () => button, first: () => button, isVisible: async () => clicks <= lostClicks, waitFor: async () => undefined };
	const page = {
		evaluate: async () => undefined,
		goto: async () => null,
		locator: () => button,
		off: (_: string, listener: (response: unknown) => void) => listeners.delete(listener),
		on: (_: string, listener: (response: unknown) => void) => listeners.add(listener),
		waitForResponse: async (predicate: (value: unknown) => Promise<boolean>) => {
			if (lostClicks > 0) await new Promise<void>((resolve, reject) => { opened = resolve; setTimeout(() => reject(new Error("timeout")), 5_000); });
			if (!(await predicate(response(behind)))) throw new Error("timeout");
		},
	} as unknown as Page;
	const result = await scrapeWithAdsSource(page, surface, true, async () => {
		if (payload) send(payload);
		return { items: read, reached, step: reached ? null : "destination_list_not_found", surface };
	}, (row) => row.name);
	assert.equal(listeners.size, 0);
	return result;
}

test("a section whose dialog could not be read to the end is whole when Instagram's list holds every row read", async () => {
	const full = advertisers([shop("A"), shop("B"), shop("C")]);
	assert.deepEqual(await check("advertisers", full, ["A"]), { items: ["A", "B", "C"], reached: true, step: null, surface: "advertisers" });
	assert.deepEqual(await check("advertisers", advertisers([]), []), { items: [], reached: true, step: "reached_empty", surface: "advertisers" });
});

test("a row that Instagram's list does not hold is kept, and the section is not proven", async () => {
	assert.deepEqual(await check("advertisers", advertisers([shop("A")]), ["A", "Z"], true), {
		items: ["A", "Z"], reached: false, step: "source_rows_differ", surface: "advertisers",
	});
});

test("without Instagram's list the dialog's own answer stands", async () => {
	assert.equal((await check("advertisers", null, ["A"])).reached, false);
	assert.equal((await check("advertisers", null, ["A"], true)).reached, true);
	assert.equal((await check("advertisers", { errors: [{}] }, ["A"])).step, "destination_list_not_found");
});

test("a long ad-topics list is read from the screen behind its button", async () => {
	const home = homeTopics(["A", "B", "C"]);
	assert.deepEqual((await check("ad_topics", home, ["A", "B", "C"], false, allTopics(["A", "B", "C", "D"]))).items, ["A", "B", "C", "D"]);
	assert.equal((await check("ad_topics", home, ["A", "B", "C"], false, allTopics(["D"]))).reached, false);
	assert.equal((await check("ad_topics", home, ["A", "B", "C"], false, homeTopics([]))).reached, false);
});

test("the full ad-topics list opens when the first click on its button is lost", async () => {
	const home = homeTopics(["A", "B", "C"]);
	const result = await check("ad_topics", home, ["A", "B", "C"], false, allTopics(["A", "B", "C", "D"]), 1);
	assert.deepEqual(result.items, ["A", "B", "C", "D"]);
});

test("a categories dialog with no list is empty only when Instagram says so", async () => {
	const collect = (body: string) => {
		const { document, window } = parseHTML(`<html><body><div role="tab">Manage info</div><div role="tabpanel"><a>Categories used to reach you</a></div><section role="dialog">${body}</section></body></html>`);
		(window as unknown as { Element: { prototype: Row } }).Element.prototype.getBoundingClientRect = () => ({ height: 10, width: 10 });
		const evaluate = async (fn: unknown, arg?: unknown) => runInNewContext(`(${String(fn)})(arg)`, { arg, document }) as unknown;
		let now = 0;
		return scrapeTargetingCategories({
			evaluate, goto: async () => null,
			waitForFunction: async (fn: unknown, arg?: unknown) => { if (!(await evaluate(fn, arg))) throw new Error("not ready"); },
		} as unknown as Page, { now: () => now, sleep: async (ms) => { now += ms; } });
	};
	const heading = "<h2>Categories associated with you</h2>";
	assert.deepEqual(await collect(`${heading}<span>No categories to show</span>`), { items: [], reached: true, step: "reached_empty", surface: "targeting_categories" });
	assert.equal((await collect(heading)).reached, false);
	assert.equal((await collect(`${heading}<span>No categories to show</span><div role="progressbar"></div>`)).reached, false);
});
