// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { EmittedMessage } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { watchConnectorRun } from "../../packages/polyfill-connectors/src/held-position.ts";
import { collectGithub, createGithubHttpGovernor } from "./index.ts";

const day = "2026-05-01T00:00:00Z";

async function fixture(
	streams: string[],
	reply: (path: string) => Response,
	check: (
		run: (emitError?: Error) => Promise<void>,
		seen: string[],
		messages: EmittedMessage[],
		records: string[],
	) => Promise<void>,
): Promise<void> {
	const original = globalThis.fetch;
	const seen: string[] = [];
	const observe = watchConnectorRun();
	const messages: EmittedMessage[] = [];
	const records: string[] = [];
	globalThis.fetch = async (url) => {
		const path = new URL(String(url)).pathname;
		seen.push(path);
		return reply(path);
	};
	let time = 0;
	const advance = (ms: number): void => {
		time += ms;
	};
	const governor = createGithubHttpGovernor({
		now: () => time,
		sleep: advance,
		retrySleep: advance,
	});
	const scopes = streams.map((name) => ({ name }));
	const run = (emitError?: Error): Promise<void> =>
		collectGithub(
			{
				assist: async () => assert.fail("unexpected assistance request"),
				capture: null,
				completeAssistance: async () =>
					assert.fail("unexpected assistance completion"),
				detailGaps: [],
				emittedAt: day,
				requestDetailGapPage: async () => [],
				scope: { streams: scopes },
				sendInteraction: async () => assert.fail("unexpected interaction"),
				credentials: { GITHUB_TOKEN: "fixture-only" },
				state: {},
				requested: new Map(scopes.map((scope) => [scope.name, scope])),
				emit: async (message: EmittedMessage) => {
					observe(message);
					messages.push(message);
				},
				emitRecord: async (stream: string, row: Record<string, unknown>) => {
					if (emitError) throw emitError;
					records.push(`${stream}:${String(row.id)}`);
				},
				progress: async () => {},
			},
			governor,
		);
	try {
		await check(run, seen, messages, records);
	} finally {
		globalThis.fetch = original;
	}
}

function healthy(path: string): Response {
	switch (path) {
		case "/user/repos":
			return Response.json([
				{
					id: 11,
					full_name: "fixture/repository",
					updated_at: day,
					pushed_at: day,
				},
			]);
		case "/user/starred":
			return Response.json([
				{ starred_at: day, repo: { id: 12, full_name: "fixture/star" } },
			]);
		case "/issues":
			return Response.json([{ id: 13, updated_at: day }]);
		case "/search/issues":
			return Response.json({ items: [], total_count: 0 });
		case "/gists":
			return Response.json([{ id: "fixture-gist", updated_at: day }]);
		default:
			throw new Error(`unexpected fixture endpoint: ${path}`);
	}
}

test("exhausted repository 5xx leaves independent starred, issues and gists complete", async () => {
	await fixture(
		["repositories", "starred", "issues", "gists"],
		(path) =>
			path === "/user/repos"
				? new Response("fixture payload", { status: 503 })
				: healthy(path),
		async (run, seen, messages, records) => {
			await run();
			assert.deepEqual(seen, [
				"/user/repos",
				"/user/repos",
				"/user/repos",
				"/user/repos",
				"/user/starred",
				"/issues",
				"/search/issues",
				"/gists",
			]);
			assert.deepEqual(records, [
				"starred:12",
				"issues:13",
				"gists:fixture-gist",
			]);
			assert.deepEqual(
				messages
					.filter((message) => message.type === "STATE")
					.map(({ stream }) => stream),
				["starred", "issues", "gists"],
			);
			const skips = messages.filter(
				(message) => message.type === "SKIP_RESULT",
			);
			assert.deepEqual(skips, [
				{
					type: "SKIP_RESULT",
					stream: "repositories",
					reason: "stream_collection_failed",
					message: "Could not finish reading GitHub repositories",
					recovery_hint: { action: "retry_by_runtime", retryable: true },
				},
			]);
		},
	);
});

test("invalid JSON in the shared profile reports only both requested profile streams", async () => {
	await fixture(
		["user", "user_stats", "starred"],
		(path) => (path === "/user" ? new Response("{") : healthy(path)),
		async (run, seen, messages, records) => {
			await run();
			assert.deepEqual(seen, ["/user", "/user/starred"]);
			assert.deepEqual(records, ["starred:12"]);
			assert.deepEqual(
				messages
					.filter((message) => message.type === "STATE")
					.map(({ stream }) => stream),
				["starred"],
			);
			assert.deepEqual(
				messages
					.filter((message) => message.type === "SKIP_RESULT")
					.map(({ stream, reason, recovery_hint }) => [
						stream,
						reason,
						typeof recovery_hint === "object" && recovery_hint.retryable,
					]),
				[
					["user", "stream_collection_failed", true],
					["user_stats", "stream_collection_failed", true],
				],
			);
		},
	);
});

for (const status of [403, 404]) {
	test(`HTTP ${status} for one kind of data leaves the others and names the missing access`, async () => {
		await fixture(
			["repositories", "gists", "starred"],
			(path) =>
				path === "/gists"
					? new Response("private answer text", {
							status,
							headers: { "x-accepted-oauth-scopes": "gist" },
						})
					: healthy(path),
			async (run, _seen, messages, records) => {
				await run();
				assert.deepEqual(records, ["repositories:11", "starred:12"]);
				assert.deepEqual(
					messages.filter((message) => message.type === "SKIP_RESULT"),
					[
						{
							type: "SKIP_RESULT",
							stream: "gists",
							reason: "not_available",
							message:
								"GitHub did not let this token read gists. The token needs one of these accesses: gist",
							diagnostics: { http_status: status },
							recovery_hint: {
								action: "manual_action_required",
								retryable: false,
							},
						},
					],
				);
			},
		);
	});
}

for (const type of ["FORBIDDEN", "INSUFFICIENT_SCOPES"]) {
	test(`a ${type} answer with HTTP 200 is a refusal, not an unfinished read`, async () => {
		await fixture(
			["contributions", "starred"],
			(path) => {
				if (path === "/user") return Response.json({ id: 42, login: "octo" });
				return path === "/graphql"
					? Response.json({
							data: null,
							errors: [{ type, message: "private answer text" }],
						})
					: healthy(path);
			},
			async (run, _seen, messages, records) => {
				await run();
				assert.deepEqual(records, ["starred:12"]);
				assert.deepEqual(
					messages.filter((message) => message.type === "SKIP_RESULT"),
					[
						{
							type: "SKIP_RESULT",
							stream: "contributions",
							reason: "not_available",
							message: "GitHub did not let this token read contributions.",
							diagnostics: { http_status: 200 },
							recovery_hint: {
								action: "manual_action_required",
								retryable: false,
							},
						},
					],
				);
			},
		);
	});
}

test("a token that may read nothing asked for fails the run without GitHub's answer text", async () => {
	await fixture(
		["repositories", "starred"],
		() => new Response("private answer text", { status: 403 }),
		async (run) => {
			await assert.rejects(
				run(),
				(error) =>
					error instanceof Error && error.message === "github_http_403",
			);
		},
	);
});

for (const status of [401, 429]) {
	test(`account-wide HTTP ${status} stops the run without a stream skip`, async () => {
		await fixture(
			["repositories", "starred"],
			() => new Response("", { status }),
			async (run, seen, messages, records) => {
				await assert.rejects(
					run(),
					(error) =>
						error instanceof Error &&
						(status === 401
							? error.message === "github_auth_failed"
							: error.message ===
									"github_http_429: GitHub rate limit exhausted after bounded retries" &&
								error.cause instanceof Error &&
								error.cause.message === "github_rate_limited"),
				);

				assert.ok(
					seen.length > 0 && seen.every((path) => path === "/user/repos"),
				);
				assert.deepEqual(messages, []);
				assert.deepEqual(records, []);
			},
		);
	});
}

test("a record writer SyntaxError is never mistaken for provider JSON failure", async () => {
	await fixture(
		["repositories", "starred"],
		healthy,
		async (run, seen, messages) => {
			const failure = new SyntaxError("fixture writer failure");
			await assert.rejects(run(failure), (error) => error === failure);
			assert.deepEqual(seen, ["/user/repos"]);
			assert.deepEqual(messages, []);
		},
	);
});

test("a later malformed repository page keeps the saved prefix without a repository checkpoint", async () => {
	let pages = 0;
	await fixture(
		["repositories", "gists"],
		(path) => {
			if (path !== "/user/repos") return healthy(path);
			if (++pages === 2) return Response.json({ unexpected: [] });
			return Response.json(
				[
					{
						id: 11,
						full_name: "fixture/repository",
						updated_at: day,
						pushed_at: day,
					},
				],
				{
					headers: {
						link: '<https://api.github.com/user/repos?page=2>; rel="next"',
					},
				},
			);
		},
		async (run, seen, messages, records) => {
			await run();
			assert.deepEqual(seen, ["/user/repos", "/user/repos", "/gists"]);
			assert.deepEqual(records, ["repositories:11", "gists:fixture-gist"]);
			assert.deepEqual(
				messages
					.filter((message) => message.type === "STATE")
					.map(({ stream }) => stream),
				["gists"],
			);
			assert.deepEqual(
				messages
					.filter((message) => message.type === "SKIP_RESULT")
					.map(({ stream, reason }) => [stream, reason]),
				[["repositories", "stream_collection_failed"]],
			);
		},
	);
});
