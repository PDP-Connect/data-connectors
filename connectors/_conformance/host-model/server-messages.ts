// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The form in which DataConnect's server takes a message. One that breaks it
 * ends the whole sync, and no list keeps its position. The rules are rewritten
 * from the functions of the same names in the server (`originals.json`).
 *
 * They throw, so that a test shows which message is wrong. A gap of an unknown
 * kind is not here: `decideServer` has that rule.
 */

import type { EmittedMessage } from "@pdpp/connector-protocol";

interface Declared {
	name: string;
	parent_streams?: string[] | null;
	state_stream?: string | null;
}
type Loose = Record<string, unknown>;

const RECOVERY_ACTIONS: ReadonlySet<unknown> = new Set([
	"retry_by_runtime",
	"retry_on_connector_upgrade",
	"refresh_credentials",
	"manual_action_required",
	"update_selector",
	"upstream_unblock",
	"not_retriable",
	"unknown",
]);
const OUTCOMES = [
	"hydrated_keys",
	"empty_keys",
	"unchanged_keys",
	"gap_keys",
	"optional_skip_keys",
] as const;

const absent = (value: unknown): value is null | undefined =>
	value === null || value === undefined;
const isText = (value: unknown): value is string =>
	typeof value === "string" && value.trim() !== "";
const isCount = (value: unknown): boolean =>
	Number.isSafeInteger(value) && Number(value) >= 0;
const isObject = (value: unknown): value is Loose =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function check(ok: boolean, field: string): asserts ok {
	if (!ok) throw new Error(`The server refuses the sync: invalid ${field}`);
}

function checkState(message: Loose): void {
	check(
		absent(message.cursor) || isObject(message.cursor),
		"STATE.cursor, not an object",
	);
}

function checkSkip(message: Loose): void {
	for (const field of ["reason", "message"])
		check(
			absent(message[field]) || isText(message[field]),
			`SKIP_RESULT.${field}`,
		);
	const hint = message.recovery_hint;
	check(
		absent(hint) ||
			RECOVERY_ACTIONS.has(hint) ||
			(isObject(hint) &&
				Object.keys(hint).every((k) => k === "action" || k === "retryable") &&
				RECOVERY_ACTIONS.has(hint.action) &&
				(absent(hint.retryable) || typeof hint.retryable === "boolean")),
		"SKIP_RESULT.recovery_hint",
	);
	const part = message.continuation;
	check(
		absent(part) ||
			(isObject(part) &&
				isText(part.boundary) &&
				part.owner === "runtime" &&
				part.remaining === true &&
				[part.considered, part.covered, part.slice_start, part.slice_end].every(
					isCount,
				) &&
				Number(part.slice_end) >= Number(part.slice_start)),
		"SKIP_RESULT.continuation",
	);
}

/** A progress line. The runtime takes out the name of a stream not asked for. */
export function checkProgress(message: Loose): void {
	check(isText(message.message), "PROGRESS.message");
	for (const field of ["count", "total"]) {
		const value = message[field];
		check(
			absent(value) || (Number.isFinite(value) && Number(value) >= 0),
			`PROGRESS.${field}`,
		);
	}
}

function keysOf(message: Loose, field: string): Set<string> {
	const keys = message[field];
	if (absent(keys) && field !== "required_keys" && field !== "hydrated_keys")
		return new Set();
	check(
		Array.isArray(keys) &&
			keys.every((k) => typeof k === "string" || typeof k === "number"),
		`DETAIL_COVERAGE.${field}`,
	);
	const unique = new Set(keys.map(String));
	check(unique.size === keys.length, `DETAIL_COVERAGE.${field}, a key twice`);
	return unique;
}

function checkCoverage(message: Loose, declared: Declared | undefined): void {
	check(message.reference_only === true, "DETAIL_COVERAGE.reference_only");
	const required = keysOf(message, "required_keys");
	const seen = new Set<string>();
	for (const field of OUTCOMES)
		for (const key of keysOf(message, field)) {
			check(required.has(key), `DETAIL_COVERAGE.${field}, not a required key`);
			check(!seen.has(key), `DETAIL_COVERAGE.${field}, a key in two sets`);
			seen.add(key);
		}
	const { name, parent_streams: parents, state_stream: state } = declared ?? {};
	check(
		!state || state === name,
		"DETAIL_COVERAGE for a stream with a state_stream",
	);
	check(
		!parents?.length || parents.includes(String(message.state_stream)),
		"DETAIL_COVERAGE.state_stream, not one of the parent_streams",
	);
}

/** Throws when the server would refuse one of these messages. */
export function checkServerMessages(run: {
	readonly manifest: readonly Declared[];
	readonly messages: readonly EmittedMessage[];
	readonly requested: ReadonlyMap<string, unknown>;
}): void {
	for (const sent of run.messages) {
		const message: Loose = { ...sent };
		const { stream, type } = message;
		if (
			type !== "STATE" &&
			type !== "SKIP_RESULT" &&
			type !== "DETAIL_COVERAGE"
		)
			continue;
		const names =
			type === "DETAIL_COVERAGE" ? [stream, message.state_stream] : [stream];
		for (const name of names)
			check(
				(type === "SKIP_RESULT" && absent(name)) ||
					(isText(name) && run.requested.has(name)),
				`${type} for a stream that was not asked for: ${String(name)}`,
			);
		if (type === "STATE") checkState(message);
		else if (type === "SKIP_RESULT") checkSkip(message);
		else
			checkCoverage(
				message,
				run.manifest.find(({ name }) => name === stream),
			);
	}
}
