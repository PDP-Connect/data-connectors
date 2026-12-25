// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The part of the phone's CollectionOutcome that hosts.ts uses. */
export declare class CollectionOutcome {
	constructor(prefix: string, requested: Iterable<string>);
	record(stream: string): void;
	checkpoint(stream: string, cursor: unknown): void;
	skip(message: Record<string, unknown>): void;
	coverage(message: Record<string, unknown>): void;
	detailGap(stream: string): void;
	finalize(
		boundedStreams: ReadonlySet<string>,
		withheldAtOrAfterUntil: ReadonlySet<string>,
	): {
		streams: Array<{
			stream: string;
			partial: boolean;
			checkpoint: { cursor: unknown } | undefined;
		}>;
	};
}
