// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The cover a phone shows while Spotify checks for a saved session. The bundle
// is the shipped one; pages and the cover bridge are synthetic.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { buildPageshim } from "./build.mjs";
import * as spotify from "./fixtures/spotify.mjs";
import { runHarness } from "./harness.mjs";

const out = mkdtempSync(join(tmpdir(), "pageshim-cover-"));
after(() => rmSync(out, { recursive: true, force: true }));


const FORM = '<!doctype html><form><input name="email"><button>Continue</button></form>';
const isLogin = (url) => new URL(url).hostname === "accounts.spotify.com";

let bundle;
before(async () => {
	bundle = join(out, "spotify.js");
	await buildPageshim({ connector: "spotify", outfile: bundle });
});

/** Runs the bundle and returns the order of page loads and cover changes. */
async function run(t, { loginBody = FORM, failGoto, ...options } = {}) {
	const events = [];
	const bound = new AbortController();
	const timer = setTimeout(() => bound.abort(new Error("run still pending")), 40_000);
	t.after(() => clearTimeout(timer));
	const result = await runHarness({
		bundle,
		scopes: ["spotify.profile"],
		coverSupport: true,
		resultStreaming: true,
		gotoDelayMs: 0,
		loginWaitMs: 300,
		resultSpoolDirectory: mkdtempSync(join(out, "run-")),
		signal: bound.signal,
		fixtures: {
			...spotify.spotifyFixtures,
			failGoto,
			resolve: (url, request) => isLogin(url)
				? { status: 200, contentType: "text/html", body: loginBody }
				: spotify.resolveFixture(url, request),
		},
		observeBridge(method, args, reply) {
			if (method === "goto") events.push(isLogin(args[0]) ? "login" : "home");
			if (method === "setCover") events.push(args[0].screen);
			if (method === "evaluate" && args[0].includes("input, button") && reply === true)
				events.push("form");
			if (method === "promptUser") events.push("wait");
		},
		...options,
	});
	return { events, result };
}

test("the built bundle keeps the text the phone looks for, and other bundles do not have it", async () => {
	assert.ok(readFileSync(bundle, "utf8").includes("page.setCover"));
	const other = join(out, "linkedin.js");
	await buildPageshim({ connector: "linkedin", outfile: other });
	assert.ok(!readFileSync(other, "utf8").includes("page.setCover"));
});

test("signed out: covered until the sign-in form is there, then never again", { timeout: 60_000 }, async (t) => {
	const { events } = await run(t, { loginAfterMs: Number.POSITIVE_INFINITY, loginWaitMs: 5_000 });
	assert.deepEqual(events, ["waiting", "home", "login", "form", "hidden", "wait"]);
});

test("signed in: the cover drops before collection", { timeout: 60_000 }, async (t) => {
	const { events, result } = await run(t);
	assert.deepEqual(result.ret, { ok: true });
	assert.equal(result.streamResult.completed, true);
	assert.deepEqual(events.slice(0, 3), ["waiting", "home", "hidden"]);
	assert.equal(events.filter((event) => event === "waiting").length, 1);
	assert.ok(!events.includes("login"));
});

test("a check that fails still ends at the uncovered form", { timeout: 60_000 }, async (t) => {
	const { events } = await run(t, {
		loginAfterMs: Number.POSITIVE_INFINITY,
		failGoto: ({ url }) => isLogin(url) ? undefined : "synthetic navigation failure",
	});
	assert.deepEqual(events.filter((event) => event !== "home"), ["waiting", "login", "form", "hidden", "wait"]);
});

test("a sign-in page without a form uncovers after a bounded wait", { timeout: 60_000 }, async (t) => {
	const started = Date.now();
	const { events } = await run(t, { loginAfterMs: Number.POSITIVE_INFINITY, loginBody: "<!doctype html><p>blank</p>" });
	assert.deepEqual(events, ["waiting", "home", "login", "hidden", "wait"]);
	assert.ok(Date.now() - started >= 5_000);
});

test("a run that fails before the form is shown uncovers", { timeout: 60_000 }, async (t) => {
	const { events, result } = await run(t, {
		loginAfterMs: Number.POSITIVE_INFINITY,
		failGoto: ({ url }) => isLogin(url) ? "synthetic navigation failure" : undefined,
	});
	assert.match(result.data.error, /synthetic navigation failure/);
	assert.equal(events.at(-1), "hidden");
});

test("a host without the cover signs in and syncs as before", { timeout: 60_000 }, async (t) => {
	const signedOut = await run(t, { coverSupport: false, loginAfterMs: Number.POSITIVE_INFINITY });
	assert.deepEqual(signedOut.events, ["home", "login", "wait"]);
	const signedIn = await run(t, { coverSupport: false });
	assert.deepEqual(signedIn.result.ret, { ok: true });
	assert.ok(!signedIn.events.includes("hidden"));
});
