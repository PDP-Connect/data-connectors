// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Whether DataConnect's server takes the messages of a sync. One that breaks a
 * rule ends the whole sync, and no list keeps its position. The rules are the
 * server's own functions, copied unchanged (`originals.json`).
 *
 * They throw, so that a test shows which message is wrong.
 */

import type { EmittedMessage } from "@pdpp/connector-protocol";
import {
	type ConnectorMessage,
	type ScopeByStream,
	type StreamEvidenceOutcomes,
	validateDetailCoverageMessage,
	validateDetailGapAttemptedMessage,
	validateDetailGapMessage,
	validateDetailGapRecoveredMessage,
	validateProgressMessage,
	validateSkipResultMessage,
	validateStateMessage,
	validateStreamEvidenceMessage,
} from "./data-connect/message-rules.ts";

/** Kinds of data that a person switched off. A modelled sync asks for all. */
const NOTHING_LEFT_OUT: ReadonlySet<string> = new Set();

interface Declared {
	name: string;
	parent_streams?: string[] | null;
	state_stream?: string | null;
}

/** Checks the messages of one sync, each in its turn. */
export class ServerMessages {
	private readonly evidence = new Map<
		string,
		StreamEvidenceOutcomes & { considered: number }
	>();
	private readonly parents: Map<string, Set<string>>;
	private readonly reported = new Set<string>();
	private readonly requested: ScopeByStream;
	private readonly stateStreams: Map<string, string>;

	constructor(manifest: readonly Declared[], requested: Iterable<string>) {
		this.requested = new Map([...requested].map((name) => [name, { name }]));
		this.parents = new Map(
			manifest.flatMap(({ name, parent_streams: parents }) =>
				parents?.length ? [[name, new Set(parents)]] : [],
			),
		);
		this.stateStreams = new Map(
			manifest.flatMap(({ name, state_stream: state }) =>
				state && state !== name ? [[name, state]] : [],
			),
		);
	}

	/** Throws when the server would refuse this message. */
	check(sent: EmittedMessage): void {
		try {
			this.validate({ ...sent });
		} catch (error) {
			throw new Error(
				`The server refuses the sync: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private validate(message: ConnectorMessage): void {
		switch (message.type) {
			// `handleRecordMessage` and `handleBlobMessage`.
			case "RECORD":
			case "BLOB":
				if (!this.requested.has(message.stream as string))
					throw new Error(
						`Connector emitted ${message.type} for undeclared stream: ${message.stream}`,
					);
				return;
			case "STATE":
				validateStateMessage(message, this.requested, NOTHING_LEFT_OUT);
				return;
			case "PROGRESS":
				validateProgressMessage(message, this.requested);
				return;
			case "SKIP_RESULT":
				validateSkipResultMessage(message, this.requested);
				return;
			case "DETAIL_GAP":
				validateDetailGapMessage(message, this.requested);
				return;
			case "DETAIL_GAP_ATTEMPTED":
				validateDetailGapAttemptedMessage(message, this.requested);
				return;
			case "DETAIL_GAP_RECOVERED":
				validateDetailGapRecoveredMessage(message, this.requested);
				return;
			case "DETAIL_COVERAGE": {
				validateDetailCoverageMessage(
					message,
					this.requested,
					NOTHING_LEFT_OUT,
					this.stateStreams,
					this.parents,
				);
				// `trackDetailCoverage`.
				const key = JSON.stringify([message.state_stream, message.stream]);
				if (this.reported.has(key))
					throw new Error(
						`Connector emitted duplicate DETAIL_COVERAGE for state_stream=${message.state_stream} stream=${message.stream}`,
					);
				this.reported.add(key);
				return;
			}
			case "STREAM_EVIDENCE": {
				validateStreamEvidenceMessage(
					message,
					this.requested,
					this.stateStreams,
					this.evidence,
				);
				const { considered, outcomes, stream } = message;
				this.evidence.set(String(stream), {
					...(outcomes as StreamEvidenceOutcomes),
					considered: Number(considered),
				});
				return;
			}
			default:
		}
	}
}
