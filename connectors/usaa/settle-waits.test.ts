// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The once-per-run USAA settles (dashboard, statements, inbox) are condition
 * waits capped at the old sleep. The settles inside the per-account and
 * per-card loop are pacing and stay fixed; they are only checked to be
 * recorded under their named reason. Tests run production entry points on real
 * Chromium pages served through `page.route`. For each condition wait: the
 * condition holds and the step goes on well before the old sleep, or it never
 * holds and the step still waits the full old sleep.
 */

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
	type Browser,
	type BrowserContext,
	chromium,
	type Page,
} from "playwright";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	makeRecordingEmit,
	skipPoliteDelays,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	reportWaitTotals,
	waitTotals,
} from "../../packages/polyfill-connectors/src/wait-ledger.ts";
import {
	driveExport,
	type EmitDeps,
	extractAccounts,
	runCreditCardBillingStream,
	runInboxStream,
	runStatementsStream,
	type UsaaRunState,
} from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { DashboardAccount } from "./types.ts";

let browser: Browser;
before(async () => {
	browser = await chromium.launch({ headless: true });
});
after(async () => {
	await browser.close();
});

function clearTotals(): void {
	setConnectorDiagnosticSink(() => undefined);
	reportWaitTotals();
	setConnectorDiagnosticSink(undefined);
}

function totalFor(reason: string) {
	return waitTotals().find((t) => t.reason === reason);
}

type Handler = (path: string) => string;

/** A page whose https://www.usaa.com/** requests are answered by `serve`. */
async function usaaPage(
	serve: Handler,
): Promise<{ context: BrowserContext; page: Page }> {
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.route("https://www.usaa.com/**", (route) => {
		const url = new URL(route.request().url());
		return route.fulfill({
			contentType: "text/html",
			body: serve(url.pathname + url.search),
		});
	});
	return { context, page };
}

function freshRunState(): UsaaRunState {
	return { sessionDeadMidRun: false, sessionRepairAttempted: false };
}

function makeDeps(): { deps: EmitDeps; messages: EmittedMessage[] } {
	const harness = makeRecordingEmit(validateRecord);
	return {
		deps: { emit: harness.emit, emitRecord: harness.emitRecord },
		messages: harness.protocolMessages,
	};
}

const NO_INTERACTION = (() => {
	throw new Error("no interaction expected");
}) as never;

/** Adds a node matching `selectorHtml` every `everyMs`, so a count never holds. */
function churn(parent: string, html: string, everyMs: number): string {
	return `<script>setInterval(() => document.querySelector(${JSON.stringify(
		parent,
	)}).insertAdjacentHTML("beforeend", ${JSON.stringify(html)}), ${everyMs});</script>`;
}

async function timed(run: () => Promise<unknown>): Promise<number> {
	const started = performance.now();
	await run();
	return performance.now() - started;
}

// ─── Early return: the condition holds ───────────────────────────────────

describe("settle waits return early when the page is ready", () => {
	before(clearTotals);

	test("dashboard: account links present and still", async () => {
		const { context, page } = await usaaPage(
			() =>
				'<a href="/my/checking?accountId=A1">Checking *1111 $1.00</a><a href="/my/credit-card?accountId=C1">Card *2222 $2.00</a>',
		);
		try {
			const { deps } = makeDeps();
			let accounts: DashboardAccount[] = [];
			const waited = await timed(async () => {
				accounts = await extractAccounts(
					deps,
					context,
					page,
					NO_INTERACTION,
					freshRunState(),
				);
			});
			assert.equal(accounts.length, 2);
			assert.ok(waited < 2_000, `dashboard took ${waited} ms (old sleep 4000)`);
			assert.equal(totalFor("usaa_dashboard_settle")?.timeouts, 0);
		} finally {
			await context.close();
		}
	});

	test("statements: documents rows present and still", async () => {
		const { context, page } = await usaaPage(
			() =>
				"<table><tbody><tr><td>Statement</td><td>01/02/2025</td><td>Checking *1111</td></tr></tbody></table>",
		);
		try {
			const { deps } = makeDeps();
			const waited = await timed(() =>
				runStatementsStream(
					{ ...deps, page },
					context,
					NO_INTERACTION,
					[],
					new Map([["statements", { name: "statements" }]]),
					freshRunState(),
				),
			);
			assert.ok(
				waited < 2_500,
				`statements took ${waited} ms (old sleep 5000)`,
			);
			assert.equal(totalFor("usaa_documents_settle")?.timeouts, 0);
		} finally {
			await context.close();
		}
	});

	test("inbox: table rows present and still", async () => {
		const { context, page } = await usaaPage(
			() =>
				"<table><tbody><tr><td>Read</td><td>Jan 2</td><td>Hello</td></tr></tbody></table>",
		);
		try {
			const { deps } = makeDeps();
			const waited = await timed(() =>
				runInboxStream(
					deps,
					context,
					page,
					NO_INTERACTION,
					{},
					freshRunState(),
				),
			);
			assert.ok(waited < 2_500, `inbox took ${waited} ms (old sleep 5000)`);
			assert.equal(totalFor("usaa_inbox_settle")?.timeouts, 0);
		} finally {
			await context.close();
		}
	});
});

// ─── Cap: the condition never holds ──────────────────────────────────────

describe("settle waits still stop at the old sleep when the page never settles", {
	concurrency: 6,
}, () => {
	before(clearTotals);

	test("dashboard: link count keeps changing", async () => {
		const { context, page } = await usaaPage(
			() =>
				`<div id="l"><a href="/my/checking?accountId=A1">Checking *1111</a></div>${churn("#l", '<a href="/my/checking?accountId=Z">Checking *9999</a>', 200)}`,
		);
		try {
			const { deps } = makeDeps();
			const waited = await timed(() =>
				extractAccounts(deps, context, page, NO_INTERACTION, freshRunState()),
			);
			assert.ok(waited >= 3_800, `dashboard took ${waited} ms (cap 4000)`);
			assert.equal(totalFor("usaa_dashboard_settle")?.timeouts, 1);
		} finally {
			await context.close();
		}
	});

	test("statements: no documents rows", async () => {
		const { context, page } = await usaaPage(
			() => "<table><tbody></tbody></table>",
		);
		try {
			const { deps } = makeDeps();
			const waited = await timed(() =>
				runStatementsStream(
					{ ...deps, page },
					context,
					NO_INTERACTION,
					[],
					new Map([["statements", { name: "statements" }]]),
					freshRunState(),
				),
			);
			assert.ok(waited >= 4_800, `statements took ${waited} ms (cap 5000)`);
			assert.equal(totalFor("usaa_documents_settle")?.timeouts, 1);
		} finally {
			await context.close();
		}
	});

	test("inbox: no table rows", async () => {
		const { context, page } = await usaaPage(
			() => "<table><tbody></tbody></table>",
		);
		try {
			const { deps } = makeDeps();
			const waited = await timed(() =>
				runInboxStream(
					deps,
					context,
					page,
					NO_INTERACTION,
					{},
					freshRunState(),
				),
			);
			assert.ok(waited >= 4_800, `inbox took ${waited} ms (cap 5000)`);
			assert.equal(totalFor("usaa_inbox_settle")?.timeouts, 1);
		} finally {
			await context.close();
		}
	});
});

function card(): DashboardAccount {
	return {
		account_id_raw: "CC1",
		account_url: "/my/credit-card?accountId=CC1",
		account_type: "credit-card",
		name: "USAA VISA",
		last_four: "0001",
		balance_cents: null,
		raw_text: "USAA VISA Ending in *0001",
	};
}

/**
 * Account page with an Export button that opens a dialog holding a date-range
 * select, the two date inputs and a submit button. Submit shows "no
 * transactions" so driveExport ends.
 */
const EXPORT_FLOW_HTML: Handler = () => `
<button class="ent-as-utility-bar__item export" id="open">Export</button>
<div role="dialog" id="dlg" hidden>
	<select name="selectionType"><option value="date-range">Date range</option></select>
	<input name="fromDate"><input name="endDate">
	<button type="submit" id="go">Export</button>
	<button id="export-cancel-button">Cancel</button>
	<div class="errorMessage" id="msg" hidden>No transactions to export</div>
</div>
<script>
	document.querySelector("#open").onclick = () => {
		document.querySelector("#dlg").hidden = false;
	};
	document.querySelector("#go").onclick = () => {
		document.querySelector("#msg").hidden = false;
	};
</script>`;

// ─── Pacing: the per-account and per-card settles stay fixed ─────────────

describe("per-account and per-card settles stay fixed pauses, recorded under their reason", () => {
	let restore: () => void;
	before(() => {
		restore = skipPoliteDelays();
		clearTotals();
	});
	after(() => restore());

	test("account page and offer escape", async () => {
		const { context, page } = await usaaPage(() => "<p>nothing here</p>");
		try {
			await driveExport(
				page,
				"https://www.usaa.com/my/banking-offer/x?goto=https%3A%2F%2Fwww.usaa.com%2Fmy%2Fchecking%3Fa%3D1",
				{
					settleDelayMs: 6_000,
					sinceDate: "2025-01-02",
					untilDate: "2025-01-31",
				},
			).catch((): undefined => undefined);
			assert.equal(totalFor("usaa_account_settle")?.waits, 1);
			assert.equal(totalFor("usaa_offer_escape_settle")?.waits, 1);
			assert.equal(totalFor("polyfill_page_wait")?.waits, undefined);
		} finally {
			await context.close();
		}
	});

	test("credit card", async () => {
		const { context, page } = await usaaPage(
			() => "<dl><dt>Current Balance</dt><dd>$1.00</dd></dl>",
		);
		try {
			const { deps } = makeDeps();
			await runCreditCardBillingStream(
				deps,
				context,
				page,
				NO_INTERACTION,
				[card()],
				freshRunState(),
				{
					emitEntity: true,
					emitStats: true,
					fingerprintCursor: undefined,
					observedOn: "2026-06-01",
				},
			);
			assert.equal(totalFor("usaa_credit_card_settle")?.waits, 1);
		} finally {
			await context.close();
		}
	});

	test("export dialog select and date fill", async () => {
		const { context, page } = await usaaPage(EXPORT_FLOW_HTML);
		try {
			await driveExport(page, "https://www.usaa.com/my/checking?a=3", {
				settleDelayMs: 0,
				sinceDate: "2025-01-02",
				untilDate: "2025-01-31",
			});
			assert.equal(totalFor("usaa_export_select_settle")?.waits, 1);
			assert.equal(totalFor("usaa_export_fill_settle")?.waits, 2);
		} finally {
			await context.close();
		}
	});
});
