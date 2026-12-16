// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { buildPageshim } from "./build.mjs";
import { fixtureCorsHeaders, runHarness } from "./harness.mjs";
import { ResultStreamHarness } from "./result-stream-harness.mjs";

const root = join(process.cwd(), ".scratch", "pageshim-streaming-test");
const entryPoint = new URL(
	"./test-fixtures/streaming-runtime.ts",
	import.meta.url,
).pathname;
after(() => rm(root, { recursive: true, force: true }));

const fixtures = {
	hosts: /^https:\/\/chatgpt\.test\//,
	resolve: () => ({
		status: 200,
		contentType: "text/html",
		body: "<html></html>",
	}),
	setLoggedIn: () => {},
	loginUrl: "https://chatgpt.test/login",
	homeUrl: "https://chatgpt.test/",
};

const assertCleanRun = (run) =>
	assert.deepEqual(
		run.stubHits,
		[],
		"runtime used no missing shim members or Node stubs",
	);

async function runCoverageOutcome(messages, { resultStreaming = true, streamRecords = true, ...hostOptions } = {}) {
	await mkdir(root, { recursive: true });
	const bundle = join(root, "outcome.js");
	await buildPageshim({
		connector: "strava_browser",
		entryPoint: new URL("./test-fixtures/coverage-runtime.ts", import.meta.url).pathname,
		outfile: bundle,
		extraDefines: {
			PAGESHIM_COVERAGE_MESSAGES: JSON.stringify(messages),
			PAGESHIM_COVERAGE_THROW: "false",
			PAGESHIM_COVERAGE_RECORD: "true",
			PAGESHIM_COVERAGE_STREAM: String(streamRecords),
		},
	});
	return runHarness({ bundle, fixtures, scopes: ["chatgpt.conversations"],
		initialState: { "chatgpt.conversations": { checkpoint: "previous" } },
		resultStreaming, resultSpoolDirectory: join(root, `outcome-${resultStreaming}-${streamRecords}`), ...hostOptions });
}

for (const scopeMode of ["bounded", "resources", "unbounded"]) {
	test(`full refresh replacement follows PageShim DONE coverage: ${scopeMode}`, { timeout: 60_000 }, async () => {
		await mkdir(root, { recursive: true });
		const bundle = join(root, `replacement-${scopeMode}.js`);
		await buildPageshim({
			connector: "chatgpt",
			entryPoint: new URL("./test-fixtures/coverage-runtime.ts", import.meta.url).pathname,
			outfile: bundle,
			extraDefines: {
				PAGESHIM_COVERAGE_MESSAGES: "[]",
				PAGESHIM_COVERAGE_THROW: "false",
				PAGESHIM_COVERAGE_RECORD: "false",
				PAGESHIM_COVERAGE_STREAM: "true",
				PAGESHIM_COVERAGE_RANGE_MODE: JSON.stringify(scopeMode),
				PAGESHIM_COVERAGE_FULL_SCAN: "true",
			},
		});
		const scope = "chatgpt.conversations";
		const run = await runHarness({
			bundle, fixtures, scopes: [scope], resultStreaming: true,
			resultSpoolDirectory: join(root, `replacement-spool-${scopeMode}`),
		});
		assertCleanRun(run);
		assert.deepEqual(run.ret, { ok: true });
		const complete = scopeMode === "unbounded";
		const { records } = JSON.parse(await readFile(run.streamScopeFiles[scope], "utf8"));
		const collectedIds = records.map(record => record.id);
		assert.deepEqual(collectedIds, complete ? ["retained", "filtered"] : ["retained"]);

		// Model a replacement host: the DONE receipt determines whether it
		// discards unseen rows before upserting what this run delivered.
		const canReplace = run.streamDone.covered.includes("conversations");
		const storedIds = new Set(canReplace ? [] : ["previously-saved"]);
		for (const id of collectedIds) storedIds.add(id);
		assert.equal(storedIds.has("previously-saved"), !complete, "the host preserves unseen rows on a scoped run");
		assert.equal(canReplace, complete);
		assert.deepEqual(run.streamDone.wholeStreamEvidence, complete
			? { [scope]: { state_stream: "conversations", considered: 2, covered: 2, required_keys: [], hydrated_keys: [] } }
			: {});
	});
}

for (const [field, invalid] of [["considered", -1], ["covered", 1.5], ["gap_keys", null]]) {
	test(`malformed ${field} leaves the PageShim stream uncovered`, { timeout: 60_000 }, async () => {
		const run = await runCoverageOutcome([
			{ type: "STATE", stream: "conversations", cursor: { checkpoint: "candidate" } },
			{ type: "DETAIL_COVERAGE", stream: "conversations", considered: 1, covered: 1, [field]: invalid },
		], { initialState: {} });
		assertCleanRun(run);
		assert.deepEqual(run.ret, { ok: true });
		assert.deepEqual(run.streamDone.covered, []);
		assert.deepEqual(run.stateMessages, []);
	});
}

for (const bounded of [false, true]) {
	for (const resultStreaming of [false, true]) {
		for (const streamRecords of [false, true]) {
			test(`late real time-range filtering vetoes an earlier checkpoint: bounded=${bounded}, records=${streamRecords}, host=${resultStreaming}`, { timeout: 60_000 }, async () => {
				await mkdir(root, { recursive: true });
				const bundle = join(root, `late-bound-${bounded}-${resultStreaming}-${streamRecords}.js`);
				await buildPageshim({
					connector: "chatgpt",
					entryPoint: new URL("./test-fixtures/coverage-runtime.ts", import.meta.url).pathname,
					outfile: bundle,
					extraDefines: {
						PAGESHIM_COVERAGE_MESSAGES: "[]",
						PAGESHIM_COVERAGE_THROW: "false",
						PAGESHIM_COVERAGE_RECORD: "false",
						PAGESHIM_COVERAGE_STREAM: String(streamRecords),
						PAGESHIM_COVERAGE_RANGE_MODE: JSON.stringify(bounded ? "bounded" : "unbounded"),
					},
				});
				const run = await runHarness({ bundle, fixtures, scopes: ["chatgpt.conversations"],
					initialState: { "chatgpt.conversations": { checkpoint: "previous" } },
					resultStreaming, resultSpoolDirectory: join(root, `late-bound-spool-${bounded}-${resultStreaming}-${streamRecords}`) });
				assertCleanRun(run);
				assert.deepEqual(run.ret, { ok: true });
				assert.equal(run.data.error, undefined);
				const payload = resultStreaming
					? JSON.parse(await readFile(run.streamScopeFiles["chatgpt.conversations"], "utf8"))
					: run.result["chatgpt.conversations"];
				assert.deepEqual(payload.records.map(record => record.id), bounded ? ["retained"] : ["retained", "filtered"]);
				assert.deepEqual((resultStreaming ? run.streamDone : run.result).errors, []);
				assert.match(run.data.status, /^Complete!/);
				assert.deepEqual(run.stateMessages, bounded ? [] : [
					{ type: "STATE", stream: "chatgpt.conversations", cursor: { checkpoint: "candidate" } },
				]);
				assert.deepEqual(run.states, { "chatgpt.conversations": { checkpoint: bounded ? "previous" : "candidate" } });
			});
		}
	}
}

for (const streamRecords of [false, true]) {
	for (const resultStreaming of [false, true]) {
		for (const deferred of [false, true]) {
			test(`finalized healthy or deferred coverage keeps the latest eligible checkpoint: deferred=${deferred}, records=${streamRecords}, host=${resultStreaming}`, { timeout: 60_000 }, async () => {
				const run = await runCoverageOutcome([
					{ type: "STATE", stream: "conversations", cursor: { checkpoint: "first" } },
					...(deferred ? [{ type: "SKIP_RESULT", stream: "conversations", reason: "window_deferred",
						recovery_hint: { action: "retry_by_runtime", retryable: true } }] : []),
					{ type: "STATE", stream: "conversations", cursor: { checkpoint: "latest" } },
				], { streamRecords, resultStreaming });
				assert.equal(run.data.error, undefined);
				assert.match(run.data.status, deferred ? /^Partial:/ : /^Complete!/);
				assert.deepEqual(run.states, { "chatgpt.conversations": { checkpoint: "latest" } });
				assert.deepEqual(run.stateMessages, [{ type: "STATE", stream: "chatgpt.conversations", cursor: { checkpoint: "latest" } }]);
				if (resultStreaming) assert.ok(run.stateAckOrder < run.resultDoneAttemptOrder);
			});
		}
		for (const diagnostics of [{ considered: 2, covered: 1 }, { required_keys: ["a", "b"], hydrated_keys: ["a"] }]) {
			for (const stateFirst of [false, true]) {
				test(`deferred uncovered inventory vetoes STATE: counts=${"considered" in diagnostics}, stateFirst=${stateFirst}, records=${streamRecords}, host=${resultStreaming}`, { timeout: 60_000 }, async () => {
					const state = { type: "STATE", stream: "conversations", cursor: { checkpoint: "beyond-gap" } };
					const skip = { type: "SKIP_RESULT", stream: "conversations", reason: "window_deferred",
						recovery_hint: { action: "retry_by_runtime", retryable: true }, diagnostics };
					const run = await runCoverageOutcome(stateFirst ? [state, skip] : [skip, state], { resultStreaming, streamRecords });
					assert.equal(run.data.error, undefined);
					assert.match(run.data.status, /^Partial:/);
					assert.deepEqual(run.states, { "chatgpt.conversations": { checkpoint: "previous" } });
					assert.deepEqual(run.stateMessages, [], "uncovered evidence vetoes staging in either order");
					const done = resultStreaming ? run.streamDone : run.result;
					assert.equal(done.errors[0].code, "window_deferred");
					assert.deepEqual(done.errors[0].recovery_hint, { action: "retry_by_runtime", retryable: true });
				});
			}
		}
		for (const receipt of [
			{ type: "DETAIL_COVERAGE", considered: 2, covered: 1 },
			{ type: "SKIP_RESULT", reason: "page_unreadable", message: "Requested content could not be read." },
		]) {
			test(`late coverage veto preserves the committed cursor: ${receipt.type}, records=${streamRecords}, host=${resultStreaming}`, { timeout: 60_000 }, async () => {
				const run = await runCoverageOutcome([
					{ type: "STATE", stream: "conversations", cursor: { checkpoint: "invalid" } },
					{ ...receipt, stream: "conversations" },
				], { resultStreaming, streamRecords });
				assertCleanRun(run);
				assert.deepEqual(run.ret, { ok: true });
				assert.equal(run.data.error, undefined);
				assert.match(run.data.status, /^Partial:/);
				assert.deepEqual(run.states, { "chatgpt.conversations": { checkpoint: "previous" } });
				assert.deepEqual(run.stateMessages, [], "an ineligible cursor never reaches staging");
				if (resultStreaming) assert.equal(run.streamResult.completed, true);
			});
		}
	}
	test(`terminal receipt aggregation stays bounded and preserves incomplete counts: records=${streamRecords}`, { timeout: 60_000 }, async () => {
		const run = await runCoverageOutcome(Array.from({ length: 70 }, (_, i) => ({
			type: "SKIP_RESULT", stream: "conversations", reason: "page_unreadable",
			message: `${i}:` + "x".repeat(4096), recovery_hint: { action: "retry_by_runtime", retryable: true },
		})), { streamRecords });
		assertCleanRun(run);
		assert.deepEqual(run.ret, { ok: true });
		assert.equal(run.data.error, undefined);
		assert.equal(run.streamResult.completed, true);
		assert.match(run.data.status, /^Partial:/);
		assert.ok(JSON.stringify(["setData", ["result:done", run.streamDone]]).length < 262144);
		assert.equal(run.streamDone.errors.reduce((sum, error) => sum + (error.count ?? 1), 0), 70);
		assert.ok(run.streamDone.errors.some(error => error.reason.includes("0:")), "keep a bounded explanation sample");
		assert.equal(run.streamDone.errors[0].code, "page_unreadable");
		assert.deepEqual(run.streamDone.errors[0].recovery_hint, { action: "retry_by_runtime", retryable: true });
	});
	test(`distinct escape-heavy receipt overflow retains scope, counts, and a sample: records=${streamRecords}`, { timeout: 60_000 }, async () => {
		const run = await runCoverageOutcome(Array.from({ length: 70 }, (_, i) => ({
			type: "SKIP_RESULT", stream: "conversations", reason: `read_failed_${i}`, message: `${i}:` + '\\"\u0000'.repeat(4096),
		})), { streamRecords });
		assert.equal(run.data.error, undefined);
		assert.equal(run.streamResult.completed, true);
		assert.match(run.data.status, /^Partial:/);
		assert.equal(run.streamDone.errors.reduce((sum, error) => sum + (error.count ?? 1), 0), 70);
		assert.ok(JSON.stringify(["setData", ["result:done", run.streamDone]]).length < 262144);
		const overflow = run.streamDone.errors.find(error => error.code === "additional_collection_errors");
		assert.ok(overflow.count > 0);
		assert.equal(overflow.scope, "chatgpt.conversations");
		assert.equal(overflow.samples.length, 1);
		assert.ok(overflow.samples[0].length > 0);
	});
}

// Match the legacy host boundary: accepted data remains durable even if a
// subsequent STATE or final status bridge call fails. A sibling can commit first.
for (const failure of [{ failStateWriteAt: 1 }, { failStateWriteAt: 2 }, { failFinalStatusWrite: true }]) {
	test(`legacy accepted records survive later host failure: ${JSON.stringify(failure)}`, { timeout: 60_000 }, async () => {
		const acceptedResults = [];
		const scopes = ["chatgpt.conversations", "chatgpt.memories"];
		const initialState = Object.fromEntries(scopes.map(scope => [scope, { checkpoint: "previous" }]));
		const run = await runCoverageOutcome([
			{ type: "STATE", stream: "conversations", cursor: { checkpoint: "next" } },
			{ type: "RECORD", stream: "memories", data: { id: "sibling" } },
			{ type: "STATE", stream: "memories", cursor: { checkpoint: "sibling-next" } },
		], { resultStreaming: false, streamRecords: false, scopes, initialState, ...failure,
			observeBridge: (method, args, reply) => {
				if (method === "setData" && args[0] === "result" && !reply?.__shimError)
					acceptedResults.push(JSON.parse(args[1]));
			} });
		assertCleanRun(run);
		assert.equal(acceptedResults.length, 1, "never replace accepted data with an empty fatal payload");
		assert.deepEqual(run.result, acceptedResults[0]);
		assert.deepEqual(run.result["chatgpt.conversations"], { records: [{ id: "one" }] });
		assert.deepEqual(run.result["chatgpt.memories"], { records: [{ id: "sibling" }] });
		assert.deepEqual(run.result.errors, []);
		assert.equal(run.data.error, failure.failFinalStatusWrite ? "synthetic final status write failed" : "synthetic STATE write failed");
		const acknowledged = failure.failStateWriteAt ? failure.failStateWriteAt - 1 : 2;
		assert.equal(run.stateMessages.length, acknowledged);
		assert.deepEqual(run.states[scopes[0]], { checkpoint: acknowledged ? "next" : "previous" });
		assert.deepEqual(run.states[scopes[1]], { checkpoint: acknowledged === 2 ? "sibling-next" : "previous" });
	});
}

for (const optionRetryable of [false, true]) {
	for (const hintRetryable of [undefined, false, true]) {
		test(`reported recovery normalizes retryability independently: option=${optionRetryable}, hint=${hintRetryable}`, { timeout: 60_000 }, async () => {
			await mkdir(root, { recursive: true });
			const bundle = join(root, "report-recovery.js");
			await buildPageshim({ connector: "strava_browser",
				entryPoint: new URL("./test-fixtures/stream-failure-runtime.ts", import.meta.url).pathname,
				outfile: bundle, extraDefines: { PAGESHIM_STREAM_FAILURE_MODE: JSON.stringify("report"),
					PAGESHIM_STREAM_FAILURE_OPTIONS: JSON.stringify({ retryable: optionRetryable,
						recoveryHint: { action: "retry_by_runtime", ...(hintRetryable === undefined ? {} : { retryable: hintRetryable }) } }) } });
			for (const resultStreaming of [false, true]) {
				const run = await runHarness({ bundle, fixtures, scopes: ["chatgpt.conversations"], resultStreaming,
					resultSpoolDirectory: join(root, `recovery-${optionRetryable}-${hintRetryable}-${resultStreaming}`) });
				assert.equal(run.data.error, undefined);
				assert.match(run.data.status, /^Partial:/);
				const done = resultStreaming ? run.streamDone : run.result;
				assert.equal(done.errors[0].code, "stream_collection_failed");
				assert.deepEqual(done.errors[0].recovery_hint, { action: "retry_by_runtime", retryable: hintRetryable ?? optionRetryable });
				assert.deepEqual(run.stateMessages, []);
			}
		});
	}
}

for (const code of ["linkedin_session_dead", "meta_session_required"]) {
	test(`typed fatal metadata survives the legacy result boundary: ${code}`, { timeout: 60_000 }, async () => {
		await mkdir(root, { recursive: true });
		const bundle = join(root, "typed-fatal.js");
		await buildPageshim({ connector: "strava_browser", entryPoint: new URL("./test-fixtures/coverage-runtime.ts", import.meta.url).pathname,
			outfile: bundle, extraDefines: { PAGESHIM_COVERAGE_MESSAGES: JSON.stringify([{ type: "STATE", stream: "conversations", cursor: { invalid: true } }]),
				PAGESHIM_COVERAGE_RECORD: "false", PAGESHIM_COVERAGE_STREAM: "false", PAGESHIM_COVERAGE_THROW: "false", PAGESHIM_TERMINAL_CODE: JSON.stringify(code) } });
		const run = await runHarness({ bundle, fixtures, scopes: ["chatgpt.conversations"] });
		assert.equal(run.data.error, "Authentication rejected.");
		assert.deepEqual(run.result.errors, [{ errorClass: "auth_failed", reason: "Authentication rejected.", disposition: "fatal", phase: "collect",
			code, recovery_hint: { action: "manual_action_required", retryable: false } }]);
		assert.deepEqual(run.stateMessages, []);
		assert.doesNotMatch(run.data.status, /^(Complete!|Partial:)/);
	});
}

async function buildSyntheticBundle(
	recordCount,
	swallowEmitErrors = false,
	surrogateEdge = false,
	serializeError = false,
	partialResult = false,
	negativeHeapControl = false,
	evaluateResultMiB = 0,
	recordTextUnits = 100_000,
	bridgeCallTimeoutMs = 30_000,
	emitState = false,
	evaluateChar = "x",
) {
	await mkdir(root, { recursive: true });
	const outfile = join(root, `stream-${recordCount}.js`);
	await buildPageshim({
		connector: "strava_browser",
		entryPoint,
		outfile,
		minify: true,
		bridgeCallTimeoutMs,
		extraDefines: {
			PAGESHIM_SYNTHETIC_RECORD_COUNT: String(recordCount),
			PAGESHIM_SWALLOW_EMIT_ERRORS: String(swallowEmitErrors),
			PAGESHIM_SURROGATE_EDGE: String(surrogateEdge),
			PAGESHIM_SERIALIZE_ERROR: String(serializeError),
			PAGESHIM_PARTIAL_RESULT: String(partialResult),
			PAGESHIM_NEGATIVE_HEAP_CONTROL: String(negativeHeapControl),
			PAGESHIM_EVALUATE_RESULT_MIB: String(evaluateResultMiB),
			PAGESHIM_SYNTHETIC_RECORD_TEXT_UNITS: String(recordTextUnits),
			PAGESHIM_EMIT_STATE: String(emitState),
			PAGESHIM_EVALUATE_CHAR: JSON.stringify(evaluateChar),
		},
	});
	return outfile;
}

test("a rejected result completion after STATE ack leaves the prior cursor uncommitted", {
	timeout: 180_000,
}, async () => {
	const bundle = await buildSyntheticBundle(
		3,
		false,
		false,
		false,
		false,
		false,
		0,
		100_000,
		30_000,
		true,
	);
	const spoolDirectory = join(root, "spool-state-ack-done-failure");
	const initialState = {
		"chatgpt.conversations": { checkpoint: "previous" },
	};
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			initialState,
			resultStreaming: true,
			stateAckDelayMs: 20,
			resultSpoolDirectory: spoolDirectory,
			resultStreamFailure: { key: "result:done" },
		});
		assert.equal(
			run.stateMessages.length,
			1,
			JSON.stringify({ calls: run.calls, data: run.data, log: run.log, result: run.result }),
		);
		assert.ok(run.stateAckOrder > 0);
		assert.ok(run.stateAckOrder < run.resultDoneAttemptOrder);
		assert.equal(run.streamResult.completed, false);
		assert.equal(run.streamDone, null);
		assert.equal(run.result, null);
		assert.equal(run.data.error, "simulated result protocol rejection");
		assert.deepEqual(run.states, initialState);
		assertCleanRun(run);
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

function sha256File(path) {
	return new Promise((resolve, reject) => {
		const hash = createHash("sha256");
		const input = createReadStream(path);
		input.on("data", (chunk) => hash.update(chunk));
		input.on("error", reject);
		input.on("end", () => resolve(hash.digest("hex")));
	});
}

test("result stream accepts ordered chunks and an identical last-sequence retry", async () => {
	await mkdir(join(process.cwd(), ".scratch"), { recursive: true });
	const directory = await mkdtemp(
		join(process.cwd(), ".scratch/pageshim-stream-"),
	);
	const host = new ResultStreamHarness({
		approvedScopes: ["chatgpt.conversations"],
		directory,
	});
	try {
		await host.setData("result:begin", {
			scope: "chatgpt.conversations",
			traceId: "run-1",
		});
		await host.setData("result:chunk", {
			scope: "chatgpt.conversations",
			sequence: 0,
			text: '[{"text":"hello 😀"}',
			traceId: "run-1",
		});
		await assert.rejects(
			host.setData("result:chunk", {
				scope: "chatgpt.conversations",
				sequence: 0,
				text: "changed retry",
			}),
		);
		await host.setData("result:chunk", {
			scope: "chatgpt.conversations",
			sequence: 0,
			text: '[{"text":"hello 😀"}',
		});
		await host.setData("result:chunk", {
			scope: "chatgpt.conversations",
			sequence: 1,
			text: "]",
		});
		await host.setData("result:scope-done", {
			scope: "chatgpt.conversations",
			chunkCount: 2,
		});
		await host.setData("result:done", { scopeCount: 1 });

		assert.equal(
			await readFile(host.scopeFile("chatgpt.conversations"), "utf8"),
			'[{"text":"hello 😀"}]',
		);
		assert.equal(host.summary().totalCodeUnits, 21);
	} finally {
		await host.dispose();
		await rm(directory, { recursive: true, force: true });
	}
});

test("result stream rejects malformed order, mixed protocols, and split surrogates", async () => {
	await mkdir(join(process.cwd(), ".scratch"), { recursive: true });
	const directory = await mkdtemp(
		join(process.cwd(), ".scratch/pageshim-stream-"),
	);
	const host = new ResultStreamHarness({
		approvedScopes: ["chatgpt.conversations"],
		directory,
	});
	try {
		await host.setData("result:begin", { scope: "chatgpt.conversations" });
		await assert.rejects(
			host.setData("result:chunk", {
				scope: "chatgpt.conversations",
				sequence: 0,
				text: `x${String.fromCharCode(0xd83d)}`,
			}),
		);
		await assert.rejects(
			host.setData("result:chunk", {
				scope: "chatgpt.conversations",
				sequence: 0,
				text: "x".repeat(256 * 1024 + 1),
			}),
		);
		await assert.rejects(
			host.setData("result:chunk", {
				scope: "chatgpt.conversations",
				sequence: 1,
				text: "gap",
			}),
		);
		await assert.rejects(host.setData("result", "{}"));
	} finally {
		await host.dispose();
		await rm(directory, { recursive: true, force: true });
	}
});

test("a host without page.input gets the legacy result path for bounded results", {
	timeout: 180_000,
}, async () => {
	const bundle = await buildSyntheticBundle(1);
	const run = await runHarness({
		bundle,
		fixtures,
		scopes: ["chatgpt.conversations", "chatgpt.messages"],
	});
	assert.equal(run.ret.ok, true);
	assert.equal(run.streamResult, null);
	assert.equal(run.result["chatgpt.conversations"].records.length, 1);
	assert.equal(run.result["chatgpt.messages"].records.length, 1);
	assertCleanRun(run);
});

test("runtime chunking keeps an astral character intact at the size boundary", {
	timeout: 180_000,
}, async () => {
	const bundle = await buildSyntheticBundle(1, false, true);
	const spoolDirectory = join(root, "spool-surrogate-edge");
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			resultSpoolDirectory: spoolDirectory,
		});
		assert.equal(run.ret.ok, true, run.log.slice(-20).join("\n"));
		assert.ok(run.streamResult.maxChunkUnits <= 256 * 1024);
		const scope = JSON.parse(
			await readFile(run.streamScopeFiles["chatgpt.messages"], "utf8"),
		);
		assert.equal(scope.records[0].text, `${"x".repeat(262_134)}😀z`);
		assertCleanRun(run);
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

test("small records share result chunks instead of one bridge message each", {
	timeout: 180_000,
}, async () => {
	const bundle = await buildSyntheticBundle(
		2000,
		false,
		false,
		false,
		false,
		false,
		0,
		50,
	);
	const spoolDirectory = join(root, "spool-coalesced-records");
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			resultSpoolDirectory: spoolDirectory,
		});
		assert.equal(run.ret.ok, true, run.log.slice(-20).join("\n"));
		const scope = JSON.parse(
			await readFile(run.streamScopeFiles["chatgpt.messages"], "utf8"),
		);
		assert.equal(scope.records.length, 2000);
		assert.ok(run.streamResult.maxChunkUnits <= 256 * 1024);
		// About 140 Ki units of records fit in two chunks; one message per record
		// (and per separator) needed about 4,000.
		assert.ok(
			run.streamResult.messageCount < 20,
			`expected few stream messages, got ${run.streamResult.messageCount}`,
		);
		assertCleanRun(run);
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

test("a shell that never acknowledges a result chunk fails with a timeout", {
	timeout: 180_000,
}, async () => {
	const bundle = await buildSyntheticBundle(
		1, false, false, false, false, false, 0, 100_000, 50,
	);
	const run = await runHarness({
		bundle,
		fixtures,
		scopes: ["chatgpt.conversations", "chatgpt.messages"],
		resultStreaming: true,
		resultStreamNeverAck: true,
		resultSpoolDirectory: join(root, "spool-never-ack"),
	});
	assert.equal(run.data.error, "PageShim bridge call setData timed out after 50ms");
	assert.ok(run.elapsedMs < 5_000, `run took ${run.elapsedMs}ms`);
	assertCleanRun(run);
});

test("a stream-sync shell that saves each scope before acknowledging it still completes", {
	timeout: 180_000,
}, async () => {
	// The stream-sync host answers result:scope-done only after the scope is
	// saved, which can take longer than any one bridge call may. That wait is
	// paced by the host, so a slow save must not fail the run. The bridge
	// budget leaves room for ordinary chunk writes on a loaded CI runner; the
	// held acknowledgement still runs well past it.
	const bridgeCallTimeoutMs = 500;
	const bundle = await buildSyntheticBundle(
		3, false, false, false, false, false, 0, 1_000, bridgeCallTimeoutMs,
	);
	const spoolDirectory = join(root, "spool-slow-scope-done");
	const observed = [];
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			scopeDoneAckDelayMs: bridgeCallTimeoutMs * 6,
			observeBridge: (method, args) => observed.push([method, args]),
			resultSpoolDirectory: spoolDirectory,
		});
		assert.equal(run.ret.ok, true, run.log.slice(-20).join("\n"));
		assert.equal(run.data.error, undefined);
		assert.equal(run.streamResult.completed, true);
		assert.equal(run.streamResult.scopeCount, 2);
		assert.ok(!observed.some(([method]) => method === "resultFlowNext"));
		assert.ok(observed.filter(([method,[key]]) => method === "setData" && key === "result:scope-done")
			.every(([, [, payload]]) => !Object.hasOwn(payload, "flow")));
		assertCleanRun(run);
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

for (const mode of ["ready", "silent", "duplicate", "wrong-boundary", "failed", "late-ack",
	"keepalives-only", "late-ready", "late-ready-after-silence", "invalid-deadline"]) {
	test(`v1 scope save gates next begin and checkpoint: ${mode}`, { timeout: 180_000 }, async () => {
		const timeout = 250;
		const bundle = await buildSyntheticBundle(
			3, false, false, false, false, false, 0, 1_000, timeout, true,
		);
		const ops = [];
		const polls = [];
		const settled = [];
		const readyAfterError = mode === "late-ready" || mode === "late-ready-after-silence";
		const deadlineMs = {
			"keepalives-only": 450,
			"late-ready": 150,
			"late-ready-after-silence": timeout + 50,
			"invalid-deadline": 0,
		}[mode];
		const failed = Promise.withResolvers();
		const lateReady = Promise.withResolvers();
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			resultSpoolDirectory: join(root, `result-flow-${mode}`),
			scopeDoneAckDelayMs: mode === "late-ack" ? timeout * 3 : 0,
			resultFlowDeadlineMs: deadlineMs,
			clockNowMs: 0,
			async observeBridge(method, args, reply) {
				if (method === "setData") ops.push(args);
				if (readyAfterError && method === "setData" && args[0] === "error") {
					failed.resolve();
					// Let the late ready reply reach the runner before acknowledging the error.
					await lateReady.promise;
					await setImmediate();
				}
				if (method === "resultFlowNext" && reply?.kind === "ready") {
					ops.push(["ready", reply.boundary]);
					lateReady.resolve();
				}
			},
			async resultFlowNext(scope, boundary, afterSeq) {
				polls.push([scope, boundary, afterSeq]);
				if (mode === "silent") return new Promise(() => {});
				const frame = { v: 1, scope, boundary, seq: afterSeq + 1, kind: "keepalive" };
				if (readyAfterError) {
					await failed.promise;
					// For host silence the poll expires first. Wait past the
					// remaining save budget before the host produces ready.
					if (mode === "late-ready-after-silence")
						await new Promise((resolve) => setTimeout(resolve, deadlineMs - timeout + 25));
					return { ...frame, kind: "ready" };
				}
				assert.ok(mode !== "keepalives-only" || afterSeq < 10, "polls continued past the save budget");
				if (mode === "failed" || mode === "invalid-deadline") return { ...frame, kind: "failed" };
				if (mode === "wrong-boundary") return { ...frame, boundary: boundary + 1 };
				if (mode === "duplicate" && afterSeq) return { ...frame, seq: afterSeq };
				await new Promise((resolve) => setTimeout(resolve, 100));
				if (mode === "ready" && afterSeq === 3) {
					settled.push(Date.now());
					return { ...frame, kind: "ready" };
				}
				return frame;
			},
		});
		const eventNames = ops.map(([key]) => key);
		if (mode === "ready") {
			assert.equal(run.data.error, undefined);
			assert.ok(run.streamResult.completed);
			assert.equal(run.streamResult.scopeCount, 2);
			assert.deepEqual(ops.filter(([key]) => key === "result:scope-done")
				.map(([, event]) => event.flow), [{ v: 1, boundary: 1 }, { v: 1, boundary: 2 }]);
			assert.deepEqual(polls.map(([, boundary, seq]) => [boundary, seq]),
				[[1, 0], [1, 1], [1, 2], [1, 3], [2, 0], [2, 1], [2, 2], [2, 3]]);
			assert.equal(settled.length, 2);
			const idx = eventNames.reduce((out, name, i) => name === "result:begin" ? [...out, i] : out, []);
			assert.ok(eventNames.indexOf("ready") < idx[1]);
			assert.ok(eventNames.lastIndexOf("ready") < eventNames.indexOf("result:done"));
		} else {
			const expected = mode === "late-ack" ? "PageShim bridge call setData timed out after 250ms" :
				mode === "silent" || mode === "late-ready-after-silence" ? "PageShim result flow host silence" :
				mode === "keepalives-only" || mode === "late-ready" ? "PageShim result flow host save deadline passed" :
				mode === "failed" ? "PageShim result flow host failure" : "PageShim result flow protocol error";
			assert.equal(run.data.error, expected);
			assert.equal(eventNames.filter((name) => name === "result:begin").length, 1);
			assert.ok(!eventNames.includes("STATE") && !eventNames.includes("result:done"));
			assert.doesNotMatch(run.data.status ?? "", /^(Complete!|Partial:)/);
			assert.equal(run.streamResult.completed, false);
			if (mode === "late-ack" || mode === "invalid-deadline") assert.deepEqual(polls, []);
			if (mode === "keepalives-only") assert.ok(polls.length >= 2 && polls.length <= 10);
			if (readyAfterError) {
				assert.equal(polls.length, 1);
				assert.ok(eventNames.indexOf("error") < eventNames.indexOf("ready"));
				assert.equal(eventNames.filter((name) => name === "ready").length, 1);
			}
		}
		assertCleanRun(run);
	});
}

for (const readyAfterSendMs of [90, 120]) {
	test(`v1 scope save with an 80ms receipt delay and ready at ${readyAfterSendMs}ms after send`, async (t) => {
		const { definePageShimEntry } = await import("./runtime.ts");
		const scopeNames = ["conversations", "messages"];
		const events = [];
		let now = 1_000;
		let sentAt;
		t.mock.method(performance, "now", () => now);
		t.after(() => { delete globalThis.__pageshimMain; });

		definePageShimEntry(() => ({
			platform: "chatgpt",
			scopes: scopeNames.map((name) => `chatgpt.${name}`),
			version: "1.0.0",
			probe: async () => true,
			async collect({ emit }) {
				for (const stream of scopeNames)
					await emit({ type: "RECORD", stream, data: { id: stream } });
				await emit({ type: "STATE", stream: "conversations", cursor: { checkpoint: "next" } });
			},
			toScope: (_stream, records) => ({ records }),
			summarize: () => ({ count: 2, label: "records", details: {} }),
		}));

		await globalThis.__pageshimMain({
			input: () => null,
			requestedScopes: () => scopeNames.map((name) => `chatgpt.${name}`),
			async setData(key, value) {
				events.push([key, value]);
				if (key !== "result:scope-done") return;
				sentAt = now;
				now = sentAt + 80;
				return { v: 1, boundary: value.flow.boundary, deadlineMs: 100 };
			},
			async resultFlowNext(scope, boundary, afterSeq) {
				now = sentAt + readyAfterSendMs;
				return { v: 1, scope, boundary, seq: afterSeq + 1, kind: "ready" };
			},
		}, {}, true);

		const keys = events.map(([key]) => key);
		const starts = keys.filter((key) => key === "result:begin");
		const errors = events.filter(([key]) => key === "error").map(([, reason]) => reason);
		const statuses = events.filter(([key]) => key === "status").map(([, status]) => status);
		if (readyAfterSendMs === 120) {
			assert.deepEqual(errors, ["PageShim result flow host save deadline passed"]);
			assert.equal(starts.length, 1);
			assert.ok(!keys.includes("STATE") && !keys.includes("result:done"));
			assert.ok(statuses.every((status) => !/^(Complete!|Partial:)/.test(status)));
		} else {
			assert.deepEqual(errors, []);
			assert.equal(starts.length, 2);
			assert.ok(keys.includes("STATE") && keys.includes("result:done"));
			assert.equal(statuses.at(-1), "Complete! 2 records");
		}
	});
}

test("v1 serialized scope waits for save before publishing its checkpoint", { timeout: 60_000 }, async () => {
	const events = [];
	const scope = "chatgpt.conversations";
	const run = await runCoverageOutcome(
		[{ type: "STATE", stream: "conversations", cursor: { checkpoint: "next" } }],
		{
			streamRecords: false,
			observeBridge(method, args, reply) {
				if (method === "resultFlowNext") events.push([reply.kind, ...args]);
				if (method !== "setData") return;
				const [key, payload] = args;
				if (key === "result:scope-done") events.push([key, payload.scope, payload.flow]);
				if (key === "STATE" || key === "result:done") events.push([key]);
			},
			async resultFlowNext(scope, boundary, afterSeq) {
				return { v: 1, scope, boundary, seq: afterSeq + 1, kind: "ready" };
			},
		},
	);

	assert.equal(run.data.error, undefined);
	assert.equal(run.streamResult.completed, true);
	assert.deepEqual(events, [
		["result:scope-done", scope, { v: 1, boundary: 1 }],
		["ready", scope, 1, 0],
		["STATE"],
		["result:done"],
	]);
	assert.deepEqual(run.stateMessages, [
		{ type: "STATE", stream: scope, cursor: { checkpoint: "next" } },
	]);
	assertCleanRun(run);
});

test("goto allows 2.5x the base bridge timeout for slow proxies while still bounding hung navigations", async () => {
	const { bridgeCallTimeoutFor, withBridgeCallTimeout } = await import(
		"./runtime.ts"
	);
	assert.equal(bridgeCallTimeoutFor("goto", 30_000), 75_000);
	assert.equal(bridgeCallTimeoutFor("setData", 30_000), 30_000);

	// 80ms exceeds the 50ms base bridge timeout (would have failed on the old
	// 1x cap), but fits inside the 125ms (2.5x) goto bridge timeout.
	const slowShim = withBridgeCallTimeout(
		{
			goto: () => new Promise((resolve) => setTimeout(() => resolve(null), 80)),
			setData: () =>
				new Promise((resolve) => setTimeout(() => resolve(undefined), 80)),
			evaluate: async () => null,
			sleep: async () => {},
			promptUser: async () => ({}),
			httpFetch: async () => ({
				ok: true,
				status: 200,
				text: "",
				json: null,
				headers: {},
			}),
			requestedScopes: [],
		},
		() => {},
		50,
	);
	assert.equal(await slowShim.goto("https://chatgpt.test/home"), null);
	await assert.rejects(
		() => slowShim.setData("k", "v"),
		/PageShim bridge call setData timed out after 50ms/,
	);

	// A hung navigation still fails cleanly at the 125ms (2.5x) goto timeout.
	const hungShim = withBridgeCallTimeout(
		{
			goto: () => new Promise(() => {}),
			setData: async () => {},
			evaluate: async () => null,
			sleep: async () => {},
			promptUser: async () => ({}),
			httpFetch: async () => ({
				ok: true,
				status: 200,
				text: "",
				json: null,
				headers: {},
			}),
			requestedScopes: [],
		},
		() => {},
		50,
	);
	await assert.rejects(
		() => hungShim.goto("https://chatgpt.test/home"),
		/PageShim bridge call goto timed out after 125ms/,
	);
});

test("streaming bounds each transfer while spooling a 150 MB result", {
	timeout: 600_000,
}, async () => {
	const recordCount = 1500;
	const bundle = await buildSyntheticBundle(recordCount);
	const spoolDirectory = join(root, "spool-150mb");
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			sampleHeap: true,
			resultSpoolDirectory: spoolDirectory,
		});
		assert.equal(run.ret.ok, true, run.log.slice(-20).join("\n"));
		assertCleanRun(run);
		assert.equal(run.result, null);
		assert.equal(run.streamResult.mode, "stream");
		assert.equal(run.streamResult.scopeCount, 2);
		assert.equal(run.streamResult.rejectedMessages, 0);
		assert.equal(run.streamResult.completed, true);
		assert.ok(run.streamResult.totalCodeUnits > 150_000_000);
		assert.ok(run.streamResult.maxChunkUnits <= 256 * 1024);
		assert.ok(run.maxHeapBytes < 64 * 1024 * 1024);
		assert.deepEqual(Object.keys(run.streamScopeFiles), [
			"chatgpt.messages",
			"chatgpt.conversations",
		]);

		const record = JSON.stringify({ text: "x".repeat(100_000) });
		const expected = createHash("sha256");
		expected.update('{"records":[');
		for (let i = 0; i < recordCount; i++) {
			if (i > 0) expected.update(",");
			expected.update(record);
		}
		expected.update("]}");
		assert.equal(
			await sha256File(run.streamScopeFiles["chatgpt.messages"]),
			expected.digest("hex"),
		);
		assert.equal(
			await readFile(run.streamScopeFiles["chatgpt.conversations"], "utf8"),
			JSON.stringify({
				records: Array.from({ length: recordCount }, (_, id) => ({ id })),
			}),
		);
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

test("CDP heap sampling catches a retained allocation above the streaming bound", {
	timeout: 180_000,
}, async () => {
	const bundle = await buildSyntheticBundle(
		2,
		false,
		false,
		false,
		false,
		true,
	);
	const spoolDirectory = join(root, "spool-heap-control");
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			resultSpoolDirectory: spoolDirectory,
			sampleHeap: true,
		});
		assert.ok(
			run.maxHeapBytes > 64 * 1024 * 1024,
			`sampled heap was ${run.maxHeapBytes} bytes`,
		);
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

test("a 60 MiB single conversation crosses the bridge only in bounded pieces", {
	timeout: 180_000,
}, async () => {
	const bundle = await buildSyntheticBundle(
		0,
		false,
		false,
		false,
		false,
		false,
		60,
	);
	const spoolDirectory = join(root, "spool-large-evaluate-result");
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			resultSpoolDirectory: spoolDirectory,
		});
		assert.equal(run.ret.ok, true, run.log.slice(-20).join("\n"));
		assert.equal(run.streamResult.completed, true);
		// 60 MiB of JSON text in 120 Ki slices.
		assert.ok(run.bridgeCallCount > 500);
		assert.ok(run.maxBridgePayloadUnits <= 256 * 1024);
		const conversations = JSON.parse(
			await readFile(run.streamScopeFiles["chatgpt.conversations"], "utf8"),
		);
		assert.deepEqual(conversations.records, [
			{
				id: "synthetic-60mb-conversation",
				messageCharacters: 60 * 1024 * 1024,
			},
		]);
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

test("an evaluation slice stays within the bridge bound when every character is escaped twice", {
	timeout: 180_000,
}, async () => {
	// A quote becomes two units in the page's JSON text and four after the
	// bridge serializes the slice again: the worst case for the slice size.
	const bundle = await buildSyntheticBundle(
		0,
		false,
		false,
		false,
		false,
		false,
		1,
		100_000,
		30_000,
		false,
		'"',
	);
	const spoolDirectory = join(root, "spool-escaped-evaluate-result");
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			resultSpoolDirectory: spoolDirectory,
		});
		assert.equal(run.ret.ok, true, run.log.slice(-20).join("\n"));
		assert.ok(run.maxBridgePayloadUnits <= 256 * 1024);
		const conversations = JSON.parse(
			await readFile(run.streamScopeFiles["chatgpt.conversations"], "utf8"),
		);
		assert.equal(conversations.records[0].messageCharacters, 1024 * 1024);
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

test("an evaluation result above the per-item bound fails with a clear error", {
	timeout: 180_000,
}, async () => {
	const bundle = await buildSyntheticBundle(
		0,
		false,
		false,
		false,
		false,
		false,
		65,
	);
	const spoolDirectory = join(root, "spool-oversized-evaluate-result");
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			resultSpoolDirectory: spoolDirectory,
		});
		assert.equal(run.ret.ok, true);
		assert.match(
			run.data.error,
			/PageShim evaluation result .* per-item limit/,
		);
		assert.ok(run.maxBridgePayloadUnits <= 256 * 1024);
		assert.equal(run.streamResult, null);
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

test("a rejected stream chunk is terminal and is not retried", {
	timeout: 180_000,
}, async () => {
	const bundle = await buildSyntheticBundle(3);
	const spoolDirectory = join(root, "spool-terminal-error");
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			resultSpoolDirectory: spoolDirectory,
			resultStreamFailure: { key: "result:chunk", sequence: 0 },
		});
		assert.equal(run.result, null);
		assert.equal(run.data.error, "simulated result protocol rejection");
		assert.equal(run.streamResult.completed, false);
		assert.equal(run.streamResult.rejectedMessages, 1);
		assert.equal(run.streamResult.messageCount, 2);
		assertCleanRun(run);
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

test("a collector cannot swallow a rejected chunk and complete a partial scope", {
	timeout: 180_000,
}, async () => {
	const bundle = await buildSyntheticBundle(3, true);
	const spoolDirectory = join(root, "spool-swallowed-error");
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			resultSpoolDirectory: spoolDirectory,
			resultStreamFailure: { key: "result:chunk", sequence: 0 },
		});
		assert.equal(run.data.error, "simulated result protocol rejection");
		assert.equal(run.streamResult.completed, false);
		assert.equal(run.streamResult.rejectedMessages, 1);
		assert.equal(run.streamResult.messageCount, 2);
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

test("a collector cannot swallow a record serialization error and complete invalid JSON", {
	timeout: 180_000,
}, async () => {
	const bundle = await buildSyntheticBundle(3, true, false, true);
	const spoolDirectory = join(root, "spool-serialization-error");
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			resultSpoolDirectory: spoolDirectory,
		});
		assert.equal(run.data.error, "Do not know how to serialize a BigInt");
		assert.equal(run.streamResult.completed, false);
		assert.ok(run.streamResult.totalCodeUnits > 100_000);
		const partial = await readFile(
			run.streamScopeFiles["chatgpt.messages"],
			"utf8",
		);
		assert.equal(
			partial,
			`{"records":[${JSON.stringify({ text: "x".repeat(100_000) })}`,
		);
		assert.doesNotMatch(partial, /,,/);
		assertCleanRun(run);
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

test("streamed collection errors set a partial status", {
	timeout: 180_000,
}, async () => {
	const bundle = await buildSyntheticBundle(2, false, false, false, true);
	const spoolDirectory = join(root, "spool-partial-result");
	try {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: ["chatgpt.conversations", "chatgpt.messages"],
			resultStreaming: true,
			resultSpoolDirectory: spoolDirectory,
		});
		assert.equal(run.streamResult.completed, true);
		assert.equal(run.data.status, "Partial: 2 conversations");
	} finally {
		await rm(spoolDirectory, { recursive: true, force: true });
	}
});

test("the browser harness rejects both orders of mixed result protocols", {
	timeout: 180_000,
}, async () => {
	const mixedEntry = new URL(
		"./test-fixtures/protocol-mixed.ts",
		import.meta.url,
	).pathname;
	for (const legacyFirst of [true, false]) {
		const outfile = join(root, `protocol-mixed-${legacyFirst}.js`);
		await buildPageshim({
			connector: "strava_browser",
			entryPoint: mixedEntry,
			outfile,
			extraDefines: { PAGESHIM_LEGACY_FIRST: String(legacyFirst) },
		});
		const run = await runHarness({
			bundle: outfile,
			fixtures,
			scopes: ["chatgpt.conversations"],
			resultStreaming: true,
			resultSpoolDirectory: join(root, `spool-mixed-${legacyFirst}`),
			// A host that takes both protocols, so the mix itself is rejected.
			acceptLegacyResult: true,
		});
		assert.deepEqual(run.ret, {
			ok: false,
			error: "cannot mix result protocols",
		});
	}
});

test("coverage receipts distinguish incomplete inventory, complete runs, and real failures", {
	timeout: 180_000,
}, async () => {
	const scenarios = [
		{ name: "inventory", type: "SKIP_RESULT", reason: "inventory_not_proven_complete" },
		{ name: "bounded", type: "SKIP_RESULT", reason: "inventory_bounded" },
		{ name: "truncated", type: "SKIP_RESULT", reason: "pagination_cap_truncated" },
		{ name: "counts", type: "SKIP_RESULT", reason: "inventory", diagnostics: { considered: 3, covered: 1 } },
		{ name: "detail-counts", type: "DETAIL_COVERAGE", considered: 3, covered: 1 },
		{ name: "detail-keys", type: "DETAIL_COVERAGE", required_keys: ["a", "b"], hydrated_keys: ["a"] },
		{ name: "detail-gap", type: "DETAIL_COVERAGE", gap_keys: ["b"] },
		{ name: "complete", type: "DETAIL_COVERAGE", considered: 1, covered: 1, required_keys: ["a"], hydrated_keys: ["a"], complete: true },
		{ name: "failure", type: "DETAIL_COVERAGE", considered: 2, covered: 1, failure: true },
		{ name: "zero-inventory", type: "SKIP_RESULT", reason: "inventory_not_proven_complete", empty: true },
		// The desktop runtime's other unproven-enumeration cause: one readable
		// record and no coverage diagnostics is still partial, never Complete!.
		{ name: "linkedin-cause", type: "SKIP_RESULT", reason: "linkedin_enumeration_unproven" },
	];
	await mkdir(root, { recursive: true });
	for (const resultStreaming of [false, true]) {
		for (const streamRecords of [false, true]) {
			for (const scenario of scenarios) {
				const { name, complete, failure, empty, ...message } = scenario;
				const bundle = join(root, "coverage.js");
				await buildPageshim({
					connector: "strava_browser",
					entryPoint: new URL("./test-fixtures/coverage-runtime.ts", import.meta.url).pathname,
					outfile: bundle,
					extraDefines: {
						PAGESHIM_COVERAGE_MESSAGES: JSON.stringify([{ ...message, stream: "conversations" }]),
						PAGESHIM_COVERAGE_THROW: String(Boolean(failure)),
						PAGESHIM_COVERAGE_RECORD: String(!empty),
						PAGESHIM_COVERAGE_STREAM: String(streamRecords),
					},
				});
				const run = await runHarness({
					bundle, fixtures, scopes: ["chatgpt.conversations"],
					resultStreaming,
					resultSpoolDirectory: join(root, `coverage-${name}-${resultStreaming}-${streamRecords}`),
				});
				assertCleanRun(run);
				assert.deepEqual(run.ret, { ok: true }, name);
				if (failure) {
					assert.equal(run.data.error, "synthetic network failure");
					assert.doesNotMatch(run.data.status, /^(Partial:|Complete!)/);
					if (!resultStreaming) assert.equal(run.result.errors[0].errorClass, "network_error");
				} else {
					assert.equal(run.data.error, undefined, name);
					assert.match(run.data.status, complete ? /^Complete!/ : /^Partial:/, name);
					const errors = resultStreaming ? run.streamDone.errors : run.result.errors;
					assert.equal(errors.length, complete ? 0 : 1, name);
					if (!complete) assert.equal(errors[0].errorClass, "partial", name);
				}
			}
		}
	}
});

// A stream failure reported with the portable reason, as a raw SKIP_RESULT or
// through ctx.reportStreamFailure, is the same partial outcome as an unproven
// enumeration: with no records the thin host still gets a result with the
// failed scope omitted and its error, never a run error or an empty success.
test("a zero-record portable stream failure completes as a scoped partial result", {
	timeout: 180_000,
}, async () => {
	await mkdir(root, { recursive: true });
	for (const mode of ["skip", "report"]) {
		const bundle = join(root, `stream-failure-${mode}.js`);
		await buildPageshim({
			connector: "strava_browser",
			entryPoint: new URL("./test-fixtures/stream-failure-runtime.ts", import.meta.url).pathname,
			outfile: bundle,
			extraDefines: { PAGESHIM_STREAM_FAILURE_MODE: JSON.stringify(mode) },
		});
		for (const sibling of [false, true]) {
			for (const resultStreaming of [false, true]) {
				const label = `${mode}, sibling=${sibling}, streaming=${resultStreaming}`;
				const run = await runHarness({
					bundle, fixtures,
					scopes: sibling ? ["chatgpt.conversations", "chatgpt.memories"] : ["chatgpt.conversations"],
					resultStreaming,
					resultSpoolDirectory: join(root, `stream-failure-${mode}-${sibling}-${resultStreaming}`),
				});
				assertCleanRun(run);
				assert.deepEqual(run.ret, { ok: true }, label);
				assert.equal(run.data.error, undefined, label);
				assert.match(run.data.status, /^Partial:/, label);
				const done = resultStreaming ? run.streamDone : run.result;
				assert.deepEqual(done.errors, [{
					errorClass: "partial",
					reason: "The conversations list failed to load.",
					disposition: "omitted",
					scope: "chatgpt.conversations",
					phase: "collect",
					code: "stream_collection_failed",
					recovery_hint: { action: "retry_by_runtime", retryable: true },
				}], label);
				const scope = async (name) => resultStreaming
					? (run.streamScopeFiles[name] === undefined ? undefined
						: JSON.parse(await readFile(run.streamScopeFiles[name], "utf8")))
					: run.result[name];
				if (sibling) {
					assert.deepEqual(await scope("chatgpt.memories"), { records: [{ id: "m1" }] }, label);
					assert.deepEqual(run.states["chatgpt.memories"], { done: true }, label);
				}
				// The failed stream never becomes a checkpointed (proven-empty) scope.
				assert.equal(run.states["chatgpt.conversations"], undefined, label);
				const failed = await scope("chatgpt.conversations");
				if (failed !== undefined) assert.deepEqual(failed, { records: [] }, label);
				if (resultStreaming && !sibling)
					assert.deepEqual(failed, { records: [] }, `${label}: the thin host gets the omitted scope`);
			}
		}
	}
});

test("fixture CORS retains explicit headers and supports credentialed cross-origin fetch without cookies", {
	timeout: 180_000,
}, async () => {
	await mkdir(root, { recursive: true });
	const bundle = join(root, "cors.js");
	await writeFile(bundle, `
(async () => {
	const value = await page.evaluate(\`(async () => {
		const get = await fetch("https://api.chatgpt.test/data", { credentials: "include" });
		const post = await fetch("https://api.chatgpt.test/data", {
			method: "POST", credentials: "include", headers: { "X-Fixture": "yes" }, body: "test"
		});
		const publicResponse = await fetch("https://api.chatgpt.test/public", { credentials: "omit" });
		let wildcardBlocked = false;
		try { await fetch("https://api.chatgpt.test/public", { credentials: "include" }); }
		catch { wildcardBlocked = true; }
		return { get: await get.text(), post: await post.text(),
			header: get.headers.get("X-Fixture-Response"), public: await publicResponse.text(), wildcardBlocked };
	})()\`);
	await page.setData("cors", value);
})();`);
	const calls = [];
	const run = await runHarness({
		bundle, scopes: [],
		fixtures: {
			...fixtures,
			hosts: /^https:\/\/(api\.)?chatgpt\.test\//,
			resolve(url, request) {
				calls.push({ url, ...request });
				if (!url.includes("api.chatgpt.test")) return fixtures.resolve();
				return {
					status: 200, contentType: "text/plain", body: "ok",
					headers: url.endsWith("/public")
						? { "Access-Control-Allow-Origin": "*" }
						: { "X-Fixture-Response": "retained", "Access-Control-Expose-Headers": "X-Fixture-Response" },
				};
			},
		},
	});
	assert.deepEqual(run.ret, { ok: true });
	assert.deepEqual(run.data.cors, { get: "ok", post: "ok", header: "retained", public: "ok", wildcardBlocked: true });
	assert.ok(calls.some((call) => call.method === "POST"));
	assert.ok(calls.filter((call) => call.url.includes("api.chatgpt.test")).every((call) => !call.headers.cookie));
	const wildcard = fixtureCorsHeaders({ origin: "https://chatgpt.test" }, {}, "wildcard");
	assert.equal(wildcard["access-control-allow-origin"], "*");
	assert.equal(wildcard["access-control-allow-credentials"], undefined);
	assert.equal(fixtureCorsHeaders({})["access-control-allow-origin"], "*");
	assert.deepEqual(fixtureCorsHeaders({ origin: "https://chatgpt.test",
		"access-control-request-method": "POST", "access-control-request-headers": "x-fixture",
	}, { Vary: "Accept-Encoding", "X-Keep": "yes" }), {
		vary: "Accept-Encoding, Origin", "x-keep": "yes",
		"access-control-allow-origin": "https://chatgpt.test",
		"access-control-allow-credentials": "true",
		"access-control-allow-methods": "POST", "access-control-allow-headers": "x-fixture",
	});
});

test("audited crypto parity and every admitted bundle byte comparison", async () => {
  const { assertHashParity, assertPageOnlyAdmission, assertFingerprintBundle } = await import("./crypto-regressions.mjs");
  const { pageShimConnectors } = await import("./capabilities.mjs");
  const { fileURLToPath } = await import("node:url");
  assertHashParity();
  assertPageOnlyAdmission();
  await mkdir(root, { recursive: true });
  await assertFingerprintBundle(buildPageshim, join(root, "fingerprint-crypto.js"));
  const report=[];
  for (const connector of pageShimConnectors(fileURLToPath(new URL("../..",import.meta.url)))) {
    const before=join(root,connector+"-before.js"), after=join(root,connector+"-after.js");
    await buildPageshim({connector,outfile:before,cryptoHashShim:false});
    await buildPageshim({connector,outfile:after});
    const digest=async path=>createHash("sha256").update(await readFile(path)).digest("hex");
    const beforeHash=await digest(before),afterHash=await digest(after);
    report.push({connector,before:beforeHash,after:afterHash,changed:beforeHash!==afterHash});
  }
  console.log("PAGESHIM_CRYPTO_IMPACT_SUMMARY "+JSON.stringify(report));
});

test("SKIP_RESULT forwards only bounded machine codes and recovery actions", { timeout: 60_000 }, async () => {
	await mkdir(root, { recursive: true });
	const bundle = join(root, "skip-machine-fields.js");
	await buildPageshim({
		connector: "strava_browser",
		entryPoint: new URL("./test-fixtures/coverage-runtime.ts", import.meta.url).pathname,
		outfile: bundle,
		extraDefines: {
			PAGESHIM_COVERAGE_MESSAGES: JSON.stringify([
				{ type: "SKIP_RESULT", stream: "conversations", reason: "inventory_not_proven_complete", recovery_hint: { action: "retry_by_runtime", retryable: true } },
				{ type: "SKIP_RESULT", stream: "conversations", reason: "UPPERCASE", recovery_hint: { action: "x".repeat(65), retryable: true } },
				{ type: "SKIP_RESULT", stream: "conversations", reason: "x".repeat(65), recovery_hint: { action: "a URL https://example.invalid", retryable: false } },
				{ type: "SKIP_RESULT", stream: "conversations", recovery_hint: { action: "retry_by_runtime", retryable: "true" } },
			]),
			PAGESHIM_COVERAGE_THROW: "false", PAGESHIM_COVERAGE_RECORD: "false", PAGESHIM_COVERAGE_STREAM: "false",
		},
	});
	for (const resultStreaming of [false, true]) {
		const r = await runHarness({ bundle, fixtures, scopes: ["chatgpt.conversations"], resultStreaming,
			resultSpoolDirectory: join(root, `skip-machine-${resultStreaming}`) });
		assertCleanRun(r);
		assert.deepEqual(r.ret, { ok: true });
		const errors = resultStreaming ? r.streamDone.errors : r.result.errors;
		assert.equal(errors.length, 4);
		assert.equal(errors[0].code, "stream_collection_failed");
		assert.deepEqual(errors[0].recovery_hint, { action: "retry_by_runtime", retryable: true });
		for (const error of errors.slice(1)) {
			assert.equal(error.code, undefined);
			assert.equal(error.recovery_hint, undefined);
		}
	}
});

for (const fullRefresh of [true, false]) {
	test(`result:done reports covered streams and whole-stream evidence: fullRefresh=${fullRefresh}`, { timeout: 60_000 }, async () => {
		await mkdir(root, { recursive: true });
		const bundle = join(root, `done-evidence-${fullRefresh}.js`);
		await buildPageshim({
			connector: "youtube",
			entryPoint: new URL("./test-fixtures/done-evidence-runtime.ts", import.meta.url).pathname,
			outfile: bundle,
		});
		const scopes = ["watch_history", "likes", "playlist_items", "playlists", "subscriptions", "watch_later"].map(stream => `youtube.${stream}`);
		const run = await runHarness({ bundle, fixtures, scopes, resultStreaming: true,
			initialState: fullRefresh ? {} : { "youtube.watch_history": { after: "w0" } },
			resultSpoolDirectory: join(root, `done-evidence-spool-${fullRefresh}`) });
		assertCleanRun(run);
		assert.equal(run.data.error, undefined);
		const done = run.streamDone;
		assert.deepEqual([...done.covered].sort(), ["playlist_items", "watch_later"]);
		assert.deepEqual(done.wholeStreamEvidence, {
			"youtube.playlist_items": { state_stream: "playlist_items", considered: 2, covered: 2, required_keys: [], hydrated_keys: [] },
			"youtube.watch_later": { state_stream: "watch_later", considered: 0, covered: 0, required_keys: [], hydrated_keys: [] },
		});
		assert.deepEqual(JSON.parse(await readFile(run.streamScopeFiles["youtube.watch_later"], "utf8")), { records: [] });
		assert.deepEqual(done.errors.map(error => error.scope).sort(), ["youtube.playlists", "youtube.subscriptions"]);
	});
}

const completeConversations = {
	type: "DETAIL_COVERAGE", stream: "conversations", state_stream: "conversations",
	reference_only: true, whole_stream: true, considered: 1, covered: 1, required_keys: [], hydrated_keys: [],
};

for (const [label, messages, expected] of [
	["retained shape notice", [completeConversations, {
		type: "SKIP_RESULT", stream: "conversations", reason: "shape_check_unmodeled_value",
	}], ["conversations"]],
	["a generic receipt from a private window", [{ ...completeConversations, whole_stream: undefined }], []],
	["inconsistent counts", [{ ...completeConversations, covered: 2 }], []],
	["duplicate whole reports", [completeConversations, completeConversations], []],
	["only a row and checkpoint", [{ type: "STATE", stream: "conversations", cursor: { after: "one" } }], []],
]) {
	test(`PageShim requires one uncontradicted whole-stream report: ${label}`, { timeout: 60_000 }, async () => {
		const run = await runCoverageOutcome(messages, { initialState: {} });
		assertCleanRun(run);
		assert.deepEqual(run.ret, { ok: true });
		assert.deepEqual(run.streamDone.covered, expected);
		assert.deepEqual(Object.keys(run.streamDone.wholeStreamEvidence), expected.map(stream => `chatgpt.${stream}`));
	});
}

test("PageShim observes host bounds even if the entry does not read them", { timeout: 60_000 }, async () => {
	const run = await runCoverageOutcome([completeConversations], {
		scopes: [{ name: "chatgpt.conversations", time_range: { until: "2026-10-22T00:00:00Z" } }],
	});
	assertCleanRun(run);
	assert.deepEqual(run.ret, { ok: true });
	assert.deepEqual(run.streamDone.covered, []);
	assert.deepEqual(run.streamDone.wholeStreamEvidence, {});
});

for (const [label, scopes] of [
	["conflicting entries", [{ name: "chatgpt.conversations", time_range: { until: "2026-10-22T00:00:00Z" } }, "chatgpt.conversations"]],
	["unknown stream", ["chatgpt.unknown"]],
]) {
	test(`PageShim rejects unsafe scope metadata: ${label}`, { timeout: 60_000 }, async () => {
		const run = await runCoverageOutcome([completeConversations], { scopes });
		assertCleanRun(run);
		assert.match(run.data.error, /duplicate requested stream|unsupported requestedScopes/);
		assert.equal(run.streamDone, null);
	});
}

test("Claude request bookkeeping survives a collection skip without proving coverage", { timeout: 60_000 }, async () => {
	const fx = await import("./fixtures/anthropic.mjs");
	fx.reset();
	await mkdir(root, { recursive: true });
	const bundle = join(root, "claude-export-request.js");
	await buildPageshim({ connector: "anthropic", outfile: bundle });
	const scope = "claude.conversations";
	const synced_at = "2026-01-01T00:00:00Z";
	const prior = { [scope]: { synced_at } };
	const fixtures = {
		...fx.pageshimCase.fixtures,
		resolve(url, request) {
			if (new URL(url).pathname.endsWith("/export_data"))
				return {
					status: 429,
					contentType: "application/json",
					body: "{}",
				};
			return fx.pageshimCase.fixtures.resolve(url, request);
		},
	};
	for (const supportsStateArgument of [true, false]) {
		const run = await runHarness({
			bundle,
			fixtures,
			scopes: [scope, "claude.account_plan"],
			initialState: prior,
			supportsStateArgument,
			resultStreaming: true,
			resultSpoolDirectory: join(root, `claude-export-request-${supportsStateArgument}`),
			fixtureReady: true,
			timerScale: 0.02,
		});

		assertCleanRun(run);
		assert.deepEqual(run.ret, { ok: true });
		assert.deepEqual(run.streamDone.covered, ["account_plan"]);
		assert.deepEqual(Object.keys(run.streamScopeFiles), ["claude.account_plan"]);
		assert.equal(run.streamDone.exportSummary.details.conversations, 0);
		assert.deepEqual(Object.keys(run.streamDone.wholeStreamEvidence), ["claude.account_plan"]);
		assert.equal(run.streamDone.errors[0].code, "export_rate_limited");
		assert.equal(run.states[scope].synced_at, synced_at);
		if (supportsStateArgument) {
			assert.equal(run.stateMessages.filter((message) => message.stream === scope).length, 1);
			assert.equal(typeof run.states[scope].export_retry_not_before, "string");
		} else {
			assert.ok(run.stateMessages.every((message) => message.stream !== scope));
		}
	}
});
