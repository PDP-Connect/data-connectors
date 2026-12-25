// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import type { Page } from "playwright";
import {
	classifyAdsDialogInPage,
	scrapeAdTopics,
	scrapeAdvertisers,
	scrapeTargetingCategories,
} from "./index.ts";
import { buildAdRecordsWebCrypto } from "./mobile.ts";
import { buildAdRecords } from "./parsers.ts";

type ClassifierArgs = Parameters<typeof classifyAdsDialogInPage>[0];
type Classification = ReturnType<typeof classifyAdsDialogInPage>;
type AdsClock = Parameters<typeof scrapeAdTopics>[1];

for (const initialName of ["B", ""] as const) {
 for (const finalName of ["B", "C"] as const) {
  test(`hidden advertiser evidence survives node reuse: ${initialName || "unreadable"} to ${finalName}`, async () => {
   const {document, page} = makeDomPage('<div role="tab">Manage info</div><div role="tabpanel"><a>Advertisers using your activity</a></div><section role="dialog"><div role="list" aria-setsize="3"><div role="listitem"><button>A</button></div><div role="listitem" id="hidden-row" style="display:none"><button>' + initialName + '</button></div></div><button id="expand">See more</button></section>', {onViewAllClick: () => {
    const row = document.querySelector("#hidden-row")!;
    row.querySelector("button")!.textContent = finalName;
    row.removeAttribute("style");
    document.querySelector('[role="list"]')!.insertAdjacentHTML("beforeend", '<div role="listitem"><button>D</button></div>');
    document.querySelector("#expand")?.remove();
   }});
   const result = await scrapeAdvertisers(page, makeClock());
   assert.deepEqual(result.items, ["A", finalName, "D"]);
   assert.equal(result.reached, initialName === "B" && finalName === "B");
  });
 }
}

for (const changed of [false, true]) {
 test(`hidden category description resolves only matching evidence: changed=${changed}`, async () => {
  const {document, page} = makeDomPage('<div role="tab">Manage info</div><div role="tabpanel"><a>Categories used to reach you</a></div><section role="dialog"><div role="list" aria-setsize="3"><div role="listitem"><span>A</span><button>Remove</button></div><div role="listitem"><span>B</span><span id="hidden-description" style="display:none">Original</span><button>Remove</button></div></div><button id="expand">View all</button></section>', {onViewAllClick: () => {
   const field = document.querySelector("#hidden-description")!;
   if (changed) field.textContent = "Changed";
   field.removeAttribute("style");
   document.querySelector('[role="list"]')!.insertAdjacentHTML("beforeend", '<div role="listitem"><span>D</span><button>Remove</button></div>');
   document.querySelector("#expand")?.remove();
  }});
  const result = await scrapeTargetingCategories(page, makeClock());
  assert.deepEqual(result.items, [{name: "A", description: null}, {name: "B", description: changed ? "Changed" : "Original"}, {name: "D", description: null}]);
  assert.equal(result.reached, !changed);
 });
}

test("legacy advertiser hidden control text vetoes completion", () => {
 const result = classify('<section role="dialog"><div role="list" aria-setsize="1"><div role="listitem">A</div><div role="listitem" style="display:none"><button>B</button></div></div></section>', {emptyMessage: "No advertisers"});
 assert.notEqual(result.kind === "data" && result.complete, true);
});

test("removed hidden advertiser field remains unresolved after visible growth", async () => {
 const {document, page} = makeDomPage('<div role="tab">Manage info</div><div role="tabpanel"><a>Advertisers using your activity</a></div><section role="dialog"><div role="list" aria-setsize="2"><div role="listitem"><button>A</button><span id="hidden-field" style="display:none">Withheld B</span></div></div><button id="expand">See more</button></section>', {onViewAllClick: () => {
  document.querySelector("#hidden-field")?.remove();
  document.querySelector('[role="list"]')!.insertAdjacentHTML("beforeend", '<div role="listitem"><button>C</button></div>');
  document.querySelector("#expand")?.remove();
 }});
 const result = await scrapeAdvertisers(page, makeClock());
 assert.equal(result.reached, false);
 assert.ok(result.items.includes("C"));
});


for (const hidden of ["row", "list", "field", "zero-height"] as const) {
 test(`advertiser hidden ${hidden} cannot certify visible growth`, async () => {
  const hiddenRow = '<div role="listitem"' + (hidden === "row" ? ' style="display:none"' : hidden === "zero-height" ? ' style="height:0"' : '') + '><button' + (hidden === "field" ? ' style="display:none"' : '') + '>Hidden B</button></div>';
  const {document, page} = makeDomPage(`
   <div role="tab">Manage info</div><div role="tabpanel"><a>Advertisers using your activity</a></div>
   <section role="dialog"><div role="list" id="visible-list"><div role="listitem"><button>Visible A</button></div>${hidden === "list" ? "" : hiddenRow}</div>
   ${hidden === "list" ? '<div role="list" style="display:none">' + hiddenRow + '</div>' : ""}
   <button id="expand">See more</button></section>`, {onViewAllClick: () => {
    document.querySelector("#visible-list")!.insertAdjacentHTML("beforeend", '<div role="listitem"><button>Visible C</button></div>');
    document.querySelector("#expand")?.remove();
   }});
  const result = await scrapeAdvertisers(page, makeClock());
  assert.equal(result.reached, false);
  assert.ok(result.items.includes("Visible A"));
  assert.ok(result.items.includes("Visible C"));
 });
}

for (const name of ["Remove", "Removed categories"]) {
 for (const description of ["Remove", "Removed categories", "Based on activity"]) {
  for (const expand of [false, true]) {
   test(`category fields retain interface-label collisions: ${name}/${description}/${expand}`, async () => {
    const {document, page} = makeDomPage(`
     <div role="tab">Manage info</div><div role="tabpanel"><a>Categories used to reach you</a></div>
     <section role="dialog"><div role="list" ${expand ? "" : 'aria-setsize="1"'}>
     <div role="listitem"><span>${name}</span><span>${description}</span><button>Remove</button></div></div>
     ${expand ? '<button id="expand">View all</button>' : ""}</section>`, {onViewAllClick: () => {
      document.querySelector('[role="list"]')!.insertAdjacentHTML("beforeend", '<div role="listitem"><span>Travel</span><button>Remove</button></div>');
      document.querySelector("#expand")?.remove();
     }});
    const result = await scrapeTargetingCategories(page, makeClock());
    assert.deepEqual(result.items, [{name, description}, ...(expand ? [{name: "Travel", description: null}] : [])]);
    assert.equal(result.reached, true);
   });
  }
 }
}

for (const [listCounts, rowCounts] of [
 ['aria-setsize="1"', 'aria-setsize="2"'],
 ['aria-setsize="1" aria-rowcount="2"', ''],
 ['aria-rowcount="1"', 'aria-rowcount="2"'],
 ['aria-setsize="1"', 'aria-setsize="1" aria-rowcount="2"'],
]) {
 test(`conflicting ads totals stay partial: ${listCounts} / ${rowCounts}`, () => {
  const result = classify(`<section role="dialog"><div role="list" ${listCounts}><div role="listitem" ${rowCounts} aria-posinset="1"><span>Acme</span><button>Remove</button></div></div></section>`, advertisersArgs);
  assert.equal(result.kind, "data");
  if (result.kind === "data") {
   assert.deepEqual(result.items, ["Acme"]);
   assert.equal(result.complete, false);
  }
 });
}
test("category pre-expansion unavailable positive count cannot become authoritative empty", async () => {
 const { document, page } = makeDomPage(
  '<div role="tab">Manage info</div><div role="tabpanel"><a>Categories used to reach you</a></div><section id="categories" role="dialog"><div role="list" aria-setsize="2"></div><p role="alert">Something went wrong</p><button>View all</button></section>',
  { onViewAllClick: () => {
   const dialog = document.querySelector("#categories");
   if (dialog) dialog.innerHTML = '<div role="list"></div><p>No categories</p>';
  } },
 );
 assert.equal((await scrapeTargetingCategories(page, makeClock())).reached, false);
});


function parseStyle(raw: string | null): Record<string, string> {
	const out: Record<string, string> = {};
	for (const declaration of (raw ?? "").split(";")) {
		const [name, value] = declaration.split(":");
		if (name && value) {
			out[name.trim().toLowerCase()] = value.trim().toLowerCase();
		}
	}
	return out;
}

function classify(html: string, args: ClassifierArgs): Classification {
	const { document, window } = parseHTML(`<html><body>${html}</body></html>`);
	installGeometry(window);

	const result = runInNewContext(`(${String(classifyAdsDialogInPage)})(args)`, {
		args,
		document,
		getComputedStyle: (element: Element) => {
			const style = parseStyle(element.getAttribute("style"));
			return {
				display: style.display ?? "block",
				opacity: style.opacity ?? "1",
				visibility: style.visibility ?? "visible",
			};
		},
		NodeFilter: { SHOW_TEXT: 4 },
	}) as Classification;
	return JSON.parse(JSON.stringify(result)) as Classification;
}

function installGeometry(window: { Element: typeof Element }): void {
	const elementPrototype = window.Element
		.prototype as typeof window.Element.prototype & {
		getBoundingClientRect: () => {
			bottom: number;
			height: number;
			left: number;
			right: number;
			top: number;
			width: number;
			x: number;
			y: number;
		};
	};
	elementPrototype.getBoundingClientRect = function getBoundingClientRect() {
		const style = parseStyle(this.getAttribute("style"));
		const hidden =
			this.hasAttribute("hidden") ||
			style.display === "none" ||
			style.visibility === "hidden" ||
			style.visibility === "collapse" ||
			style.opacity === "0";
		const size = hidden ? 0 : 10;
		const height = style.height === "0" || style.height === "0px" ? 0 : size;
		return {
			bottom: height,
			height,
			left: 0,
			right: size,
			top: 0,
			width: size,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		};
	};
}

function makeClock(
	onSleep?: (now: number) => void,
): AdsClock & { nowValue: number } {
	const clock = {
		nowValue: 0,
		now: () => clock.nowValue,
		sleep: async (ms: number): Promise<void> => {
			clock.nowValue += ms;
			onSleep?.(clock.nowValue);
		},
	};
	return clock;
}

function makeDomPage(
	html: string,
	hooks: { onViewAllClick?: () => void } = {},
): { document: Document; page: Page; window: Window } {
	const { document, window } = parseHTML(`<html><body>${html}</body></html>`);
	installGeometry(window);
	for (const button of Array.from(document.querySelectorAll("button"))) {
		if (/^(View all|See more)$/.test(button.textContent ?? "")) {
			button.addEventListener("click", () => hooks.onViewAllClick?.());
		}
	}
	const evaluate = (fn: unknown, arg?: unknown): Promise<unknown> => {
		const result = runInNewContext(`(${String(fn)})(arg)`, {
			arg,
			document,
			getComputedStyle: (element: Element) => {
				const style = parseStyle(element.getAttribute("style"));
				return {
					display: style.display ?? "block",
					opacity: style.opacity ?? "1",
					visibility: style.visibility ?? "visible",
				};
			},
			NodeFilter: { SHOW_TEXT: 4 },
		});
		if (result === undefined) {
			return Promise.resolve(undefined);
		}
		return Promise.resolve(JSON.parse(JSON.stringify(result)));
	};
	const page = {
		evaluate,
		goto: () => Promise.resolve(null),
		waitForFunction: (fn: unknown, arg?: unknown): Promise<unknown> =>
			evaluate(fn, arg).then((value) => {
				if (!value) throw new Error("condition not ready");
				return value;
			}),
	} as unknown as Page;
	return { document, page, window };
}

const advertisersArgs = {
	emptyMessage: "No advertisers",
	requiredAffordance: "Remove",
	uiOnlyPatternSource: "\\bRemove\\b",
} satisfies ClassifierArgs;

test("a visible unlabeled row in an exhausted list is not complete", () => {
	const dialog = (extra: string) =>
		`<section role="dialog"><div role="list"><div role="listitem">Acme</div>${extra}</div></section>`;
	const args = { emptyMessage: "No advertisers", expansionExhausted: "list" } as const;
	assert.deepEqual(classify(dialog('<div role="listitem"><svg aria-hidden="true"></svg></div>'), args), {
		kind: "data",
		items: ["Acme"],
		complete: false,
	});
	assert.deepEqual(classify(dialog(""), args), {
		kind: "data",
		items: ["Acme"],
		complete: true,
	});
});

test("classifyAdsDialogInPage: a style-hidden spinner does not override visible empty evidence", () => {
	const result = classify(
		'<section role="dialog"><div style="display:none"><div role="progressbar"></div></div><div role="list"></div><p>No advertisers</p></section>',
		advertisersArgs,
	);
	assert.deepEqual(result, { kind: "verified_empty" });
});

test("classifyAdsDialogInPage: a hidden mirror does not duplicate a counted row", () => {
	const row = '<div role="listitem" aria-posinset="1">Invented Shop <button>Remove</button></div>';
	const result = classify(
		`<section role="dialog"><div role="list" aria-setsize="1">${row}</div><div role="list" style="display:none">${row}</div></section>`,
		advertisersArgs,
	);
	assert.deepEqual(result, { kind: "data", complete: true, items: ["Invented Shop"] });
});

test("classifyAdsDialogInPage: visible explicit empty message is verified empty", () => {
	assert.deepEqual(
		classify(
			`
				<section role="dialog">
					<div role="list"></div>
					<p>No advertisers</p>
				</section>
			`,
			advertisersArgs,
		),
		{ kind: "verified_empty" },
	);
});

for (const { attribute, args, name } of [
	{ attribute: "aria-setsize", args: advertisersArgs, name: "advertisers" },
	{ attribute: "aria-rowcount", args: advertisersArgs, name: "advertisers" },
	{
		attribute: "aria-setsize",
		args: { emptyMessage: "No ad topics" },
		name: "ad topics",
	},
	{
		attribute: "aria-rowcount",
		args: { emptyMessage: "No ad topics" },
		name: "ad topics",
	},
	{
		attribute: "aria-setsize",
		args: { emptyMessage: "No categories", requiredAffordance: "Remove" },
		name: "categories",
	},
	{
		attribute: "aria-rowcount",
		args: { emptyMessage: "No categories", requiredAffordance: "Remove" },
		name: "categories",
	},
]) {
	test(`classifyAdsDialogInPage: positive ${attribute} vetoes ${name} empty copy`, () => {
		assert.deepEqual(
			classify(
				`<section role="dialog"><div role="list" ${attribute}="2"></div><p>${args.emptyMessage}</p></section>`,
				args,
			),
			{ hasPositiveSourceTotal: true, kind: "loading" },
		);
	});
}

test("classifyAdsDialogInPage: positive source total remains explicit empty-proof veto evidence", () => {
	assert.deepEqual(
		classify(
			`<section role="dialog"><div role="list" aria-setsize="2"></div><p>No advertisers</p></section>`,
			advertisersArgs,
		),
		{ hasPositiveSourceTotal: true, kind: "loading" },
	);
});

test("classifyAdsDialogInPage: hidden empty messages do not prove empty", () => {
	assert.deepEqual(
		classify(
			`
				<section role="dialog">
					<div role="list"></div>
					<p style="display:none">No advertisers</p>
				</section>
			`,
			advertisersArgs,
		),
		{ kind: "unavailable" },
	);
});

test("classifyAdsDialogInPage: busy and loading surfaces stay loading", () => {
	for (const html of [
		`<section role="dialog" aria-busy="true"><div role="list"></div></section>`,
		`<section role="dialog"><div role="progressbar"></div><div role="list"></div></section>`,
		`<section role="dialog"><div role="list"></div><p>Please wait, loading</p></section>`,
	]) {
		assert.deepEqual(classify(html, advertisersArgs), { kind: "loading" });
	}
});

test("classifyAdsDialogInPage: alerts and error text are unavailable", () => {
	for (const html of [
		`<section role="dialog"><div role="alert">Could not be loaded</div><div role="list"></div></section>`,
		`<section role="dialog"><div role="list"></div><p>Something went wrong. Try again.</p></section>`,
	]) {
		assert.deepEqual(classify(html, advertisersArgs), { kind: "unavailable" });
	}
});

test("classifyAdsDialogInPage: hidden row plus visible empty message is not verified empty", () => {
	assert.notEqual(
		classify(
			`
				<section role="dialog">
					<div role="list">
						<div role="listitem" style="display:none">Acme<button>Remove</button></div>
					</div>
					<p>No advertisers</p>
				</section>
			`,
			advertisersArgs,
		).kind,
		"verified_empty",
	);
});

test("classifyAdsDialogInPage: unknown control-only rows are unavailable", () => {
	assert.deepEqual(
		classify(
			`
				<section role="dialog">
					<div role="list">
						<div role="listitem"><button>Unknown control</button></div>
					</div>
				</section>
			`,
			advertisersArgs,
		),
		{ kind: "unavailable" },
	);
});

test("classifyAdsDialogInPage: visible data without source total is data but incomplete", () => {
	assert.deepEqual(
		classify(
			`
				<section role="dialog">
					<div role="list">
						<div role="listitem">Acme <button>Remove</button></div>
					</div>
				</section>
			`,
			advertisersArgs,
		),
		{ complete: false, items: ["Acme"], kind: "data" },
	);
});

test("classifyAdsDialogInPage: data matching ARIA source total is complete", () => {
	assert.deepEqual(
		classify(
			`
				<section role="dialog">
					<div role="list" aria-setsize="2">
						<div role="listitem" aria-posinset="1">Acme <button>Remove</button></div>
						<div role="listitem" aria-posinset="2">Beta <button>Remove</button></div>
					</div>
				</section>
			`,
			advertisersArgs,
		),
		{ complete: true, items: ["Acme", "Beta"], kind: "data" },
	);
});

test("scrapeAdTopics: waits through hidden-then-revealed topic fixture before completing", async () => {
	const html = await readFile(
		new URL("./fixtures/ads.topics.hidden-then-revealed.html", import.meta.url),
		"utf8",
	);
	const { document, window } = parseHTML(html);
	let now = 0;
	let visibleSince: number | null = null;
	const topic = document.querySelector("#topic") as HTMLElement | null;
	assert.ok(topic, "fixture must include hidden topic span");

	const revealIfReady = (): void => {
		if (now >= 100 && topic.style.display === "none") {
			topic.style.display = "inline";
			visibleSince = now;
		}
	};
	const elementPrototype = window.Element
		.prototype as typeof window.Element.prototype & {
		getBoundingClientRect: () => {
			bottom: number;
			height: number;
			left: number;
			right: number;
			top: number;
			width: number;
			x: number;
			y: number;
		};
	};
	elementPrototype.getBoundingClientRect = function getBoundingClientRect() {
		const style = parseStyle(this.getAttribute("style"));
		const hidden =
			this.hasAttribute("hidden") ||
			style.display === "none" ||
			style.visibility === "hidden" ||
			style.visibility === "collapse" ||
			style.opacity === "0";
		const size = hidden ? 0 : 10;
		return {
			bottom: size,
			height: size,
			left: 0,
			right: size,
			top: 0,
			width: size,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		};
	};
	const evaluate = (fn: unknown, arg?: unknown): Promise<unknown> => {
		const result = runInNewContext(`(${String(fn)})(arg)`, {
			arg,
			document,
			getComputedStyle: (element: Element) => {
				const style = parseStyle(element.getAttribute("style"));
				return {
					display: style.display ?? "block",
					opacity: style.opacity ?? "1",
					visibility: style.visibility ?? "visible",
				};
			},
			NodeFilter: { SHOW_TEXT: 4 },
		});
		if (result === undefined) {
			return Promise.resolve(undefined);
		}
		return Promise.resolve(JSON.parse(JSON.stringify(result)));
	};
	const page = {
		evaluate,
		goto: () => Promise.resolve(null),
		waitForFunction: (fn: unknown): Promise<unknown> =>
			evaluate(fn).then((value) => {
				if (!value) throw new Error("condition not ready");
				return value;
			}),
	} as unknown as Page;
	const clock = {
		now: () => now,
		sleep: async (ms: number): Promise<void> => {
			now += ms;
			revealIfReady();
		},
	};

	const result = await scrapeAdTopics(page, clock);

	assert.deepEqual(result, {
		items: ["Example Topic"],
		reached: true,
		step: null,
		surface: "ad_topics",
	});
	assert.ok(
		visibleSince !== null,
		"fixture topic should reveal during virtual time",
	);
	assert.ok(
		now - visibleSince >= 2_500,
		"topic must remain visible for the full settle window",
	);
});

test("classifyAdsDialogInPage: hidden stale dialogs are ignored", () => {
	assert.deepEqual(
		classify(
			`
				<section role="dialog" style="display:none">
					<div role="list" aria-setsize="1">
						<div role="listitem" aria-posinset="1">Stale <button>Remove</button></div>
					</div>
				</section>
				<section role="dialog">
					<div role="list" aria-setsize="1">
						<div role="listitem" aria-posinset="1">Current <button>Remove</button></div>
					</div>
				</section>
			`,
			advertisersArgs,
		),
		{ complete: true, items: ["Current"], kind: "data" },
	);
});

test("classifyAdsDialogInPage: malformed ARIA totals do not prove completion", () => {
	assert.deepEqual(
		classify(
			`
				<section role="dialog">
					<div role="list" aria-setsize="1junk">
						<div role="listitem" aria-posinset="1">Acme <button>Remove</button></div>
					</div>
				</section>
			`,
			advertisersArgs,
		),
		{ complete: false, items: ["Acme"], kind: "data" },
	);
});

test("classifyAdsDialogInPage: duplicate or missing positions do not prove completion", () => {
	assert.deepEqual(
		classify(
			`
				<section role="dialog">
					<div role="list" aria-setsize="2">
						<div role="listitem" aria-posinset="1">Acme <button>Remove</button></div>
						<div role="listitem">Beta <button>Remove</button></div>
					</div>
				</section>
			`,
			advertisersArgs,
		),
		{ complete: false, items: ["Acme", "Beta"], kind: "data" },
	);
	assert.deepEqual(
		classify(
			`
				<section role="dialog">
					<div role="list" aria-setsize="2">
						<div role="listitem" aria-posinset="1">Acme <button>Remove</button></div>
						<div role="listitem" aria-posinset="1">Beta <button>Remove</button></div>
					</div>
				</section>
			`,
			advertisersArgs,
		),
		{ complete: false, items: ["Acme", "Beta"], kind: "data" },
	);
});

test("classifyAdsDialogInPage: every visible list needs source total evidence", () => {
	assert.deepEqual(
		classify(
			`
				<section role="dialog">
					<div role="list" aria-setsize="1">
						<div role="listitem" aria-posinset="1">Acme <button>Remove</button></div>
					</div>
					<div role="list">
						<div role="listitem">Beta <button>Remove</button></div>
					</div>
				</section>
			`,
			advertisersArgs,
		),
		{ complete: false, items: ["Acme", "Beta"], kind: "data" },
	);
	assert.deepEqual(
		classify(
			`
				<section role="dialog">
					<div role="list" aria-setsize="1">
						<div role="listitem" aria-posinset="1">Acme <button>Remove</button></div>
					</div>
					<div role="list" aria-setsize="1">
						<div role="listitem" aria-posinset="1">Beta <button>Remove</button></div>
					</div>
				</section>
			`,
			advertisersArgs,
		),
		{ complete: true, items: ["Acme", "Beta"], kind: "data" },
	);
});

test("classifyAdsDialogInPage: hidden unresolved item text keeps the surface loading", () => {
	assert.deepEqual(
		classify(
			`
				<section role="dialog">
					<div role="list">
						<div role="listitem">
							<span style="display:none">Acme</span>
							<button>Remove</button>
						</div>
					</div>
					<p>No advertisers</p>
				</section>
			`,
			advertisersArgs,
		),
		{ kind: "loading" },
	);
	assert.deepEqual(
		classify(
			`
				<section role="dialog">
					<div role="list" aria-setsize="1">
						<div role="listitem" aria-posinset="1">Acme <button>Remove</button></div>
					</div>
					<div role="list">
						<div role="listitem" style="display:none">Beta <button>Remove</button></div>
					</div>
				</section>
			`,
			advertisersArgs,
		),
		{ hasPositiveSourceTotal: true, kind: "loading" },
	);
});

test("scrapeTargetingCategories: extracts all visible category lists", async () => {
	const { page } = makeDomPage(`
		<div role="tab">Manage info</div>
		<div role="tabpanel"><a>Categories used to reach you</a></div>
		<section role="dialog">
			<div role="list" aria-setsize="1">
				<div role="listitem" aria-posinset="1"><span>Music</span><span>Based on activity</span><button>Remove</button></div>
			</div>
			<div role="list" aria-setsize="1">
				<div role="listitem" aria-posinset="1"><span>Travel</span><span>Based on visits</span><button>Remove</button></div>
			</div>
		</section>
	`);

	assert.deepEqual(await scrapeTargetingCategories(page, makeClock()), {
		items: [
			{ description: "Based on activity", name: "Music" },
			{ description: "Based on visits", name: "Travel" },
		],
		reached: true,
		step: null,
		surface: "targeting_categories",
	});
});

test("scrapeTargetingCategories: waits for rows appended after visible View all", async () => {
	let clickedAt: number | null = null;
	const clock = makeClock((now) => {
		if (clickedAt !== null && now - clickedAt >= 500) {
			const list = document.querySelector("#category-list");
			if (list && !document.querySelector("#appended-category")) {
				list.insertAdjacentHTML(
					"beforeend",
					`<div id="appended-category" role="listitem" aria-posinset="2"><span>Travel</span><span>Based on visits</span><button>Remove</button></div>`,
				);
			}
		}
	});
	const { document, page } = makeDomPage(
		`
		<div role="tab">Manage info</div>
		<div role="tabpanel"><a>Categories used to reach you</a></div>
		<section role="dialog">
			<div id="category-list" role="list" aria-setsize="2">
				<div role="listitem" aria-posinset="1"><span>Music</span><span>Based on activity</span><button>Remove</button></div>
			</div>
			<button id="view-all">View all</button>
		</section>
	`,
		{
			onViewAllClick: () => {
				clickedAt = clickedAt ?? clock.nowValue;
				const viewAll = document.querySelector(
					"#view-all",
				) as HTMLElement | null;
				if (viewAll) viewAll.style.display = "none";
			},
		},
	);

	assert.deepEqual(await scrapeTargetingCategories(page, clock), {
		items: [
			{ description: "Based on activity", name: "Music" },
			{ description: "Based on visits", name: "Travel" },
		],
		reached: true,
		step: null,
		surface: "targeting_categories",
	});
	assert.ok(clock.nowValue >= 3_000);
});

test("scrapeTargetingCategories: expands before classifying hidden category rows", async () => {
	const { document, page } = makeDomPage(
		`
		<div role="tab">Manage info</div>
		<div role="tabpanel"><a>Categories used to reach you</a></div>
		<section role="dialog">
			<div role="list" aria-setsize="1">
				<div role="listitem" aria-posinset="1"><span style="display:none">Music</span><button>Remove</button></div>
			</div>
			<button id="view-all">View all</button>
		</section>
	`,
		{
			onViewAllClick: () => {
				document.querySelector("span")?.setAttribute("style", "display:inline");
				document.querySelector("#view-all")?.remove();
			},
		},
	);

	assert.deepEqual(await scrapeTargetingCategories(page, makeClock()), {
		items: [{ description: null, name: "Music" }],
		reached: true,
		step: null,
		surface: "targeting_categories",
	});
});

test("scrapeTargetingCategories: an empty message after View all cannot erase categories already seen", async () => {
	const { document, page } = makeDomPage(
		`
		<div role="tab">Manage info</div>
		<div role="tabpanel"><a>Categories used to reach you</a></div>
		<section id="categories" role="dialog">
			<div role="list" aria-setsize="2">
				<div role="listitem" aria-posinset="1"><span>Music</span><button>Remove</button></div>
				<div role="listitem" aria-posinset="2"><span>Travel</span><button>Remove</button></div>
			</div>
			<button>View all</button>
		</section>
	`,
		{
			onViewAllClick: () => {
				const dialog = document.querySelector("#categories");
				if (dialog) {
					dialog.innerHTML = `<div role="list"></div><p>No categories</p>`;
				}
			},
		},
	);

	const result = await scrapeTargetingCategories(page, makeClock());
	assert.equal(result.reached, false);
	assert.equal(result.step, "destination_list_not_found");
});

test("scrapeTargetingCategories: hidden View all without count evidence does not complete", async () => {
	const { page } = makeDomPage(`
		<div role="tab">Manage info</div>
		<div role="tabpanel"><a>Categories used to reach you</a></div>
		<section role="dialog">
			<div role="list">
				<div role="listitem"><span>Music</span><span>Based on activity</span><button>Remove</button></div>
			</div>
			<button style="display:none">View all</button>
		</section>
	`);

	assert.deepEqual(await scrapeTargetingCategories(page, makeClock()), {
		items: [{ description: "Based on activity", name: "Music" }],
		reached: false,
		step: "destination_list_not_found",
		surface: "targeting_categories",
	});
});

test("scrapeTargetingCategories: extraction stays in the dialog whose source total was settled", async () => {
	const { page } = makeDomPage(`
  <div role="tab">Manage info</div>
  <div role="tabpanel"><a>Categories used to reach you</a></div>
  <section role="dialog"><div role="list" aria-setsize="1">
   <div role="listitem" aria-posinset="1"><span>Music</span><button>Remove</button></div>
  </div></section>
  <section role="dialog"><div role="list">
   <div role="listitem"><span>Stale category</span><button>Remove</button></div>
  </div></section>
 `);
	assert.deepEqual(await scrapeTargetingCategories(page, makeClock()), {
		items: [{ description: null, name: "Music" }],
		reached: true,
		step: null,
		surface: "targeting_categories",
	});
});

test("classifyAdsDialogInPage: a real topic matching an interface label remains data", () => {
	for (const marker of ["", "<p>No ad topics</p>"]) {
		assert.deepEqual(
			classify(
				`<section role="dialog"><div role="list"><div role="listitem"><span>Special topic</span><button>See less</button></div></div>${marker}</section>`,
				{
					emptyMessage: "No ad topics",
					uiOnlyPatternSource: "^(?:special topic|see less)$",
				},
			),
			{ complete: false, items: ["Special topic"], kind: "data" },
		);
	}
});

for (const replacement of [
	"<p role='alert'>Something went wrong</p>",
	"<div role='progressbar'>Loading</div>",
]) {
	test(`scrapeTargetingCategories: ${replacement.includes("alert") ? "error" : "loading"} after View all prevents completion`, async () => {
		const { document, page } = makeDomPage(
			`
   <div role="tab">Manage info</div><div role="tabpanel"><a>Categories used to reach you</a></div>
   <section role="dialog"><div role="list" aria-setsize="2"><div role="listitem" aria-posinset="1"><span>Music</span><button>Remove</button></div></div><button id="view-all">View all</button></section>
  `,
			{
				onViewAllClick: () => {
					document.querySelector("#view-all")?.remove();
					document
						.querySelector('[role="list"]')
						?.insertAdjacentHTML("afterend", replacement);
				},
			},
		);
		const result = await scrapeTargetingCategories(page, makeClock());
		assert.equal(result.reached, false);
		assert.deepEqual(result.items, [{ description: null, name: "Music" }]);
	});
}

test("classifyAdsDialogInPage: visible source empty message proves a zero-height list", () => {
	assert.deepEqual(
		classify(
			'<section role="dialog"><div role="list" style="height:0"></div><p>No advertisers</p></section>',
			advertisersArgs,
		),
		{ kind: "verified_empty" },
	);
});

for (const surface of ["advertisers", "categories"] as const) {
 for (const scenario of ["missing", "noop", "duplicates", "virtualized", "replaced", "error", "valid", "second-noop", "navigation", "lost-document-token", "late-replaced", "invalid", "multi", "script-error", "signout"] as const) {
  test(`traversal proof: ${surface} ${scenario} retains rows and fails closed unless every click grows`, async () => {
   const label = surface === "advertisers" ? "See more" : "View all";
   const row = (name: string) => surface === "advertisers"
    ? `<div role="listitem"><button>${name}</button></div>`
    : `<div role="listitem"><span>${name}</span><button>Remove</button></div>`;
   let clicks = 0;
   const {document, page} = makeDomPage(`
    <div role="tab">Manage info</div><div role="tabpanel"><a>Advertisers using your activity</a><a>Categories used to reach you</a></div>
    <section role="dialog"><div role="list">${row("Row A")}${row("Row B")}</div>
    ${scenario === "missing" ? "" : `<button id="expand">${label}</button>`}</section>`, {
    onViewAllClick: () => {
     clicks += 1;
     const list = document.querySelector('[role="list"]')!;
     if (scenario === "duplicates") list.insertAdjacentHTML("beforeend", row("Row A"));
     if (scenario === "virtualized") list.innerHTML = row("Row C") + row("Row D") + row("Row E");
     if (scenario === "replaced") document.querySelector('[role="dialog"]')!.outerHTML = `<section role="dialog"><div role="list">${row("Row C")}${row("Row D")}${row("Row E")}</div></section>`;
     if (["valid", "navigation", "lost-document-token", "late-replaced", "script-error"].includes(scenario) || (scenario === "second-noop" && clicks === 1)) list.insertAdjacentHTML("beforeend", row("Row C"));
     if (scenario === "multi") list.insertAdjacentHTML("beforeend", row(clicks === 1 ? "Row C" : "Row D"));
     if (scenario === "invalid") list.insertAdjacentHTML("beforeend", row("x".repeat(501)));
     if (scenario === "navigation") Object.defineProperty(document, "URL", {value: "https://accountscenter.instagram.com/other/", configurable: true});
     if (scenario === "lost-document-token") delete (document as Document & {__pdppAdsTraversal?: unknown}).__pdppAdsTraversal;
     if (scenario === "signout") { list.insertAdjacentHTML("beforeend", row("Row C")); document.body.insertAdjacentHTML("beforeend", '<form action="/accounts/login/"><input type="password"></form>'); }
     if (scenario === "error") list.insertAdjacentHTML("afterend", '<p role="alert">Something went wrong</p>');
     if (!((scenario === "second-noop" || scenario === "multi") && clicks === 1)) document.querySelector("#expand")?.remove();
    },
   });
   const evaluate = page.evaluate;
   page.evaluate = ((fn: unknown, arg?: unknown) => {
    if (scenario === "script-error" && clicks > 0 && String(fn).includes("__pdppAdsTraversal")) return Promise.reject(new Error("context destroyed"));
    return evaluate(fn as never, arg as never);
   }) as Page["evaluate"];
   const clock = makeClock(now => {
    if (scenario === "late-replaced" && clicks > 0 && now >= 500) {
     document.querySelector('[role="dialog"]')!.outerHTML = `<section role="dialog"><div role="list">${row("Row C")}${row("Row D")}${row("Row E")}</div></section>`;
    }
   });
   const result = surface === "advertisers"
    ? await scrapeAdvertisers(page, clock)
    : await scrapeTargetingCategories(page, clock);
   assert.equal(result.reached, scenario === "valid" || scenario === "multi");
   const names = result.items.map(item => typeof item === "string" ? item : item.name);
   assert.ok(names.includes("Row A"), "retain previously readable Row A");
   assert.ok(names.includes("Row B"), "retain previously readable Row B");
   if (scenario === "multi") assert.deepEqual(names, ["Row A", "Row B", "Row C", "Row D"]);
   if (scenario === "valid") assert.deepEqual(names, ["Row A", "Row B", "Row C"]);
  });
 }
}

// After "View all" the live dialog can show the first screen and the full list
// together for about a tenth of a second, so the first rows are seen twice.
for (const scenario of [
 {name: "passes", first: ["Row A", "Row B"], end: "hide", reached: true},
 {name: "never ends", first: ["Row A", "Row B"], end: "stay", reached: false},
 {name: "drops a row the full list never had", first: ["Row A", "Row Z"], end: "hide", reached: false},
 {name: "loses a row when it ends", first: ["Row A", "Row B"], end: "lose", reached: false},
 {name: "changes a row when it ends", first: ["Row A", "Row B"], end: "change", reached: false},
 {name: "repeats a row inside the full list", first: ["Row A", "Row B"], end: "repeat", reached: false},
] as const) {
 test(`two screens at once: an overlap that ${scenario.name} is ${scenario.reached ? "" : "not "}complete`, async () => {
  const row = (name: string) => `<div role="listitem"><span>${name}</span><button>Remove</button></div>`;
  let clicks = 0;
  const {document, page} = makeDomPage(`
   <div role="tab">Manage info</div><div role="tabpanel"><a>Categories used to reach you</a></div>
   <section role="dialog"><div role="list" id="first">${scenario.first.map(row).join("")}</div><button id="expand">View all</button></section>`, {
   onViewAllClick: () => {
    clicks += 1;
    document.querySelector("#expand")?.remove();
    document.querySelector('[role="dialog"]')!.insertAdjacentHTML("beforeend",
     `<div role="list" id="full">${["Row A", "Row B", "Row C", ...(scenario.end === "repeat" ? ["Row A"] : [])].map(row).join("")}</div>`);
   },
  });
  let overlapFrom: number | null = null;
  const clock = makeClock(now => {
   if (clicks === 0 || scenario.end === "stay") return;
   overlapFrom ??= now;
   if (now - overlapFrom < 250) return;
   const first = document.querySelector("#first");
   if (!first || first.hasAttribute("data-done")) return;
   first.setAttribute("data-done", "");
   first.setAttribute("style", "display:none");
   const row = document.querySelector('#full [role="listitem"]')!;
   if (scenario.end === "lose") row.remove();
   if (scenario.end === "change") row.querySelector("span")!.textContent = "Row Q";
   if (scenario.end === "repeat") document.querySelector('#full [role="listitem"]:last-child')!.remove();
  });
  const result = await scrapeTargetingCategories(page, clock);
  const names = result.items.map(item => item.name);
  assert.equal(clicks, 1);
  assert.equal(result.reached, scenario.reached);
  assert.equal(new Set(names).size, names.length);
  for (const name of [...scenario.first, "Row B", "Row C"]) assert.ok(names.includes(name), `keeps ${name}`);
  if (scenario.reached) assert.deepEqual(names, ["Row A", "Row B", "Row C"]);
  else assert.equal(result.step, "destination_list_not_found");
 });
}

test("mobile and desktop Ads keep the same typed keys after trimming and dropping blank rows", async () => {
 const input = {
  advertisers: ["  Café  ", ""],
  adTopics: ["Café", "   "],
  categories: [{name: "Café", description: null}, {name: "\t", description: "not a row"}],
 };
 const mobile = await buildAdRecordsWebCrypto(input);
 assert.deepEqual(mobile, buildAdRecords(input));
 assert.deepEqual(mobile.map(({kind, name}) => [kind, name]),
  [["advertiser", "Café"], ["ad_topic", "Café"], ["ad_category", "Café"]]);
 assert.equal(new Set(mobile.map(({id}) => id)).size, 3);
});

test("changing category description updates data without re-keying the category on either platform", async () => {
 const earlier = {advertisers: [], adTopics: [], categories: [{name: "Synthetic category", description: null}]};
 const later = {...earlier, categories: [{name: "  Synthetic category ", description: "New description"}]};
 const before = buildAdRecords(earlier);
 const after = await buildAdRecordsWebCrypto(later);
 assert.equal(before.length, 1);
 assert.equal(after.length, 1);
 assert.equal(before[0]?.id, after[0]?.id);
 assert.equal(before[0]?.description, null);
 assert.equal(after[0]?.description, "New description");
 assert.deepEqual(after, buildAdRecords(later));
});
