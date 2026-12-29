// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Page } from "playwright";
import { fetchAllFollowing, fetchWebInfoUser } from "./index.ts";
import { fetchMobileProfileUser } from "./mobile.ts";

type Answer =
	| { body?: unknown; retryAfter?: string; status: number; url?: string }
	| "dropped";

const ORIGIN = "https://www.instagram.com";

/** A page that runs the connector's in-page code here, against `answers` in
 *  the order given. `requests` holds the paths asked for, `waits` the pauses. */
function instagram(t: TestContext, answers: Answer[]) {
	const requests: string[] = [];
	const waits: number[] = [];
	const stub = (name: string, value: unknown): void => {
		const before = Object.getOwnPropertyDescriptor(globalThis, name);
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value,
			writable: true,
		});
		t.after(() => {
			if (before) Object.defineProperty(globalThis, name, before);
			else Reflect.deleteProperty(globalThis, name);
		});
	};
	stub("location", { origin: ORIGIN });
	stub("fetch", async (url: string) => {
		requests.push(url.replace(ORIGIN, ""));
		const answer = answers.shift();
		assert.ok(answer, `unexpected request ${url}`);
		if (answer === "dropped") throw new TypeError("Failed to fetch");
		const response = new Response(
			typeof answer.body === "string"
				? answer.body
				: JSON.stringify(answer.body ?? {}),
			{
				status: answer.status,
				...(answer.retryAfter
					? { headers: { "retry-after": answer.retryAfter } }
					: {}),
			},
		);
		// Where the answer came from in the end, after Instagram sent it on.
		if (answer.url) Object.defineProperty(response, "url", { value: answer.url });
		return response;
	});
	stub(
		"DOMParser",
		class {
			parseFromString(html: string) {
				return {
					querySelectorAll: () => (html ? [{ textContent: html }] : []),
				};
			}
		},
	);
	const page = {
		evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => fn(arg),
		url: () => `${ORIGIN}/`,
	} as unknown as Page;
	const delay = async (ms: number): Promise<void> => {
		waits.push(ms);
	};
	return { delay, page, requests, waits };
}

const followingPage = (id: string, next?: string): Answer => ({
	body: {
		has_more: next !== undefined,
		status: "ok",
		users: [{ pk: id, username: `made_up_${id}` }],
		...(next ? { next_max_id: next } : {}),
	},
	status: 200,
});

const wait429: Answer = {
	body: { message: "wait", status: "fail" },
	retryAfter: "7",
	status: 429,
};

for (const { label, stop, waited } of [
	{ label: "a rate limit", stop: [wait429], waited: 7000 },
	{ label: "a server error", stop: [{ status: 502 }], waited: 1000 },
	{ label: "a dropped connection", stop: ["dropped"], waited: 1000 },
	{
		label: "two failures in a row",
		stop: [{ status: 503 }, "dropped"],
		waited: 2000,
	},
] as Array<{ label: string; stop: Answer[]; waited: number }>) {
	test(`following: the list goes on after ${label} on a later page`, async (t) => {
		const { delay, page, requests, waits } = instagram(t, [
			followingPage("1", "page2"),
			...stop,
			followingPage("2"),
		]);
		const result = await fetchAllFollowing(page, "100", null, undefined, delay);
		assert.deepEqual(
			result.users.map((user) => user.pk),
			["1", "2"],
		);
		assert.equal(result.sourceEnd, true);
		assert.ok(waits.includes(waited), `waits: ${waits}`);
		assert.equal(
			new Set(requests.slice(1)).size,
			1,
			"the same page is asked for again",
		);
	});
}

for (const { label, answer } of [
	{ label: "a refused session", answer: { status: 401 } },
	{ label: "a forbidden answer", answer: { status: 403 } },
	{
		label: "a rate limit that asks for a sign-in",
		answer: { body: { message: "login_required" }, status: 429 },
	},
	{
		label: "a wait longer than a minute",
		answer: { ...(wait429 as object), retryAfter: "3600" } as Answer,
	},
] as Array<{ answer: Answer; label: string }>) {
	test(`following: ${label} is asked for only once`, async (t) => {
		const { delay, page, requests } = instagram(t, [answer]);
		await assert.rejects(
			fetchAllFollowing(page, "100", null, undefined, delay),
		);
		assert.equal(requests.length, 1);
	});
}

test("following: three failures end the read", async (t) => {
	const { delay, page, requests } = instagram(t, [
		{ status: 502 },
		{ status: 502 },
		{ status: 502 },
	]);
	await assert.rejects(fetchAllFollowing(page, "100", null, undefined, delay));
	assert.equal(requests.length, 3);
});

const viewer = JSON.stringify([
	"PolarisViewer",
	"100",
	{ data: { id: "100", username: "made_up" } },
]);

test("account lookup: one server error or dropped connection does not lose the account", async (t) => {
	const { delay, page, waits } = instagram(t, [
		{ status: 502 },
		"dropped",
		{ body: viewer, status: 200 },
	]);
	assert.equal(
		(await fetchWebInfoUser(page, true, delay))?.username,
		"made_up",
	);
	assert.deepEqual(waits, [1000, 2000]);
});

test("account lookup: a refused or signed-out answer is asked for only once", async (t) => {
	const { delay, page, requests } = instagram(t, [
		{ status: 403 },
		{ body: "", status: 200 },
	]);
	assert.equal(await fetchWebInfoUser(page, true, delay), null);
	assert.equal(await fetchWebInfoUser(page, true, delay), null);
	assert.equal(requests.length, 2);
});

test("account lookup: tells a lost answer from a refusal and a login page", async (t) => {
	const { delay, page } = instagram(t, [
		"dropped",
		"dropped",
		"dropped",
		{ body: "", status: 200 },
		{ body: viewer, status: 200 },
		{ status: 403 },
		{ body: "a login form", status: 200 },
		{ body: "", status: 200, url: `${ORIGIN}/accounts/login/?next=%2Faccounts%2Fweb_info%2F` },
	]);
	const look = async () => {
		let signedOut = false;
		const user = await fetchWebInfoUser(page, true, delay, () => {
			signedOut = true;
		});
		return [user?.username, signedOut];
	};
	assert.deepEqual(await look(), [undefined, false], "no answer");
	assert.deepEqual(await look(), [undefined, false], "a page without an account");
	assert.deepEqual(await look(), ["made_up", false]);
	assert.deepEqual(await look(), [undefined, true], "refused");
	assert.deepEqual(await look(), [undefined, true], "a login form");
	assert.deepEqual(await look(), [undefined, true], "sent on to the login page");
});

test("phone profile: a rate limit is waited out and only the last answer is judged", async (t) => {
	const { delay, page, waits } = instagram(t, [
		wait429,
		{
			body: { data: { user: { id: "100", username: "made_up" } } },
			status: 200,
		},
	]);
	const judged: number[] = [];
	const user = await fetchMobileProfileUser(
		page,
		"made_up",
		(_body, status) => judged.push(status),
		delay,
	);
	assert.equal(user?.id, "100");
	assert.deepEqual(waits, [7000]);
	assert.deepEqual(judged, [200]);
});
