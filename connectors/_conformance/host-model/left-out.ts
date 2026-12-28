// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A connector's syncs with kinds of data left out: each one alone, and all but
 * each one. See README.md, "A stream that was left out".
 */

import assert from "node:assert/strict";
import { watchReportFaults } from "../../../packages/polyfill-connectors/src/held-position.ts";
import { onReportFault } from "../../../packages/polyfill-connectors/src/report-faults.ts";
import { server } from "./hosts.ts";
import {
	assertSyncs,
	type KnownFault,
	runSyncs,
	type SyncPlan,
} from "./run-syncs.ts";

/** Each stream alone, and all but each one. Every choice once. */
export function leftOutChoices(streams: readonly string[]): string[][] {
	const choices = streams.flatMap((one) => [
		[one],
		streams.filter((other) => other !== one),
	]);
	return [
		...new Map(
			choices
				.filter((c) => c.length > 0 && c.length < streams.length)
				.map((c) => [[...c].sort().join(), c]),
		).values(),
	];
}

/** When a row was read says nothing about the source. */
const READ_AT: ReadonlySet<string> = new Set([
	"fetched_at",
	"fetchedAt",
	"observed_at",
]);

/**
 * A plan without `rows` has the rows that the run with all streams stored. Its
 * source must not change between syncs: a row added later would count at once.
 */
type LeftOutPlan = Omit<SyncPlan, "host" | "rows"> & Partial<SyncPlan>;

/** One run, with the last content sent for each row. */
async function watched(plan: LeftOutPlan, more: Partial<SyncPlan>) {
	const sent = new Map<string, string>();
	const report = await runSyncs({
		rows: () => ({}),
		...plan,
		...more,
		host: server,
		collect: (ctx) =>
			plan.collect({
				...ctx,
				emitRecord: (stream, data, ...rest) => {
					sent.set(
						JSON.stringify([stream, data.id]),
						JSON.stringify(data, (key, value) =>
							READ_AT.has(key) ? undefined : value,
						),
					);
					return ctx.emitRecord(stream, data, ...rest);
				},
			}),
	});
	return { report, sent };
}

/** What a kept stream has in a run with all streams, and has not here. */
function differences(
	all: Awaited<ReturnType<typeof watched>>,
	some: Awaited<ReturnType<typeof watched>>,
	kept: readonly string[],
	ignored: readonly string[],
): string[] {
	const found: string[] = [];
	const ends = (run: typeof all) => new Set(run.report.syncs.map((s) => s.end));
	for (const end of ends(some))
		if (!ends(all).has(end)) found.push(`a sync ended as: ${end}`);
	const places = all.report.syncs.at(-1)?.positions ?? {};
	for (const stream of kept)
		if (
			Object.hasOwn(places, stream) &&
			!Object.hasOwn(some.report.syncs.at(-1)?.positions ?? {}, stream)
		)
			found.push(`${stream} no longer saves its place`);
	const compared = (content = "{}"): string =>
		JSON.stringify(JSON.parse(content), (key, value) =>
			ignored.includes(key) ? undefined : value,
		);
	const changed = [...all.sent].filter(
		([row, content]) =>
			kept.includes((JSON.parse(row) as [string])[0]) &&
			some.sent.has(row) &&
			compared(some.sent.get(row)) !== compared(content),
	);
	const [first] = changed;
	if (first)
		found.push(
			`${changed.length} row(s) have other content, for example ${first[0]}: ${some.sent.get(first[0])} and not ${first[1]}`,
		);
	return found;
}

/**
 * For each choice: syncs with those streams off for good, and syncs where they
 * are turned on again after `turnedOnAt - 1` syncs. Each run is also compared
 * with a run that asks for all streams: how its syncs end, which kept streams
 * save a place, and what their rows hold. `plan` must make a new made-up
 * source each time.
 *
 * `ignore` names fields that the manifest says are empty or different while
 * those streams are off. `skip` passes over a choice that the connector refuses
 * with a plain message, such as a list without the list above it. The shared code's corrections are not reported for
 * these runs: a connector does not know what was left out.
 */
export async function assertLeftOut(
	plan: () => LeftOutPlan,
	{
		turnedOnAt = 3,
		known = () => [],
		ignore = () => [],
		skip = () => false,
	}: {
		turnedOnAt?: number;
		known?: (
			leftOut: readonly string[],
			again: boolean,
		) => readonly KnownFault[];
		ignore?: (leftOut: readonly string[]) => readonly string[];
		skip?: (leftOut: readonly string[]) => boolean;
	} = {},
): Promise<void> {
	const names = plan().streams.map((s) => (typeof s === "string" ? s : s.name));
	const first = plan();
	assert.ok(first.rows || !first.changes, "a source that changes needs rows");
	const all = await watched(first, {});
	// Without `rows` there is no truth yet for this run to be judged by.
	if (first.rows) assertSyncs(all.report, known([], false));
	const stored = all.report.syncs.at(-1)?.keys ?? {};
	for (const name of names)
		assert.ok(stored[name]?.length, `the run with all streams has no ${name}`);
	watchReportFaults();
	const heard = onReportFault(undefined);
	const failed: string[] = [];
	for (const leftOut of leftOutChoices(names).filter((c) => !skip(c)))
		for (const again of [false, true]) {
			const made = plan();
			const run = await watched(made, {
				...(made.rows ? {} : { rows: () => stored }),
				leftOut,
				...(again ? { turnedOnAt } : {}),
			});
			const kept = names.filter((name) => again || !leftOut.includes(name));
			const found = differences(all, run, kept, ignore(leftOut));
			try {
				assertSyncs(run.report, known(leftOut, again));
			} catch (error) {
				found.push((error as Error).message);
			}
			if (found.length === 0) continue;
			const when = again ? `, on again at sync ${turnedOnAt}` : "";
			failed.push(`left out ${leftOut.join()}${when}: ${found.join("; ")}`);
		}
	onReportFault(heard);
	if (failed.length > 0) throw new Error(failed.join("\n\n"));
}
