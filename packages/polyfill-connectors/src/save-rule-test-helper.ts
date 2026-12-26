// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The state DataConnect hands to the next run, for tests that collect over two
 * or more runs. A test that passes a run's STATE straight on assumes that every
 * position is saved. DataConnect withholds one in the cases below, and the next
 * run then gets the older position again.
 *
 * This mirrors `decideCheckpointCommits` in the data-connect repository
 * (`reference-implementation/runtime/checkpoint-commit-decision.ts`). It leaves
 * out records that the server rejects, which a connector test cannot produce.
 */

import { readFileSync } from "node:fs";
import type { EmittedMessage } from "@pdpp/connector-protocol";
import { manifestPath } from "./connector-paths.ts";

interface ManifestStream {
	name: string;
	parent_streams?: string[];
	state_stream?: string;
}

interface CoverageReport {
	required_keys?: readonly unknown[];
	hydrated_keys?: readonly unknown[];
	state_stream: string;
	stream: string;
}

export interface SaveRuleRun {
	/** Everything the run emitted, in order. */
	readonly messages: readonly EmittedMessage[];
	/** The state this run was given. */
	readonly prior: Readonly<Record<string, unknown>>;
	readonly requested: Iterable<string>;
}

function manifestStreams(connector: string): ManifestStream[] {
	const manifest = JSON.parse(
		readFileSync(manifestPath(connector), "utf8"),
	) as { streams?: ManifestStream[] };
	return manifest.streams ?? [];
}

/** The state the next run of `connector` starts from. */
export function savedState(
	connector: string,
	run: SaveRuleRun,
): Record<string, unknown> {
	const streams = new Map(manifestStreams(connector).map((s) => [s.name, s]));
	const requested = new Set(run.requested);
	const stateStreamOf = (name: string): string =>
		streams.get(name)?.state_stream ?? name;
	const parentsOf = (name: string): string[] =>
		streams.get(name)?.parent_streams ?? [];
	/** The positions that vouch for a stream's records. */
	const ownersOf = (name: string): string[] =>
		(parentsOf(name).length > 0 ? parentsOf(name) : [name]).map(stateStreamOf);

	const staged = new Map<string, unknown>();
	const coverage: CoverageReport[] = [];
	const gapKeys = new Map<string, Set<string>>();
	const omitted: Array<string | null> = [];
	for (const message of run.messages) {
		if (message.type === "STATE") staged.set(message.stream, message.cursor);
		if (message.type === "DETAIL_COVERAGE")
			coverage.push(message as unknown as CoverageReport);
		if (
			(message.type === "DETAIL_GAP" ||
				message.type === "DETAIL_GAP_RECOVERED") &&
			message.stream
		) {
			const keys = gapKeys.get(message.stream) ?? new Set<string>();
			keys.add(String(message.record_key));
			gapKeys.set(message.stream, keys);
		}
		if (
			message.type === "SKIP_RESULT" &&
			(message.reason === "stream_collection_failed" ||
				!("continuation" in message && message.continuation))
		)
			omitted.push(message.stream ?? null);
	}

	const withheld = (stateStream: string): boolean => {
		const reports = coverage.filter((c) => c.state_stream === stateStream);
		const detailUnreported = [...requested].some(
			(name) =>
				parentsOf(name).map(stateStreamOf).includes(stateStream) &&
				!reports.some((report) => report.stream === name),
		);
		const keyUnaccounted = reports.some((report) =>
			(report.required_keys ?? []).some(
				(key) =>
					!(report.hydrated_keys ?? []).map(String).includes(String(key)) &&
					!gapKeys.get(report.stream)?.has(String(key)),
			),
		);
		return (
			detailUnreported ||
			keyUnaccounted ||
			omitted.some(
				(name) => name === null || ownersOf(name).includes(stateStream),
			)
		);
	};

	const next: Record<string, unknown> = { ...run.prior };
	for (const [stream, cursor] of staged)
		if (!withheld(stream)) next[stream] = structuredClone(cursor);
	return next;
}
