// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Gate for the pageshim build target: build each manifest-compatible connector
// and run it in the PageShim harness against recorded fixtures. Each derived
// capability needs scripts/pageshim/fixtures/<name>.mjs exporting
// `pageshimCase`; a connector without one fails here.
//
// run: node --test scripts/pageshim/pageshim.test.mjs  (needs Playwright Chromium)

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { buildPageshim } from "./build.mjs";
import { assertHashParity, assertPageOnlyAdmission, assertFingerprintBundle } from "./crypto-regressions.mjs";
import { pageShimConnectors } from "./capabilities.mjs";
import { desktopRecords } from "./fixtures/anthropic-desktop.mjs";
import { runFixtureHarness as runHarness } from "./harness.mjs";

const scratchRoot = fileURLToPath(
	new URL("../../.tmp/pageshim/", import.meta.url),
);
mkdirSync(scratchRoot, { recursive: true });
const out = mkdtempSync(join(scratchRoot, "run-"));
// A failed run keeps its directory for debugging; a passing run removes it.
process.on("exit", (code) => {
	if (code === 0) rmSync(out, { recursive: true, force: true });
});
const NODE_ONLY = new Set([
	"crypto",
	"fs",
	"fs/promises",
	"http",
	"https",
	"os",
	"patchright",
	"readline",
	// whatsapp_web loads its backup reader, with http and https, only when a backup folder is given.
	"stream",
	"stream/consumers",
	"stream/promises",
	"zlib",
]);
const manifestOf = (name) =>
	JSON.parse(
		readFileSync(
			new URL(`../../connectors/${name}/manifest.json`, import.meta.url),
			"utf8",
		),
	);
const manifestVersion = (name) => manifestOf(name).version;
/** Every manifest stream, as the scopes a PageShim bundle must accept. */
const manifestScopes = (name) => {
	const manifest = manifestOf(name);
	return manifest.streams.map(
		(stream) => `${manifest.mobile.pageshim.scope_prefix}.${stream.name}`,
	);
};

/**
 * Manifest streams still omitted from a connector's PageShim fixture case.
 * Shrink-only: adding a new stream to a connector manifest must also add
 * fixture coverage; once a listed stream is added to `pageshimCase.scopes`,
 * the test fails until it is removed here.
 */
const PARTIAL_FIXTURE_SCOPES = {
	chatgpt: [
		"chatgpt.memories",
		"chatgpt.custom_gpts",
		"chatgpt.custom_instructions",
		"chatgpt.shared_conversations",
		"chatgpt.account_plan",
		"chatgpt.account_profile",
		"chatgpt.usage_summary",
	],
	meta: [
		"instagram.posts",
		"instagram.post_likes",
		"instagram.ads",
	],
	// Only a backup folder gives these, which a phone has not: see "whatsapp_web:
	// a phone says that attachments need a backup" below.
	whatsapp_web: ["whatsapp_web.attachments"],
	// A phone host has no file store: see "a phone says why attachments are
	// left out" below.
	google_messages: ["google_messages.attachments"],
};

function assertCleanRun(run) {
	assert.deepEqual(
		run.stubHits,
		[],
		"the bundle called a Node-only stub or a missing Page member",
	);
}

function thirtyDayScopes(scopes, now = Date.now()) {
	const time_range = {
		since: new Date(now - 30 * 86_400_000).toISOString(),
		until: new Date(now).toISOString(),
	};
	return scopes.map((name) => ({ name, time_range }));
}

/**
 * The gate's grant. A case whose fake account holds only a recent week names `recentWindowDays`:
 * the grant then starts that many days back, so the run reads the account's whole history, as it
 * would for an account that short. Without it a connector that walks all history from the
 * start of the service (Polar Flow from 2011) spends its per-run budget on years the fake
 * account has no data for and reports a partial run, as it should for a real long history.
 */
function gateScopes(c, now = Date.now()) {
	if (c.recentWindowDays === undefined) return c.scopes;
	// A full date: date-valued streams refuse a since with a time of day. Streams with no
	// consent time field (named in untimedScopes) take no time range at all.
	const since = new Date(now - c.recentWindowDays * 86_400_000).toISOString().slice(0, 10);
	return c.scopes.map((name) =>
		c.untimedScopes?.includes(name) ? name : { name, time_range: { since } },
	);
}

function scopeEntries(scopes, timeRanges) {
	return scopes.map((name) => ({
		name,
		...(timeRanges[name] ? { time_range: timeRanges[name] } : {}),
	}));
}

function bundleSha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function stampChatGptDetail(response, timestamp) {
	const body = JSON.parse(response.body);
	body.create_time = timestamp;
	body.update_time = timestamp;
	for (const node of Object.values(body.mapping ?? {})) {
		if (!node.message) continue;
		node.message.create_time = timestamp;
		node.message.update_time = timestamp;
	}
	response.body = JSON.stringify(body);
	return response;
}

function assertFatal(run, c, name, { errorClass, phase, requestedScopes }) {
	assert.deepEqual(run.ret, { ok: true }, run.log.slice(-20).join("\n"));
	assertCleanRun(run);
	// Legacy shape: an empty result whose only error is the fatal one.
	assert.deepEqual(run.result.requestedScopes, requestedScopes);
	assert.equal(run.result.version, manifestVersion(name));
	assert.deepEqual(run.result.exportSummary, c.emptyExportSummary);
	assert.equal(run.result.errors.length, 1, JSON.stringify(run.result.errors));
	const [error] = run.result.errors;
	assert.deepEqual(Object.keys(error), [
		"errorClass",
		"reason",
		"disposition",
		"phase",
	]);
	assert.equal(error.errorClass, errorClass);
	assert.equal(error.disposition, "fatal");
	assert.equal(error.phase, phase);
	assert.equal(run.data.error, error.reason);
	for (const scope of c.scopes) assert.equal(run.result[scope], undefined);
}

for (const name of pageShimConnectors(
	fileURLToPath(new URL("../..", import.meta.url)),
)) {
	test(`${name}: pageshim gate`, { timeout: 600_000 }, async (t) => {
		let c;
		try {
			({ pageshimCase: c } = await import(`./fixtures/${name}.mjs`));
		} catch (error) {
			assert.fail(`${name} has no fixtures/${name}.mjs: ${error.message}`);
		}
		assert.ok(c, `fixtures/${name}.mjs must export pageshimCase`);
		await t.test("fixture covers every manifest stream", () => {
			const expected = manifestScopes(name);
			const allowed = new Set(PARTIAL_FIXTURE_SCOPES[name] ?? []);
			const missing = expected.filter(
				(scope) => !c.scopes.includes(scope) && !allowed.has(scope),
			);
			assert.deepEqual(
				missing,
				[],
				`fixtures/${name}.mjs pageshimCase.scopes omits manifest scopes: ${missing.join(", ")}`,
			);
			const stale = [...allowed].filter(
				(scope) => c.scopes.includes(scope) || !expected.includes(scope),
			);
			assert.deepEqual(
				stale,
				[],
				`PARTIAL_FIXTURE_SCOPES.${name} has covered or removed scopes; delete them: ${stale.join(", ")}`,
			);
		});
		const suppliedBundle =
			process.env.PAGESHIM_CONNECTOR === name
				? process.env.PAGESHIM_BUNDLE
				: undefined;
		const built = suppliedBundle
			? { outfile: suppliedBundle, stubbed: [] }
			: await buildPageshim({
					connector: name,
					outfile: join(out, `${name}.js`),
				});
		await t.test("shared hash parity, page-only admission and bundle impact", async () => {
			assertHashParity();
			assertPageOnlyAdmission();
			const before = await buildPageshim({
				connector: name,
				outfile: join(out, name + "-before-crypto.js"),
				cryptoHashShim: false,
			});
			const beforeHash = bundleSha256(before.outfile), afterHash = bundleSha256(built.outfile);
			console.log("PAGESHIM_CRYPTO_IMPACT " + JSON.stringify({connector:name,before:beforeHash,after:afterHash,changed:beforeHash!==afterHash}));
			if (name === "chatgpt") await assertFingerprintBundle(buildPageshim, join(out, "fingerprint-crypto.js"));
		});
		// A case may grant its scopes a time range, so that a run is not cut short by a history budget.
		const run = (o) =>
			runHarness({
				bundle: built.outfile,
				fixtures: c.fixtures,
				...o,
				...(o.scopes === c.scopes && c.grants ? { scopes: c.grants } : {}),
			});

		await t.test("stubs only Node-only modules", () => {
			for (const spec of built.stubbed)
				assert.ok(NODE_ONLY.has(spec), `unexpected stub: ${spec}`);
		});

		const assertComplete = (r) => {
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assert.equal(r.data.error, undefined);
			assertCleanRun(r);
			assert.deepEqual(r.result.errors, c.partialErrors ?? []);
			if (c.partialErrors) assert.match(r.data.status, /^Partial:/);
			else assert.match(r.data.status, /^Complete!/);
			for (const scope of c.scopes)
				assert.ok(r.result[scope], `missing ${scope}`);
			assert.deepEqual(r.result.exportSummary, c.exportSummary);
			// The export version is the connector manifest's semver.
			assert.equal(r.result.version, manifestVersion(name));
		};

		await t.test("signed in: every scope", async () => {
			const r = await run({ scopes: gateScopes(c) });
			assertComplete(r);
			assert.equal(r.calls.showBrowser, undefined, "must not ask for login");
			// The phone's stream sync stores only a scope's `records` array: a
			// scope in any other shape syncs nothing.
			for (const scope of c.scopes)
				assert.ok(
					Array.isArray(r.result[scope]?.records),
					`${scope} has no records array`,
				);
			// Keyed connectors: stream sync keys each record by its id.
			if (c.keyedRecords)
				for (const scope of c.scopes)
					for (const record of r.result[scope].records)
						assert.ok(
							typeof record.id === "string" && record.id.length > 0,
							`${scope} record without an id: ${JSON.stringify(record).slice(0, 120)}`,
						);
		});

		await t.test("thin host: every scope streams and matches the one-message result", async () => {
			const legacy = await run({ scopes: gateScopes(c) });
			assertComplete(legacy);
			const r = await run({
				scopes: gateScopes(c),
				resultStreaming: true,
				resultSpoolDirectory: join(out, `${name}-thin-host`),
			});
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assert.equal(r.data.error, undefined);
			assertCleanRun(r);
			assert.equal(r.result, null, "a thin host never gets a one-message result");
			assert.equal(r.streamResult.completed, true);
			assert.equal(r.streamResult.scopeCount, c.scopes.length);
			// fetchedAt is wall-clock time, so it differs between the two runs,
			// as does any record field the case names as a per-run clock.
			const volatile = c.volatileRecordFields ?? [];
			const withoutFetchedAt = ({ fetchedAt, ...value }) =>
				volatile.length === 0 || !Array.isArray(value.records)
					? value
					: {
							...value,
							records: value.records.map((record) =>
								Object.fromEntries(
									Object.entries(record).filter(([key]) => !volatile.includes(key)),
								),
							),
						};
			for (const scope of c.scopes)
				assert.deepEqual(
					withoutFetchedAt(
						JSON.parse(await readFile(r.streamScopeFiles[scope], "utf8")),
					),
					withoutFetchedAt(legacy.result[scope]),
					scope,
				);
			assert.deepEqual(r.streamDone.exportSummary, legacy.result.exportSummary);
			assert.deepEqual(r.streamDone.errors, legacy.result.errors);
			assert.equal(r.data.status, legacy.data.status);
		});

		await t.test("thin host: a fatal run reports its error without a result", async () => {
			const r = await run({
				scopes: c.scopes,
				loginAfterMs: Number.POSITIVE_INFINITY,
				loginWaitMs: 3000,
				resultStreaming: true,
				resultSpoolDirectory: join(out, `${name}-thin-host-fatal`),
			});
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assertCleanRun(r);
			assert.equal(r.result, null);
			assert.equal(r.streamResult, null);
			assert.match(r.data.error, /login/i);
		});

		await t.test("signed out, then sign-in: every scope", async () => {
			const r = await run({ scopes: gateScopes(c), loginAfterMs: 5000 });
			assertComplete(r);
			assert.equal(r.calls.showBrowser, 1);
			assert.equal(r.calls.promptUser, 1);
			assert.equal(r.calls.goHeadless, 1);
		});

		await t.test("accepts and runs every manifest stream", async () => {
			const r = await run({ scopes: manifestScopes(name) });
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assertCleanRun(r);
			assert.deepEqual(
				r.result?.errors.filter((error) => error.phase === "init") ?? [],
				[],
				"the bundle refused a manifest stream",
			);
		});

		await t.test("empty requestedScopes: protocol_violation", async () => {
			const r = await run({ scopes: [] });
			assertFatal(r, c, name, {
				errorClass: "protocol_violation",
				phase: "init",
				requestedScopes: manifestScopes(name),
			});
		});

		await t.test("foreign requestedScopes: protocol_violation", async () => {
			const r = await run({ scopes: [c.scopes[0], "other.thing"] });
			assertFatal(r, c, name, {
				errorClass: "protocol_violation",
				phase: "init",
				requestedScopes: manifestScopes(name),
			});
		});

		await t.test("login wait runs out: auth_failed", async () => {
			const r = await run({
				scopes: c.scopes,
				loginAfterMs: Number.POSITIVE_INFINITY,
				loginWaitMs: 3000,
			});
			assertFatal(r, c, name, {
				errorClass: "auth_failed",
				phase: "collect",
				requestedScopes: c.scopes,
			});
		});
	});
}

// Lists that a phone cannot fill are left out of the result, and say why.
for (const [connector, code, title] of [
	["whatsapp_web", "backup_deferred", "a phone says that attachments need a backup"],
	["google_messages", "file_store_unavailable", "a phone says that it cannot store attachments"],
])
	test(`${connector}: ${title}`, { timeout: 60_000 }, async () => {
		const { pageshimCase: c } = await import(`./fixtures/${connector}.mjs`);
		const built = await buildPageshim({
			connector,
			outfile: join(out, `${connector}-attachments.js`),
		});
		const r = await runHarness({
			bundle: built.outfile,
			fixtures: c.fixtures,
			scopes: manifestScopes(connector),
		});
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.equal(r.data.error, undefined);
		assert.deepEqual(
			r.result.errors.map(({ scope, code, disposition }) => ({ scope, code, disposition })),
			[{ scope: `${connector}.attachments`, code, disposition: "omitted" }],
		);
		// The other lists are whole.
		assert.deepEqual(r.result.exportSummary, c.exportSummary);
		for (const scope of c.scopes) assert.ok(r.result[scope], `missing ${scope}`);
	});

test("oura_browser: a sign-in after 45 s outlives the 30 s bridge-call timeout", {
	timeout: 180_000,
}, async () => {
	const { pageshimCase: c } = await import("./fixtures/oura_browser.mjs");
	// Built exactly as scripts/pageshim/attach-to-artifact.mjs builds it, so
	// the published 30 s bridge-call timeout applies.
	const built = await buildPageshim({
		connector: "oura_browser",
		outfile: join(out, "oura_browser-slow-sign-in.js"),
	});
	const r = await runHarness({
		bundle: built.outfile,
		fixtures: c.fixtures,
		scopes: c.grants,
		loginAfterMs: 45_000,
		resultStreaming: true,
		resultSpoolDirectory: join(out, "oura_browser-slow-sign-in"),
	});
	assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
	assert.equal(r.data.error, undefined, r.log.slice(-20).join("\n"));
	assertCleanRun(r);
	assert.equal(r.calls.promptUser, 1);
	assert.equal(r.streamResult.completed, true);
	assert.deepEqual(r.streamDone.exportSummary, c.exportSummary);
});

test("muse: a capped library stays incomplete on the phone until a fresh walk fits", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/muse.mjs");
	const { pageshimCase: c } = fx;
	// The first listing exceeds the existing page budget. This streams the
	// partial records, as a phone does, without reporting full coverage.
	fx.useLibrarySize(24_010);
	try {
		const built = await buildPageshim({
			connector: "muse",
			outfile: join(out, "muse-library-resume.js"),
		});
		const run = (name, initialState) =>
			runHarness({
				bundle: built.outfile,
				fixtures: c.fixtures,
				scopes: ["muse.files"],
				initialState,
				resultStreaming: true,
				resultSpoolDirectory: join(out, `muse-library-resume-${name}`),
			});
		const files = (r) =>
			JSON.parse(readFileSync(r.streamScopeFiles["muse.files"], "utf8")).records;
		const first = await run("first", {});
		assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
		assertCleanRun(first);
		assert.equal(files(first).length, 24_000);
		const saved = first.states["muse.files"];
		assert.ok(saved, "the deferral keeps a checkpoint on the phone host");
		assert.equal(saved.resume.cursor, 24_000);
		assert.ok(
			first.streamDone.errors.some((error) => error.errorClass === "partial"),
			"the stream reports incomplete until the list is done",
		);

		// Only a complete current view can finish, even with an old saved offset.
		fx.useLibrarySize(100);
		const second = await run("second", first.states);
		assert.deepEqual(second.ret, { ok: true }, second.log.slice(-20).join("\n"));
		assertCleanRun(second);
		const current = files(second);
		assert.equal(current.length, 100);
		assert.equal(new Set(current.map((record) => record.path)).size, 100);
		assert.equal(second.states["muse.files"].resume, undefined);
		assert.deepEqual(second.streamDone.errors ?? [], []);
	} finally {
		fx.useLibrarySize(0);
	}
});

test("muse: a clean history budget stop keeps its cursor on the phone", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/muse.mjs");
	const side = "00000000-0000-4000-8000-000000000002";
	fx.useHistorySize(2_001);
	try {
		const built = await buildPageshim({
			connector: "muse",
			outfile: join(out, "muse-history-deferred.js"),
		});
		const run = (name, initialState) => runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes: ["muse.conversations", "muse.messages"],
			initialState,
			resultStreaming: true,
			resultSpoolDirectory: join(out, `muse-history-deferred-${name}`),
		});
		const sideMessages = (r) =>
			JSON.parse(readFileSync(r.streamScopeFiles["muse.messages"], "utf8")).records
				.filter((record) => record.session_id === side).map((record) => record.id);
		const first = await run("first", {});
		assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
		assertCleanRun(first);
		assert.ok(first.streamDone.errors.some((error) => error.errorClass === "partial"));
		const resume = first.states["muse.conversations"]?.history_resume?.[side];
		assert.equal(resume?.cursor, 2, "the phone stores the last read history sequence");
		assert.equal(sideMessages(first).length, 2_000);

		fx.useHistorySize(2_002);
		const second = await run("second", first.states);
		assert.deepEqual(second.ret, { ok: true }, second.log.slice(-20).join("\n"));
		assertCleanRun(second);
		assert.deepEqual(second.streamDone.errors ?? [], []);
		assert.equal(second.states["muse.conversations"].history_resume, undefined);
		const tail = sideMessages(second);
		assert.ok(tail.some((id) => id.endsWith("000000010001")), "reads the oldest source page");
		assert.ok(tail.some((id) => id.endsWith("000000012002")), "also reads the newly arrived head");
		assert.equal(new Set([...sideMessages(first), ...tail]).size, 2_002);
	} finally {
		fx.useHistorySize(0);
	}
});

test("chatgpt: complete bounded walk is not marked partial just because STATE was emitted", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	fx.useConversationCount(1);
	try {
		const built = await buildPageshim({
			connector: "chatgpt",
			outfile: join(out, "chatgpt-complete.js"),
		});
		const r = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes: fx.pageshimCase.scopes,
		});
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.deepEqual(r.result.errors, []);
		assert.match(r.data.status, /^Complete!/);
		assert.deepEqual(r.result.exportSummary, {
			count: 1,
			label: "conversation",
			details: fx.chatgptDetails({ conversations: 1, messages: 1 }),
		});
	} finally {
		fx.useConversationCount(2);
	}
});

test("chatgpt: a list of shared links over the limit does not hold back the usage summary on the phone", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	// The first list exceeds the existing per-run shared-link budget.
	fx.useSharedCount(5_100);
	try {
		const built = await buildPageshim({
			connector: "chatgpt",
			outfile: join(out, "chatgpt-usage-resume.js"),
		});
		const run = (initialState) =>
			runHarness({
				bundle: built.outfile,
				fixtures: fx.pageshimCase.fixtures,
				scopes: ["chatgpt.usage_summary"],
				initialState,
			});
		const first = await run({});
		assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
		assertCleanRun(first);
		const [partial] = first.result["chatgpt.usage_summary"].records;
		assert.equal(partial.coverage.listing_complete, false, "the summary says that a list is missing");
		const saved = first.states["chatgpt.usage_summary"];
		assert.ok(saved, "the phone host keeps a checkpoint");
		assert.equal(saved.usage_resume, undefined);
		assert.deepEqual(first.result.errors, []);

		// A smaller current list is read in full on the next run.
		fx.useSharedCount(4_901);
		fx.requestedPaths.length = 0;
		const second = await run(first.states);
		assert.deepEqual(second.ret, { ok: true }, second.log.slice(-20).join("\n"));
		assertCleanRun(second);
		// All current pages are checked, not just a head and a saved tail.
		const sharedReads = fx.requestedPaths.filter(
			(path) => path === "/backend-api/shared_conversations",
		).length;
		assert.equal(sharedReads, 50, "the fresh list is read from its first page");
		const [summary] = second.result["chatgpt.usage_summary"].records;
		assert.equal(summary.coverage.listing_complete, true);
		assert.equal(second.states["chatgpt.usage_summary"].usage_resume, undefined);
		assert.deepEqual(second.result.errors, []);
	} finally {
		fx.useSharedCount(0);
	}
});

test("chatgpt: memories are accepted and emitted with conversation scopes", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	const scopes = [...fx.pageshimCase.scopes, "chatgpt.memories"];
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-memories.js"),
	});
	const spool = mkdtempSync(join(out, "chatgpt-memories-result-"));
	try {
		const legacy = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes: scopeEntries(scopes, {
				"chatgpt.memories": {
					since: "2026-09-01T00:00:00.000Z",
					until: "2026-10-01T00:00:00.000Z",
				},
			}),
		});
		assert.deepEqual(
			legacy.ret,
			{ ok: true },
			legacy.log.slice(-20).join("\n"),
		);
		assert.deepEqual(legacy.result.errors, []);
		assert.deepEqual(
			legacy.result["chatgpt.memories"].records.map(({ id, content }) => ({
				id,
				content,
			})),
			[{ id: "memory-fixture-1", content: "Synthetic fixture memory" }],
		);
		assert.equal(legacy.result["chatgpt.conversations"].records.length, 2);
		assert.equal(legacy.result["chatgpt.messages"].records.length, 2);
		assert.deepEqual(legacy.result.exportSummary.details, fx.chatgptDetails({ conversations: 2, messages: 2, memories: 1 }));

		const streamed = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes: scopeEntries(scopes, {
				"chatgpt.memories": {
					since: "2026-09-01T00:00:00.000Z",
					until: "2026-10-01T00:00:00.000Z",
				},
			}),
			resultStreaming: true,
			resultSpoolDirectory: spool,
		});
		assert.deepEqual(
			streamed.ret,
			{ ok: true },
			streamed.log.slice(-20).join("\n"),
		);
		assert.equal(streamed.streamResult?.completed, true);
		const memoryRecords = JSON.parse(
			readFileSync(streamed.streamScopeFiles["chatgpt.memories"], "utf8"),
		).records;
		assert.deepEqual(memoryRecords, legacy.result["chatgpt.memories"].records);
		assert.deepEqual(streamed.streamDone.exportSummary.details, fx.chatgptDetails({ conversations: 2, messages: 2, memories: 1 }));

		const unsupported = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes: [...scopes, "chatgpt.unsupported"],
		});
		assert.deepEqual(
			unsupported.ret,
			{ ok: true },
			unsupported.log.slice(-20).join("\n"),
		);
		assert.match(
			unsupported.result.errors[0]?.reason ?? "",
			/unsupported requestedScopes: chatgpt\.unsupported/,
		);
		assert.equal(unsupported.result["chatgpt.memories"], undefined);

		const memoriesOnly = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes: ["chatgpt.memories"],
		});
		assert.deepEqual(
			memoriesOnly.ret,
			{ ok: true },
			memoriesOnly.log.slice(-20).join("\n"),
		);
		assert.deepEqual(memoriesOnly.result.errors, []);
		assert.equal(memoriesOnly.result["chatgpt.conversations"], undefined);
		assert.equal(memoriesOnly.result["chatgpt.messages"], undefined);
		assert.equal(memoriesOnly.result["chatgpt.memories"].records.length, 1);
		assert.deepEqual(memoriesOnly.result.exportSummary.details, fx.chatgptDetails({ memories: 1 }));
	} finally {
		rmSync(spool, { recursive: true, force: true });
	}
});

test("chatgpt: account_plan is served as its own timeless scope", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	const scopes = [...fx.pageshimCase.scopes, "chatgpt.account_plan"];
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-account-plan.js"),
	});
	const spool = mkdtempSync(join(out, "chatgpt-account-plan-result-"));
	const expectedPlan = {
		id: "account_plan",
		account_id: "00000000-0000-4000-8000-000000000001",
		account_structure: "personal",
		plan_type: "free",
		plan_display_name: "Free",
	};
	const planFields = (record) =>
		Object.fromEntries(
			Object.keys(expectedPlan).map((key) => [key, record[key]]),
		);
	try {
		const legacy = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes,
		});
		assert.deepEqual(
			legacy.ret,
			{ ok: true },
			legacy.log.slice(-20).join("\n"),
		);
		assert.deepEqual(legacy.result.errors, []);
		assert.deepEqual(legacy.result.requestedScopes, scopes);
		const plans = legacy.result["chatgpt.account_plan"].records;
		assert.equal(plans.length, 1);
		assert.deepEqual(planFields(plans[0]), expectedPlan);
		assert.equal(legacy.result["chatgpt.conversations"].records.length, 2);
		assert.equal(legacy.result["chatgpt.memories"], undefined);
		assert.deepEqual(legacy.result.exportSummary.details, fx.chatgptDetails({ conversations: 2, messages: 2, account_plan: 1 }));

		const streamed = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes,
			resultStreaming: true,
			resultSpoolDirectory: spool,
		});
		assert.deepEqual(
			streamed.ret,
			{ ok: true },
			streamed.log.slice(-20).join("\n"),
		);
		assert.equal(streamed.streamResult?.completed, true);
		assert.equal(streamed.streamResult.scopeCount, scopes.length);
		assert.deepEqual(
			JSON.parse(
				readFileSync(streamed.streamScopeFiles["chatgpt.account_plan"], "utf8"),
			).records,
			plans,
		);
		assert.deepEqual(
			streamed.streamDone.exportSummary.details,
			legacy.result.exportSummary.details,
		);

		fx.requestedPaths.length = 0;
		const planOnly = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes: ["chatgpt.account_plan"],
		});
		assert.deepEqual(
			planOnly.ret,
			{ ok: true },
			planOnly.log.slice(-20).join("\n"),
		);
		assert.deepEqual(planOnly.result.errors, []);
		assert.equal(planOnly.result["chatgpt.conversations"], undefined);
		assert.equal(planOnly.result["chatgpt.messages"], undefined);
		assert.deepEqual(
			planFields(planOnly.result["chatgpt.account_plan"].records[0]),
			expectedPlan,
		);
		assert.ok(
			fx.requestedPaths.includes("/backend-api/accounts/check/v4-2023-04-27"),
		);
		assert.ok(
			!fx.requestedPaths.some((path) => path.startsWith("/backend-api/conversation")),
			"a plan-only run must not walk conversations",
		);

		// The plan has no consent time field, so a host window is refused
		// instead of completing empty.
		const windowed = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes: scopeEntries(["chatgpt.account_plan"], {
				"chatgpt.account_plan": {
					since: "2026-09-01T00:00:00.000Z",
					until: "2026-10-01T00:00:00.000Z",
				},
			}),
		});
		assert.deepEqual(
			windowed.ret,
			{ ok: true },
			windowed.log.slice(-20).join("\n"),
		);
		assert.equal(windowed.result["chatgpt.account_plan"], undefined);
		assert.ok(
			windowed.result.errors.some(
				(error) =>
					error.scope === "chatgpt.account_plan" &&
					/no supported consent_time_field/.test(error.reason),
			),
			JSON.stringify(windowed.result.errors),
		);

		fx.setAccountsCheckStatus(404);
		const unavailable = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes,
		});
		assert.deepEqual(
			unavailable.ret,
			{ ok: true },
			unavailable.log.slice(-20).join("\n"),
		);
		assert.equal(unavailable.result["chatgpt.account_plan"], undefined);
		assert.equal(unavailable.result["chatgpt.conversations"].records.length, 2);
		assert.deepEqual(
			unavailable.result.errors.map(({ scope, disposition }) => ({
				scope,
				disposition,
			})),
			[{ scope: "chatgpt.account_plan", disposition: "omitted" }],
		);
	} finally {
		fx.setAccountsCheckStatus(200);
		rmSync(spool, { recursive: true, force: true });
	}
});

test("chatgpt: every manifest stream yields schema-valid records on both hosts", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	const { validateRecord } = await import("../../connectors/chatgpt/schemas.ts");
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-every-stream.js"),
	});
	const scopes = manifestScopes("chatgpt");
	const spool = mkdtempSync(join(out, "chatgpt-every-stream-"));
	try {
		const legacy = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes,
		});
		assert.deepEqual(legacy.ret, { ok: true }, legacy.log.slice(-20).join("\n"));
		assertCleanRun(legacy);
		assert.deepEqual(legacy.result.errors, []);
		assert.match(legacy.data.status, /^Complete!/);
		for (const scope of scopes) {
			const records = legacy.result[scope]?.records ?? [];
			assert.ok(records.length > 0, `${scope} has no records`);
			const stream = scope.slice("chatgpt.".length);
			for (const record of records) {
				const checked = validateRecord(stream, record);
				assert.equal(checked.ok, true, `${scope} record fails its schema`);
				assert.equal(checked.anomalies, undefined, `${scope} record has shape anomalies`);
			}
		}
		const streamed = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes,
			resultStreaming: true,
			resultSpoolDirectory: spool,
		});
		assert.deepEqual(streamed.ret, { ok: true }, streamed.log.slice(-20).join("\n"));
		assert.equal(streamed.streamResult?.completed, true);
		assert.equal(streamed.streamResult.scopeCount, scopes.length);
		assert.deepEqual(streamed.streamDone.errors, []);
	} finally {
		rmSync(spool, { recursive: true, force: true });
	}
});

test("chatgpt: a calendar-date bound on an instant field never completes empty", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-date-bound.js"),
	});
	const r = await runHarness({
		bundle: built.outfile,
		fixtures: fx.pageshimCase.fixtures,
		scopes: scopeEntries(["chatgpt.memories"], {
			"chatgpt.memories": { since: "2026-01-01" },
		}),
	});
	assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
	assert.equal(r.result["chatgpt.memories"], undefined);
	assert.equal(r.result.errors.length, 1, JSON.stringify(r.result.errors));
	assert.doesNotMatch(r.data.status ?? "", /^Complete!/);
});

test("chatgpt: legacy string-only scope bridge runs full history", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	fx.useConversationCount(51);
	try {
		const built = await buildPageshim({
			connector: "chatgpt",
			outfile: join(out, "chatgpt-full-walk.js"),
		});
		const r = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes: fx.pageshimCase.scopes,
			env: {
				PDPP_CHATGPT_PACING_INITIAL_INTERVAL_MS: "1",
				PDPP_CHATGPT_PACING_MIN_INTERVAL_MS: "1",
			},
			legacyScopeBridge: true,
		});
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.deepEqual(r.result.errors, []);
		assert.equal(r.result["chatgpt.conversations"].records.length, 51);
		assert.equal(r.result["chatgpt.messages"].records.length, 51);
		assert.match(r.data.status, /^Complete!/);
	} finally {
		fx.useConversationCount(2);
	}
});

test("chatgpt: one publishing bundle handles full, ranged, legacy, and invalid requests", {
	timeout: 300_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	const dates = [
		"2026-01-10T00:00:00.000Z",
		"2026-01-20T00:00:00.000Z",
		"2026-01-30T00:00:00.000Z",
		"2026-02-02T00:00:00.000Z",
	];
	const resolve = (raw) => {
		const response = fx.resolveFixture(raw);
		const url = new URL(raw);
		if (url.pathname === "/backend-api/conversations/search") {
			const body = JSON.parse(response.body);
			body.items = body.items.map((item) => {
				const timestamp =
					Date.parse(dates[Number(item.id.slice(5)) - 1]) / 1000;
				return { ...item, create_time: timestamp, update_time: timestamp };
			});
			response.body = JSON.stringify(body);
		} else {
			const match = url.pathname.match(
				/^\/backend-api\/conversation\/(conv-\d+)$/,
			);
			if (match) {
				const body = JSON.parse(response.body);
				const timestamp =
					Date.parse(dates[Number(match[1].slice(5)) - 1]) / 1000;
				body.create_time = timestamp;
				body.update_time = timestamp;
				for (const node of Object.values(body.mapping ?? {}))
					if (node.message) node.message.create_time = timestamp;
				response.body = JSON.stringify(body);
			}
		}
		return response;
	};
	const fixtures = { ...fx.pageshimCase.fixtures, resolve: fx.withConversationBatch(resolve) };
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-publishing-range.js"),
	});
	const digest = bundleSha256(built.outfile);
	fx.useConversationCount(4);
	const run = (scopes, legacyScopeBridge = false) =>
		runHarness({
			bundle: built.outfile,
			fixtures,
			scopes,
			env: {
				PDPP_CHATGPT_PACING_INITIAL_INTERVAL_MS: "1",
				PDPP_CHATGPT_PACING_MIN_INTERVAL_MS: "1",
			},
			legacyScopeBridge,
		});
	try {
		const full = await run(fx.pageshimCase.scopes);
		assert.deepEqual(full.ret, { ok: true }, full.log.slice(-20).join("\n"));
		assert.deepEqual(full.result.errors, []);
		assert.equal(full.streamResult, null);
		assert.equal(full.result["chatgpt.conversations"].records.length, 4);
		assert.equal(full.result["chatgpt.messages"].records.length, 4);
		assert.equal(bundleSha256(built.outfile), digest);

		const legacy = await run(fx.pageshimCase.scopes, true);
		assert.deepEqual(
			legacy.ret,
			{ ok: true },
			legacy.log.slice(-20).join("\n"),
		);
		assert.deepEqual(legacy.result.errors, []);
		assert.equal(legacy.result["chatgpt.conversations"].records.length, 4);
		assert.equal(legacy.result["chatgpt.messages"].records.length, 4);
		assert.equal(bundleSha256(built.outfile), digest);

		// Mobile sends the same range on both streams; the base list walk shares one cutoff.
		const ranged = await run(
			scopeEntries(fx.pageshimCase.scopes, {
				"chatgpt.conversations": {
					since: "2026-01-25T00:00:00.000Z",
					until: "2026-02-01T00:00:00.000Z",
				},
				"chatgpt.messages": {
					since: "2026-01-25T00:00:00.000Z",
					until: "2026-02-01T00:00:00.000Z",
				},
			}),
		);
		assert.deepEqual(
			ranged.ret,
			{ ok: true },
			ranged.log.slice(-20).join("\n"),
		);
		assert.deepEqual(ranged.result.errors, []);
		assert.deepEqual(
			ranged.result["chatgpt.conversations"].records.map((record) => record.id),
			// conv-4 was created on 2026-02-02, after the exclusive until bound.
			["conv-3"],
		);
		assert.deepEqual(
			ranged.result["chatgpt.messages"].records.map((record) => record.id),
			["conv-3:msg-3-a"],
		);
		assert.equal(bundleSha256(built.outfile), digest);

		const messagesOnly = await run([
			{
				name: "chatgpt.messages",
				time_range: {
					since: "2026-01-25T00:00:00.000Z",
					until: "2026-02-01T00:00:00.000Z",
				},
			},
		]);
		assert.deepEqual(
			messagesOnly.ret,
			{ ok: true },
			messagesOnly.log.slice(-20).join("\n"),
		);
		assert.deepEqual(messagesOnly.result.errors, []);
		assert.deepEqual(
			messagesOnly.result["chatgpt.messages"].records.map(
				(record) => record.id,
			),
			["conv-3:msg-3-a"],
		);
		assert.equal(bundleSha256(built.outfile), digest);

		// The same window written with non-UTC offsets selects the same message.
		const offsetBounds = await run([
			{
				name: "chatgpt.messages",
				time_range: {
					since: "2026-01-25T01:00:00+01:00",
					until: "2026-02-01T05:30:00.000+05:30",
				},
			},
		]);
		assert.deepEqual(
			offsetBounds.ret,
			{ ok: true },
			offsetBounds.log.slice(-20).join("\n"),
		);
		assert.deepEqual(offsetBounds.result.errors, []);
		assert.deepEqual(
			offsetBounds.result["chatgpt.messages"].records.map((record) => record.id),
			["conv-3:msg-3-a"],
		);

		// conv-3 starts at 00:00Z on 30 January, one hour after this since
		// instant. Its UTC text sorts before the bound's, so only an instant
		// comparison keeps it.
		const nearBound = {
			since: "2026-01-30T01:00:00+02:00",
			until: "2026-02-01T00:00:00Z",
		};
		const offsetNearBound = await run(
			scopeEntries(fx.pageshimCase.scopes, {
				"chatgpt.conversations": nearBound,
				"chatgpt.messages": nearBound,
			}),
		);
		assert.deepEqual(offsetNearBound.result.errors, []);
		assert.deepEqual(
			offsetNearBound.result["chatgpt.conversations"].records.map(
				(record) => record.id,
			),
			["conv-3"],
		);

		for (const since of [
			"2026-02-30T00:00:00.000Z",
			"2026-04-31T00:00:00.000Z",
			"2026-13-01T00:00:00.000Z",
			"2025-02-29T00:00:00.000Z",
			"2026-01-01T00:00:00",
			"2026-01-01",
			"bad ISO",
		]) {
			const invalid = await run(
				scopeEntries(fx.pageshimCase.scopes, {
					"chatgpt.conversations": { since },
				}),
			);
			assert.equal(
				invalid.result.errors.length,
				1,
				JSON.stringify(invalid.result.errors),
			);
			assert.match(
				invalid.result.errors[0].reason,
				/valid RFC 3339 date-time bounds with a time-zone offset/,
			);
			assert.equal(invalid.result["chatgpt.conversations"], undefined);
			assert.equal(bundleSha256(built.outfile), digest);
		}

		const leapDay = await run(
			scopeEntries(fx.pageshimCase.scopes, {
				"chatgpt.conversations": {
					since: "2024-02-29T00:00:00.000Z",
					until: "2026-03-01T00:00:00.000Z",
				},
			}),
		);
		assert.deepEqual(leapDay.result.errors, []);
		assert.equal(bundleSha256(built.outfile), digest);
	} finally {
		fx.useConversationCount(2);
	}
});

test("chatgpt: a windowed conversations-only run keeps list items that carry only update_time", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-update-time-only.js"),
	});
	const now = Date.now() / 1000;
	fx.useConversationCount(4);
	// The live list endpoints return update_time and no create_time.
	const resolve = (raw) => {
		const response = fx.resolveFixture(raw);
		const path = new URL(raw).pathname;
		if (
			path === "/backend-api/conversations" ||
			path === "/backend-api/conversations/search"
		) {
			const body = JSON.parse(response.body);
			body.items = body.items.map(({ create_time: _create, ...item }, index) => ({
				...item,
				update_time: now - (index < 2 ? index + 1 : 40 + index) * 86400,
			}));
			response.body = JSON.stringify(body);
		} else if (/^\/backend-api\/conversation\//.test(path)) {
			// A conversations-only run reads each detail for its model counts, and
			// the record takes its times from that detail. Keep it inside the window.
			stampChatGptDetail(response, now - 86400);
		}
		return response;
	};
	let r;
	try {
		r = await runHarness({
			bundle: built.outfile,
			fixtures: { ...fx.pageshimCase.fixtures, resolve: fx.withConversationBatch(resolve) },
			scopes: thirtyDayScopes(["chatgpt.conversations"]),
			resultStreaming: true,
			resultSpoolDirectory: join(out, "chatgpt-update-time-only-stream"),
		});
	} finally {
		fx.useConversationCount(2);
	}
	assertCleanRun(r);
	assert.deepEqual(r.streamDone.errors, []);
	const conversations = JSON.parse(
		await readFile(r.streamScopeFiles["chatgpt.conversations"], "utf8"),
	);
	// Record order is not part of the contract: the detail pass reads oldest first.
	assert.deepEqual(conversations.records.map((record) => record.id).sort(), [
		"conv-1",
		"conv-2",
	]);
});

test("chatgpt: 30-day PageShim filters old details and keeps scanning mixed pages", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-30d.js"),
	});
	const now = Date.now() / 1000;
	const detailCalls = [];
	fx.useConversationCount(4);
	const resolve = (raw) => {
		const response = fx.resolveFixture(raw);
		const url = new URL(raw);
		if (url.pathname === "/backend-api/conversations/search") {
			const body = JSON.parse(response.body);
			body.items = body.items.slice(0, 4).map((item, index) => ({
				...item,
				create_time: now - (index < 2 ? index + 1 : 30 + index) * 86400,
				update_time: now - (index < 2 ? index + 1 : 30 + index) * 86400,
			}));
			body.total = 4;
			body.has_more = false;
			body.next_cursor = null;
			response.body = JSON.stringify(body);
		} else if (/^\/backend-api\/conversation\//.test(url.pathname)) {
			detailCalls.push(url.pathname.split("/").pop());
			stampChatGptDetail(response, now - 86400);
		}
		return response;
	};
	let r;
	try {
		r = await runHarness({
			bundle: built.outfile,
			fixtures: { ...fx.pageshimCase.fixtures, resolve: fx.withConversationBatch(resolve) },
			scopes: thirtyDayScopes(fx.pageshimCase.scopes),
			resultStreaming: true,
			resultSpoolDirectory: join(out, "chatgpt-30d-stream"),
		});
	} finally {
		fx.useConversationCount(2);
	}
	assertCleanRun(r);
	const timingLogs = r.log.filter((line) => line.includes("[chatgpt-timing]"));
	assert.equal(
		timingLogs.length,
		2,
		`${timingLogs.join("\n")}\n${r.log.slice(-30).join("\n")}`,
	);
	assert.ok(
		timingLogs.every(
			(line) =>
				/providerFetchMs=\d+/.test(line) &&
				/jsProcessMs=\d+/.test(line) &&
				/bridgeCalls=.*ms\/\d+\+\d+B/.test(line) &&
				/bridgeRoundTrips=\d+/.test(line) &&
				/shellAckMs=\d+/.test(line) &&
				/bridgeBytes=\d+/.test(line) &&
				/bytes=\d+/.test(line),
		),
		timingLogs.join("\n"),
	);
	assert.ok(
		timingLogs.every(
			(line) =>
				!line.includes("conv-") &&
				!line.includes("Mobile fixture") &&
				!line.includes("title"),
		),
		timingLogs.join("\n"),
	);
	assert.deepEqual(detailCalls, ["conv-1", "conv-2"]);
	assert.equal(r.streamResult.mode, "stream");
	assert.equal(r.streamResult.completed, true);
	assert.equal(r.streamDone.exportSummary.window, undefined);
	assert.deepEqual(r.streamDone.errors, []);
	const conversations = JSON.parse(
		await readFile(r.streamScopeFiles["chatgpt.conversations"], "utf8"),
	);
	assert.deepEqual(
		conversations.records.map((x) => x.id),
		["conv-1", "conv-2"],
	);
	assert.match(r.data.status, /^Complete!/);
});

test("chatgpt: the published bundle streams a large 30-day result only when the host offers page.input", {
	timeout: 300_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	// Built exactly as scripts/pageshim/attach-to-artifact.mjs builds it.
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-published.js"),
	});
	const now = Date.now();
	const resolve = (raw) => {
		const response = fx.resolveFixture(raw);
		const url = new URL(raw);
		if (url.pathname === "/backend-api/conversations/search") {
			const body = JSON.parse(response.body);
			body.items = body.items.map((item) => ({
				...item,
				create_time: now / 1000 - 86400,
				update_time: now / 1000 - 86400,
			}));
			response.body = JSON.stringify(body);
		} else if (/^\/backend-api\/conversation\//.test(url.pathname)) {
			stampChatGptDetail(response, now / 1000 - 86400);
			const body = JSON.parse(response.body);
			for (const node of Object.values(body.mapping))
				if (node.message) node.message.content.parts = ["x".repeat(50_000)];
			response.body = JSON.stringify(body);
		}
		return response;
	};
	const run = (name, resultStreaming) =>
		runHarness({
			bundle: built.outfile,
			fixtures: { ...fx.pageshimCase.fixtures, resolve: fx.withConversationBatch(resolve) },
			scopes: thirtyDayScopes(fx.pageshimCase.scopes, now),
			env: {
				PDPP_CHATGPT_PACING_INITIAL_INTERVAL_MS: "1",
				PDPP_CHATGPT_PACING_MIN_INTERVAL_MS: "1",
			},
			resultStreaming,
			resultSpoolDirectory: join(out, name),
		});
	fx.useConversationCount(4);
	let thinHost;
	let olderShell;
	try {
		thinHost = await run("chatgpt-published-thin-host", true);
		olderShell = await run("chatgpt-published-older-shell", false);
	} finally {
		fx.useConversationCount(2);
	}

	assertCleanRun(thinHost);
	assert.deepEqual(thinHost.ret, { ok: true }, thinHost.log.slice(-20).join("\n"));
	assert.equal(thinHost.result, null);
	assert.equal(thinHost.streamResult.mode, "stream");
	assert.equal(thinHost.streamResult.completed, true);
	assert.deepEqual(thinHost.streamDone.errors, []);
	assert.ok(thinHost.maxBridgePayloadUnits <= 256 * 1024);
	const messages = await readFile(
		thinHost.streamScopeFiles["chatgpt.messages"],
		"utf8",
	);
	assert.ok(messages.length > 125 * 1024, `${messages.length}`);
	assert.equal(JSON.parse(messages).records.length, 4);
	assert.match(thinHost.data.status, /^Complete!/);

	// Without page.input the same bundle sends one result message, which an
	// older shell cannot carry at this size.
	assertCleanRun(olderShell);
	assert.equal(olderShell.streamResult, null);
	assert.match(
		olderShell.data.error,
		/exceeds the 128000-unit legacy bridge limit/,
	);
});

test("chatgpt: 30-day bundle stops after three old pages without fetching old details", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-30d-full-history.js"),
	});
	const cursors = [];
	const detailCalls = [];
	const oldTime = Date.now() / 1000 - 31 * 86400;
	const resolve = (raw) => {
		const url = new URL(raw);
		if (url.pathname === "/backend-api/conversations/search") {
			const cursor = Number(url.searchParams.get("cursor") ?? 0);
			cursors.push(cursor);
			const count = Math.max(0, Math.min(30, 2984 - cursor));
			const items = Array.from({ length: count }, (_, index) => ({
				id: `old-conv-${cursor + index}`,
				title: "Old history fixture",
				create_time: oldTime,
				update_time: oldTime,
				current_node: null,
			}));
			return {
				status: 200,
				contentType: "application/json; charset=utf-8",
				body: JSON.stringify({
					items,
					total: 2984,
					has_more: cursor + count < 2984,
					next_cursor: cursor + count < 2984 ? cursor + count : null,
				}),
			};
		}
		if (/^\/backend-api\/conversation\//.test(url.pathname))
			detailCalls.push(url.pathname);
		return fx.resolveFixture(raw);
	};
	const run = await runHarness({
		bundle: built.outfile,
		fixtures: { ...fx.pageshimCase.fixtures, resolve: fx.withConversationBatch(resolve) },
		scopes: thirtyDayScopes(fx.pageshimCase.scopes),
		resultStreaming: true,
		gotoDelayMs: 0,
		resultSpoolDirectory: join(out, "chatgpt-30d-full-history-stream"),
	});
	assertCleanRun(run);
	assert.deepEqual(cursors, [0, 30, 60]);
	assert.deepEqual(detailCalls, []);
	// Nothing in the window means no scope to stream; a thin host fails a
	// zero-scope run (A7), so the runtime reports why instead of a result.
	assert.equal(run.result, null);
	assert.equal(run.streamResult, null);
	assert.equal(run.data.error, "no records collected");
});

test("chatgpt: 30-day walk keeps later in-window rows after older rows on unordered pages", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-30d-unordered-pages.js"),
	});
	const now = Date.now() / 1000;
	const cursors = [];
	const detailCalls = [];
	const rowsFor = (cursor) => {
		const daysAgo = (index) => {
			if (cursor === 0) return index === 0 ? 1 : index === 2 ? 2 : 31 + index;
			if (cursor === 30) return index === 1 ? 3 : 31 + index;
			if (cursor === 60) return 40 + index;
			if (cursor === 90) return index === 1 ? 5 : 41 + index;
			return 41 + index;
		};
		const count = cursor <= 180 ? 30 : 0;
		return Array.from({ length: count }, (_, index) => {
			const id =
				cursor === 0 && index === 0
					? "conv-1"
					: cursor === 0 && index === 2
						? "conv-2"
						: cursor === 30 && index === 1
							? "conv-3"
							: cursor === 90 && index === 1
								? "conv-4"
								: `old-${cursor + index}`;
			return {
				id,
				update_time: now - daysAgo(index) * 86400,
			};
		});
	};
	const resolve = (raw) => {
		const response = fx.resolveFixture(raw);
		const url = new URL(raw);
		if (url.pathname === "/backend-api/conversations/search") {
			const cursor = Number(url.searchParams.get("cursor") ?? 0);
			cursors.push(cursor);
			response.body = JSON.stringify({
				items: rowsFor(cursor),
				total: 300,
				has_more: cursor <= 180,
				next_cursor: cursor <= 180 ? cursor + 30 : null,
			});
		} else if (/^\/backend-api\/conversation\//.test(url.pathname)) {
			detailCalls.push(url.pathname.split("/").pop());
			stampChatGptDetail(response, now - 86400);
		}
		return response;
	};
	fx.useConversationCount(4);
	let run;
	try {
		run = await runHarness({
			bundle: built.outfile,
			fixtures: { ...fx.pageshimCase.fixtures, resolve: fx.withConversationBatch(resolve) },
			scopes: thirtyDayScopes(fx.pageshimCase.scopes),
			initialState: {
				"chatgpt.conversations": {
					last_update_time: new Date((now - 10 * 86400) * 1000).toISOString(),
				},
				"chatgpt.messages": {
					last_update_time: new Date((now - 10 * 86400) * 1000).toISOString(),
				},
			},
			resultStreaming: true,
			gotoDelayMs: 0,
			resultSpoolDirectory: join(out, "chatgpt-30d-unordered-stream"),
		});
	} finally {
		fx.useConversationCount(2);
	}
	assertCleanRun(run);
	assert.deepEqual(
		cursors,
		[0, 30, 60, 90, 120, 150, 180],
		"the walk must scan every mixed page, then stop after three fully older pages",
	);
	assert.deepEqual(detailCalls, ["conv-1", "conv-2", "conv-3", "conv-4"]);
	const listShapeLogs = run.log.filter((line) =>
		line.includes("[chatgpt-list-shape]"),
	);
	for (const page of [1, 2, 4]) {
		assert.ok(
			listShapeLogs.some(
				(line) =>
					line.includes(`page=${page}`) &&
					line.includes("order=not-newest-first"),
			),
			listShapeLogs.join("\n"),
		);
	}
	const conversations = JSON.parse(
		await readFile(run.streamScopeFiles["chatgpt.conversations"], "utf8"),
	);
	assert.deepEqual(
		conversations.records.map((record) => record.id),
		["conv-1", "conv-2", "conv-3", "conv-4"],
	);
});

test("chatgpt: 30-day PageShim skips missing times and includes later window pages", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-30d-multipage.js"),
	});
	const now = Date.now() / 1000;
	const detailCalls = [];
	fx.useConversationCount(60);
	const listCursors = [];
	const resolve = (raw) => {
		const response = fx.resolveFixture(raw);
		const url = new URL(raw);
		if (url.pathname === "/backend-api/conversations/search") {
			const start = Number(url.searchParams.get("cursor") ?? "0");
			listCursors.push(start);
			const pageCount =
				start === 0 ? 30 : start === 30 ? 21 : start === 51 ? 9 : 0;
			const items = Array.from({ length: pageCount }, (_, offset) => {
				const index = start + offset;
				return {
					id: `conv-${index + 1}`,
					...(index < 30
						? {}
						: {
								update_time:
									now - (index < 51 ? index - 29 : index - 20) * 86400,
							}),
				};
			});
			response.body = JSON.stringify({
				items,
				total: 60,
				has_more: start + items.length < 60,
				next_cursor: start + items.length < 60 ? start + items.length : null,
			});
		} else if (/^\/backend-api\/conversation\//.test(url.pathname)) {
			detailCalls.push(url.pathname.split("/").pop());
			stampChatGptDetail(response, now - 86400);
		}
		return response;
	};
	let r;
	try {
		r = await runHarness({
			bundle: built.outfile,
			fixtures: { ...fx.pageshimCase.fixtures, resolve: fx.withConversationBatch(resolve) },
			scopes: thirtyDayScopes(fx.pageshimCase.scopes),
			resultStreaming: true,
			resultSpoolDirectory: join(out, "chatgpt-30d-multipage-stream"),
		});
	} finally {
		fx.useConversationCount(2);
	}
	assertCleanRun(r);
	const listShapeLogs = r.log.filter((line) =>
		line.includes("[chatgpt-list-shape]"),
	);
	assert.ok(
		listShapeLogs.some((line) =>
			line.includes("dateFields=none itemShapes=none:30 order=unknown"),
		),
		listShapeLogs.join("\n"),
	);
	assert.ok(
		listShapeLogs.some((line) =>
			line.includes(
				"dateFields=update_time itemShapes=update_time:21 order=newest-first",
			),
		),
		listShapeLogs.join("\n"),
	);
	assert.ok(
		listShapeLogs.every(
			(line) =>
				!line.includes("conv-") &&
				!line.includes("2026-") &&
				!line.includes("title"),
		),
		listShapeLogs.join("\n"),
	);
	assert.deepEqual(listCursors, [0, 30, 30, 30, 51, 51, 51, 81, 81]);
	assert.deepEqual(
		detailCalls,
		Array.from({ length: 21 }, (_, index) => `conv-${index + 31}`),
	);
	assert.equal(r.streamResult?.completed, true);
	assert.equal(r.streamDone.exportSummary.details.conversations, 21);
	assert.equal(r.streamDone.exportSummary.details.messages, 21);
	assert.equal(r.streamDone.exportSummary.window, undefined);
	assert.deepEqual(r.streamDone.errors, []);
});

test("chatgpt: capped PageShim walk reports partial with omitted detail evidence", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	fx.useConversationCount(2);
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-partial.js"),
	});
	const r = await runHarness({
		bundle: built.outfile,
		fixtures: fx.pageshimCase.fixtures,
		scopes: fx.pageshimCase.scopes,
		env: {
			PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN: "1",
			PDPP_CHATGPT_MAX_TAIL_DEFERRAL_GAPS_PER_RUN: "1",
		},
	});
	assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
	assertCleanRun(r);
	assert.deepEqual(r.result.exportSummary, {
		count: 1,
		label: "conversation",
		details: fx.chatgptDetails({ conversations: 1, messages: 1 }),
	});
	assert.deepEqual(r.result.errors, [
		{
			errorClass: "partial",
			reason:
				"PageShim collected a bounded ChatGPT prefix with conversation details pending. PageShim keeps no DETAIL_GAP recovery state and saves no checkpoint for this stream, so another PageShim run walks again from its last saved checkpoint instead of resuming this omitted tail.",
			disposition: "degraded",
			scope: "chatgpt.messages",
			phase: "collect",
		},
	]);
	assert.match(r.data.status, /^Partial:/);
});

test("chatgpt: HTTP 200 without a session token still prompts for login", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	fx.setEmptySession(true);
	try {
		const built = await buildPageshim({
			connector: "chatgpt",
			outfile: join(out, "chatgpt-empty-session.js"),
		});
		const r = await runHarness({
			bundle: built.outfile,
			fixtures: fx.pageshimCase.fixtures,
			scopes: fx.pageshimCase.scopes,
			loginWaitMs: 1000,
		});
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assert.equal(r.calls.showBrowser, 1);
		assert.deepEqual(r.pageNavigations, [
			"https://chatgpt.com/",
			"https://chatgpt.com/auth/login",
		]);
		assert.equal(r.result.errors[0].errorClass, "auth_failed");
	} finally {
		fx.setEmptySession(false);
	}
});

test("github_browser: a full read exports every stream and claims only the whole ones on both streaming hosts", { timeout: 180_000 }, async () => {
	const { pageshimCase: c } = await import("./fixtures/github_browser.mjs");
	const built = await buildPageshim({ connector: "github_browser", outfile: join(out, "github_browser-covered.js") });
	// GitHub drops old events and only four years of contributions are read, so
	// neither may give a host the proof it removes saved records by.
	const whole = c.scopes.filter((scope) => !["github.events", "github.contributions"].includes(scope)).sort();
	for (const keepsUncoveredStreams of [false, true]) {
		const r = await runHarness({
			bundle: built.outfile,
			fixtures: c.fixtures,
			scopes: c.scopes,
			resultStreaming: true,
			keepsUncoveredStreams,
			resultSpoolDirectory: join(out, `github_browser-covered-${keepsUncoveredStreams}`),
		});
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.deepEqual(r.streamDone.errors, []);
		assert.equal(r.streamResult.scopeCount, 6);
		// Every list here has entries, so no host gets a proof to replace with.
		assert.deepEqual(r.streamDone.wholeStreamEvidence, {});
		if (keepsUncoveredStreams) assert.deepEqual([...r.streamDone.covered].sort(), whole.map((scope) => scope.replace("github.", "")));
		else assert.equal(Object.hasOwn(r.streamDone, "covered"), false);
	}
});

test("github_browser: an incomplete stream is an omitted error", {
	timeout: 180_000,
}, async () => {
	const { pageshimCase: c, resolveFixture } = await import(
		"./fixtures/github_browser.mjs"
	);
	const built = await buildPageshim({
		connector: "github_browser",
		outfile: join(out, "github_browser-skip.js"),
	});
	// Starred page that parses to nothing usable.
	const resolve = (raw) => {
		const u = new URL(raw);
		return u.pathname === "/stars/sample-user" ||
			u.searchParams.get("tab") === "stars"
			? { status: 500, contentType: "text/html", body: "<html></html>" }
			: resolveFixture(raw);
	};
	const r = await runHarness({
		bundle: built.outfile,
		fixtures: { ...c.fixtures, resolve },
		// Keep this regression scoped to the intentionally failed aggregate.
		scopes: ["github.starred"],
	});
	assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
	assertCleanRun(r);
	assert.equal(r.result["github.starred"], undefined);
	assert.equal(r.data.error, undefined);
	assert.match(r.data.status, /^Partial:/);
	// The host projects the SKIP_RESULT message, not its reason code. The
	// message names the specific withholding cause after a fixed prefix.
	assert.equal(r.result.errors.length, 1);
	const [error] = r.result.errors;
	assert.match(
		error.reason,
		/^Source enumeration did not prove the inventory complete(: .+)?\.$/,
	);
	assert.deepEqual(
		{ ...error, reason: undefined },
		{
			errorClass: "partial",
			reason: undefined,
			disposition: "omitted",
			scope: "github.starred",
			phase: "collect",
			code: "stream_collection_failed",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		},
	);
});

test("oura_browser: failed API v2 pages report incomplete inventory instead of Complete", {
	timeout: 180_000,
}, async () => {
	const { pageshimCase: c, resolveFixture } = await import(
		"./fixtures/oura_browser.mjs"
	);
	const built = await buildPageshim({
		connector: "oura_browser",
		outfile: join(out, "oura_browser-failed-window.js"),
	});
	let validations = 0;
	let failedCollectionReads = 0;
	const resolve = (raw) => {
		const url = new URL(raw);
		if (url.origin !== "https://api.ouraring.com") return resolveFixture(raw);
		const start = url.searchParams.get("start_date");
		// The cached-token probe is a zero-width daily-activity window. Let
		// it validate the credential; only the inventory reads are failing.
		if (
			url.pathname === "/v2/usercollection/daily_activity" &&
			start !== null &&
			start === url.searchParams.get("end_date")
		) {
			validations += 1;
			return resolveFixture(raw);
		}
		failedCollectionReads += 1;
		return {
			status: 500,
			contentType: "application/json",
			body: JSON.stringify({ error: "fixture unavailable" }),
		};
	};
	const r = await runHarness({
		bundle: built.outfile,
		fixtures: { ...c.fixtures, resolve },
		scopes: c.grants,
	});
	assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
	assert.match(r.data.status, /^Partial:/);
	assert.ok(validations > 0, "the credential was verified");
	assert.ok(failedCollectionReads > 0, "inventory reads exercised the intended failure");
	assert.deepEqual(
		r.result.errors.map((e) => [e.scope, e.disposition]),
		[
			["oura.sleep", "omitted"],
			["oura.readiness", "omitted"],
			["oura.activity", "omitted"],
		],
	);
	for (const e of r.result.errors) {
		assert.match(e.reason, /did not finish reading this date range/);
		assert.equal(r.states?.[e.scope], undefined);
	}
});

test("harness rejects a page member the host does not offer", {
	timeout: 60_000,
}, async () => {
	const { pageshimCase: c } = await import("./fixtures/github_browser.mjs");
	const bundle = join(out, "negative.js");
	writeFileSync(
		bundle,
		"(async () => {\n  await page.requestInput({});\n})();\n",
	);
	const run = await runHarness({ bundle, fixtures: c.fixtures, scopes: [] });
	assert.equal(run.ret.ok, false);
	assert.match(
		run.ret.error,
		/page\.requestInput is not part of the PageShim API/,
	);
});

test("anthropic shim copies the desktop ZIP entry-name regexes exactly", () => {
	const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
	const desktop = source(
		"../../packages/polyfill-connectors/src/bounded-zip-archive.ts",
	);
	const shim = source("./shims/anthropic-export.ts");
	for (const name of [
		"UNSAFE_ZIP_ENTRY_NAME_RE",
		"WHITESPACE_PADDED_DOT_DOT_SEGMENT_RE",
	]) {
		const literal = (text) =>
			text.match(new RegExp(`const ${name} =\\s*(/.+/[a-z]*);`))?.[1];
		assert.ok(literal(desktop), `${name} not found in bounded-zip-archive.ts`);
		assert.equal(literal(shim), literal(desktop), name);
	}
});

test("anthropic: verification uncovers the settings and saves the streamed plan", {
	timeout: 60_000,
}, async () => {
	const fx = await import("./fixtures/anthropic.mjs");
	const { fixtures, scopes } = fx.pageshimCase;
	const planScope = "claude.account_plan";
	const privacyUrl = "https://claude.ai/settings/data-privacy-controls";
	const instruction =
		"Claude needs to confirm it's you. Tap Export data, then enter the code Claude emails you.";
	const built = await buildPageshim({
		connector: "anthropic",
		outfile: join(out, "anthropic-verification.js"),
	});
	const cover = [];
	const coverAtPosts = [];
	const prompts = [];
	let exportRequests = 0;
	fx.reset();
	const r = await runHarness({
		bundle: built.outfile,
		fixtures: {
			...fixtures,
			resolve(url, request) {
				if (
					new URL(url).pathname === `/api/organizations/${fx.ORG}/export_data`
				) {
					assert.equal(request.method, "POST");
					coverAtPosts.push(cover.at(-1));
					exportRequests += 1;
					if (exportRequests <= 2)
						return {
							status: 403,
							contentType: "application/json",
							body: JSON.stringify({
								error: {
									details: { error_code: "action_verification_required" },
								},
							}),
						};
				}
				return fixtures.resolve(url);
			},
		},
		scopes,
		resultStreaming: true,
		coverSupport: true,
		resultSpoolDirectory: join(out, "anthropic-verification"),
		fixtureReady: true,
		timerScale: 0.02,
		observeBridge(method, args) {
			if (method === "setCover") cover.push(args[0].screen);
			if (method === "setProgress" && args[0].message === instruction)
				prompts.push(args[0].message);
		},
	});
	assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
	assertCleanRun(r);
	assert.equal(exportRequests, 3);
	assert.ok(r.pageNavigations.includes(privacyUrl));
	assert.deepEqual(prompts, [instruction]);
	assert.equal(r.calls.promptUser, undefined);
	assert.deepEqual(cover, ["hidden", "waiting", "hidden", "waiting", "hidden"]);
	assert.deepEqual(coverAtPosts, ["waiting", "hidden", "hidden"]);
	assert.equal(r.streamResult?.completed, true);
	assert.deepEqual(r.streamDone.errors, []);
	const { records } = JSON.parse(
		await readFile(r.streamScopeFiles[planScope], "utf8"),
	);
	assert.equal(records.length, 1);
	assert.equal(records[0].account_id, fx.ORG);
	assert.equal(records[0].plan_type, "pro");
});

test("anthropic: export paths on the PageShim host", {
	timeout: 300_000,
}, async (t) => {
	const fx = await import("./fixtures/anthropic.mjs");
	const c = fx.pageshimCase;
	const built = await buildPageshim({
		connector: "anthropic",
		outfile: join(out, "anthropic-paths.js"),
	});
	const run = (o, initialState) => {
		fx.reset(o);
		return runHarness({
			bundle: built.outfile,
			fixtures: c.fixtures,
			scopes: c.scopes,
			initialState,
		});
	};
	const assertFatalReason = (r, pattern) => {
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.equal(r.result.errors.length, 1, JSON.stringify(r.result.errors));
		assert.equal(r.result.errors[0].disposition, "fatal");
		assert.match(r.result.errors[0].reason, pattern);
		assert.equal(r.data.error, r.result.errors[0].reason);
		for (const scope of c.scopes) assert.equal(r.result[scope], undefined);
	};

	const streams = c.scopes.map((scope) => scope.replace(/^claude\./, ""));
	const planScope = "claude.account_plan";
	const exportScopes = c.scopes.filter((scope) => scope !== planScope);
	const pageshimRecords = (r) =>
		Object.fromEntries(
			c.scopes.map((scope) => [
				scope,
				(r.result[scope]?.records ?? []).map(({ blob_ref: _, ...x }) => x),
			]),
		);

	await t.test("records deep-equal the desktop collectAnthropic", async () => {
		const r = await run();
		assertCleanRun(r);
		assert.deepEqual(r.result.errors, []);
		assert.equal(r.calls.captureDownload, 1);
		assert.equal(r.calls.extractZipEntries, 1);
		assert.ok(
			r.calls.readZipEntryChunk > 0,
			"collector uses bounded entry reads",
		);
		assert.deepEqual(fx.counts, { exportRequests: 1, mints: 1 });
		// No blob store on this host, so no blob_ref.
		for (const x of r.result["claude.conversations"].records)
			assert.equal(x.blob_ref, undefined);
		const desktop = await desktopRecords(fx.syntheticExport, streams);
		assert.deepEqual(
			Object.fromEntries(
				streams.map((s) => [s, desktop[`claude.${s}`].length]),
			),
			c.exportSummary.details,
		);
		assert.deepEqual(pageshimRecords(r), desktop);
	});

	await t.test("streamed result records deep-equal Desktop", async () => {
		const streamBundle = await buildPageshim({
			connector: "anthropic",
			outfile: join(out, "anthropic-streamed.js"),
		});
		const spool = mkdtempSync(join(out, "anthropic-result-"));
		try {
			const r = await runHarness({
				bundle: streamBundle.outfile,
				fixtures: c.fixtures,
				scopes: c.scopes,
				resultStreaming: true,
				resultSpoolDirectory: spool,
			});
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assert.equal(r.streamResult?.completed, true);
			const streamed = Object.fromEntries(
				Object.entries(r.streamScopeFiles).map(([scope, path]) => [
					scope,
					JSON.parse(readFileSync(path, "utf8")).records,
				]),
			);
			const desktop = await desktopRecords(fx.syntheticExport, streams);
			assert.deepEqual(streamed, desktop);
		} finally {
			rmSync(spool, { recursive: true, force: true });
		}
	});

	// A flat archive with no project entries does not establish empty inventory.
	await t.test("streamed result skips absent project scopes", async () => {
		const streamBundle = await buildPageshim({
			connector: "anthropic",
			outfile: join(out, "anthropic-streamed-no-projects.js"),
		});
		const spool = mkdtempSync(join(out, "anthropic-no-projects-"));
		const conversation = {
			uuid: "syn-conv-0000-0000-0000-000000000003",
			name: "No project",
			created_at: "2026-01-01T00:00:00.000Z",
			updated_at: "2026-01-02T00:00:00.000Z",
			is_starred: false,
			project_uuid: null,
			chat_messages: [],
		};
		fx.reset({ zip: fx.zipOf({ "conversations.json": [conversation] }) });
		try {
			const r = await runHarness({
				bundle: streamBundle.outfile,
				fixtures: c.fixtures,
				scopes: c.scopes,
				resultStreaming: true,
				resultSpoolDirectory: spool,
			});
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assert.equal(r.streamResult?.completed, true);
			assert.deepEqual(
				r.streamDone.errors.filter(({ code }) => code === "export_projects_missing").map(({ scope }) => scope),
				["claude.projects", "claude.project_documents"],
			);
			const streamed = Object.fromEntries(
				Object.entries(r.streamScopeFiles).map(([scope, path]) => [
					scope,
					JSON.parse(readFileSync(path, "utf8")).records.length,
				]),
			);
			assert.deepEqual(streamed, {
				"claude.account_profile": 1,
				"claude.account_plan": 1,
				"claude.conversations": 1,
				"claude.messages": 0,
			});
		} finally {
			rmSync(spool, { recursive: true, force: true });
		}
	});

	// A skipped stream is not confirmed: it sends no scope at all.
	await t.test("streamed result omits a skipped conversations scope", async () => {
		const streamBundle = await buildPageshim({
			connector: "anthropic",
			outfile: join(out, "anthropic-streamed-skipped.js"),
		});
		const spool = mkdtempSync(join(out, "anthropic-skipped-"));
		fx.reset({ zip: fx.zipOf({ "conversations.json": {}, "projects/p.json": [] }) });
		try {
			const r = await runHarness({
				bundle: streamBundle.outfile,
				fixtures: c.fixtures,
				scopes: c.scopes,
				resultStreaming: true,
				resultSpoolDirectory: spool,
			});
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assert.deepEqual(Object.keys(r.streamScopeFiles), [planScope]);
			assert.deepEqual(
				r.streamDone.errors.map(({ scope, code }) => [scope, code]),
				exportScopes.map((scope) => [scope, "export_layout_unrecognized"]),
			);
			assert.equal(r.states?.["claude.conversations"]?.synced_at, undefined);
		} finally {
			rmSync(spool, { recursive: true, force: true });
		}
	});

	// Archives the desktop reader refuses. The shim must refuse them too.
	const refused = {
		"a duplicate entry name": [
			["conversations.json", []],
			["conversations.json", []],
		],
		"a traversal entry name": [
			["../evil.json", {}],
			["conversations.json", []],
		],
		"an absolute entry name": [
			["/abs.json", {}],
			["conversations.json", []],
		],
		"an entry that does not inflate": [
			["conversations.json", Buffer.from([0xff, 0xff, 0xff, 0xff])],
		],
	};
	for (const [label, entries] of Object.entries(refused))
		await t.test(`${label}: fatal, as on desktop`, async () => {
			const zip = fx.zipOf(entries);
			await assert.rejects(desktopRecords(zip, streams));
			assertFatalReason(await run({ zip }), /./);
		});

	await t.test("layout not recognized: save only the account plan", async () => {
		const r = await run({
			zip: fx.zipOf({
				"memories.json": [{ id: "m1" }],
				"users.json": [{ uuid: "u1" }],
			}),
		});
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.equal(r.data.error, undefined);
		for (const scope of exportScopes) assert.equal(r.result[scope], undefined);
		assert.equal(r.result[planScope].records.length, 1);
		assert.deepEqual(
			r.result.errors.map((e) => [e.scope, e.code, e.disposition]),
			exportScopes.map((s) => [s, "export_layout_unrecognized", "omitted"]),
		);
		assert.deepEqual(r.result.exportSummary, {
			...c.emptyExportSummary,
			details: { ...c.emptyExportSummary.details, account_plan: 1 },
		});
	});

	for (const [label, value] of [
		["object root", {}],
		["null root", null],
		["invalid JSON", deflateRawSync(Buffer.from("{"))],
	]) {
		await t.test(
			`conversation ${label}: same fail-closed result as Desktop`,
			async () => {
				const zip = fx.zipOf({ "conversations.json": value });
				const desktop = await desktopRecords(zip, streams);
				assert.ok(exportScopes.every((scope) => desktop[scope].length === 0));
				assert.equal(desktop[planScope].length, 1);
				const r = await run({ zip });
				assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
				assertCleanRun(r);
				assert.deepEqual(
					r.result.errors.map((e) => [e.scope, e.disposition]),
					exportScopes.map((scope) => [scope, "omitted"]),
				);
				assert.deepEqual(pageshimRecords(r), desktop);
			},
		);
	}

	await t.test(
		"export not ready, then ready: polls the same nonce",
		async () => {
			const r = await run({ notReadyPolls: 1 });
			assertCleanRun(r);
			assert.deepEqual(r.result.errors, []);
			assert.deepEqual(r.result.exportSummary, c.exportSummary);
			assert.equal(r.calls.captureDownload, 2);
			assert.deepEqual(fx.counts, { exportRequests: 1, mints: 2 });
		},
	);

	await t.test("spent nonce of a fresh export: the host error ends the run", async () => {
		const r = await run({ spentNonces: [fx.NONCE] });
		assertFatalReason(r, /only issues each one once/);
		assert.equal(r.calls.captureDownload, 1);
		assert.deepEqual(fx.counts, { exportRequests: 1, mints: 1 });
	});

	// The iPhone failure: a run after a successful import resumed the spent
	// nonce and ended with "Couldn't import your data".
	const requestedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
	const spentRef = {
		organization_id: fx.ORG,
		nonce: "nonce-spent",
		requested_at: requestedAt,
	};
	for (const [label, cursor] of [
		[
			"consumed export within 24 h",
			{
				consumed_export: spentRef,
				last_export_requested_at: requestedAt,
				synced_at: requestedAt,
			},
		],
		[
			"pending export",
			{ pending_export: spentRef, last_export_requested_at: requestedAt },
		],
	])
		await t.test(
			`spent nonce of a resumed ${label}: drops it and imports a fresh export`,
			async () => {
				const r = await run(
					{ spentNonces: ["nonce-spent"] },
					{ "claude.conversations": cursor },
				);
				assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
				assertCleanRun(r);
				assert.deepEqual(r.result.errors, []);
				assert.equal(r.data.error, null, "the host error is cleared");
				assert.deepEqual(r.result.exportSummary, c.exportSummary);
				assert.deepEqual(fx.counts, { exportRequests: 1, mints: 2 });
				const committed = r.states["claude.conversations"];
				assert.equal(committed.consumed_export.nonce, fx.NONCE);
				assert.equal(committed.pending_export, undefined);
				assert.ok(committed.synced_at > requestedAt);
				assert.ok(
					!JSON.stringify(r.stateMessages.at(-1)).includes("nonce-spent"),
				);
			},
		);

	await t.test(
		"resumed export refused for another reason: fatal, nonce not dropped",
		async () => {
			const pending = {
				organization_id: fx.ORG,
				nonce: fx.NONCE,
				requested_at: requestedAt,
			};
			const r = await run(
				{ mintFailure: { error: "forbidden" }, mintFailureStatus: 403 },
				{ "claude.conversations": { pending_export: pending } },
			);
			assertFatalReason(r, /could not be downloaded \(auth\)/);
			assert.deepEqual(fx.counts, { exportRequests: 0, mints: 1 });
			assert.deepEqual(r.stateMessages, []);
			assert.deepEqual(r.states["claude.conversations"], {
				pending_export: pending,
			});
		},
	);

	await t.test("multi-part export format: fatal, named", async () => {
		const r = await run({ exportFormat: "new" });
		assertFatalReason(r, /multi-part export format/);
		assert.equal(r.calls.captureDownload, undefined);
		// The storage URL is never loaded in the WebView.
		assert.ok(
			!r.log.some((l) => l.includes("claude-export.test")),
			r.log.join("\n"),
		);
		assert.equal(r.calls.goto, 1);
	});
});

test("anthropic: host-merged eight-part export", {
	timeout: 120_000,
}, async (t) => {
	const fx = await import("./fixtures/anthropic.mjs");
	const c = fx.pageshimCase;
	const built = await buildPageshim({
		connector: "anthropic",
		outfile: join(out, "anthropic-host-merged.js"),
	});
	const time = "2026-01-20T00:00:00.000Z";
	const accountId = "merged-account";
	const parts = {
		light_metadata: {
			"users.json": [{ uuid: accountId, full_name: "Sample User" }],
			"login_history.json": [],
			"future_metadata.json": {},
		},
		conversations: {
			"conversations.json": [
				{
					uuid: "merged-conversation",
					name: "Synthetic conversation",
					created_at: time,
					updated_at: time,
					chat_messages: [
						{
							uuid: "merged-message",
							sender: "human",
							created_at: time,
							content: [{ type: "text", text: "Synthetic message" }],
						},
					],
				},
			],
		},
		projects: Object.fromEntries(
			Array.from({ length: 6 }, (_, i) => [
				`projects/project-${i}.json`,
				{
					uuid: `merged-project-${i}`,
					name: "Synthetic project",
					updated_at: time,
					docs: [
						{
							uuid: `merged-document-${i}`,
							filename: "synthetic.md",
							content: "Synthetic document",
							updated_at: time,
						},
					],
				},
			]),
		),
		...Object.fromEntries(
			[
				"memories",
				"design_chats",
				"frames",
				"artifact_data",
				"claude_code_cloud",
			].map((category, index) => [
				category,
				Object.fromEntries(
					Array.from({ length: index === 0 ? 2 : 3 }, (_, i) => [
						`${category}/entry-${i}.json`,
						{},
					]),
				),
			]),
		),
	};
	const manifest = JSON.parse(
		readFileSync(
			new URL(
				"../../connectors/anthropic/__fixtures__/split-export/manifest-live-shape.json",
				import.meta.url,
			),
			"utf8",
		),
	);
	for (const part of manifest.data_files) {
		part.export_url = `https://claude.ai/export/${fx.ORG}/download/${part.category}`;
	}
	const json = (value) => ({
		status: 200,
		contentType: "application/json",
		body: JSON.stringify(value),
	});
	const spool = mkdtempSync(join(out, "anthropic-host-merged-"));
	t.after(() => rmSync(spool, { recursive: true, force: true }));
	const expectedCounts = c.scopes.map((scope) =>
		scope.startsWith("claude.project") ? 6 : 1,
	);
	for (const merged of [true, false]) {
		for (const resultStreaming of [true, false]) {
			const modeName = `${merged ? "merged ZIP" : "manifest parts"}, ${resultStreaming ? "streamed" : "one message"}`;
			await t.test(modeName, async (mode) => {
				fx.reset({ zip: fx.zipOf(Object.assign({}, ...Object.values(parts))) });
				const run = await runHarness({
					bundle: built.outfile,
					scopes: c.scopes,
					fixtures: {
						...c.fixtures,
						resolve(raw) {
							const { pathname, hostname } = new URL(raw);
							if (pathname === "/api/account") return json({ uuid: accountId });
							if (!merged) {
								if (pathname === `/api/organizations/${fx.ORG}/export_data`)
									return json(manifest);
								const token = pathname.match(
									/\/export_signed_url\/(\w+)$/,
								)?.[1];
								if (token)
									return json({
										signed_url: `https://storage.claude-export.test/${token}.zip`,
									});
								if (hostname === "storage.claude-export.test") {
									const category = pathname.slice(1, -".zip".length);
									return {
										status: 200,
										contentType: "application/zip",
										body: fx.zipOf(parts[category]),
									};
								}
							}
							return c.fixtures.resolve(raw);
						},
					},
					resultStreaming,
					keepsUncoveredStreams: true,
					resultSpoolDirectory: spool,
				});
				assert.deepEqual(run.ret, { ok: true }, run.log.slice(-20).join("\n"));
				assertCleanRun(run);
				assert.equal(run.calls.captureDownload, merged ? 1 : 3);
				assert.equal(run.calls.extractZipEntries, merged ? 1 : 3);
				if (merged) {
					assert.equal(run.archiveStats.entries, 24);
					assert.equal(run.archiveStats.selected, 24);
				}
				assert.ok(run.calls.readZipEntryChunk > 0);
				const errors = resultStreaming
					? run.streamDone.errors
					: run.result.errors;
				const counts = c.scopes.map(
					(scope) =>
						(resultStreaming
							? JSON.parse(readFileSync(run.streamScopeFiles[scope], "utf8"))
							: run.result[scope]
						).records.length,
				);
				assert.deepEqual(counts, expectedCounts);
				if (resultStreaming) {
					for (const [i, scope] of c.scopes.entries()) {
						const stream = scope.slice("claude.".length);
						const outcome = run.streamDone.covered.includes(stream)
							? "finished"
							: "uncovered";
						const code =
							errors.find((error) => error.scope === scope)?.code ?? "none";
						mode.diagnostic(
							`stream=${stream} outcome=${outcome} code=${code} records=${counts[i]}`,
						);
					}
					assert.deepEqual(
						run.streamDone.covered.toSorted(),
						c.scopes.map((scope) => scope.slice("claude.".length)).toSorted(),
					);
					// The populated streams stay covered, without wire proofs.
					assert.deepEqual(run.streamDone.wholeStreamEvidence, {});
				}
				assert.deepEqual(errors, []);
				assert.match(run.data.status, /^Complete!/);
			});
		}
	}

	await t.test("a part timeout keeps readable records and leaves the merged export incomplete", async () => {
		const { projects: _missingPart, ...readableParts } = parts;
		fx.reset({ zip: fx.zipOf(Object.assign({}, ...Object.values(readableParts))) });
		const synced_at = "2026-01-01T00:00:00.000Z";
		const pending_export = {
			organization_id: fx.ORG,
			nonce: fx.NONCE,
			requested_at: time,
		};
		const prior = { synced_at, pending_export };
		const run = await runHarness({
			bundle: built.outfile,
			scopes: c.scopes,
			fixtures: c.fixtures,
			initialState: { "claude.conversations": prior },
			archivePartialErrors: [{
				part: String(manifest.data_files.findIndex(({ category }) => category === "projects") + 1),
				reason: "timeout",
			}],
			resultStreaming: true,
			keepsUncoveredStreams: true,
			resultSpoolDirectory: spool,
		});

		assertCleanRun(run);
		assert.deepEqual(run.ret, { ok: true });
		assert.equal(run.calls.captureDownload, 1);
		assert.equal(run.calls.extractZipEntries, 1);
		assert.ok(run.calls.readZipEntryChunk > 0);
		assert.deepEqual(run.states["claude.conversations"], prior);
		assert.deepEqual(run.stateMessages, []);
		assert.ok(run.streamScopeFiles["claude.conversations"]);
		assert.ok(run.streamScopeFiles["claude.messages"]);
		assert.equal(run.streamScopeFiles["claude.projects"], undefined);
		assert.equal(run.streamScopeFiles["claude.project_documents"], undefined);
		assert.deepEqual(run.streamDone.covered, ["account_plan"]);
		assert.deepEqual(run.streamDone.errors.map(({ scope }) => scope).sort(),
			c.scopes.filter((scope) => scope !== "claude.account_plan").sort());
		assert.ok(run.streamDone.errors.every(({ recovery_hint }) => recovery_hint?.retryable === true));
	});
});

// resultStreaming models the thin host, which offers page.input.
for (const resultStreaming of [false, true])
test(`anthropic: eight-part split export reads only supported parts through bounded chunks (${resultStreaming ? "streamed" : "one message"})`, {
	timeout: 300_000,
}, async () => {
	const fx = await import("./fixtures/anthropic.mjs");
	const c = fx.pageshimCase;
	const built = await buildPageshim({
		connector: "anthropic",
		outfile: join(
			out,
			`anthropic-multipart-chunks-${resultStreaming ? "streamed" : "one"}.js`,
		),
	});
	// esbuild emits "use strict" when it finds a strict tsconfig.json above
	// the checkout, as the served 0.2.20 bundle had. Run in strict mode so an
	// undeclared assignment in a shim fails here too.
	writeFileSync(
		built.outfile,
		`"use strict";\n${readFileSync(built.outfile, "utf8")}`,
	);
	const accountId = "multipart-fixture-account";
	const partData = [
		{
			category: "conversations",
			entry: [
				"conversations.json",
				[
					{
						uuid: "conv-multipart",
						name: "multipart conversation",
						updated_at: "2026-01-20T00:00:00.000Z",
						chat_messages: [
							{
								uuid: "msg-multipart",
								sender: "human",
								created_at: "2026-01-20T00:00:00.000Z",
								content: [{ type: "text", text: "part bytes" }],
							},
						],
					},
				],
			],
		},
		{
			category: "projects",
			entry: [
				"projects/project-multipart.json",
				{
					uuid: "project-multipart",
					name: "multipart project",
					updated_at: "2026-01-20T00:00:00.000Z",
					docs: [
						{
							uuid: "doc-multipart",
							filename: "part.md",
							content: "part bytes",
							updated_at: "2026-01-20T00:00:00.000Z",
						},
					],
				},
			],
		},
		{
			category: "light_metadata",
			entry: ["users.json", [{ uuid: accountId, full_name: "Sample User" }]],
		},
	];
	const manifest = JSON.parse(readFileSync(
		new URL("../../connectors/anthropic/__fixtures__/split-export/manifest-live-shape.json", import.meta.url),
		"utf8",
	));
	// The replay's fake host mints part-specific signed URLs by numeric token.
	const entries = new Map(partData.map(({ category, entry }) => [category, entry]));
	const archives = new Map(
		manifest.data_files.map((part, index) => {
			const token = `part-${index + 1}`;
			part.export_url = `https://claude.ai/export/${fx.ORG}/download/${token}`;
			return [token, fx.zipOf([entries.get(part.category) ?? ["unconsumed.json", []]])];
		}),
	);
	const shellFixtures = {
		...c.fixtures,
		resolve(raw) {
			const url = new URL(raw);
			if (url.pathname === "/api/account") {
				return {
					status: 200,
					contentType: "application/json",
					body: JSON.stringify({ uuid: accountId }),
				};
			}
			if (
				url.pathname ===
				"/api/organizations/org-syn-0000-0000-0000-000000000001/export_data"
			)
				return {
					status: 200,
					contentType: "application/json",
					body: JSON.stringify(manifest),
				};
			const mint = /\/export_signed_url\/part-(\d+)$/.exec(url.pathname);
			if (mint)
				return {
					status: 200,
					contentType: "application/json",
					body: JSON.stringify({
						signed_url: `https://storage.claude-export.test/part-${mint[1]}.zip`,
					}),
				};
			const archive = /^\/part-(\d+)\.zip$/.exec(url.pathname);
			if (url.hostname === "storage.claude-export.test" && archive)
				return {
					status: 200,
					contentType: "application/zip",
					body: archives.get(`part-${archive[1]}`),
				};
			return c.fixtures.resolve(raw);
		},
	};
	const spool = mkdtempSync(join(out, "anthropic-multipart-result-"));
	const run = await runHarness({
		bundle: built.outfile,
		fixtures: shellFixtures,
		scopes: c.scopes,
		resultStreaming,
		resultSpoolDirectory: spool,
	});
	assert.deepEqual(run.ret, { ok: true }, run.log.slice(-20).join("\n"));
	assertCleanRun(run);
	assert.deepEqual(resultStreaming ? run.streamDone.errors : run.result.errors, []);
	if (resultStreaming) {
		assert.equal(run.streamResult?.completed, true, run.data.error);
		run.result = Object.fromEntries(
			Object.entries(run.streamScopeFiles).map(([scope, path]) => [
				scope,
				JSON.parse(readFileSync(path, "utf8")),
			]),
		);
	}
	rmSync(spool, { recursive: true, force: true });
	assert.equal(run.calls.captureDownload, 3);
	assert.equal(run.calls.extractZipEntries, 3);
	assert.equal(run.result["claude.account_profile"]?.records?.length, 1);
	assert.equal(run.result["claude.account_plan"]?.records?.length, 1);
	assert.ok(
		run.calls.readZipEntryChunk > 0,
		"part JSON must be read through the shell chunk API",
	);
	assert.deepEqual(
		run.result["claude.conversations"]?.records?.map((record) => record.id),
		["conv-multipart"],
		JSON.stringify({
			result: run.result,
			data: run.data,
			log: run.log.slice(-20),
		}),
	);
	assert.deepEqual(
		run.result["claude.messages"]?.records?.map((record) => record.id),
		["msg-multipart"],
	);
	assert.deepEqual(
		run.result["claude.projects"]?.records?.map((record) => record.id),
		["project-multipart"],
	);
	assert.deepEqual(
		run.result["claude.project_documents"]?.records?.map((record) => record.id),
		["doc-multipart"],
	);
});

test("anthropic: conversation range filters conversations and messages but retains streamed project inventory", {
	timeout: 300_000,
}, async () => {
	const fx = await import("./fixtures/anthropic.mjs");
	const c = fx.pageshimCase;
	const zip = fx.zipOf({
		"conversations.json": [
			{
				uuid: "conv-recent",
				name: "recent",
				created_at: "2026-01-20T00:00:00.000Z",
				updated_at: "2026-01-20T00:00:00.000Z",
				chat_messages: [
					{
						uuid: "msg-recent",
						sender: "human",
						created_at: "2026-01-20T00:00:00.000Z",
						content: [{ type: "text", text: "recent" }],
					},
				],
			},
			{
				uuid: "conv-old",
				name: "old",
				created_at: "2025-12-31T00:00:00.000Z",
				updated_at: "2025-12-31T00:00:00.000Z",
				chat_messages: [
					{
						uuid: "msg-old",
						sender: "human",
						created_at: "2025-12-31T00:00:00.000Z",
						content: [{ type: "text", text: "old" }],
					},
				],
			},
		],
		"projects/project-recent.json": {
			uuid: "project-recent",
			name: "recent project",
			updated_at: "2026-01-20T00:00:00.000Z",
			docs: [
				{
					uuid: "doc-recent",
					filename: "new.md",
					content: "new",
					updated_at: "2026-01-20T00:00:00.000Z",
				},
				{
					uuid: "doc-old",
					filename: "old.md",
					content: "old",
					updated_at: "2025-12-31T00:00:00.000Z",
				},
			],
		},
		"projects/project-old.json": {
			uuid: "project-old",
			name: "old project",
			updated_at: "2025-12-31T00:00:00.000Z",
			docs: [],
		},
	});
	const streamBundle = await buildPageshim({
		connector: "anthropic",
		outfile: join(out, "anthropic-window.js"),
	});
	const spool = mkdtempSync(join(scratchRoot, "anthropic-window-"));
	try {
		fx.reset({ zip });
		const range = {
			since: "2026-01-01T00:00:00.000Z",
			until: "2026-02-01T00:00:00.000Z",
		};
		const timeRanges = {
			"claude.conversations": range,
			"claude.messages": range,
		};
		const run = await runHarness({
			bundle: streamBundle.outfile,
			fixtures: c.fixtures,
			scopes: scopeEntries(c.scopes, timeRanges),
			resultStreaming: true,
			resultSpoolDirectory: spool,
			clockNowMs: Date.parse("2026-01-31T00:00:00.000Z"),
		});
		assert.deepEqual(run.ret, { ok: true }, run.log.slice(-20).join("\n"));
		const streamed = Object.fromEntries(
			Object.entries(run.streamScopeFiles).map(([scope, path]) => [
				scope,
				JSON.parse(readFileSync(path, "utf8")).records.map(
					({ blob_ref: _, ...record }) => record,
				),
			]),
		);
		assert.deepEqual(
			streamed["claude.conversations"]?.map((record) => record.id),
			["conv-recent"],
		);
		assert.deepEqual(
			streamed["claude.messages"]?.map((record) => record.id),
			["msg-recent"],
		);
		assert.deepEqual(
			streamed["claude.projects"]?.map((record) => record.id),
			["project-recent", "project-old"],
		);
		assert.deepEqual(
			streamed["claude.project_documents"]?.map((record) => record.id),
			["doc-recent", "doc-old"],
		);
		const projectIds = new Set(
			streamed["claude.projects"]?.map((record) => record.id),
		);
		assert.ok(
			streamed["claude.project_documents"]?.every((record) =>
				projectIds.has(record.project_id),
			),
			"retained project documents must join to an exported project",
		);
		assert.equal(
			run.streamResult?.donePayload?.exportSummary?.window,
			undefined,
		);
		assert.deepEqual(run.streamResult?.donePayload?.errors, []);
	} finally {
		rmSync(spool, { recursive: true, force: true });
	}
});

test("anthropic: one publishing bundle handles full, ranged, legacy, and invalid requests", {
	timeout: 300_000,
}, async () => {
	const fx = await import("./fixtures/anthropic.mjs");
	const c = fx.pageshimCase;
	const zip = fx.zipOf({
		"conversations.json": [
			{
				uuid: "conv-recent",
				name: "recent",
				created_at: "2026-01-20T00:00:00.000Z",
				updated_at: "2026-01-20T00:00:00.000Z",
				chat_messages: [
					{
						uuid: "msg-recent",
						sender: "human",
						created_at: "2026-01-20T00:00:00.000Z",
						content: [{ type: "text", text: "recent" }],
					},
				],
			},
			{
				uuid: "conv-old",
				name: "old",
				created_at: "2025-12-31T00:00:00.000Z",
				updated_at: "2025-12-31T00:00:00.000Z",
				chat_messages: [
					{
						uuid: "msg-old",
						sender: "human",
						created_at: "2025-12-31T00:00:00.000Z",
						content: [{ type: "text", text: "old" }],
					},
				],
			},
		],
		"projects/project-recent.json": {
			uuid: "project-recent",
			name: "recent project",
			updated_at: "2026-01-20T00:00:00.000Z",
			docs: [
				{
					uuid: "doc-recent",
					filename: "recent.md",
					content: "recent",
					updated_at: "2026-01-20T00:00:00.000Z",
				},
			],
		},
		"projects/project-old.json": {
			uuid: "project-old",
			name: "old project",
			updated_at: "2025-12-31T00:00:00.000Z",
			docs: [
				{
					uuid: "doc-old",
					filename: "old.md",
					content: "old",
					updated_at: "2025-12-31T00:00:00.000Z",
				},
			],
		},
	});
	const built = await buildPageshim({
		connector: "anthropic",
		outfile: join(out, "anthropic-publishing-range.js"),
	});
	const digest = bundleSha256(built.outfile);
	const run = (scopes, legacyScopeBridge = false) => {
		fx.reset({ zip });
		return runHarness({
			bundle: built.outfile,
			fixtures: c.fixtures,
			scopes,
			legacyScopeBridge,
		});
	};
	const recordIds = (result, scope) =>
		result[scope]?.records?.map((record) => record.id);
	const assertDigest = () => assert.equal(bundleSha256(built.outfile), digest);

	const full = await run(c.scopes);
	assert.deepEqual(full.ret, { ok: true }, full.log.slice(-20).join("\\n"));
	assert.deepEqual(full.result.errors, []);
	assert.deepEqual(recordIds(full.result, "claude.conversations"), [
		"conv-recent",
		"conv-old",
	]);
	assert.deepEqual(recordIds(full.result, "claude.messages"), [
		"msg-recent",
		"msg-old",
	]);
	assert.deepEqual(recordIds(full.result, "claude.projects"), [
		"project-recent",
		"project-old",
	]);
	assert.deepEqual(recordIds(full.result, "claude.project_documents"), [
		"doc-recent",
		"doc-old",
	]);
	assertDigest();

	const legacy = await run(c.scopes, true);
	assert.deepEqual(legacy.ret, { ok: true }, legacy.log.slice(-20).join("\\n"));
	assert.deepEqual(legacy.result.errors, []);
	assert.deepEqual(recordIds(legacy.result, "claude.conversations"), [
		"conv-recent",
		"conv-old",
	]);
	assert.deepEqual(recordIds(legacy.result, "claude.messages"), [
		"msg-recent",
		"msg-old",
	]);
	assertDigest();

	const sameRange = {
		since: "2026-01-01T00:00:00.000Z",
		until: "2026-02-01T00:00:00.000Z",
	};
	// A conversation window. Projects, documents and the profile are requested
	// unbounded; a range on them would apply to their own consent fields.
	const ranges = {
		"claude.conversations": sameRange,
		"claude.messages": sameRange,
	};
	const filtered = await run(scopeEntries(c.scopes, ranges));
	assert.deepEqual(
		filtered.ret,
		{ ok: true },
		filtered.log.slice(-20).join("\\n"),
	);
	assert.deepEqual(filtered.result.errors, []);
	assert.deepEqual(recordIds(filtered.result, "claude.conversations"), ["conv-recent"]);
	assert.deepEqual(recordIds(filtered.result, "claude.messages"), ["msg-recent"]);
	assert.deepEqual(recordIds(filtered.result, "claude.projects"), [
		"project-recent",
		"project-old",
	]);
	assert.deepEqual(recordIds(filtered.result, "claude.project_documents"), [
		"doc-recent",
		"doc-old",
	]);
	assertDigest();

	// The same instants written with non-UTC offsets select the same records.
	const offsetRange = {
		since: "2025-12-31T19:00:00-05:00",
		until: "2026-02-01T09:00:00+09:00",
	};
	const offsetFiltered = await run(
		scopeEntries(c.scopes, {
			"claude.conversations": offsetRange,
			"claude.messages": offsetRange,
		}),
	);
	assert.deepEqual(offsetFiltered.result.errors, []);
	assert.deepEqual(recordIds(offsetFiltered.result, "claude.conversations"), [
		"conv-recent",
	]);
	assert.deepEqual(recordIds(offsetFiltered.result, "claude.messages"), [
		"msg-recent",
	]);

	for (const since of [
		"2026-02-30T00:00:00.000Z",
		"2026-04-31T00:00:00.000Z",
		"2026-13-01T00:00:00.000Z",
		"2025-02-29T00:00:00.000Z",
		"2026-01-01T00:00:00",
		"2026-01-01",
		"bad ISO",
	]) {
		const invalid = await run(
			scopeEntries(c.scopes, {
				"claude.conversations": { since },
			}),
		);
		assert.equal(
			invalid.result.errors.length,
			1,
			JSON.stringify(invalid.result.errors),
		);
		assert.match(
			invalid.result.errors[0].reason,
			/valid RFC 3339 date-time bounds with a time-zone offset/,
		);
		assert.equal(invalid.result["claude.conversations"], undefined);
		assertDigest();
	}
	const leapDay = await run(
		scopeEntries(c.scopes, {
			"claude.conversations": {
				since: "2024-02-29T00:00:00.000Z",
				until: "2026-03-01T00:00:00.000Z",
			},
		}),
	);
	assert.deepEqual(leapDay.result.errors, []);
	assertDigest();
});

test("strava_browser: records and fail-closed paths on the PageShim host", {
	timeout: 180_000,
}, async (t) => {
	const { pageshimCase: c, resolveFixture } = await import(
		"./fixtures/strava_browser.mjs"
	);
	const built = await buildPageshim({
		connector: "strava_browser",
		outfile: join(out, "strava_browser-paths.js"),
	});
	const run = (resolve = resolveFixture, scopes = c.scopes) =>
		runHarness({
			bundle: built.outfile,
			fixtures: { ...c.fixtures, resolve },
			scopes,
		});
	const ranged = (time_range) =>
		run(resolveFixture, [{ name: "strava.activities", time_range }]);

	await t.test(
		"a full-date host range keeps the activities on those local days",
		async () => {
			// Activity 3 starts at 23:45 UTC on 15 September, 00:45 on the 16th
			// on the athlete's clock; activity 5 is on the 20th.
			const r = await ranged({ since: "2026-09-16", until: "2026-09-19" });
			assertCleanRun(r);
			assert.deepEqual(r.result.errors, []);
			assert.deepEqual(
				r.result["strava.activities"].records.map((a) => [
					a.id,
					a.start_date_local,
				]),
				[
					["90000000004", "2026-09-18"],
					["90000000003", "2026-09-16"],
				],
			);
		},
	);

	await t.test(
		"an instant host range collects nothing and reports scope_not_supported",
		async () => {
			const listReads = [];
			const r = await run(
				(raw) => {
					const url = new URL(raw);
					// The sign-in probe reads one row; collection reads pages.
					if (
						url.pathname === "/athlete/training_activities" &&
						url.searchParams.get("per_page") !== "1"
					)
						listReads.push(raw);
					return resolveFixture(raw);
				},
				[
					{
						name: "strava.activities",
						time_range: { since: "2026-09-16T00:00:00Z" },
					},
				],
			);
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assertCleanRun(r);
			assert.equal(r.result["strava.activities"], undefined);
			assert.equal(r.result.errors.length, 1, JSON.stringify(r.result.errors));
			assert.match(
				r.result.errors[0].reason,
				/must be a full-date, because start_date_local is a calendar date/,
			);
			assert.deepEqual(listReads, [], "no activity list page is read");
		},
	);

	await t.test("a malformed host range fails the run", async () => {
		const r = await ranged({ since: "2026-9-16" });
		assert.equal(r.result.errors.length, 1, JSON.stringify(r.result.errors));
		assert.match(
			r.result.errors[0].reason,
			/must contain valid RFC 3339 full-date bounds/,
		);
		assert.equal(r.result["strava.activities"], undefined);
	});

	await t.test("activities cross as live records", async () => {
		const r = await run();
		assertCleanRun(r);
		assert.deepEqual(r.result.errors, []);
		const scopePayload = r.result["strava.activities"];
		assert.deepEqual(Object.keys(scopePayload), ["records"]);
		const activities = scopePayload.records;
		assert.deepEqual(
			activities.map((a) => [a.id, a.activity_type, a.freshness]),
			[
				["90000000005", "Ride", "live"],
				["90000000004", "Run", "live"],
				["90000000003", "Yoga", "live"],
				["90000000002", "EBikeRide", "live"],
				["90000000001", "Swim", "live"],
			],
		);
		const { desktopScopePayload } = await import(
			"./fixtures/strava_browser-desktop.mjs"
		);
		assert.deepEqual(scopePayload, await desktopScopePayload(resolveFixture));
	});

	await t.test(
		"an unrecognised list fails the run: no activities, one fatal error",
		async () => {
			const r = await run((raw) =>
				new URL(raw).pathname === "/athlete/training_activities"
					? {
							status: 200,
							contentType: "application/json",
							body: '{"activities":[]}',
						}
					: resolveFixture(raw),
			);
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assertCleanRun(r);
			assert.equal(r.result["strava.activities"], undefined);
			assert.equal(r.result.errors.length, 1, JSON.stringify(r.result.errors));
			assert.equal(r.result.errors[0].disposition, "fatal");
			assert.equal(r.result.errors[0].code, "source_unreadable");
			assert.match(r.result.errors[0].reason, /no models array/);
			assert.equal(r.data.error, r.result.errors[0].reason);
		},
	);

	// Page 1 is the only read an account with few activities makes. On the
	// thin host an unreadable first page used to stream an empty
	// { activities } scope, and the device showed "no data" exactly as for an
	// account with no activities.
	const firstPage = (reply) => (raw) => {
		const url = new URL(raw);
		return url.pathname === "/athlete/training_activities" &&
			url.searchParams.get("per_page") !== "1"
			? reply
			: resolveFixture(raw);
	};
	const thinHost = (resolve, name) =>
		runHarness({
			bundle: built.outfile,
			fixtures: { ...c.fixtures, resolve },
			scopes: c.scopes,
			resultStreaming: true,
			resultSpoolDirectory: join(out, name),
		});
	for (const [label, reply, code] of [
		[
			"a signed-out list",
			{ status: 403, contentType: "text/html", body: "<html>sign in</html>" },
			"sign_in_required",
		],
		[
			"an HTML list",
			{ status: 200, contentType: "text/html", body: "<html>app</html>" },
			"source_unreadable",
		],
		[
			"a list in a new shape",
			{ status: 200, contentType: "application/json", body: '{"activities":[]}' },
			"source_unreadable",
		],
		[
			"a list Strava cannot serve",
			{ status: 503, contentType: "text/html", body: "<html>busy</html>" },
			"collection_interrupted",
		],
	]) {
		await t.test(
			`${label} on page 1 fails the run on the thin host, with no empty scope`,
			async () => {
				const r = await thinHost(
					firstPage(reply),
					`strava-page1-${code}-${reply.status}`,
				);
				assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
				assertCleanRun(r);
				assert.notEqual(r.streamResult?.completed, true);
				assert.deepEqual(r.streamScopeFiles, {});
				assert.ok(r.data.error, "the run reports an error");
				assert.equal(r.data.scopeCounts, undefined);
			},
		);
	}

	await t.test(
		"an account with no activities completes with an empty list on the thin host",
		async () => {
			const r = await thinHost(
				firstPage({
					status: 200,
					contentType: "application/json",
					body: JSON.stringify({ models: [], page: 1, perPage: 20, total: 0 }),
				}),
				"strava-page1-empty-account",
			);
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assertCleanRun(r);
			assert.equal(r.streamResult?.completed, true);
			assert.deepEqual(r.streamResult.donePayload.errors, []);
			assert.equal(r.data.error, undefined);
			assert.deepEqual(
				JSON.parse(
					await readFile(r.streamScopeFiles["strava.activities"], "utf8"),
				),
				{ records: [] },
			);
			// The mobile host reads this to tell an empty account from a list
			// it could not read: both arrive as an empty scope.
			assert.deepEqual(r.data.scopeCounts, {
				"strava.activities": { found: 0, ok: true },
			});
		},
	);

	await t.test(
		"a list whose activities are all unreadable reports the scope as not answered",
		async () => {
			const expectedSinglePage = firstPage({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					models: [{ id: 1 }, { id: 2, start_time: "yesterday" }],
					page: 1,
					perPage: 20,
					total: 2,
				}),
			});
			const requests = [];
			const r = await thinHost((raw) => {
				const url = new URL(raw);
				if (
					url.pathname === "/athlete/training_activities" &&
					url.searchParams.get("per_page") !== "1"
				) {
					requests.push(url.searchParams.get("page"));
					// This host replaces its list, so page 1 is read once more to
					// confirm the total. Diagnose any further read immediately, rather
					// than letting a repeated fixture consume the parent timeout.
					if (requests.length > 2) {
						return {
							status: 503,
							contentType: "text/html",
							body: "<html>Unexpected page</html>",
						};
					}
				}
				return expectedSinglePage(raw);
			}, "strava-page1-unreadable");
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assert.deepEqual(requests, ["1", "1"]);
			assert.deepEqual(r.data.scopeCounts, {
				"strava.activities": { found: 0, ok: false },
			});
		},
	);

	// The mobile host stores each { activities } payload as the newest whole
	// version. A prefix of the list would replace the full stored list.
	const listPage2Fails = (raw) => {
		const url = new URL(raw);
		return url.pathname === "/athlete/training_activities" &&
			url.searchParams.get("page") === "2"
			? {
					status: 503,
					contentType: "text/html",
					body: "<html>Service Unavailable</html>",
				}
			: resolveFixture(raw);
	};

	await t.test(
		"a list page that fails mid-walk fails the run, with no prefix",
		async () => {
			const r = await run(listPage2Fails);
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assertCleanRun(r);
			assert.equal(r.result["strava.activities"], undefined);
			assert.equal(r.result.errors.length, 1, JSON.stringify(r.result.errors));
			assert.equal(r.result.errors[0].disposition, "fatal");
			assert.match(r.result.errors[0].reason, /HTTP 503/);
			assert.equal(r.data.error, r.result.errors[0].reason);
			assert.equal(r.states?.["strava.activities"], undefined);
		},
	);

	await t.test(
		"a list page that fails mid-walk streams no scope on the thin host",
		async () => {
			const r = await runHarness({
				bundle: built.outfile,
				fixtures: { ...c.fixtures, resolve: listPage2Fails },
				scopes: c.scopes,
				resultStreaming: true,
				resultSpoolDirectory: join(out, "strava-list-fails-thin-host"),
			});
			assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
			assertCleanRun(r);
			assert.notEqual(r.streamResult?.completed, true);
			assert.deepEqual(r.streamScopeFiles, {});
			assert.match(r.data.error, /HTTP 503/);
		},
	);
});

test("strava_browser: every PageShim run delivers the whole activity list, even with a saved cursor", {
	timeout: 180_000,
}, async () => {
	const { pageshimCase: c, resolveFixture } = await import(
		"./fixtures/strava_browser.mjs"
	);
	const built = await buildPageshim({
		connector: "strava_browser",
		outfile: join(out, "strava_browser-state.js"),
	});
	const sourceModels = JSON.parse(
		readFileSync(
			new URL(
				"../../connectors/strava_browser/fixtures/training-activities-page-1.json",
				import.meta.url,
			),
			"utf8",
		),
	).models;
	const activities = Array.from({ length: 205 }, (_, i) => {
		const model = structuredClone(sourceModels[i % sourceModels.length]);
		const id = String(91000000000 + i);
		return {
			...model,
			id: Number(id),
			id_str: id,
			name: `Synthetic activity ${i}`,
			activity_url: `https://www.strava.com/activities/${id}`,
			activity_url_for_twitter: `https://www.strava.com/activities/${id}`,
			bike_id: null,
			athlete_gear_id: null,
		};
	});
	const detailRequests = [];
	const resolve = (raw) => {
		const url = new URL(raw);
		if (url.pathname === "/athlete/training_activities") {
			const page = Number(url.searchParams.get("page") || 1);
			const perPage = 20;
			return {
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					models: activities.slice((page - 1) * perPage, page * perPage),
					page,
					perPage,
					total: activities.length,
				}),
			};
		}
		const detail = /^\/activities\/(\d+)$/.exec(url.pathname);
		if (detail) detailRequests.push(detail[1]);
		return resolveFixture(raw);
	};
	const run = (initialState = {}, overrides = {}) =>
		runHarness({
			bundle: built.outfile,
			fixtures: { ...c.fixtures, resolve },
			scopes: c.scopes,
			initialState,
			timerScale: 0.01,
			stateAckDelayMs: 5,
			...overrides,
		});
	// The mobile host stores each { activities } payload as the newest whole
	// version and does not merge it with the last one. A run that resumed the
	// saved cursor emitted only a detail batch or new activities, which then
	// replaced the stored list, or emitted nothing and failed as no data.
	const first = await run({});
	assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
	assertCleanRun(first);
	
	assert.equal(first.result["strava.activities"].records.length, 205);
	assert.deepEqual(first.data.scopeCounts, {
		"strava.activities": { found: 205, ok: true },
	});
	assert.deepEqual(
		detailRequests,
		[],
		"initial inventory must not backfill details",
	);
	assert.equal(first.states?.["strava.activities"]?.list_complete, true);
	assert.deepEqual(first.stateMessages, [
		{
			type: "STATE",
			stream: "strava.activities",
			cursor: first.states["strava.activities"],
		},
	]);
	// No PageShim run reads the collector's id lists, and with about 9k
	// activities they would exceed the host bridge's 256Ki message cap. The
	// checkpoint keeps only the scalar fields, so its size does not grow with
	// the activity list.
	assert.deepEqual(
		Object.keys(first.states["strava.activities"]).sort(),
		["list_complete", "requested_since"],
		"the PageShim checkpoint must not carry known_ids, fingerprints or pending_detail_ids",
	);
	assert.ok(
		JSON.stringify(first.states["strava.activities"]).length < 256,
		"the PageShim checkpoint must not grow with the activity list",
	);
	assert.ok(
		first.resultWriteOrder < first.stateAckOrder,
		"the runtime must publish buffered records before writing their checkpoint",
	);
	assert.ok(
		!first.log.some((line) => line.includes("91000000000")),
		"cursor contents must not appear in logs",
	);

	// A device that ran 0.1.40 or earlier stored the collector's full cursor
	// with every id listed; a current device stores the compact one. Neither
	// may change what a run delivers.
	const allIds = activities.map((a) => a.id_str);
	const legacyStates = {
		"strava.activities": {
			known_ids: allIds,
			pending_detail_ids: allIds,
			list_complete: true,
			requested_since: null,
		},
	};
	for (const [label, states] of [
		["second", legacyStates],
		["third", first.states],
	]) {
		detailRequests.length = 0;
		const next = await run(states);
		assert.deepEqual(next.ret, { ok: true }, next.log.slice(-20).join("\n"));
		assertCleanRun(next);
		assert.deepEqual(next.result.errors, []);
		const ids = next.result["strava.activities"].records.map((a) => a.id);
		assert.equal(ids.length, 205, `the ${label} run must deliver every activity`);
		assert.equal(new Set(ids).size, 205, `the ${label} run must not repeat an id`);
		assert.deepEqual(
			detailRequests,
			[],
			`the ${label} run must not resume a detail batch from the saved cursor`,
		);
		assert.deepEqual(
			next.states,
			first.states,
			`the ${label} run must write the compact checkpoint, whatever it was given`,
		);
	}

	detailRequests.length = 0;
	const failed = await run(first.states, { failResultWrite: true });
	assert.deepEqual(failed.ret, { ok: true }, failed.log.slice(-20).join("\n"));
	assert.equal(failed.data.error, "synthetic result write failed");
	assert.deepEqual(failed.stateMessages, []);
	assert.deepEqual(
		failed.states,
		first.states,
		"a failed result write must not send a checkpoint",
	);
});

test("strava_browser: a large activity list streams only when the host offers page.input", {
	timeout: 300_000,
}, async () => {
	const { pageshimCase: c, resolveFixture } = await import(
		"./fixtures/strava_browser.mjs"
	);
	// Built exactly as scripts/pageshim/attach-to-artifact.mjs builds it.
	const built = await buildPageshim({
		connector: "strava_browser",
		outfile: join(out, "strava_browser-published.js"),
	});
	const sourceModels = JSON.parse(
		readFileSync(
			new URL(
				"../../connectors/strava_browser/fixtures/training-activities-page-1.json",
				import.meta.url,
			),
			"utf8",
		),
	).models;
	const resolveFor = (count) => {
		const activities = Array.from({ length: count }, (_, i) => {
			const model = structuredClone(sourceModels[i % sourceModels.length]);
			const id = String(92000000000 + i);
			return {
				...model,
				id: Number(id),
				id_str: id,
				name: `Synthetic activity ${i}`,
				activity_url: `https://www.strava.com/activities/${id}`,
				activity_url_for_twitter: `https://www.strava.com/activities/${id}`,
				bike_id: null,
				athlete_gear_id: null,
			};
		});
		return (raw) => {
			const url = new URL(raw);
			if (url.pathname !== "/athlete/training_activities")
				return resolveFixture(raw);
			const page = Number(url.searchParams.get("page") || 1);
			const perPage = 20;
			return {
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					models: activities.slice((page - 1) * perPage, page * perPage),
					page,
					perPage,
					total: activities.length,
				}),
			};
		};
	};
	const run = (name, count, resultStreaming) =>
		runHarness({
			bundle: built.outfile,
			fixtures: { ...c.fixtures, resolve: resolveFor(count) },
			scopes: c.scopes,
			timerScale: 0.01,
			resultStreaming,
			resultSpoolDirectory: join(out, name),
		});

	// A bounded list: the streamed scope is byte-for-byte what an older shell
	// receives in its one result message.
	const smallStream = await run("strava-small-thin-host", 205, true);
	const smallLegacy = await run("strava-small-older-shell", 205, false);
	assertCleanRun(smallStream);
	assertCleanRun(smallLegacy);
	assert.equal(smallStream.result, null);
	assert.equal(smallStream.streamResult.completed, true);
	assert.equal(smallLegacy.streamResult, null);
	assert.deepEqual(
		JSON.parse(
			await readFile(smallStream.streamScopeFiles["strava.activities"], "utf8"),
		),
		smallLegacy.result["strava.activities"],
	);
	assert.deepEqual(
		smallStream.streamDone.exportSummary,
		smallLegacy.result.exportSummary,
	);
	assert.deepEqual(smallStream.states, smallLegacy.states);

	const large = await run("strava-large-thin-host", 2000, true);
	assertCleanRun(large);
	assert.deepEqual(large.ret, { ok: true }, large.log.slice(-20).join("\n"));
	assert.equal(large.streamResult.completed, true);
	assert.deepEqual(large.streamDone.errors, []);
	assert.ok(large.maxBridgePayloadUnits <= 256 * 1024);
	const scope = await readFile(
		large.streamScopeFiles["strava.activities"],
		"utf8",
	);
	assert.ok(scope.length > 125 * 1024, `${scope.length}`);
	assert.equal(JSON.parse(scope).records.length, 2000);
	// The checkpoint stays small however long the list is: the id lists the
	// collector keeps for desktop detail work are not sent to the host.
	assert.deepEqual(large.states["strava.activities"], {
		list_complete: true,
		requested_since: null,
	});
	assert.match(large.data.status, /^Complete! 2000 activities/);

	const largeLegacy = await run("strava-large-older-shell", 2000, false);
	assertCleanRun(largeLegacy);
	assert.equal(largeLegacy.streamResult, null);
	assert.match(
		largeLegacy.data.error,
		/exceeds the 128000-unit legacy bridge limit/,
	);
	assert.deepEqual(largeLegacy.states, {});
});

test("strava_browser: old shell without initialState does not receive STATE", {
	timeout: 180_000,
}, async () => {
	const { pageshimCase: c } = await import("./fixtures/strava_browser.mjs");
	const built = await buildPageshim({
		connector: "strava_browser",
		outfile: join(out, "strava_browser-old-shell.js"),
	});
	const run = await runHarness({
		bundle: built.outfile,
		fixtures: c.fixtures,
		scopes: c.scopes,
		supportsStateArgument: false,
		timerScale: 0.01,
	});
	assert.deepEqual(run.ret, { ok: true }, run.log.slice(-20).join("\n"));
	assertCleanRun(run);
	assert.ok(run.result["strava.activities"].records.length > 0);
	assert.deepEqual(run.stateMessages, []);
});

test("x_browser: STATE, the stop conditions and the narrow layout on the PageShim host", {
	timeout: 300_000,
}, async (t) => {
	const { pageshimCase: c, makeResolver } = await import(
		"./fixtures/x_browser.mjs"
	);
	// The published bundle pauses 2 to 5 seconds after every action. These
	// runs shorten the pause; the gate above runs the published timing.
	const built = await buildPageshim({
		connector: "x_browser",
		outfile: join(out, "x_browser-paths.js"),
		extraDefines: { PAGESHIM_X_ACTION_DELAY_MS: "300" },
	});
	// Every GraphQL request the synthetic web app makes, as Operation@cursor.
	const observed = (options = {}) => {
		const requests = [];
		const resolve = makeResolver({
			...options,
			graphql: (request) => {
				requests.push(
					request.cursor
						? `${request.operation}@${request.cursor}`
						: request.operation,
				);
				return options.graphql?.(request);
			},
		});
		return { requests, fixtures: { ...c.fixtures, resolve } };
	};
	const ids = (scope) => (scope?.records ?? []).map((record) => record.id);
	let states;

	await t.test("a first run saves a cursor of post ids for each list", async () => {
		const { fixtures, requests } = observed();
		const r = await runHarness({ bundle: built.outfile, fixtures, scopes: c.scopes });
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.deepEqual(r.result.errors, []);
		assert.deepEqual(r.result.exportSummary, c.exportSummary);
		assert.deepEqual(Object.keys(r.result["x.posts"]), ["records"]);
		assert.ok(
			r.result["x.posts"].records.every(
				(post) => post.author_handle === "sample_owner",
			),
			"only the owner's own posts are saved",
		);
		assert.deepEqual(ids(r.result["x.likes"]), [
			"1990000000000000301",
			"1980000000000000302",
			"1990000000000000303",
			"1970000000000000304",
			"1960000000000000305",
		]);
		assert.deepEqual(Object.keys(r.states).sort(), [
			"x.bookmarks",
			"x.likes",
			"x.posts",
		]);
		assert.deepEqual(r.states["x.bookmarks"], {
			owner_id: "1900000000000000001",
			head_ids: ["1990000000000000401", "1950000000000000402"],
			requested_since: null,
			requested_until: null,
			history: {
				bookmarks: {
					resume_after_id: "1950000000000000402",
					complete: true,
				},
			},
		});
		// Scrolling made the app ask for the later pages of likes.
		assert.ok(requests.includes("Likes@synthetic-likes-bottom-1"));
		assert.ok(requests.includes("Likes@synthetic-likes-bottom-2"));
		assert.ok(
			!r.log.some((line) => /19\d{17}|sample_owner/.test(line)),
			"ids and handles must not appear in logs",
		);
		states = r.states;
	});

	await t.test("a later run stops after a few collected posts and reads no further page", async () => {
		const { fixtures, requests } = observed();
		const r = await runHarness({
			bundle: built.outfile,
			fixtures,
			scopes: c.scopes,
			initialState: states,
		});
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.deepEqual(r.result.errors, []);
		// The profile is current state; no list has anything new.
		assert.equal(r.result["x.profile"].records.length, 1);
		for (const scope of ["x.posts", "x.likes", "x.bookmarks"])
			assert.equal(r.result[scope], undefined, scope);
		// An old post liked again can stand on top, so the run looks at four
		// posts it knows. They reach into the second page, not the third.
		assert.deepEqual(
			requests.filter((request) => request.startsWith("Likes")),
			["Likes", "Likes@synthetic-likes-bottom-1"],
		);
	});

	await t.test("a later run on the thin host sends each unchanged list as an empty scope", async () => {
		const { fixtures } = observed();
		const r = await runHarness({
			bundle: built.outfile,
			fixtures,
			scopes: c.scopes,
			initialState: states,
			resultStreaming: true,
			resultSpoolDirectory: join(out, "x_browser-later-thin-host"),
		});
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.equal(r.streamResult.completed, true);
		assert.deepEqual(r.streamDone.errors, []);
		for (const scope of ["x.posts", "x.likes", "x.bookmarks"])
			assert.deepEqual(
				JSON.parse(await readFile(r.streamScopeFiles[scope], "utf8")),
				{ records: [] },
				scope,
			);
	});

	await t.test("a list cut by the per-run budget keeps its checkpoint and the next run resumes below it", async () => {
		const capped = await buildPageshim({
			connector: "x_browser",
			outfile: join(out, "x_browser-budget.js"),
			extraDefines: {
				PAGESHIM_X_ACTION_DELAY_MS: "300",
				PAGESHIM_X_VIEW_POST_CAP: "3",
			},
		});
		const allLikes = [
			"1990000000000000301",
			"1980000000000000302",
			"1990000000000000303",
			"1970000000000000304",
			"1960000000000000305",
		];
		const { fixtures } = observed();
		const first = await runHarness({
			bundle: capped.outfile,
			fixtures,
			scopes: ["x.likes"],
		});
		assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
		assertCleanRun(first);
		assert.deepEqual(ids(first.result["x.likes"]), allLikes.slice(0, 3));
		// The cut is reported as a partial list, and its checkpoint is kept
		// because the stop is a _deferred retry_by_runtime skip.
		assert.deepEqual(first.result.errors.map((e) => e.scope), ["x.likes"]);
		assert.equal(first.result.errors[0].errorClass, "partial");
		assert.deepEqual(Object.keys(first.states), ["x.likes"]);
		const second = await runHarness({
			bundle: capped.outfile,
			fixtures: observed().fixtures,
			scopes: ["x.likes"],
			initialState: first.states,
		});
		assert.deepEqual(second.ret, { ok: true }, second.log.slice(-20).join("\n"));
		assertCleanRun(second);
		// Run 2 continues below run 1's last post: no repeats, nothing skipped.
		assert.deepEqual(ids(second.result["x.likes"]), allLikes.slice(3));
		assert.deepEqual(second.result.errors, []);
	});

	await t.test("an old shell without initialState does not receive STATE", async () => {
		const { fixtures } = observed();
		const r = await runHarness({
			bundle: built.outfile,
			fixtures,
			scopes: ["x.bookmarks"],
			supportsStateArgument: false,
		});
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.equal(r.result["x.bookmarks"].records.length, 2);
		assert.deepEqual(r.stateMessages, []);
	});

	await t.test("HTTP 429 stops the run at once: partial, records kept, cursor not moved", async () => {
		const { fixtures, requests } = observed({
			graphql: ({ operation, cursor }) =>
				operation === "Likes" && cursor === "synthetic-likes-bottom-1"
					? {
							status: 429,
							contentType: "application/json",
							body: '{"errors":[{"code":88,"message":"Synthetic: rate limit exceeded."}]}',
						}
					: undefined,
		});
		const r = await runHarness({ bundle: built.outfile, fixtures, scopes: c.scopes });
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.equal(r.data.error, undefined);
		assert.match(r.data.status, /^Partial: 12 items/);
		// The first page of likes, read before X refused, is kept.
		assert.equal(r.result["x.likes"].records.length, 3);
		assert.equal(r.result["x.bookmarks"].records.length, 2);
		assert.equal(r.result.errors.length, 1, JSON.stringify(r.result.errors));
		const [error] = r.result.errors;
		assert.equal(error.scope, "x.likes");
		assert.equal(error.errorClass, "partial");
		assert.equal(error.disposition, "degraded");
		assert.match(error.reason, /HTTP 429/);
		// The refused request is the last one: no retry, no further page.
		assert.equal(requests.at(-1), "Likes@synthetic-likes-bottom-1");
		assert.deepEqual(Object.keys(r.states).sort(), ["x.bookmarks", "x.posts"]);
	});

	await t.test("an error body on the first list stops the run before the others", async () => {
		const { fixtures, requests } = observed({
			profileBeforeOriginals: true,
			graphql: ({ operation }) =>
				operation === "UserOriginalsTimeline"
					? {
							status: 200,
							contentType: "application/json",
							body: '{"errors":[{"code":88,"message":"Synthetic: rate limit exceeded."}]}',
						}
					: undefined,
		});
		const r = await runHarness({ bundle: built.outfile, fixtures, scopes: c.scopes });
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.match(r.data.status, /^Partial: 0 items/);
		assert.equal(r.result["x.profile"].records.length, 1);
		assert.ok(requests.includes("UserOriginalsTimeline"));
		assert.deepEqual(
			r.result.errors.map((error) => [error.scope, error.disposition]),
			[
				["x.posts", "omitted"],
				["x.bookmarks", "omitted"],
				["x.likes", "omitted"],
			],
		);
		assert.ok(!requests.some((request) => /^(Bookmarks|Likes|UserReplies)/.test(request)));
		assert.deepEqual(r.states, {});
	});

	await t.test("narrow layout: a link named Profile and the history fallback open each view", async () => {
		const { fixtures } = observed({ sidebar: false });
		const r = await runHarness({ bundle: built.outfile, fixtures, scopes: c.scopes });
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.deepEqual(r.result.errors, []);
		assert.deepEqual(r.result.exportSummary, c.exportSummary);
	});

	await t.test("a posts range keeps posts in range and reports the lists that cannot take one", async () => {
		const { fixtures, requests } = observed();
		const time_range = { since: "2026-10-03T00:00:00Z" };
		const r = await runHarness({
			bundle: built.outfile,
			fixtures,
			scopes: [
				{ name: "x.posts", time_range },
				{ name: "x.likes", time_range },
			],
		});
		assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
		assertCleanRun(r);
		assert.deepEqual(ids(r.result["x.posts"]), [
			"1990000000000000105",
			"1990000000000000104",
			"1990000000000000103",
			"1990000000000000202",
		]);
		assert.equal(r.result["x.likes"], undefined);
		assert.equal(r.result.errors.length, 1, JSON.stringify(r.result.errors));
		assert.equal(r.result.errors[0].scope, "x.likes");
		// The likes list was never opened.
		assert.ok(!requests.some((request) => request.startsWith("Likes")));
	});
});

test("discord_browser: the session token never crosses the bridge", {
	timeout: 180_000,
}, async () => {
	const {
		pageshimCase: c,
		apiRequests,
		reset,
		SYNTHETIC_SUPER_PROPERTIES,
		SYNTHETIC_TOKEN,
	} = await import("./fixtures/discord_browser.mjs");
	reset();
	const built = await buildPageshim({
		connector: "discord_browser",
		outfile: join(out, "discord_browser-token.js"),
	});
	const bridge = [];
	const run = await runHarness({
		bundle: built.outfile,
		fixtures: c.fixtures,
		scopes: c.scopes,
		timerScale: 0.01,
		gotoDelayMs: 100,
		observeBridge: (method, args, result) =>
			bridge.push(JSON.stringify([method, args, result]) ?? ""),
	});
	assert.deepEqual(run.ret, { ok: true }, run.log.slice(-20).join("\n"));
	assertCleanRun(run);
	assert.deepEqual(run.result.errors, []);
	assert.deepEqual(run.result.exportSummary, c.exportSummary);
	// The fixture answers 401 without the client's headers, so a complete
	// result means the page reused them.
	const outside = JSON.stringify([
		bridge,
		run.result,
		run.states,
		run.stateMessages,
		run.data,
		run.log,
	]);
	assert.ok(bridge.some((call) => call.startsWith('["evaluate"')));
	for (const secret of [SYNTHETIC_TOKEN, SYNTHETIC_SUPER_PROPERTIES])
		assert.equal(outside.includes(secret), false);
	// A linked account's access token is dropped in the page.
	assert.equal(outside.includes("synthetic-third-party-token"), false);
	// The connector's own requests are GET only, and no direct-message
	// endpoint. The stand-in client's own requests, sent when the page moves
	// to Shop and back, are set aside; its settings PATCH is the client's own
	// write, an accepted side effect per the product owner's 2026-10-09
	// decision.
	const clientOwn = /^(PATCH \/users\/@me\/settings-proto\/1|GET \/collectibles-categories)$/;
	assert.equal(apiRequests.filter((r) => clientOwn.test(r)).length, 4);
	const guilds = run.result["discord.servers"].records.map((r) => r.id);
	const owner = run.result["discord.profile"].records[0].id;
	const search = (id) =>
		`GET /guilds/${id}/messages/search?author_id=${owner}&sort_by=timestamp&sort_order=desc&include_nsfw=true&offset=0`;
	assert.deepEqual(apiRequests.filter((r) => !clientOwn.test(r)), [
		"GET /users/@me",
		"GET /users/@me/guilds",
		"GET /users/@me/connections",
		...guilds.map(search),
	]);
	assert.equal(run.calls.httpFetch, undefined, "no request from the host");
});

test("discord_browser: saved STATE stops each server at the collected messages", {
	timeout: 180_000,
}, async () => {
	const { pageshimCase: c, reset } = await import(
		"./fixtures/discord_browser.mjs"
	);
	reset();
	const built = await buildPageshim({
		connector: "discord_browser",
		outfile: join(out, "discord_browser-state.js"),
	});
	const run = (initialState) =>
		runHarness({
			bundle: built.outfile,
			fixtures: c.fixtures,
			scopes: c.scopes,
			initialState,
			timerScale: 0.01,
			gotoDelayMs: 100,
		});
	const first = await run({});
	assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
	assert.equal(first.result["discord.messages"].records.length, 2);
	const cursor = first.states["discord.messages"];
	assert.equal(cursor.queue.length, 2);
	assert.equal(
		cursor.servers[cursor.queue[0]].newest_id,
		first.result["discord.messages"].records[0].id,
	);
	// STATE holds ids only.
	assert.match(JSON.stringify(cursor), /^[\[\]{}",:0-9a-z_]+$/);

	const second = await run(first.states);
	assert.deepEqual(second.ret, { ok: true }, second.log.slice(-20).join("\n"));
	assertCleanRun(second);
	assert.deepEqual(second.result.errors, []);
	// Recent messages are read again for edits; the position does not move.
	assert.deepEqual(
		second.result["discord.messages"].records.map((r) => r.id),
		first.result["discord.messages"].records.map((r) => r.id),
	);
	assert.deepEqual(second.states["discord.messages"].servers, cursor.servers);
	assert.equal(second.result["discord.profile"].records.length, 1);
});

test("discord_browser: a run that stops at its server limit resumes from the saved queue on PageShim", {
	timeout: 180_000,
}, async () => {
	const { pageshimCase: c, apiRequests, configure, reset } = await import(
		"./fixtures/discord_browser.mjs"
	);
	reset();
	// Two fixture servers and 28 more: five more than one run searches (25).
	configure({ extraGuilds: 28 });
	try {
		const built = await buildPageshim({
			connector: "discord_browser",
			outfile: join(out, "discord_browser-resume.js"),
		});
		let runNumber = 0;
		const run = (initialState) => {
			apiRequests.length = 0;
			return runHarness({
				bundle: built.outfile,
				fixtures: c.fixtures,
				scopes: c.scopes,
				initialState,
				timerScale: 0.01,
				gotoDelayMs: 100,
				resultStreaming: true,
				resultSpoolDirectory: join(out, `discord_browser-resume-${++runNumber}`),
			});
		};
		const searched = () =>
			apiRequests
				.map((line) => /^GET \/guilds\/(\d+)\/messages\/search/.exec(line)?.[1])
				.filter(Boolean)
				.filter((id, index, all) => all.indexOf(id) === index);
		const first = await run(undefined);
		assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
		const firstSearched = searched();
		assert.equal(firstSearched.length, 25);
		const messagesError = first.streamDone.errors.find((e) => e.scope === "discord.messages");
		assert.equal(messagesError?.code, "discord_run_limit_deferred");
		assert.deepEqual(messagesError.recovery_hint, { action: "retry_by_runtime", retryable: true });
		const cursor = first.states["discord.messages"];
		assert.ok(cursor, "the limit stop must keep the server queue on the phone host");
		assert.equal(cursor.queue.length, 30);
		const second = await run(first.states);
		assert.deepEqual(second.ret, { ok: true }, second.log.slice(-20).join("\n"));
		const secondSearched = searched();
		assert.deepEqual(
			secondSearched.slice(0, 5),
			cursor.queue.filter((id) => !firstSearched.includes(id)),
			"run 2 must start with the servers run 1 never reached",
		);
		assert.ok(
			secondSearched.slice(0, 5).every((id) => !firstSearched.includes(id)),
			"run 2 must not search run 1's servers first",
		);
		const after = second.states["discord.messages"];
		assert.ok(after, "run 2 saves the queue it advanced");
		assert.notDeepEqual(after.queue, cursor.queue);
		assert.equal(Object.keys(after.servers).length, 30, "the two initial runs must establish every server cursor");

		// A later sync is still partial if a *previously* covered server is skipped now.
		const changedServer = after.queue.at(-1);
		assert.ok(changedServer);
		configure({ newMessageGuild: changedServer });
		const third = await run(second.states);
		assert.deepEqual(third.ret, { ok: true }, third.log.slice(-20).join("\n"));
		const thirdSearched = searched();
		assert.equal(thirdSearched.length, 25);
		assert.equal(thirdSearched.includes(changedServer), false);
		const deferred = third.streamDone.errors.find((e) => e.scope === "discord.messages");
		assert.equal(deferred?.code, "discord_run_limit_deferred");
		assert.deepEqual(deferred.recovery_hint, { action: "retry_by_runtime", retryable: true });
		const deferredCursor = third.states["discord.messages"];
		assert.ok(deferredCursor);
		assert.deepEqual(deferredCursor.servers[changedServer], after.servers[changedServer]);
		const fourth = await run(third.states);
		assert.deepEqual(fourth.ret, { ok: true }, fourth.log.slice(-20).join("\n"));
		assert.ok(searched().slice(0, 5).includes(changedServer));
		assert.notDeepEqual(fourth.states["discord.messages"]?.servers[changedServer], after.servers[changedServer]);
	} finally {
		reset();
	}
});

test("discord_browser: an idle client ends the run with nothing read", {
	timeout: 180_000,
}, async () => {
	const { pageshimCase: c, apiRequests, configure, reset } = await import(
		"./fixtures/discord_browser.mjs"
	);
	reset();
	configure({ clientSendsRequests: false });
	try {
		const built = await buildPageshim({
			connector: "discord_browser",
			outfile: join(out, "discord_browser-idle.js"),
		});
		const run = await runHarness({
			bundle: built.outfile,
			fixtures: c.fixtures,
			scopes: c.scopes,
			timerScale: 0.01,
			gotoDelayMs: 100,
		});
		assert.deepEqual(run.ret, { ok: true }, run.log.slice(-20).join("\n"));
		assertCleanRun(run);
		assert.deepEqual(apiRequests, []);
		assert.deepEqual(
			run.result.errors.map((e) => [e.scope, e.disposition]),
			c.scopes.map((scope) => [scope, "omitted"]),
		);
		for (const e of run.result.errors)
			assert.match(e.reason, /did not send a request of its own/);
		for (const scope of c.scopes) assert.equal(run.result[scope], undefined);
		assert.deepEqual(run.states, {});
	} finally {
		reset();
	}
});

test("discord_browser: a session that expires part way ends the run", {
	timeout: 180_000,
}, async () => {
	const { pageshimCase: c, apiRequests, configure, reset } = await import(
		"./fixtures/discord_browser.mjs"
	);
	reset();
	configure({ expireAfterRequests: 1 });
	try {
		const built = await buildPageshim({
			connector: "discord_browser",
			outfile: join(out, "discord_browser-expired.js"),
		});
		const run = await runHarness({
			bundle: built.outfile,
			fixtures: c.fixtures,
			scopes: c.scopes,
			timerScale: 0.01,
			gotoDelayMs: 100,
		});
		assert.deepEqual(run.ret, { ok: true }, run.log.slice(-20).join("\n"));
		assertCleanRun(run);
		// The profile is kept; the run stopped at the first 401.
		assert.equal(run.result["discord.profile"].records.length, 1);
		assert.deepEqual(
			apiRequests.filter((r) => r.startsWith("GET /users/")),
			[
				"GET /users/@me",
				"GET /users/@me/guilds",
			],
		);
		assert.deepEqual(
			run.result.errors.map((e) => [e.scope, e.errorClass]),
			["servers", "connections", "messages"].map((s) => [
				`discord.${s}`,
				"auth_failed",
			]),
		);
		assert.equal(run.calls.showBrowser, undefined, "no sign-in during a run");
	} finally {
		reset();
	}
});

test("oura_browser: API v2 replay preserves the legacy fields on PageShim", { timeout: 180_000 }, async () => {
  const { pageshimCase: c, FIXTURE_DAY } = await import("./fixtures/oura_browser.mjs");
  const built = await buildPageshim({ connector: "oura_browser", outfile: join(out, "oura-v2-parity.js") });
  const r = await runHarness({ bundle: built.outfile, fixtures: c.fixtures, scopes: c.grants });
  assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
  assert.deepEqual(r.result.errors, []);
  assert.deepEqual(r.result.exportSummary, c.exportSummary);
  assert.equal(r.result["oura.sleep"].records.find((row) => row.record_type === "sleep_session").awake_time, 1200);
  assert.equal(r.result["oura.sleep"].records.find((row) => row.record_type === "daily_score").daily_sleep_timestamp, `${FIXTURE_DAY}T08:15:00+00:00`);
  assert.equal(r.result["oura.readiness"].records[0].timestamp, `${FIXTURE_DAY}T08:15:00+00:00`);
  assert.equal(r.result["oura.activity"].records[0].inactivity_alerts, 2);
  assert.deepEqual(Object.keys(r.states).sort(), c.scopes.slice().sort());
});

test("oura_browser: cached API token works after the portal cookie expires", { timeout: 180_000 }, async () => {
  const { pageshimCase: c, cachedTokenWithoutCookieFixtures } = await import("./fixtures/oura_browser.mjs");
  const built = await buildPageshim({ connector: "oura_browser", outfile: join(out, "oura-v2-cached-token.js") });
  const r = await runHarness({ bundle: built.outfile, fixtures: cachedTokenWithoutCookieFixtures, scopes: c.grants,
    loginAfterMs: Number.POSITIVE_INFINITY, loginWaitMs: 100 });
  assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
  assert.equal(r.calls.showBrowser, undefined, "a valid cached token needs no sign-in");
  assert.equal(r.data.error, undefined, r.log.slice(-20).join("\n"));
  assert.deepEqual(r.result.errors, []);
  assert.deepEqual(r.result.exportSummary, c.exportSummary);
});

test("oura_browser: a signed-out cached grant outage does not open mobile login", { timeout: 180_000 }, async () => {
  const { pageshimCase: c, cachedTokenWithoutCookieFixtures } = await import("./fixtures/oura_browser.mjs");
  const built = await buildPageshim({ connector: "oura_browser", outfile: join(out, "oura-v2-cached-outage.js") });
  const base = cachedTokenWithoutCookieFixtures;
  const fixtures = {
    ...base,
    resolve(raw) {
      if (new URL(raw).origin === "https://api.ouraring.com")
        return { status: 503, contentType: "application/json", body: JSON.stringify({ error: "unavailable" }) };
      return base.resolve(raw);
    },
  };
  const r = await runHarness({ bundle: built.outfile, fixtures, scopes: c.scopes,
    loginAfterMs: Number.POSITIVE_INFINITY, loginWaitMs: 100 });
  assert.equal(r.calls.showBrowser, undefined, "an outage must not open interactive login");
  assert.equal(r.calls.promptUser, undefined, "an outage must not prompt for credentials");
  assert.match(r.data.error ?? "", /oura_token_unverifiable/);
  assert.equal(r.result?.errors[0]?.code, "oura_token_unverifiable");
  assert.deepEqual(r.result?.errors[0]?.recovery_hint, { action: "retry_by_runtime", retryable: true });
  assert.deepEqual(r.states, {});
});

test("oura_browser: an unproven API v2 page upserts read rows without STATE on both hosts", { timeout: 180_000 }, async () => {
  const { pageshimCase: c, resolveFixture, FIXTURE_RANGE } = await import("./fixtures/oura_browser.mjs");
  const built = await buildPageshim({ connector: "oura_browser", outfile: join(out, "oura-v2-partial.js") });
  const resolve = (raw) => {
    const response = resolveFixture(raw);
    if (new URL(raw).pathname.endsWith("/daily_sleep")) {
      const body = JSON.parse(response.body);
      delete body.next_token;
      return { ...response, body: JSON.stringify(body) };
    }
    return response;
  };
  for (const resultStreaming of [false, true]) {
    const r = await runHarness({ bundle: built.outfile, fixtures: { ...c.fixtures, resolve },
      // The walk starts at the oldest day and stops at the first chunk it cannot prove, so the
      // grant must cover the fixture's day for rows to be read before that stop.
      scopes: [{ name: "oura.sleep", time_range: FIXTURE_RANGE }], resultStreaming,
      resultSpoolDirectory: join(out, "oura-v2-partial-" + resultStreaming) });
    assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
    const result = resultStreaming ? r.streamDone : r.result;
    assert.ok(result.exportSummary.count > 0);
    assert.equal(result.errors[0].errorClass, "partial");
    assert.match(result.errors[0].reason, /did not finish reading this date range/);
    assert.deepEqual(r.stateMessages, []);
    assert.deepEqual(r.states, {});
    assert.match(r.data.status, /^Partial:/);
  }
});

test("oura_browser: explicit ranges beyond 90 days fetch to the exclusive end", { timeout: 180_000 }, async () => {
  const { pageshimCase: c, recordingDailyFixture } = await import("./fixtures/oura_browser.mjs");
  const built = await buildPageshim({ connector: "oura_browser", outfile: join(out, "oura-v2-range.js") });
  const fixture = recordingDailyFixture();
  const r = await runHarness({ bundle: built.outfile, fixtures: { ...c.fixtures, resolve: fixture.resolve },
    scopes: [{ name: "oura.sleep", time_range: { since: "2020-01-01", until: "2020-04-02" } }] });
  assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
  assert.deepEqual(r.result.errors, []);
  assert.equal(r.result["oura.sleep"].records.length, 92);
  assert.ok(fixture.windows.some((window) => window.start === "2020-01-01"));
  // The access probe asks for one recent day; the reads themselves stay inside the range.
  const read = fixture.windows.filter((window) => window.start < "2021-01-01");
  assert.equal(read.map((window) => window.end).sort().at(-1), "2020-04-02");
  assert.equal(r.states["oura.sleep"].next_day, "2020-04-02");
});

test("oura_browser: a history longer than one run's budget resumes from the checkpoint instead of restarting on PageShim", { timeout: 180_000 }, async () => {
  const { pageshimCase: c, recordingDailyFixture } = await import("./fixtures/oura_browser.mjs");
  const built = await buildPageshim({ connector: "oura_browser", outfile: join(out, "oura-v2-resume.js") });
  const run = (initialState, label) => {
    const fixture = recordingDailyFixture();
    return runHarness({ bundle: built.outfile, fixtures: { ...c.fixtures, resolve: fixture.resolve },
      // Daily rows from 2020 to today need far more than the 48 history requests one run may make.
      scopes: [{ name: "oura.sleep", time_range: { since: "2020-01-01" } }], initialState,
      resultStreaming: true, resultSpoolDirectory: join(out, `oura-v2-resume-${label}`) }).then((r) => ({ r, fixture }));
  };
  const { r: first, fixture: firstFixture } = await run(undefined, "one");
  assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
  assert.equal(first.streamDone.errors[0].code, "oura_browser_window_deferred");
  assert.deepEqual(first.streamDone.errors[0].recovery_hint, { action: "retry_by_runtime", retryable: true });
  assert.match(first.data.status, /^Partial:/);
  const saved = first.states["oura.sleep"];
  assert.ok(saved, "the budget stop must keep the history checkpoint on the phone host");
  // The newest days come first; the checkpoint names the oldest day read, and the walk goes on before it.
  const oldestStart = (fixture) => fixture.windows.map((window) => window.start).sort()[0];
  assert.ok(saved.first_day > "2020-01-01" && saved.first_day < saved.next_day, JSON.stringify(saved));
  assert.equal(oldestStart(firstFixture), saved.first_day);
  const { r: second, fixture: secondFixture } = await run(first.states, "two");
  assert.deepEqual(second.ret, { ok: true }, second.log.slice(-20).join("\n"));
  const older = secondFixture.windows.filter((window) => window.start < saved.first_day);
  assert.equal(older.map((window) => window.end).sort().at(-1), saved.first_day, "run 2 must go on where run 1 stopped");
  const firstHistory = firstFixture.windows.filter((window) => window.start < "2026-01-01").map((window) => window.start);
  assert.ok(!secondFixture.windows.some((window) => firstHistory.includes(window.start)), "run 2 must not read run 1's history again");
  assert.equal(second.states["oura.sleep"].first_day, oldestStart(secondFixture));
  assert.ok(second.states["oura.sleep"].first_day < saved.first_day);
});

test("icloud_notes: owner-bound profile, browser decompression and state replay", { timeout: 120_000 }, async () => {
	const { pageshimCase: c, bodyText } = await import("./fixtures/icloud_notes.mjs");
	const manifest = JSON.parse(readFileSync(
		new URL("../../connectors/icloud_notes/manifest.json", import.meta.url), "utf8",
	));
	assert.deepEqual(c.scopes, ["profile", "notes", "folders"].map(
		(stream) => `${manifest.mobile.pageshim.scope_prefix}.${stream}`,
	));
	const built = await buildPageshim({ connector: "icloud_notes", outfile: join(out, "icloud_notes.js") });
	const evaluateSizes = [];
	const run = (options = {}) => runHarness({
		bundle: built.outfile, fixtures: c.fixtures, scopes: c.scopes,
		observeBridge: (method, args) => { if (method === "evaluate") evaluateSizes.push(args[0].length); },
		gotoDelayMs: 0, loginWaitMs: 1000, ...options,
	});
	const first = await run();
	assertCleanRun(first);
	assert.equal(first.data.error, undefined, JSON.stringify(first.result?.errors));
	
	assert.deepEqual(first.result.requestedScopes, c.scopes);
	assert.deepEqual(first.result["icloud_notes.profile"].records, [{ id: "12345", user_name: "Synthetic Owner" }]);
	assert.equal(first.result["icloud_notes.notes"].records.length, 3);
	for (const row of first.result["icloud_notes.notes"].records) {
		assert.equal(row.text_content, bodyText);
		assert.equal(row.folder_name, "Work");
	}
	assert.equal(first.calls.httpFetch, undefined, "CloudKit must use credentialed page fetch");
	assert.deepEqual(Object.keys(first.states).sort(), [...c.scopes].sort());
	const replay = await run({ initialState: first.states });
	assertCleanRun(replay);
	assert.deepEqual(replay.result.errors, []);
	assert.equal(replay.result.exportSummary.count, 0);
	assert.deepEqual(replay.states, first.states);
	const rejected = await run({ failResultWrite: true });
	assert.deepEqual(rejected.states, {}, "unaccepted result must not commit STATE");
	const oldHost = await run({ supportsStateArgument: false });
	assertCleanRun(oldHost);
	assert.deepEqual(oldHost.states, {});
	assert.ok(evaluateSizes.length > 0 && Math.max(...evaluateSizes) <= 65_536);
});


test("icloud_notes: readiness location failures are bounded and recover on the PageShim host", { timeout: 180_000 }, async (t) => {
	const { pageshimCase: c } = await import("./fixtures/icloud_notes.mjs");
	const built = await buildPageshim({ connector: "icloud_notes", outfile: join(out, "icloud-location-base.js") });
	const source = readFileSync(built.outfile, "utf8");
	for (const locationRead of [1, 2, 3, 4]) {
		for (const failure of ["pending", "destroyed", "navigation"]) {
			await t.test(`location ${locationRead}: ${failure}`, async () => {
				// Inject only at the host bridge boundary, leaving the production
				// collector and PageShim facade unchanged. The session probe owns
				// the first two tagged reads; readiness starts with the third.
				const bundle = join(out, `icloud-location-${locationRead}-${failure}.js`);
				writeFileSync(bundle, `
const locationHost = page;
let locationReads = 0;
let readinessProbes = 0;
let locationFailed = false;
page = new Proxy(locationHost, {
	get(target, key) {
		if (key !== "evaluate") return target[key];
		return async (code) => {
			if (code.includes("icloud-notes-location")) {
				locationReads++;
				if (locationReads >= 2 + ${locationRead} &&
					(${JSON.stringify(failure)} === "pending" || !locationFailed)) {
					locationFailed = true;
					await target.setData("locationFixtureReads", locationReads - 2);
					if (${JSON.stringify(failure)} === "pending") return new Promise(() => {});
					return { type: "error", message: "Execution context was destroyed, most likely because of a navigation" };
				}
				if (locationFailed && ${JSON.stringify(failure)} === "navigation") {
					return { type: "value", value: "https://www.icloud.com/mail" };
				}
			}
			const result = await target.evaluate(code);
			if (code.includes("error-page") && ++readinessProbes === 1 && ${locationRead} === 4) {
				return { type: "value", value: { ...result.value, readyState: "loading" } };
			}
			return result;
		};
	},
});
` + source);
				const started = Date.now();
				const r = await runHarness({
					bundle, fixtures: c.fixtures, scopes: c.scopes,
					gotoDelayMs: 0, loginWaitMs: 1000,
					// Accelerate only the fixture's timers, not production constants.
					timerScale: failure === "pending" ? 0.02 : 1,
				});
				assert.deepEqual(r.ret, { ok: true }, r.log.slice(-20).join("\n"));
				assertCleanRun(r);
				assert.ok(r.data.locationFixtureReads >= locationRead, "fault must hit readiness, after session probing");
				if (failure === "destroyed") {
					assert.equal(r.data.error, undefined);
					assert.deepEqual(r.result.errors, []);
					assert.equal(r.result.exportSummary.count, 5);
					assert.equal(r.calls.goto, locationRead === 4 ? 1 : 2, "recover only after a fresh Notes route check");
				} else {
					assert.match(r.data.error, failure === "pending" ? /icloud_readiness_exhausted/ : /icloud_wrong_page/);
					assert.deepEqual(r.states, {});
					assert.equal(r.calls.goto, 1, "no recovery navigation without a readable Notes route");
					assert.equal(r.result.exportSummary.count, 0);
					if (failure === "pending") {
						assert.ok(Date.now() - started < 20_000, "never-settling locations must terminate within a bounded fixture");
					}
				}
			});
		}
	}
});
test("icloud_notes: overlap outcomes and recovery survive the built collector host boundary", { timeout: 120_000 }, async () => {
	const { pageshimCase: c } = await import("./fixtures/icloud_notes.mjs");
	const built = await buildPageshim({ connector: "icloud_notes", outfile: join(out, "icloud-overlap.js") });
	for (const mode of ["identical", "conflicting", "duplicate-only"]) {
		for (const resultStreaming of [false, true]) {
			let noteCalls = 0;
			const fixtures = { ...c.fixtures, resolve(url, request) {
				const response = c.fixtures.resolve(url, request);
				if (!url.includes("/records/query")) return response;
				const rows = JSON.parse(response.body).records;
				const overlap = structuredClone(rows[0]);
				if (mode === "conflicting") overlap.fields.TitleEncrypted.value = Buffer.from("New revision").toString("base64");
				noteCalls++;
				const records = noteCalls === 1 ? [rows[0]] : noteCalls === 2 ? mode === "duplicate-only" ? [overlap] : [overlap, rows[1]] : [rows[2]];
				return { ...response, body: JSON.stringify({ records, ...(noteCalls < 3 ? { continuationMarker: `page-${noteCalls + 1}` } : {}) }) };
			} };
			const run = await runHarness({ bundle: built.outfile, fixtures, scopes: c.scopes, resultStreaming,
				gotoDelayMs: 0, loginWaitMs: 1000, resultSpoolDirectory: join(out, `icloud-overlap-${mode}-${resultStreaming}`) });
			assertCleanRun(run);
			assert.equal(run.data.error, undefined);
			assert.equal(noteCalls, mode === "identical" ? 3 : 2);
			const done = resultStreaming ? run.streamDone : run.result;
			const notes = resultStreaming ? JSON.parse(readFileSync(run.streamScopeFiles["icloud_notes.notes"], "utf8")) : run.result["icloud_notes.notes"];
			assert.equal(notes.records.length, mode === "identical" ? 3 : mode === "conflicting" ? 2 : 1);
			assert.match(run.data.status, mode === "identical" ? /^Complete!/ : /^Partial:/);
			if (mode === "identical") {
				assert.deepEqual(done.errors, []);
				assert.ok(run.states["icloud_notes.notes"]);
			} else {
				const error = done.errors.find(error => error.scope === "icloud_notes.notes");
				assert.equal(error.code, "stream_collection_failed");
				assert.deepEqual(error.recovery_hint, { action: "retry_by_runtime", retryable: true });
				assert.equal(run.states["icloud_notes.notes"], undefined);
			}
			assert.ok(run.states["icloud_notes.folders"]);
			assert.ok(run.states["icloud_notes.profile"]);
		}
	}
});

test("icloud_notes: failed continuation preserves readable rows and never checkpoints notes", { timeout: 120_000 }, async () => {
	const { pageshimCase: c } = await import("./fixtures/icloud_notes.mjs");
	const built = await buildPageshim({ connector: "icloud_notes", outfile: join(out, "icloud_notes-partial.js") });
	let noteCalls = 0;
	const fixtures = { ...c.fixtures, resolve(url, request) {
		const response = c.fixtures.resolve(url, request);
		if (!url.includes("/records/query")) return response;
		noteCalls++;
		return noteCalls === 1
			? { ...response, body: JSON.stringify({ ...JSON.parse(response.body), continuationMarker: "next" }) }
			: { ...response, status: 500, body: JSON.stringify({ error: "synthetic failure" }) };
	} };
	const r = await runHarness({ bundle: built.outfile, fixtures, scopes: c.scopes, gotoDelayMs: 0, loginWaitMs: 1000 });
	assertCleanRun(r);
	assert.equal(r.result["icloud_notes.notes"].records.length, 3);
	assert.ok(r.result.errors.some(error => error.scope === "icloud_notes.notes"));
	assert.match(r.data.status, /^Partial:/);
	assert.equal(r.states["icloud_notes.notes"], undefined);
	assert.ok(r.states["icloud_notes.profile"]);
	assert.ok(r.states["icloud_notes.folders"]);
});

test("icloud_notes: incomplete inventories retain recovery hints without checkpointing", { timeout: 180_000 }, async () => {
	const { pageshimCase: c } = await import("./fixtures/icloud_notes.mjs");
	const built = await buildPageshim({ connector: "icloud_notes", outfile: join(out, "icloud_notes-recovery.js") });
	for (const [status, action, retryable] of [
		[429, "retry_by_runtime", true], [503, "retry_by_runtime", true],
		[401, "manual_action_required", false], [403, "manual_action_required", false],
		[200, "not_retriable", false],
	]) {
		for (const resultStreaming of [false, true]) {
			const fixtures = { ...c.fixtures, resolve(url, request) {
				const response = c.fixtures.resolve(url, request);
				if (!url.includes("/changes/zone")) return response;
				return { ...response, status, body: JSON.stringify(status === 200 ? { zones: [{ records: [{ recordType: "Folder" }], moreComing: false }] } : { error: "synthetic failure" }) };
			} };
			const r = await runHarness({ bundle: built.outfile, fixtures, scopes: c.scopes,
				gotoDelayMs: 0, loginWaitMs: 1000, resultStreaming,
				resultSpoolDirectory: join(out, `icloud-recovery-${status}-${resultStreaming}`) });
			assertCleanRun(r);
			assert.deepEqual(r.ret, { ok: true });
			// The stacked portable-failure change makes rejected authentication a
			// run-level failure. It must not turn back into a scoped retry.
			if (status === 401 || status === 403) {
				assert.match(r.data.error, /^icloud_auth_failed:/);
				assert.doesNotMatch(r.data.status, /^(Complete!|Partial:)/);
				assert.deepEqual(r.states, {});
				assert.deepEqual(r.stateMessages, []);
				if (resultStreaming) assert.equal(r.streamDone, null);
				else {
					assert.deepEqual(r.result.errors.map(error => [error.errorClass, error.disposition]), [["auth_failed", "fatal"]]);
					assert.equal(r.result.errors[0].code, "icloud_auth_failed");
					assert.deepEqual(r.result.errors[0].recovery_hint, { action, retryable });
				}
				continue;
			}
			const errors = resultStreaming ? r.streamDone.errors : r.result.errors;
			for (const scope of ["icloud_notes.folders", "icloud_notes.notes"]) {
				const error = errors.find(error => error.scope === scope);
				assert.equal(error?.code, "stream_collection_failed", `${status}: ${scope}`);
				assert.deepEqual(error?.recovery_hint, { action, retryable }, `${status}: ${scope}`);
				assert.equal(r.states[scope], undefined, `${status}: no checkpoint for ${scope}`);
			}
		}
	}
});

test("icloud_notes: thin host commits all streams only after accepted completion", { timeout: 120_000 }, async () => {
 const { pageshimCase: c } = await import("./fixtures/icloud_notes.mjs");
 const built = await buildPageshim({ connector: "icloud_notes", outfile: join(out, "icloud_notes-thin.js") });
 const run = (options = {}) => runHarness({
  bundle: built.outfile, fixtures: c.fixtures, scopes: c.scopes,
  resultStreaming: true, resultSpoolDirectory: join(out, "icloud-thin-" + Math.random()),
  gotoDelayMs: 0, loginWaitMs: 1000, ...options,
 });
 const first = await run();
 assertCleanRun(first);
 assert.equal(first.data.error, undefined);
 assert.equal(first.streamResult.completed, true);
 assert.deepEqual(first.streamDone.errors, []);
 assert.equal(first.streamDone.exportSummary.count, 5);
 assert.deepEqual(Object.keys(first.states).sort(), [...c.scopes].sort());
 const replay = await run({ initialState: first.states });
 assertCleanRun(replay);
 assert.deepEqual(replay.streamDone.errors, []);
 assert.equal(replay.streamDone.exportSummary.count, 0);
 assert.deepEqual(replay.states, first.states);
 for (const key of ["result:chunk", "result:done"]) {
  const rejected = await run({ resultStreamFailure: { key, ...(key === "result:chunk" ? { sequence: 0 } : {}) } });
  assertCleanRun(rejected);
  assert.ok(rejected.data.error);
  assert.deepEqual(rejected.states, {});
 }
});

test("youtube: verified empty history commits STATE only on a state-capable host", { timeout: 180_000 }, async () => {
	const { youtubeFixtures } = await import("./fixtures/youtube.mjs");
	const built = await buildPageshim({ connector: "youtube", outfile: join(out, "youtube-state.js") });
	for (const supportsStateArgument of [true, false]) {
		const run = await runHarness({ bundle: built.outfile, fixtures: youtubeFixtures,
			scopes: ["youtube.watch_history"], supportsStateArgument, initialState: { "youtube.watch_history": { complete: false } } });
		assert.deepEqual(run.ret, { ok: true });
		assertCleanRun(run);
		assert.deepEqual(run.result.errors, []);
		assert.deepEqual(run.result["youtube.watch_history"].records, []);
		if (supportsStateArgument) assert.equal(run.states["youtube.watch_history"].evidence, "youtube_page_data_empty");
		else assert.deepEqual(run.states, { "youtube.watch_history": { complete: false } });
	}
});

for (const kind of ["login-wall", "consent-wall", "evidence-mid-read", "session-mid-read"]) {
	test(`youtube: empty history rejects ${kind} on both hosts`, { timeout: 180_000 }, async () => {
		const fx = await import("./fixtures/youtube.mjs");
		const built = await buildPageshim({ connector: "youtube", outfile: join(out, `youtube-loss-${kind}.js`) });
		for (const resultStreaming of [false, true]) {
			const proofs = [];
			const batches = [];
			const prior = { "youtube.watch_history": { complete: true, backfill_anchor_id: "prior" } };
			const run = await runHarness({ bundle: built.outfile,
				fixtures: { ...fx.youtubeFixtures, resolve: raw => new URL(raw).pathname === "/feed/history"
					? fx.historyEvidenceLossFixture(kind) : fx.resolveFixture(raw) },
				scopes: ["youtube.watch_history"], initialState: structuredClone(prior), resultStreaming,
				resultSpoolDirectory: join(out, `youtube-loss-${kind}-${resultStreaming}`),
				observeBridge(method, args, reply) {
					if (method !== "evaluate" || reply?.type !== "value") return;
					reply = reply.value;
					if (!reply || typeof reply !== "object") return;
					if ("verifiedEmpty" in reply) proofs.push(reply);
					if ("totalRows" in reply) batches.push(reply);
				},
			});
			assertCleanRun(run);
			assert.deepEqual(run.ret, { ok: true });
			assert.ok(run.pageNavigations.includes("https://www.youtube.com/feed/history?hl=en"), "home authentication must succeed");
			const result = resultStreaming ? run.streamDone : run.result;
			const file = run.streamScopeFiles["youtube.watch_history"];
			const scope = resultStreaming ? (file ? JSON.parse(await readFile(file, "utf8")) : undefined)
				: run.result?.["youtube.watch_history"];
			assert.deepEqual(scope?.records ?? [], []);
			assert.equal(result?.exportSummary.count ?? 0, 0);
			assert.deepEqual(run.stateMessages, []);
			assert.deepEqual(run.states, prior);
			assert.ok(/^Partial:/.test(run.data.status ?? "") || Boolean(run.data.error), "loss must not report completion");
			if (kind.endsWith("mid-read")) {
				// First proof is real and positive; the row read then invalidates it.
				// Removing the final refresh/veto in pageshim.ts would emit STATE
				// from this stale proof and fail the state/status assertions above.
				assert.equal(proofs[0]?.verifiedEmpty, true);
				assert.equal(proofs[0]?.pageBlocked, false);
				assert.equal(batches.length, 1);
				assert.equal(batches[0].totalRows, 0);
				assert.equal(proofs.length, 2);
				assert.equal(proofs[1].verifiedEmpty, false);
			}
		}
	});
}

test("youtube: avatar click exposes owner identity and own-channel about navigation on both hosts", { timeout: 180_000 }, async () => {
	const fx = await import("./fixtures/youtube.mjs");
	const built = await buildPageshim({ connector: "youtube", outfile: join(out, "youtube-owner-profile.js") });
	for (const resultStreaming of [false, true]) for (const ownChannel of [false, true]) {
		const run = await runHarness({ bundle: built.outfile,
			fixtures: { ...fx.youtubeFixtures, resolve: ownChannel ? fx.ownChannelFixture : fx.resolveFixture },
			scopes: ["youtube.profile"], resultStreaming,
			resultSpoolDirectory: join(out, `youtube-profile-${resultStreaming}-${ownChannel}`) });
		assertCleanRun(run);
		assert.deepEqual(run.ret, { ok: true });
		assert.equal(run.data.error, undefined);
		assert.match(run.data.status, /^Complete!/);
		const result = resultStreaming ? run.streamDone : run.result;
		assert.deepEqual(result.errors, []);
		const scope = resultStreaming ? JSON.parse(await readFile(run.streamScopeFiles["youtube.profile"], "utf8"))
			: run.result["youtube.profile"];
		assert.equal(scope.records.length, 1);
		const owner = scope.records[0];
		assert.equal(owner.email, "synthetic@example.test");
		assert.equal(owner.id, ownChannel ? "UCsyntheticOwner" : "synthetic@example.test");
		if (ownChannel) {
			assert.deepEqual(run.pageNavigations.filter(url => url.includes("/@")), [
				"https://www.youtube.com/@synthetic-owner?hl=en", "https://www.youtube.com/@synthetic-owner/about?hl=en",
			]);
			assert.equal(owner.channel_id, "UCsyntheticOwner");
			assert.equal(owner.channel_url, "https://www.youtube.com/@synthetic-owner");
			assert.equal(owner.handle, "@synthetic-owner");
			assert.equal(owner.title, "Synthetic owner");
			assert.equal(owner.description, "Owner about-page description");
			assert.equal(owner.joined_at, "Jan 2, 2020");
			assert.equal(owner.country, "Canada");
			assert.equal(owner.subscriber_count, 123);
			assert.equal(owner.view_count, 456);
			assert.equal(owner.video_count, 7);
		} else {
			assert.equal(owner.channel_url, null);
			assert.equal(owner.channel_id, null);
		}
	}
});

for (const handlerOn of ["renderer", "anchor"]) test(`youtube: profile email comes from the Switch account view's own header on both hosts (handler on ${handlerOn})`, { timeout: 180_000 }, async () => {
	const fx = await import("./fixtures/youtube.mjs");
	const built = await buildPageshim({ connector: "youtube", outfile: join(out, `youtube-switch-email-${handlerOn}.js`) });
	for (const resultStreaming of [false, true]) {
		const run = await runHarness({ bundle: built.outfile,
			fixtures: { ...fx.youtubeFixtures, resolve: (raw) => fx.switchAccountEmailFixture(raw, handlerOn) },
			scopes: ["youtube.profile"], resultStreaming,
			resultSpoolDirectory: join(out, `youtube-switch-email-${handlerOn}-${resultStreaming}`) });
		assertCleanRun(run);
		assert.deepEqual(run.ret, { ok: true });
		const result = resultStreaming ? run.streamDone : run.result;
		assert.deepEqual(result.errors, []);
		const scope = resultStreaming ? JSON.parse(await readFile(run.streamScopeFiles["youtube.profile"], "utf8"))
			: run.result["youtube.profile"];
		assert.equal(scope.records.length, 1);
		assert.equal(scope.records[0].email, "synthetic@example.test");
		assert.equal(scope.records[0].id, "UCsyntheticOwner");
	}
});

const historyIds = (prefix, count) => Array.from({ length: count }, (_, index) => prefix.repeat(10) + index);
const historyRecordId = (id) => createHash("sha256").update("history|" + id).digest("hex").slice(0, 24);

test("youtube: history walks browse continuations to YouTube's own end and commits STATE on both hosts", { timeout: 180_000 }, async () => {
	const fx = await import("./fixtures/youtube.mjs");
	const built = await buildPageshim({ connector: "youtube", outfile: join(out, "youtube-history-walk.js") });
	const [first, second, third] = [historyIds("a", 3), historyIds("b", 2), historyIds("c", 1)];
	for (const resultStreaming of [false, true]) {
		const requests = [];
		const fixtures = fx.historyWalkFixtures({ first, firstToken: "t1", requests,
			pages: { t1: fx.historyBrowsePage(second, "t2"), t2: fx.historyBrowsePage(third) } });
		const run = await runHarness({ bundle: built.outfile, fixtures, scopes: ["youtube.watch_history"], resultStreaming,
			resultSpoolDirectory: join(out, `youtube-history-walk-${resultStreaming}`) });
		assert.deepEqual(run.ret, { ok: true });
		assertCleanRun(run);
		const result = resultStreaming ? run.streamDone : run.result;
		const scope = resultStreaming ? JSON.parse(await readFile(run.streamScopeFiles["youtube.watch_history"], "utf8")) : run.result["youtube.watch_history"];
		assert.deepEqual(result.errors, []);
		assert.match(run.data.status, /^Complete!/);
		assert.deepEqual(scope.records.map((row) => row.video_id), [...first, ...second, ...third]);
		assert.equal(scope.records[0].id, historyRecordId(first[0]));
		assert.deepEqual(requests.map((request) => request.token), ["t1", "t2"]);
		for (const request of requests) assert.match(request.authorization ?? "", /^SAPISIDHASH \d+_[0-9a-f]{40}$/);
		const state = run.states["youtube.watch_history"];
		assert.equal(state.complete, true);
		assert.equal(state.evidence, "youtube_history_browse_end");
		assert.equal(state.head_anchor_ids.length, 3);
		assert.ok(state.head_anchor_ids[0].startsWith(first[0] + "|"));
	}
});

for (const [kind, last] of [
	["http-error", 500],
	["signed-out", { ...(await import("./fixtures/youtube.mjs")).historyBrowsePage(historyIds("c", 1)), responseContext: { mainAppWebResponseContext: { loggedOut: true } } }],
	["unparsed-row", { ...(await import("./fixtures/youtube.mjs")).historyBrowsePage([]), onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [
		{ itemSectionRenderer: { contents: [{ lockupViewModel: { contentType: "LOCKUP_CONTENT_TYPE_VIDEO" } }] } }] } }] }],
	["repeated-token", (await import("./fixtures/youtube.mjs")).historyBrowsePage(historyIds("c", 1), "t1")],
]) {
	test(`youtube: history ${kind} keeps the rows read, without completion or checkpoint`, { timeout: 180_000 }, async () => {
		const fx = await import("./fixtures/youtube.mjs");
		const built = await buildPageshim({ connector: "youtube", outfile: join(out, `youtube-history-${kind}.js`) });
		const [first, second] = [historyIds("a", 3), historyIds("b", 2)];
		const prior = { "youtube.watch_history": { complete: true, backfill_anchor_id: "prior" } };
		for (const resultStreaming of [false, true]) {
			const fixtures = fx.historyWalkFixtures({ first, firstToken: "t1",
				pages: { t1: fx.historyBrowsePage(second, "t2"), t2: last } });
			const run = await runHarness({ bundle: built.outfile, fixtures, scopes: ["youtube.watch_history"], resultStreaming,
				resultSpoolDirectory: join(out, `youtube-history-${kind}-${resultStreaming}`), initialState: structuredClone(prior) });
			assert.deepEqual(run.ret, { ok: true });
			assertCleanRun(run);
			const result = resultStreaming ? run.streamDone : run.result;
			const scope = resultStreaming ? JSON.parse(await readFile(run.streamScopeFiles["youtube.watch_history"], "utf8")) : run.result["youtube.watch_history"];
			const saved = scope.records.map((row) => row.video_id);
			assert.deepEqual(saved.slice(0, 5), [...first, ...second]);
			assert.equal(result.errors.length, 1);
			assert.match(result.errors[0].reason, /inventory_not_proven_complete/);
			assert.equal(result.errors[0].errorClass, "partial");
			assert.match(run.data.status, /^Partial:/);
			assert.deepEqual(run.stateMessages, []);
			assert.deepEqual(run.states, prior);
		}
	});
}

// A history row's identity is the video and its watch date, which two
// watches can share. Rows a complete walk started with therefore never prove
// that a later run has reached old history: each run walks to YouTube's end.
for (const [kind, before, after] of [
	// [A] complete; A deleted, B watched, A watched again the same day.
	["deleted-and-rewatched", { first: ["aaaaaaaaaa0"] }, { first: ["aaaaaaaaaa0"], firstToken: "t1", pages: { t1: ["bbbbbbbbbb0"] } }],
	// Three same-day repeat watches rebuild the saved three-row head.
	["head-rebuilt-by-repeats", { first: historyIds("a", 3), firstToken: "t1", pages: { t1: historyIds("b", 1) } },
		{ first: historyIds("a", 3), firstToken: "t1", pages: { t1: historyIds("n", 2) } }],
	// The newest row was deleted and nothing was rewatched.
	["head-deleted", { first: historyIds("a", 4) }, { first: historyIds("a", 4).slice(1), firstToken: "t1", pages: { t1: historyIds("b", 1) } }],
]) {
	test(`youtube: a history run after a complete walk still reads to YouTube's end (${kind})`, { timeout: 180_000 }, async () => {
		const fx = await import("./fixtures/youtube.mjs");
		const built = await buildPageshim({ connector: "youtube", outfile: join(out, `youtube-history-again-${kind}.js`) });
		const fixturesFor = ({ first, firstToken, pages = {} }, requests = []) => fx.historyWalkFixtures({ first, firstToken, requests,
			pages: Object.fromEntries(Object.entries(pages).map(([token, ids]) => [token, fx.historyBrowsePage(ids)])) });
		const complete = await runHarness({ bundle: built.outfile, scopes: ["youtube.watch_history"], fixtures: fixturesFor(before) });
		assertCleanRun(complete);
		assert.equal(complete.states["youtube.watch_history"].complete, true);
		for (const resultStreaming of [false, true]) {
			const requests = [];
			const run = await runHarness({ bundle: built.outfile, scopes: ["youtube.watch_history"], resultStreaming,
				resultSpoolDirectory: join(out, `youtube-history-again-${kind}-${resultStreaming}`),
				initialState: structuredClone(complete.states), fixtures: fixturesFor(after, requests) });
			assertCleanRun(run);
			const result = resultStreaming ? run.streamDone : run.result;
			const scope = resultStreaming ? JSON.parse(await readFile(run.streamScopeFiles["youtube.watch_history"], "utf8")) : run.result["youtube.watch_history"];
			assert.deepEqual(result.errors, []);
			assert.match(run.data.status, /^Complete!/);
			assert.deepEqual(requests.map((request) => request.token), ["t1"]);
			assert.deepEqual(scope.records.map((row) => row.video_id), [...after.first, ...after.pages.t1]);
			assert.equal(run.states["youtube.watch_history"].evidence, "youtube_history_browse_end");
		}
	});
}

test("youtube: a complete history walk with no video rows saves no head rows from the prior cursor", { timeout: 180_000 }, async () => {
	const fx = await import("./fixtures/youtube.mjs");
	const built = await buildPageshim({ connector: "youtube", outfile: join(out, "youtube-history-no-rows.js") });
	const prior = { "youtube.watch_history": { version: 2, complete: true, head_anchor_ids: ["aaaaaaaaaa0|2026-01-01"] } };
	const run = await runHarness({ bundle: built.outfile, scopes: ["youtube.watch_history"], initialState: structuredClone(prior),
		fixtures: fx.historyWalkFixtures({ first: [], firstToken: "t1", pages: { t1: fx.historyBrowsePage([]) } }) });
	assertCleanRun(run);
	assert.deepEqual(run.result.errors, []);
	assert.equal(run.states["youtube.watch_history"].evidence, "youtube_history_browse_end");
	assert.deepEqual(run.states["youtube.watch_history"].head_anchor_ids, []);
});

test("youtube: a history page with an unparsed entry beside the saved head rows writes no checkpoint", { timeout: 180_000 }, async () => {
	const fx = await import("./fixtures/youtube.mjs");
	const built = await buildPageshim({ connector: "youtube", outfile: join(out, "youtube-history-head-gap.js") });
	const first = historyIds("a", 3);
	const complete = await runHarness({ bundle: built.outfile, scopes: ["youtube.watch_history"],
		fixtures: fx.historyWalkFixtures({ first }) });
	assertCleanRun(complete);
	assert.equal(complete.states["youtube.watch_history"].complete, true);
	const unreadable = { lockupViewModel: { contentType: "LOCKUP_CONTENT_TYPE_VIDEO" } };
	const page = fx.historyBrowsePage(first, null, "Today");
	const section = page.onResponseReceivedActions[0].appendContinuationItemsAction.continuationItems[0].itemSectionRenderer;
	section.contents.unshift(unreadable);
	for (const resultStreaming of [false, true]) {
		const run = await runHarness({ bundle: built.outfile, scopes: ["youtube.watch_history"], resultStreaming,
			resultSpoolDirectory: join(out, `youtube-history-head-gap-${resultStreaming}`),
			initialState: structuredClone(complete.states),
			fixtures: fx.historyWalkFixtures({ first: historyIds("n", 1), firstToken: "t1", pages: { t1: page } }) });
		assertCleanRun(run);
		const result = resultStreaming ? run.streamDone : run.result;
		assert.equal(result.errors.length, 1);
		assert.match(result.errors[0].reason, /inventory_not_proven_complete: .*\(rows_unparsed\)/);
		assert.match(run.data.status, /^Partial:/);
		assert.deepEqual(run.stateMessages, []);
		assert.deepEqual(run.states, complete.states);
	}
});

test("youtube: incomplete subscriptions preserve observed rows and fail closed", { timeout: 180_000 }, async () => {
	const fx = await import("./fixtures/youtube.mjs");
	const built = await buildPageshim({ connector: "youtube", outfile: join(out, "youtube-subscriptions-partial.js") });
	const fixtures = { ...fx.youtubeFixtures, resolve: (raw) => {
		const response = fx.resolveFixture(raw);
		return new URL(raw).pathname === "/feed/channels"
			? { ...response, body: response.body.replace(/<script>[\s\S]*?<\/script>/, "") }
			: response;
	} };
	const run = await runHarness({ bundle: built.outfile, fixtures, scopes: ["youtube.subscriptions"] });
	assert.deepEqual(run.ret, { ok: true });
	assertCleanRun(run);
	assert.equal(run.result["youtube.subscriptions"].records.length, 4);
	assert.equal(run.result.errors.length, 1);
	assert.match(run.data.status, /^Partial:/);
	assert.deepEqual(run.states, {});
});

test("meta: independent streams preserve posts gaps, WebCrypto ids and accepted STATE on both hosts", {timeout: 180_000}, async () => {
 const {createMetaFixtures} = await import("./fixtures/meta.mjs");
 const built = await buildPageshim({connector: "meta", outfile: join(out, "meta-all.js")});
 for (const resultStreaming of [false, true]) {
  const codes = [];
  const r = await runHarness({bundle: built.outfile, fixtures: createMetaFixtures(),
   scopes: ["profile", "posts", "post_likes", "following", "ads"].map(s => "instagram." + s),
   initialState: {"instagram.posts": {old: true}}, resultStreaming,
   resultSpoolDirectory: join(out, "meta-all-" + resultStreaming),
   observeBridge: (method, args) => { if (method === "evaluate") codes.push(args[0].length); },
  });
  assertCleanRun(r);
  assert.deepEqual(r.ret, {ok: true});
  assert.equal(r.data.error, undefined);
  assert.match(r.data.status, /^Partial:/);
  const result = resultStreaming ? r.streamDone : r.result;
  // The fixture's ads dialogs carry source totals that match their rows, so ads is complete.
  assert.deepEqual(result.errors.map(e => e.scope), ["instagram.posts", "instagram.post_likes"]);
  assert.ok(result.errors.every(e => /not proven complete/.test(e.reason)));
  for (const error of result.errors) {
   assert.match(error.reason, /passive GraphQL.*page-minted/);
  }
  assert.deepEqual(r.stateMessages.map(m => m.stream), ["instagram.profile", "instagram.following", "instagram.ads"]);
  // The profile position is one digest and carries no profile field.
  assert.deepEqual(Object.keys(r.states["instagram.profile"]), ["enrichment_seen"]);
  assert.match(r.states["instagram.profile"].enrichment_seen, /^[0-9a-f]{64}$/);
  assert.deepEqual(r.states["instagram.following"], {});
  assert.deepEqual(r.states["instagram.ads"], {});
  const scope = async name => resultStreaming
   ? JSON.parse(await readFile(r.streamScopeFiles["instagram." + name], "utf8"))
   : r.result["instagram." + name];
  assert.equal((await scope("profile")).records.length, 1);
  assert.equal((await scope("following")).records.length, 1);
  const ads = (await scope("ads")).records;
  assert.equal(ads.length, 3);
  for (const row of ads) assert.equal(row.id, createHash("sha256").update(row.kind + "|" + row.name).digest("hex").slice(0, 32));
  assert.ok(codes.length > 0 && Math.max(...codes) <= 65_536);
  if (resultStreaming) {
   assert.equal(r.streamResult.completed, true);
   assert.equal(r.streamScopeFiles["instagram.posts"], undefined);
  } else assert.equal(r.result["instagram.posts"], undefined);
 }
});

test("meta: following empty, contradictory, owner and partial-page evidence never fabricate completion", {timeout: 180_000}, async () => {
 const {createMetaFixtures, owner} = await import("./fixtures/meta.mjs");
 const built = await buildPageshim({connector: "meta", outfile: join(out, "meta-following-evidence.js")});
 const row = {pk: "one", username: "one"};
 const cases = [
  {name: "empty proven", options: {total: 0, followingPages: [{owner, users: [], has_more: false}]}, count: 0, complete: true},
  {name: "empty unknown", options: {profile: {following_count: null}, followingPages: [{owner, users: [], has_more: false}]}, count: 0, complete: false},
  {name: "wrong total", options: {total: 2}, count: 1, complete: false},
  {name: "foreign owner", options: {followingPages: [{owner: {id: "other"}, users: [row], has_more: false}]}, count: 0, complete: false},
  {name: "partial page", options: {total: 2, followingPages: [
   {owner, users: [row], has_more: true, next_max_id: "next"},
   {owner, users: [{pk: "bad"}], has_more: false},
  ]}, count: 1, complete: false},
 ];
 for (const c of cases) {
  const r = await runHarness({bundle: built.outfile, fixtures: createMetaFixtures(c.options),
   scopes: ["instagram.following"], initialState: {"instagram.following": {old: true}}});
  assertCleanRun(r);
  assert.equal(r.data.error, undefined, c.name);
  assert.equal(r.result["instagram.following"]?.records.length ?? 0, c.count, c.name);
  assert.equal(r.stateMessages.length, c.complete ? 1 : 0, c.name);
  assert.equal(r.result.errors.length, c.complete ? 0 : 1, c.name);
  assert.match(r.data.status, c.complete ? /^Complete!/ : /^Partial:/, c.name);
  if (!c.complete) assert.match(r.result.errors[0].reason, /not proven complete/, c.name);
 }
});


test("meta: late logout remains a terminal session failure on both hosts", {timeout: 180_000}, async () => {
 const {createMetaFixtures} = await import("./fixtures/meta.mjs");
 const built = await buildPageshim({connector: "meta", outfile: join(out, "meta-late-logout.js")});
 for (const resultStreaming of [false, true]) {
  const r = await runHarness({bundle: built.outfile, fixtures: createMetaFixtures({logoutAtEnd: true}),
   scopes: ["instagram.following"], initialState: {"instagram.following": {old: true}},
   resultStreaming, resultSpoolDirectory: join(out, "meta-late-logout-" + resultStreaming)});
  assertCleanRun(r);
  assert.equal(r.data.error, "meta_session_required: Instagram authentication was rejected or challenged during this run");
  assert.deepEqual(r.stateMessages, []);
  assert.deepEqual(r.states, {"instagram.following": {old: true}});
  assert.doesNotMatch(r.data.status ?? "", /^(Complete!|Partial:)/);
  assert.deepEqual(r.ret, {ok: true});
  assert.equal(r.streamDone, null);
  assert.equal(r.streamResult, null);
  if (resultStreaming) {
   assert.equal(r.result, null);
  } else {
   assert.deepEqual(r.result.errors, [{
    errorClass: "auth_failed",
    reason: "meta_session_required: Instagram authentication was rejected or challenged during this run",
    disposition: "fatal",
    phase: "collect",
    code: "meta_session_required",
    recovery_hint: { action: "manual_action_required", retryable: false },
   }]);
   assert.equal(r.result["instagram.following"], undefined);
   assert.equal(r.result.exportSummary.count, 0);
  }
 }
});

test("meta: at the end only a refusal, a login page or another account asks for a new sign-in", {timeout: 180_000}, async () => {
 const {createMetaFixtures, owner} = await import("./fixtures/meta.mjs");
 const built = await buildPageshim({connector: "meta", outfile: join(out, "meta-last-read.js")});
 const page = (body, status = 200) => ({status, contentType: "text/html", body: `<!doctype html><body>${body}</body>`});
 const viewer = data => page(`<script type="application/json" data-sjs>${JSON.stringify(["PolarisViewer", data.id, {data}])}</script>`);
 const atEnd = answer => read => read >= 4 ? answer : undefined;
 const cases = [
  // The ads pages name no owner, so their list depends on this last read too.
  {name: "server error at the end", webInfo: atEnd(page("", 503)), signIn: false, streams: ["following", "ads"]},
  {name: "page without an account at the end", webInfo: atEnd(page("Something went wrong")), signIn: false},
  {name: "server error at the start", webInfo: read => read >= 2 && read <= 4 ? page("", 503) : undefined, signIn: false},
  {name: "refused at the end", webInfo: atEnd(page("", 401)), signIn: true},
  {name: "forbidden at the end", webInfo: atEnd(page("", 403)), signIn: true},
  {name: "login page at the end", webInfo: atEnd(page('<form><input type="password"></form>')), signIn: true},
  {name: "another account at the end", webInfo: atEnd(viewer({...owner, id: "other", username: "other"})), signIn: true},
  {name: "lost at the start, then two accounts", webInfo: read => read >= 2 && read <= 4 ? page("", 503) : read >= 6 ? viewer({...owner, id: "other", username: "other"}) : undefined, signIn: true},
  {name: "another account in the middle, lost at the end", webInfo: read => read === 3 ? viewer({...owner, id: "other", username: "other"}) : read >= 4 ? page("", 503) : undefined, signIn: true},
  {name: "one lost answer at the end", webInfo: read => read === 4 ? page("", 503) : undefined, complete: true},
 ];
 for (const c of cases) {
  const scopes = (c.streams ?? ["following"]).map(name => "instagram." + name);
  const r = await runHarness({bundle: built.outfile, fixtures: createMetaFixtures({webInfo: c.webInfo}),
   scopes, initialState: {"instagram.following": {old: true}}});
  assertCleanRun(r);
  if (c.complete) {
   assert.deepEqual(r.stateMessages.map(m => m.stream), scopes, c.name);
   assert.deepEqual(r.result.errors, [], c.name);
   continue;
  }
  assert.deepEqual(r.stateMessages, [], c.name);
  assert.deepEqual(r.states, {"instagram.following": {old: true}}, c.name);
  assert.doesNotMatch(r.data.status ?? "", /^Complete!/, c.name);
  if (c.signIn) {
   assert.equal(r.data.error, "meta_session_required: Instagram authentication was rejected or challenged during this run", c.name);
   continue;
  }
  assert.doesNotMatch(JSON.stringify([r.data, r.result.errors]), /meta_session_required|manual_action_required|auth_failed/, c.name);
  assert.deepEqual(r.result.errors.map(e => e.scope), scopes, c.name);
  for (const error of r.result.errors) assert.match(error.reason, /did not say which account is signed in/, c.name);
 }
});

test("meta: missing profile fields remain a partial owner profile and legacy hosts never receive STATE", {timeout: 180_000}, async () => {
 const {createMetaFixtures} = await import("./fixtures/meta.mjs");
 const built = await buildPageshim({connector: "meta", outfile: join(out, "meta-profile-partial.js")});
 for (const options of [
  {profileFailure: true}, {profile: {id: "other"}}, {profile: {media_count: null}},
  {profileEnvelope: {ok: false}}, {profileEnvelope: {error_code: "partial"}},
  {profileEnvelope: {errors: ["unreadable"]}},
  {profileEnvelope: {extensions: {is_final: false}}},
 ]) {
  const r = await runHarness({bundle: built.outfile, fixtures: createMetaFixtures(options),
   scopes: ["instagram.profile", "instagram.following"], supportsStateArgument: false});
  assertCleanRun(r);
  assert.equal(r.data.error, undefined);
  assert.equal(r.result["instagram.profile"].records[0].id, "owner-1");
  assert.ok(r.result.errors.some(e => e.scope === "instagram.profile"));
  assert.match(r.data.status, /^Partial:/);
  assert.deepEqual(r.stateMessages, []);
 }
});

test("meta: the phone sign-in opens Instagram's login form from its app landing page", {timeout: 180_000}, async () => {
 const {createMetaFixtures, signInPages} = await import("./fixtures/meta.mjs");
 const built = await buildPageshim({connector: "meta", outfile: join(out, "meta-app-landing.js")});
 // late: the button is drawn before Instagram's script answers it. passwordReset:
 // a form with a button beside a sign-up link is the person's to press.
 for (const [name, opensForm] of [["landing", true], ["late", true], ["passwordReset", false]]) {
  const fixtures = createMetaFixtures({signInPage: signInPages[name]});
  const r = await runHarness({bundle: built.outfile, fixtures, scopes: ["instagram.profile"],
   loginAfterMs: opensForm ? Number.POSITIVE_INFINITY : 6_000, loginWaitMs: 15_000});
  assert.equal(r.data.error, undefined, name + ": " + r.log.slice(-10).join("\n"));
  assertCleanRun(r);
  assert.equal(r.calls.promptUser, 1, name);
  assert.equal(fixtures.requests.filter(path => path === "/fixture/pressed").length, opensForm ? 1 : 0, name);
  assert.equal(r.result["instagram.profile"].records.length, 1, name);
 }
});

test("meta: rejected streamed completion never commits following STATE", {timeout: 60_000}, async () => {
 const {createMetaFixtures} = await import("./fixtures/meta.mjs");
 const built = await buildPageshim({connector: "meta", outfile: join(out, "meta-rejected-state.js")});
 const r = await runHarness({bundle: built.outfile, fixtures: createMetaFixtures(),
  scopes: ["instagram.following"], initialState: {"instagram.following": {old: true}},
  resultStreaming: true, resultSpoolDirectory: join(out, "meta-rejected-state"),
  resultStreamFailure: {key: "result:done"},
 });
 assertCleanRun(r);
 assert.ok(r.data.error);
 assert.deepEqual(r.states, {"instagram.following": {old: true}});
 assert.doesNotMatch(r.data.status ?? "", /^(Complete!|Partial:)/);
 assert.notEqual(r.streamResult.completed, true);
});

test("polar_flow: PageShim keeps the heart-rate budget checkpoint and fills it on the next run", { timeout: 180_000 }, async () => {
	const { pageshimCase: c } = await import("./fixtures/polar_flow.mjs");
	const built = await buildPageshim({
		connector: "polar_flow",
		outfile: join(out, "polar-heart-rate-budget.js"),
		entryPoint: fileURLToPath(new URL("./test-fixtures/polar-heart-rate-budget.ts", import.meta.url)),
	});
	const scope = "polar_flow.training_sessions";
	const scopes = gateScopes({ ...c, scopes: [scope] });
	const run = (initialState) => runHarness({ bundle: built.outfile, fixtures: c.fixtures, scopes, initialState, gotoDelayMs: 0 });
	const first = await run({});
	assertCleanRun(first);
	assert.match(first.data.status, /^Partial:/);
	assert.equal(first.states[scope]?.heart_rate_pending?.length, 1);
	const second = await run(first.states);
	assertCleanRun(second);
	assert.equal(second.states[scope]?.heart_rate_pending, undefined);
	const rows = second.result[scope].records.filter((record) => Array.isArray(record.heart_rate_samples));
	assert.equal(rows.length, 1);
});


test("spotify: seven mobile streams read to their end export clean and checkpointed on both hosts", { timeout: 180_000 }, async () => {
	const { pageshimCase: c } = await import("./fixtures/spotify.mjs");
	const built = await buildPageshim({ connector: "spotify", outfile: join(out, "spotify-seven-streams.js") });
	const fullInventoryScopes = new Set(["spotify.playlist_items", "spotify.playlists", "spotify.saved_tracks"]);
	for (const host of [
		{ resultStreaming: false, keepsUncoveredStreams: false },
		{ resultStreaming: true, keepsUncoveredStreams: false },
		{ resultStreaming: true, keepsUncoveredStreams: true },
	]) {
		const r = await runHarness({
			bundle: built.outfile,
			fixtures: c.fixtures,
			scopes: c.scopes,
			resultStreaming: host.resultStreaming,
			keepsUncoveredStreams: host.keepsUncoveredStreams,
			gotoDelayMs: 0,
			resultSpoolDirectory: join(out, `spotify-seven-${host.resultStreaming}-${host.keepsUncoveredStreams}`),
		});
		assert.deepEqual(r.ret, { ok: true });
		assertCleanRun(r);
		assert.equal(r.data.error, undefined);
		assert.doesNotMatch(r.data.status, /^Partial:/);
		const result = host.resultStreaming ? r.streamDone : r.result;
		assert.deepEqual(result.exportSummary, c.exportSummary);
		assert.deepEqual(result.errors, []);
		// Rankings read to Spotify's total and a recent list Spotify ended are
		// complete; a total above the 100-row bound would still be capped.
		assert.equal(r.states["spotify.recently_played_contexts"].completion.terminal, "short_page");
		for (const stream of ["top_artists", "top_tracks"]) {
			assert.equal(r.states["spotify." + stream].completion.rows, r.states["spotify." + stream].completion.total);
		}
		assert.equal(r.states["spotify.saved_tracks"].completion.rows, 1);
		if (host.resultStreaming) {
			assert.equal(r.streamResult.completed, true);
			assert.equal(r.streamResult.scopeCount, 7);
			// All full_inventory fixtures contain records, so no wire proof is sent.
			assert.deepEqual(r.streamDone.wholeStreamEvidence, {});
			if (host.keepsUncoveredStreams) {
				assert.ok(r.streamDone.covered.includes("profile"));
				for (const scope of fullInventoryScopes) {
					assert.ok(r.streamDone.covered.includes(scope.slice("spotify.".length)));
				}
			}
		}
	}
});

// RSS's result classifier rejects a run that is silent about a requested
// scope ("requested scope 'spotify.playlists' must be produced or marked
// omitted", 0.1.55). Each requested scope must be in the result or carry an
// omitted error; a degraded one must also be in the result.
function assertEveryScopeAccounted(result, scopes) {
	const omitted = new Set(result.errors.filter((e) => e.disposition === "omitted").map((e) => e.scope));
	const degraded = new Set(result.errors.filter((e) => e.disposition === "degraded").map((e) => e.scope));
	for (const scope of scopes) {
		const produced = Object.hasOwn(result, scope);
		assert.ok(produced || omitted.has(scope), `${scope} neither produced nor omitted`);
		assert.ok(!(produced && omitted.has(scope)), `${scope} both produced and omitted`);
		if (degraded.has(scope)) assert.ok(produced, `${scope} degraded but absent`);
	}
	assert.equal(result.errors.some((e) => e.disposition === "fatal"), false);
}

test("spotify: every requested scope is produced or omitted when the library, a playlist row or a stream fails", { timeout: 300_000 }, async (t) => {
	const fx = await import("./fixtures/spotify.mjs");
	const built = await buildPageshim({ connector: "spotify", outfile: join(out, "spotify-scope-outcomes.js") });
	const scopes = fx.pageshimCase.scopes;
	const gqlOverride = (override) => ({ ...fx.spotifyFixtures, resolve(raw, request) {
		const base = fx.resolveFixture(raw, request);
		const url = new URL(raw);
		if (url.hostname === "api-partner.spotify.com") {
			const body = JSON.parse(request.postData ?? "{}");
			const replaced = override(body.operationName, body.variables ?? {}, base);
			if (replaced) return replaced;
		}
		if (url.pathname.includes("/recently-played/")) return override("recently-played", {}, base) ?? base;
		return base;
	} });
	const json = (body, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });
	await t.test("an account with no playlists, no history and no rankings exports every scope empty and clean", async () => {
		const fixtures = gqlOverride((operation, variables) => {
			if (operation === "libraryV3") return json({ data: { me: { libraryV3: { offset: variables.offset, totalCount: 1, items: [
				{ item: { data: { __typename: "LikedSongs", uri: "spotify:collection:tracks" } } },
			] } } } });
			if (operation === "fetchLibraryTracks") return json({ data: { me: { library: { tracks: { offset: variables.offset, totalCount: 0, items: [] } } } } });
			if (operation === "userTopContent") return json({ data: { me: { profile: { topArtists: { totalCount: 0, items: [] }, topTracks: { totalCount: 0, items: [] } } } } });
			// A fresh account: Spotify answers an empty 404 at offset 0.
			if (operation === "recently-played") return { status: 404, contentType: "application/json", body: "" };
			return null;
		});
		for (const resultStreaming of [false, true]) {
			const r = await runHarness({ bundle: built.outfile, fixtures, scopes, resultStreaming, gotoDelayMs: 0,
				resultSpoolDirectory: join(out, "spotify-empty-" + resultStreaming) });
			assert.deepEqual(r.ret, { ok: true }, r.log.join("\n"));
			assertCleanRun(r);
			const result = resultStreaming ? { ...r.streamDone } : r.result;
			if (!resultStreaming) {
				assertEveryScopeAccounted(result, scopes);
				assert.deepEqual(result["spotify.playlists"], { records: [] });
				assert.deepEqual(result["spotify.playlist_items"], { records: [] });
				assert.deepEqual(result["spotify.saved_tracks"], { records: [] });
				// Total 0 in every window is a complete, empty ranking (0.1.57).
				assert.deepEqual(result["spotify.top_artists"], { records: [] });
				assert.deepEqual(result["spotify.top_tracks"], { records: [] });
				// Spotify's empty 404 at offset 0 is the end of an empty history
				// (0.1.58): steady per user on RSS prod, and seen on accounts with
				// nothing else in them.
				assert.deepEqual(result["spotify.recently_played_contexts"], { records: [] });
				assert.deepEqual(result.errors, []);
			} else {
				assert.equal(r.streamResult.completed, true);
				assert.equal(r.streamResult.scopeCount, 7);
			}
			assert.equal(r.states["spotify.recently_played_contexts"].completion.terminal, "not_found_at_start");
			assert.equal(r.states["spotify.playlists"].completion.operation, "libraryV3");
			assert.equal(r.states["spotify.playlist_items"].completion.rows, 1);
		}
	});
	await t.test("a library that fails omits only the two playlist scopes", async () => {
		const fixtures = gqlOverride((operation) =>
			operation === "libraryV3" ? json({ errors: [{ message: "synthetic library failure" }] }) : null);
		const r = await runHarness({ bundle: built.outfile, fixtures, scopes, gotoDelayMs: 0 });
		assert.deepEqual(r.ret, { ok: true }, r.log.join("\n"));
		assertCleanRun(r);
		assertEveryScopeAccounted(r.result, scopes);
		for (const scope of ["spotify.playlists", "spotify.playlist_items"]) {
			assert.equal(Object.hasOwn(r.result, scope), false);
			assert.ok(r.result.errors.some((e) => e.scope === scope && e.disposition === "omitted" && e.code === "stream_collection_failed"));
		}
		assert.equal(r.result["spotify.saved_tracks"].records.length, 1);
		assert.equal(r.result["spotify.profile"].records.length, 1);
	});
	await t.test("a playlist row of an unknown type degrades playlist_items instead of failing the run", async () => {
		const fixtures = gqlOverride((operation, variables, base) => {
			if (operation !== "fetchPlaylist") return null;
			const payload = JSON.parse(base.body);
			const content = payload.data.playlistV2.content;
			content.items.unshift({ itemV2: { data: { __typename: "SyntheticFutureRow", uri: "spotify:future:x" } } });
			content.totalCount = content.items.length;
			return json(payload);
		});
		const r = await runHarness({ bundle: built.outfile, fixtures, scopes, gotoDelayMs: 0 });
		assert.deepEqual(r.ret, { ok: true }, r.log.join("\n"));
		assertCleanRun(r);
		assertEveryScopeAccounted(r.result, scopes);
		assert.equal(r.result["spotify.playlist_items"].records.length, 1);
		assert.equal(r.result["spotify.playlist_items"].records[0].position, 1);
		// The connector's own reason and its non-retryable hint reach the
		// result: only a connector upgrade reads that row type.
		assert.ok(r.result.errors.some((e) => e.scope === "spotify.playlist_items" && e.disposition === "degraded" &&
			e.code === "spotify_playlist_rows_unsupported" &&
			e.recovery_hint?.action === "retry_on_connector_upgrade" && e.recovery_hint?.retryable === false));
		assert.equal(r.result.errors.some((e) => e.code === "stream_collection_failed" || e.code === "inventory_not_proven_complete"), false);
		assert.equal(r.result["spotify.playlists"].records.length, 1);
		assert.equal(r.states["spotify.playlist_items"], undefined);
	});
});

test("spotify: bounded pagination, source gaps, and acknowledged STATE", { timeout: 180_000 }, async (t) => {
	const fx = await import("./fixtures/spotify.mjs");
	const built = await buildPageshim({ connector: "spotify", outfile: join(out, "spotify-state.js") });
	const scopes = ["spotify.saved_tracks"];
	const scope = "spotify.saved_tracks";
	const options = { bundle: built.outfile, fixtures: fx.spotifyFixtures, scopes, gotoDelayMs: 0 };
	await t.test("many source pages keep evaluate source bounded and preserve every row", async () => {
		const offsets = [];
		const evaluateSizes = [];
		const fixtures = { ...fx.spotifyFixtures, resolve(raw, request) {
			const base = fx.resolveFixture(raw, request);
			if (!raw.includes("api-partner.spotify.com")) return base;
			const body = JSON.parse(request.postData ?? "{}");
			if (body.operationName !== "fetchLibraryTracks") return base;
			const offset = body.variables.offset;
			offsets.push(offset);
			return { ...base, body: JSON.stringify({ data: { me: { library: { tracks: {
				offset, totalCount: 301,
				items: Array.from({ length: Math.min(100, 301 - offset) }, (_, i) => fx.savedTrack("track" + (offset + i))),
			} } } } }) };
		} };
		const r = await runHarness({ ...options, fixtures, observeBridge(method, args) {
			if (method === "evaluate") evaluateSizes.push(String(args[0]).length);
		} });
		assert.deepEqual(r.ret, { ok: true }, r.log.join("\n"));
		assertCleanRun(r);
		assert.deepEqual(r.result.errors, []);
		assert.equal(r.result[scope].records.length, 301);
		assert.deepEqual(offsets, [0, 100, 200, 300]);
		assert.ok(evaluateSizes.every((size) => size <= 65_536), String(Math.max(...evaluateSizes)));
		assert.ok(r.calls.evaluate > offsets.length);
		assert.equal(r.states[scope].completion.rows, 301);
		assert.equal(r.states[scope].completion.pages, 4);
	});
	await t.test("initial state survives failed result acceptance and old hosts receive no STATE", async () => {
		const prior = { full_scan_at: "2026-01-01T00:00:00.000Z", marker: "synthetic-prior" };
		const failed = await runHarness({ ...options, initialState: { [scope]: prior }, failResultWrite: true });
		assertCleanRun(failed);
		assert.deepEqual(failed.states[scope], prior);
		const old = await runHarness({ ...options, supportsStateArgument: false });
		assertCleanRun(old);
		assert.deepEqual(old.stateMessages, []);
		assert.equal(old.result[scope].records.length, 1);
		const streamed = await runHarness({ ...options, resultStreaming: true,
			resultSpoolDirectory: join(out, "spotify-state-stream") });
		assertCleanRun(streamed);
		assert.equal(streamed.streamResult.completed, true);
		assert.equal(streamed.states[scope].completion.rows, 1);
	});
	await t.test("an unavailable source row upserts covered rows, remains partial, and cannot advance STATE", async () => {
		const fixtures = { ...fx.spotifyFixtures, resolve(raw, request) {
			const response = fx.resolveFixture(raw, request);
			if (!raw.includes("api-partner.spotify.com")) return response;
			const body = JSON.parse(request.postData ?? "{}");
			if (body.operationName !== "fetchLibraryTracks") return response;
			const valid = fx.savedTrack("covered");
			const invalid = fx.savedTrack("unavailable");
			delete invalid.track.data.name;
			return { ...response, body: JSON.stringify({ data: { me: { library: { tracks: {
				offset: 0, totalCount: 2, items: [valid, invalid],
			} } } } }) };
		} };
		const r = await runHarness({ ...options, fixtures });
		assertCleanRun(r);
		assert.equal(r.result[scope].records.length, 1);
		assert.match(r.data.status, /^Partial:/);
		assert.ok(r.result.errors.some((error) => error.scope === scope && error.errorClass === "partial"));
		assert.equal(r.states[scope], undefined);
	});
	await t.test("unbound pagination totals never commit STATE", async () => {
		const fixtures = { ...fx.spotifyFixtures, resolve(raw, request) {
			const response = fx.resolveFixture(raw, request);
			if (!raw.includes("api-partner.spotify.com")) return response;
			const body = JSON.parse(request.postData ?? "{}");
			if (body.operationName !== "fetchLibraryTracks") return response;
			const payload = JSON.parse(response.body);
			delete payload.data.me.library.tracks.totalCount;
			return { ...response, body: JSON.stringify(payload) };
		} };
		const r = await runHarness({ ...options, fixtures });
		assertCleanRun(r);
		assert.equal(r.states[scope], undefined);
		assert.ok(r.result.errors.length > 0);
		assert.doesNotMatch(r.data.status, /^Complete!/);
	});
});

test("linkedin: owner-bound inventories, same-origin CSRF and accepted STATE", { timeout: 180_000 }, async (t) => {
 const { createLinkedInFixtures, pageshimCase: c } = await import("./fixtures/linkedin.mjs");
 const built = await buildPageshim({ connector: "linkedin", outfile: join(out, "linkedin-evidence.js") });
 const run = (fixtures, options = {}) => runHarness({
  bundle: built.outfile, fixtures, scopes: c.scopes, gotoDelayMs: 0, timerScale: 0.01,
  ...options,
 });
 await t.test("complete six-stream inventory and bounded page calls", async () => {
  const fixtures = createLinkedInFixtures();
  const calls = [];
  const r = await run(fixtures, { initialState: { "linkedin.profile": { prior: true } },
   observeBridge: (method, args) => { if (method === "evaluate") calls.push(String(args[0])); } });
  assertCleanRun(r);
  assert.deepEqual(r.result.errors, []);
  assert.deepEqual(r.result.exportSummary, c.exportSummary);
  assert.match(r.data.status, /^Complete!/);
  assert.deepEqual(Object.keys(r.states).sort(), [...c.scopes].sort());
  for (const scope of c.scopes) assert.ok(r.states[scope].full_scan_at);
  assert.equal(r.result["linkedin.profile"].records[0].connection_count, 1);
  assert.equal(r.result["linkedin.connections"].records[0].id, "urn:li:fsd_profile:conn-1");
  assert.ok(calls.length > 0);
  assert.ok(calls.every((code) => code.length <= 65_536));
  assert.equal(r.calls.httpFetch, undefined);
  assert.ok(fixtures.requests.length > 0);
  assert.ok(fixtures.requests.every((request) => request.csrf === "synthetic-csrf"));
  // The only navigation is collect's feed visit; the probe is observational.
  assert.deepEqual(r.pageNavigations, ["https://www.linkedin.com/feed/"]);
 });
 await t.test("a new profile URL keeps the id the profile was first saved under", async () => {
  const urlName = (name) => createLinkedInFixtures((url, body) => {
   if (url.pathname === "/voyager/api/me") body.miniProfile.publicIdentifier = name;
   if (url.searchParams.has("memberIdentity")) body.elements[0].publicIdentifier = name;
   return body;
  });
  const scopes = ["linkedin.profile"];
  const first = await run(urlName("jane-doe"), { scopes });
  assertCleanRun(first);
  const second = await run(urlName("janedoe"), { scopes, initialState: first.states });
  assertCleanRun(second);
  const rows = [first, second].map((r) => r.result["linkedin.profile"].records);
  assert.deepEqual(rows.map((records) => records.map((row) => row.id)), [["jane-doe"], ["jane-doe"]]);
  assert.match(rows[1][0].public_url, /\/in\/janedoe\/$/);
 });
 await t.test("old shells do not persist STATE", async () => {
  const initialState = { "linkedin.profile": { prior: true } };
  const r = await run(createLinkedInFixtures(), { supportsStateArgument: false, initialState });
  assertCleanRun(r);
  assert.deepEqual(r.result.errors, []);
  assert.deepEqual(r.stateMessages, []);
  assert.deepEqual(r.states, initialState);
 });
 await t.test("rejected streamed completion does not commit STATE", async () => {
  const initialState = { "linkedin.profile": { prior: true } };
  const r = await run(createLinkedInFixtures(), {
   initialState, resultStreaming: true, resultStreamFailure: { key: "result:done" },
   resultSpoolDirectory: join(out, "linkedin-rejected-state"),
  });
  assertCleanRun(r);
  assert.ok(r.data.error);
  assert.deepEqual(r.states, initialState);
 });
 await t.test("owner-proven empty sections and connections remain complete", async () => {
  const fixtures = createLinkedInFixtures((url, body) => {
   if (url.pathname.endsWith("connectionsSummary/")) body.numConnections = 0;
   if (url.pathname.endsWith("/connections")) { body.elements = []; body.paging.total = 0; }
   if (url.searchParams.has("memberIdentity")) {
    for (const key of ["profilePositionGroups", "profileEducations", "profileSkills", "profileLanguages"]) {
     body.elements[0][key] = { elements: [], paging: { start: 0, total: 0 } };
    }
   }
   return body;
  });
  const r = await run(fixtures);
  assertCleanRun(r);
  assert.deepEqual(r.result.errors, []);
  assert.equal(r.result.exportSummary.count, 1);
  for (const scope of c.scopes.slice(1)) {
   assert.deepEqual(r.result[scope].records, []);
   assert.ok(r.states[scope].full_scan_at);
  }
 });
 const cases = [
  ["summary owner mismatch", "connections", (url, body) => {
   if (url.pathname.endsWith("connectionsSummary/")) body.entityUrn = "urn:li:fsd_connectionsSummary:99";
   return body;
  }, 1],
  ["summary total changes", "connections", (url, body, requests) => {
   if (url.pathname.endsWith("connectionsSummary/") && requests.filter((r) => r.path.endsWith("connectionsSummary/")).length > 1) body.numConnections = 2;
   return body;
  }, 1],
  ["missing summary", "connections", (url, body) => url.pathname.endsWith("connectionsSummary/") ? { fixtureStatus: 404 } : body, 1],
  ["paging total mismatch", "connections", (url, body) => {
   if (url.pathname.endsWith("/connections")) body.paging.total = 2;
   return body;
  }, 1],
  ["source-404 connection enrichment", "connections", (url, body) => url.searchParams.has("ids") ? { fixtureStatus: 404 } : body, 0],
  // A first page short of its total keeps its rows; nothing proves the list
  // complete.
  ["section total mismatch", "skills", (url, body) => {
   if (url.searchParams.has("memberIdentity")) body.elements[0].profileSkills.paging.total = 2;
   return body;
  }, 1],
  ["section total mismatch", "languages", (url, body) => {
   if (url.searchParams.has("memberIdentity")) body.elements[0].profileLanguages.paging.total = 2;
   return body;
  }, 1],
  ["profile owner mismatch", "skills", (url, body) => {
   if (url.searchParams.has("memberIdentity")) body.elements[0].entityUrn = "urn:li:fsd_profile:99";
   return body;
  }, 1],
 ];
 for (const [name, stream, transform, expectedRows] of cases) {
  await t.test(name + " retains readable upserts without STATE", async () => {
   const scope = "linkedin." + stream;
   const initialState = { [scope]: { prior: true } };
   const r = await run(createLinkedInFixtures(transform), { scopes: [scope], initialState });
   assertCleanRun(r);
   assert.match(r.data.status, /^Partial:/);
   assert.equal(r.result[scope]?.records.length ?? 0, expectedRows);
   assert.deepEqual(r.states, initialState);
   assert.deepEqual(r.stateMessages, []);
   assert.ok(r.result.errors.some((e) => e.scope === scope && e.errorClass === "partial"));
  });
 }
 await t.test("a skills first page is completed by walking the owner's skills collection", async () => {
  // Seen live (2026-11-05): the decoration embedded 20 of 32 skills.
  const skills = [1, 2, 3].map((n) => ({ entityUrn: `urn:li:fsd_skill:(12,${n})`, name: `Skill ${n}` }));
  const fixtures = createLinkedInFixtures((url, body) => {
   if (url.searchParams.has("memberIdentity")) body.elements[0].profileSkills = { elements: skills.slice(0, 2), paging: { start: 0, count: 2, total: 3 } };
   if (url.pathname === "/voyager/api/identity/dash/profileSkills") {
    const start = Number(url.searchParams.get("start"));
    return { elements: skills.slice(start, start + 2), paging: { start, count: 2, total: 3 } };
   }
   return body;
  });
  const r = await run(fixtures, { scopes: ["linkedin.skills"] });
  assertCleanRun(r);
  assert.deepEqual(r.result.errors, []);
  assert.deepEqual(r.result["linkedin.skills"].records.map((record) => record.id), skills.map((skill) => skill.entityUrn));
  assert.ok(r.states["linkedin.skills"].full_scan_at);
  assert.equal(fixtures.requests.filter((request) => request.path === "/voyager/api/identity/dash/profileSkills").length, 2);
 });
 await t.test("successful JSON without owner identity cannot pass the probe", async () => {
  const fixtures = createLinkedInFixtures((url, body) => url.pathname === "/voyager/api/me" ? {} : body);
  const r = await run(fixtures, { loginWaitMs: 50 });
  assertCleanRun(r);
  assert.equal(r.result.errors[0].errorClass, "auth_failed");
  assert.equal(r.calls.showBrowser, 1);
  assert.ok(fixtures.requests.every((request) => request.path === "/voyager/api/me"));
  assert.deepEqual(r.stateMessages, []);
 });
 // A successful HTTP 200 JSON body with an `_error` key is profile data. These
 // cases send the sentinel through the real harness and the fixture transform.
 const SENTINEL = "SECRET_NOTE";
 const exportedText = (r) => JSON.stringify([r.result, r.data, r.states, r.stateMessages]);
 await t.test("successful JSON _error=SECRET_NOTE on a usable profile keeps the complete inventory", async () => {
  const fixtures = createLinkedInFixtures((url, body) => {
   if (url.searchParams.has("decorationId")) body._error = SENTINEL;
   return body;
  });
  const r = await run(fixtures);
  assertCleanRun(r);
  assert.deepEqual(r.result.errors, []);
  assert.deepEqual(r.result.exportSummary, c.exportSummary);
  assert.match(r.data.status, /^Complete!/);
  assert.equal(r.result["linkedin.experience"].records.length, 1);
  assert.equal(exportedText(r).includes(SENTINEL), false);
 });
 await t.test("successful JSON _error=SECRET_NOTE on an unreadable profile is a portable partial, not its text", async () => {
  const fixtures = createLinkedInFixtures((url, body) => {
   if (url.searchParams.has("decorationId")) {
    delete body.elements[0].profilePositionGroups;
    body._error = SENTINEL;
   }
   return body;
  });
  const r = await run(fixtures, { scopes: ["linkedin.experience", "linkedin.skills"] });
  assertCleanRun(r);
  assert.match(r.data.status, /^Partial:/);
  assert.equal(r.result["linkedin.experience"]?.records.length ?? 0, 0);
  assert.equal(r.result["linkedin.skills"].records.length, 1);
  assert.equal(r.result.errors.length, 1);
  const [error] = r.result.errors;
  assert.equal(error.scope, "linkedin.experience");
  assert.equal(error.errorClass, "partial");
  assert.equal(error.code, "stream_collection_failed");
  assert.equal(error.reason, "LinkedIn enumeration is unproven; the profile section was unreadable");
  assert.equal(exportedText(r).includes(SENTINEL), false);
 });
 await t.test("genuine HTTP 503 beside a successful basic JSON _error=SECRET_NOTE keeps its own cause", async () => {
  const fixtures = createLinkedInFixtures((url, body) => {
   if (url.searchParams.has("decorationId")) return { fixtureStatus: 503 };
   if (url.searchParams.has("memberIdentity")) return { _error: SENTINEL, elements: [{ firstName: "Anon", lastName: "Member" }] };
   return body;
  });
  const r = await run(fixtures, { scopes: ["linkedin.experience"] });
  assertCleanRun(r);
  assert.match(r.data.status, /^Partial:/);
  assert.equal(r.result.errors.length, 1);
  const [error] = r.result.errors;
  assert.equal(error.scope, "linkedin.experience");
  assert.equal(error.errorClass, "partial");
  assert.equal(error.code, "stream_collection_failed");
  assert.equal(error.reason, "LinkedIn experience read failed: http_503");
  assert.equal(exportedText(r).includes(SENTINEL), false);
 });
});

test("chatgpt: a phone run saves its checkpoints and the next run resumes from them", {
	timeout: 180_000,
}, async () => {
	const fx = await import("./fixtures/chatgpt.mjs");
	const built = await buildPageshim({
		connector: "chatgpt",
		outfile: join(out, "chatgpt-resume.js"),
	});
	const first = await runHarness({
		bundle: built.outfile,
		fixtures: fx.pageshimCase.fixtures,
		scopes: fx.pageshimCase.scopes,
	});
	assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
	assert.deepEqual(first.result.exportSummary, fx.pageshimCase.exportSummary);
	assert.deepEqual(
		Object.keys(first.states).sort(),
		["chatgpt.conversations", "chatgpt.messages"],
		"the host saved this run's checkpoints",
	);
	fx.requestedPaths.length = 0;
	const second = await runHarness({
		bundle: built.outfile,
		fixtures: fx.pageshimCase.fixtures,
		scopes: fx.pageshimCase.scopes,
		initialState: first.states,
	});
	assert.deepEqual(second.ret, { ok: true }, second.log.slice(-20).join("\n"));
	assert.deepEqual(second.result.errors, []);
	assert.deepEqual(
		second.result.exportSummary,
		fx.pageshimCase.emptyExportSummary,
		"nothing changed since the saved checkpoint, so nothing is collected again",
	);
});

test("mountain_project: an entry removed at the service is kept on a phone, and later syncs stay clean", { timeout: 180_000 }, async () => {
	const { mountainProjectFixtures } = await import("./fixtures/mountain_project.mjs");
	const built = await buildPageshim({ connector: "mountain_project", outfile: join(out, "mountain-project-removed.js") });
	const scope = "mountain_project.ticks";
	// The same account with its last tick removed, in the export and in the count.
	const oneTickLess = {
		...mountainProjectFixtures,
		resolve: (url, request) => {
			const page = mountainProjectFixtures.resolve(url, request);
			if (url.includes("tick-export")) return { ...page, body: `${page.body.trimEnd().split("\n").slice(0, -1).join("\n")}\n` };
			return { ...page, body: page.body.replace("View All 5", "View All 4") };
		},
	};
	const run = (fixtures, initialState) => runHarness({ bundle: built.outfile, scopes: [scope], fixtures, initialState: structuredClone(initialState) });
	const first = await run(mountainProjectFixtures, {});
	assertCleanRun(first);
	const ids = Object.keys(first.states[scope].fingerprints).sort();
	assert.equal(ids.length, 5);
	let states = first.states;
	for (const label of ["second sync", "third sync"]) {
		const next = await run(oneTickLess, states);
		assertCleanRun(next);
		assert.deepEqual(next.result.errors, [], label);
		assert.equal(next.stateMessages.length, 1, `${label} saves its place`);
		assert.deepEqual(Object.keys(next.states[scope].fingerprints).sort(), ids, `${label} keeps the removed entry's id`);
		assert.equal(next.states[scope].rows, 4);
		states = next.states;
	}
});

test("meta: following past the page budget resumes on the next PageShim run", {timeout: 180_000}, async () => {
 const {createMetaFixtures, owner} = await import("./fixtures/meta.mjs");
 const built = await buildPageshim({connector: "meta", outfile: join(out, "meta-following-resume.js")});
 const page = (n, next) => ({owner, users: [{pk: "f" + n, username: "followed" + n}],
  has_more: next !== null, next_max_id: next});
 // 201 one-row pages: run 1 stops at the 200-page budget, deferred, with
 // the frontier cursor saved as the following checkpoint.
 const byMaxId = {"": page(1, "m1")};
 for (let i = 1; i < 200; i++) byMaxId["m" + i] = page(i + 1, "m" + (i + 1));
 byMaxId.m200 = page(201, null);
 const fixtures1 = createMetaFixtures({total: 201, followingByMaxId: byMaxId});
 // A 30s bridge wait becomes 3s, leaving room for a loaded browser and
 // the real 100ms navigation delay. The 200-page limit is unchanged.
 const r1 = await runHarness({bundle: built.outfile, fixtures: fixtures1,
  scopes: ["instagram.following"], initialState: {"instagram.following": {}}, timerScale: 0.1, gotoDelayMs: 100});
 assertCleanRun(r1);
 assert.equal(r1.data.error, undefined);
 assert.match(r1.data.status, /^Partial:/);
 assert.equal(r1.result["instagram.following"].records.length, 200);
 assert.deepEqual(r1.states["instagram.following"], {resume_cursor: "m200", head_ids: ["f1"]});
 assert.equal(r1.result.errors.length, 1);
 assert.equal(r1.result.errors[0].scope, "instagram.following");
 // A new follow lands at the head between runs. Run 2 re-reads the head,
 // seeks to the saved cursor, reaches the last follow, and completes.
 const head2 = {...page(0, "m0"), users: [{pk: "f0", username: "followed0"}, {pk: "f1", username: "followed1"}]};
 const fixtures2 = createMetaFixtures({total: 202, followingByMaxId: {
  "": head2, m200: page(201, null)}});
 const r2 = await runHarness({bundle: built.outfile, fixtures: fixtures2,
  scopes: ["instagram.following"], initialState: r1.states, timerScale: 0.1, gotoDelayMs: 100});
 assertCleanRun(r2);
 assert.equal(r2.data.error, undefined);
 assert.match(r2.data.status, /^Complete!/);
 assert.deepEqual(
  r2.result["instagram.following"].records.map(record => record.username),
  ["followed0", "followed1", "followed201"]);
 assert.ok(fixtures2.requests.some(request => request.includes("max_id=m200")),
  fixtures2.requests.join("\n"));
 assert.deepEqual(r2.states["instagram.following"], {});
});

test("perplexity: a library longer than one run's budget defers, then the next run finishes it", {
	timeout: 300_000,
}, async () => {
	const fx = await import("./fixtures/perplexity.mjs");
	const built = await buildPageshim({
		connector: "perplexity",
		outfile: join(out, "perplexity-long-library.js"),
	});
	const fixtures = fx.longLibraryFixtures();
	const scopes = ["perplexity.conversations"];
	const first = await runHarness({ bundle: built.outfile, fixtures, scopes, resultStreaming: true });
	assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
	
	assert.equal(first.streamDone.exportSummary.details.conversations, 10_000);
	assert.deepEqual(
		first.streamDone.errors.map(({ scope, code, recovery_hint }) => ({ scope, code, recovery_hint })),
		[{
			scope: "perplexity.conversations",
			code: "collection_deferred",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		}],
		"the list budget stop is a deferred skip the host retries, not a failure",
	);
	assert.equal(first.streamDone.errors[0].reason, "Your Perplexity library is very long. This sync read part of it; more remains for the next sync.");
	assert.equal(first.states["perplexity.conversations"].list_resume.offset, 9999, "the host kept the resume position");
	const second = await runHarness({
		bundle: built.outfile,
		fixtures,
		scopes,
		resultStreaming: true,
		initialState: first.states,
	});
	assert.deepEqual(second.ret, { ok: true }, second.log.slice(-20).join("\n"));
	assert.deepEqual(second.streamDone.errors, [], "the second run finishes the library");
	// The newest page again, then the saved position to the end (the boundary
	// thread is read once more to prove the library did not shift).
	assert.equal(second.streamDone.exportSummary.details.conversations, 20 + 1 + (fx.LONG_LIBRARY_SIZE - 10_000));
	assert.equal(second.states["perplexity.conversations"].list_resume, undefined, "a finished drain clears the resume position");
});

test("perplexity: an unreadable row before a budget stop keeps the phone checkpoint but not coverage", {
	timeout: 300_000,
}, async () => {
	const fx = await import("./fixtures/perplexity.mjs");
	const built = await buildPageshim({
		connector: "perplexity",
		outfile: join(out, "perplexity-unreadable-deferred.js"),
	});
	// The unreadable row is beyond the first page, which run two re-reads.
	const fixtures = fx.longLibraryFixtures(fx.LONG_LIBRARY_SIZE, {
		unreadableAt: 37,
	});
	const scope = "perplexity.conversations";
	const run = (options = {}) =>
		runHarness({
			bundle: built.outfile,
			fixtures,
			scopes: [scope],
			resultStreaming: true,
			...options,
		});
	const first = await run();
	assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
	assert.deepEqual(
		first.streamDone.errors.map((e) => e.code),
		["collection_deferred"],
	);
	assert.match(first.streamDone.errors[0].reason, /unreadable thread/);
	assert.equal(first.states[scope].list_resume.offset, 9999);
	assert.equal(first.states[scope].list_resume.unreadable_prefix, true);
	const second = await run({ initialState: first.states });
	assert.deepEqual(second.ret, { ok: true }, second.log.slice(-20).join("\n"));
	assert.equal(
		second.streamDone.exportSummary.details.conversations,
		21 + fx.LONG_LIBRARY_SIZE - 10_000,
	);
	assert.deepEqual(
		second.streamDone.errors.map((e) => e.code),
		["collection_deferred"],
	);
	assert.match(
		second.streamDone.errors[0].reason,
		/unreadable thread/,
	);
	assert.equal(
		second.states[scope].list_resume,
		undefined,
		"the next sync retries the unreadable prefix instead of staying at the tail",
	);
});

test("tiktok: a videos list longer than one run keeps its checkpoint and the next run resumes below it", {
	timeout: 300_000,
}, async () => {
	const fx = await import("./fixtures/tiktok.mjs");
	const built = await buildPageshim({
		connector: "tiktok",
		outfile: join(out, "tiktok-videos-resume.js"),
	});
	const ids = (scope) => (scope?.records ?? []).map((record) => record.id);
	const first = await runHarness({
		bundle: built.outfile,
		fixtures: fx.tiktokLongVideosFixtures,
		scopes: ["tiktok.videos"],
		timerScale: 0.01,
	});
	assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
	assert.equal(ids(first.result["tiktok.videos"]).length, 200);
	// The cut is a partial list, and its checkpoint is kept because the stop
	// is a _deferred retry_by_runtime skip.
	assert.deepEqual(first.result.errors.map((e) => e.scope), ["tiktok.videos"]);
	assert.equal(first.result.errors[0].errorClass, "partial");
	assert.deepEqual(Object.keys(first.states), ["tiktok.videos"]);
	const second = await runHarness({
		bundle: built.outfile,
		fixtures: fx.tiktokLongVideosFixtures,
		scopes: ["tiktok.videos"],
		initialState: first.states,
		timerScale: 0.01,
	});
	assert.deepEqual(second.ret, { ok: true }, second.log.slice(-20).join("\n"));
	// Run 2 reads the newest page first (its video keeps its stable id), then
	// continues below run 1's last page: nothing else repeats, nothing is
	// skipped.
	const all = ids(first.result["tiktok.videos"]);
	const more = ids(second.result["tiktok.videos"]);
	const newest = all[0];
	const tail = [];
	for (let i = 200; i < fx.LONG_VIDEOS_PAGES; i += 1) tail.push(String(700000 + i));
	assert.deepEqual(more, [newest, ...tail]);
	assert.ok(!all.includes(tail[0]) && all.length === 200);
	assert.deepEqual(second.result.errors, []);
});

test("tiktok: a collection longer than one run keeps its checkpoint and the next run resumes below it", {
	timeout: 300_000,
}, async () => {
	const fx = await import("./fixtures/tiktok.mjs");
	const built = await buildPageshim({
		connector: "tiktok",
		outfile: join(out, "tiktok-collections-resume.js"),
	});
	const scopes = ["tiktok.favorite_collections", "tiktok.collection_items"];
	const ids = (scope) => (scope?.records ?? []).map((record) => record.id);
	const first = await runHarness({
		bundle: built.outfile,
		fixtures: fx.tiktokLongCollectionFixtures,
		scopes,
		timerScale: 0.01,
		gotoDelayMs: 20,
	});
	assert.deepEqual(first.ret, { ok: true }, first.log.slice(-20).join("\n"));
	assert.equal(ids(first.result["tiktok.collection_items"]).length, 200);
	// The cut is a partial collection, and its checkpoint is kept because the
	// stop is a _deferred retry_by_runtime skip.
	assert.deepEqual(first.result.errors.map((e) => e.scope), ["tiktok.collection_items"]);
	assert.equal(first.result.errors[0].errorClass, "partial");
	assert.ok(first.states["tiktok.collection_items"]?.resume?.collections);
	const second = await runHarness({
		bundle: built.outfile,
		fixtures: fx.tiktokLongCollectionFixtures,
		scopes,
		initialState: first.states,
		timerScale: 0.01,
		gotoDelayMs: 20,
	});
	assert.deepEqual(second.ret, { ok: true }, second.log.slice(-20).join("\n"));
	// Run 2 reads the newest page again (same stable id), then continues
	// below run 1's last page: nothing else repeats, nothing is skipped.
	const all = ids(first.result["tiktok.collection_items"]);
	const more = ids(second.result["tiktok.collection_items"]);
	const tail = [];
	for (let i = 200; i < fx.LONG_COLLECTION_PAGES; i += 1) tail.push(String(800000 + i));
	assert.deepEqual(more.map((id) => id.split(":").at(-1)), [all[0].split(":").at(-1), ...tail]);
	// TikTok pages this list by offset, so a second pass must read the same ids
	// before the collection counts as whole. Each run goes on with that pass.
	let states = second.states;
	let runs = 2;
	while (states["tiktok.collection_items"]?.resume && runs < 6) {
		const next = await runHarness({
			bundle: built.outfile,
			fixtures: fx.tiktokLongCollectionFixtures,
			scopes,
			initialState: states,
			timerScale: 0.01,
			gotoDelayMs: 20,
		});
		assert.deepEqual(next.ret, { ok: true }, next.log.slice(-20).join("\n"));
		states = next.states;
		runs += 1;
	}
	assert.ok(states["tiktok.collection_items"]);
	assert.equal(states["tiktok.collection_items"].resume, undefined, `unfinished after ${runs} runs`);
});

test("google_messages: a conversation that cannot be listed costs no saved place on the phone", async () => {
	const { collect, STREAMS } = await import("../../connectors/google_messages/collect.ts");
	const { MemoryPhone } = await import("../../connectors/google_messages/memory-phone.ts");
	const { CollectionOutcome } = await import("./collection-outcome.ts");
	const DAY = 24 * 60 * 60_000;
	const NOW = Date.parse("2026-06-01T00:00:00.000Z");
	/** 15 messages a day apart, the newest `newestAgo` days old. */
	const messages = (tag, newestAgo) =>
		Array.from({ length: 15 }, (_, i) => ({
			key: `${tag}${i}`,
			ms: NOW - (newestAgo + i) * DAY,
			text: `text ${tag}${i}`,
			from: "+15555550101",
		}));
	const phone = new MemoryPhone([
		{ address: "+15555550101", messages: messages("a", 10) },
		{ group: { id: "g", members: ["+15555550101", "+15555550102"] }, messages: messages("g", 20) },
	]);
	phone.unlisted = 1;
	const state = {};
	const ids = new Set();
	for (let run = 0; run < 15; run++) {
		const outcome = new CollectionOutcome("google_messages.", STREAMS);
		let left = 2;
		await collect(
			{
				requested: new Map(STREAMS.map((name) => [name, { name }])),
				state,
				emit: async (message) => {
					if (message.type === "STATE") outcome.checkpoint(message.stream, message.cursor);
					if (message.type === "SKIP_RESULT") outcome.skip(message);
					if (message.type === "DETAIL_COVERAGE") outcome.coverage(message);
				},
				emitRecord: async (stream, row) => {
					outcome.record(stream);
					if (stream === "messages") ids.add(row.id);
				},
			},
			{ phone, upload: null, maxFileBytes: 1, now: () => NOW, budget: { shouldStop: () => --left <= 0 } },
		);
		for (const { stream, checkpoint } of outcome.finalize(new Set(), new Set()).streams)
			if (checkpoint) state[stream] = checkpoint.cursor;
	}
	assert.equal(ids.size, 30);
	assert.equal(Object.keys(state.conversations?.rows ?? {}).length, 2);
});
