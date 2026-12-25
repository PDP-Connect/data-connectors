// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Fails a connector's test when one run sends a position (STATE) and a plain
 * SKIP_RESULT for the same stream. The app then keeps the old position of that
 * stream, so if the same item is skipped on every sync, the stream never moves
 * on. The connector has said two things that cannot both be true:
 * "everything up to here is done" and "this stream is not done".
 *
 * The author picks one:
 * - nothing was lost: `progress`
 * - the connector stopped at its own limit: `moreToCome`
 * - one item was not read: `itemNotRead`
 * - the list was not read: send no STATE for it, or call `reportStreamFailure`
 *
 * Today's cases are in held-positions.json. A case that is not there fails, and
 * so does an entry whose test no longer shows it, so the list only shrinks.
 * `unwatched` there names the connectors whose tests use no recorder of the test
 * harness, so nothing watches them. No new connector may join them.
 *
 * A pass speaks for the server. The desktop app does not read `continuation`
 * yet, so it also holds the position after `moreToCome`. Such a case is printed
 * as "held on the desktop app" and does not fail: the author made the right
 * call. The phone reads it only for a reason that ends in `_deferred` and has a
 * retry hint. The local collector never holds a position.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import { connectorDir, repoRoot } from "./connector-paths.ts";

export interface HeldPositionList {
	/** Connector -> "<stream> <reason>" -> the test file that shows it. */
	readonly cases: Readonly<Record<string, Readonly<Record<string, string>>>>;
	readonly unwatched: readonly string[];
}

/**
 * Skips that the runtime sends, not the connector's own choice: a refused row
 * on a host that does not store it, and a list that failed, which ends the run
 * with an error the person sees. A connector can send the first reason itself;
 * only the runtime adds the `issues` of the shape check.
 */
function sentByRuntime({
	diagnostics,
	reason,
}: {
	diagnostics?: unknown;
	reason: string;
}): boolean {
	return (
		reason === "stream_collection_failed" ||
		(reason === "shape_check_failed" &&
			typeof diagnostics === "object" &&
			diagnostics !== null &&
			"issues" in diagnostics)
	);
}

/**
 * Watches one run. `held` returns "<stream> <reason>" for each case, and
 * `heldByDesktop` the same for skips that only the desktop app takes as plain.
 */
export function watchHeldPositions(): {
	held: () => string[];
	heldByDesktop: () => string[];
	observe: (message: EmittedMessage) => void;
} {
	const positions = new Set<string>();
	const plain = new Map<string, string | undefined>();
	const continued = new Map<string, string | undefined>();
	const holding = (skips: ReadonlyMap<string, string | undefined>) =>
		[...skips]
			.filter(([, stream]) =>
				// A skip that names no stream holds the position of all of them.
				stream === undefined ? positions.size > 0 : positions.has(stream),
			)
			.map(([found]) => found);
	return {
		observe(message) {
			if (message.type === "STATE") {
				positions.add(message.stream);
			}
			if (message.type === "SKIP_RESULT" && !sentByRuntime(message)) {
				const skips =
					"continuation" in message && message.continuation ? continued : plain;
				skips.set(
					`${message.stream ?? "(every stream)"} ${message.reason}`,
					message.stream,
				);
			}
		},
		held: () => holding(plain),
		heldByDesktop: () => holding(continued),
	};
}

const BRACES = String.raw`\{(?:[^{}]|\{[^{}]*\})*\}`;
const FALLBACK_REASON = new RegExp(
	String.raw`\botherwise:\s*\{(?:[^{}]|${BRACES})*?\breason:\s*"([^"]+)"`,
	"gu",
);

/**
 * The reasons of the plain skips that `itemNotRead` sends to a host that does
 * not store the item (`otherwise: { reason: "..." }`). The author made the
 * right call, and only the host can change what follows. The reason must be a
 * string in the call itself.
 */
export function fallbackReasons(source: string): Set<string> {
	return new Set(
		[...source.matchAll(FALLBACK_REASON)].flatMap(([, reason]) => reason ?? []),
	);
}

/** The connector's own code, without its tests, as one text. */
export function connectorSource(connector: string): string {
	const dir = connectorDir(connector);
	return readdirSync(dir)
		.filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
		.map((name) => readFileSync(join(dir, name), "utf8"))
		.join("\n");
}

/** What is wrong after all runs of one test file. Empty: nothing. */
export function heldPositionProblems(
	found: ReadonlySet<string>,
	listed: Readonly<Record<string, string>>,
	testFile: string,
): string[] {
	return [
		...[...found]
			.filter((item) => !Object.hasOwn(listed, item))
			.map((item) => `new: "${item}": "${testFile}"`),
		...Object.entries(listed)
			.filter(([item, shownBy]) => shownBy === testFile && !found.has(item))
			.map(([item]) => `gone, remove it from held-positions.json: "${item}"`),
	];
}

const watched: ReturnType<typeof watchHeldPositions>[] = [];

/** `connectors/<name>/...` of the test file that runs now, or null. */
function connectorTest(): { connector: string; testFile: string } | null {
	const file = process.argv[1];
	if (!file?.endsWith(".test.ts")) {
		return null;
	}
	const [root, connector] = relative(repoRoot, file).split(sep);
	// connectors/_conformance runs other connectors, whose own tests are watched.
	return root === "connectors" && connector && !connector.startsWith("_")
		? {
				connector,
				testFile: relative(connectorDir(connector), file),
			}
		: null;
}

/**
 * The watcher for one run in a connector's own test file. The list is compared
 * when the file ends, because one file often runs the connector many times.
 */
export function watchConnectorRun(): (message: EmittedMessage) => void {
	const test = connectorTest();
	if (!test) {
		return () => undefined;
	}
	if (watched.length === 0) {
		process.on("exit", () => {
			// A part of the file cannot show that a listed case is gone.
			const partial = process.execArgv.some((arg) =>
				arg.startsWith("--test-name-pattern"),
			);
			const list = JSON.parse(
				readFileSync(new URL("held-positions.json", import.meta.url), "utf8"),
			) as HeldPositionList;
			const allowed = fallbackReasons(connectorSource(test.connector));
			const found = watched
				.flatMap((run) => run.held())
				.filter((item) => !allowed.has(item.slice(item.lastIndexOf(" ") + 1)));
			const problems = heldPositionProblems(
				new Set(found),
				list.cases[test.connector] ?? {},
				test.testFile,
			).filter((problem) => !(partial && problem.startsWith("gone")));
			for (const item of new Set(
				watched.flatMap((run) => run.heldByDesktop()),
			)) {
				process.stderr.write(
					`[held-position] ${test.connector} held on the desktop app, not a failure: "${item}"\n`,
				);
			}
			if (problems.length === 0) {
				return;
			}
			process.exitCode = 1;
			for (const problem of problems) {
				process.stderr.write(`[held-position] ${test.connector} ${problem}\n`);
			}
			process.stderr.write(
				"[held-position] a position and a plain skip for one stream: see src/held-position.ts\n",
			);
		});
	}
	const run = watchHeldPositions();
	watched.push(run);
	return run.observe;
}
