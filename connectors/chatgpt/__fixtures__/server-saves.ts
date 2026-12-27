// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type {
	CollectContext,
	EmittedMessage,
} from "../../../packages/polyfill-connectors/src/connector-runtime.ts";

type State = CollectContext["state"];

/**
 * The positions DataConnect saves after a run, for tests that sync more than
 * once. A connector may send a position that the server then does not save:
 *
 * - a SKIP_RESULT without a continuation holds back the stream it names, or
 *   every stream when it names none;
 * - a DETAIL_COVERAGE holds back its state stream while a required key is
 *   neither hydrated nor has a DETAIL_GAP.
 *
 * It also refuses a DETAIL_COVERAGE with a key that is listed twice, or an
 * outcome for a key that is not required.
 */
export function savedByServer(
	prior: State,
	messages: readonly EmittedMessage[],
	pendingGaps: readonly string[] = [],
): State {
	const gaps = new Set([
		...pendingGaps,
		...messages.flatMap((m) =>
			m.type === "DETAIL_GAP" ? [String(m.record_key)] : [],
		),
	]);
	const heldBack = new Set<string>();
	let holdAll = false;
	for (const m of messages) {
		if (m.type === "SKIP_RESULT" && !m.continuation) {
			if (m.stream) heldBack.add(m.stream);
			else holdAll = true;
		}
		if (m.type !== "DETAIL_COVERAGE") continue;
		const required = new Set(m.required_keys.map(String));
		const outcomes = [
			...m.hydrated_keys,
			...(m.gap_keys ?? []),
			...(m.optional_skip_keys ?? []),
		].map(String);
		if (
			required.size !== m.required_keys.length ||
			new Set(outcomes).size !== outcomes.length ||
			outcomes.some((key) => !required.has(key))
		) {
			throw new Error(`the server refuses this ${m.stream} DETAIL_COVERAGE`);
		}
		const hydrated = new Set(m.hydrated_keys.map(String));
		if ([...required].some((key) => !hydrated.has(key) && !gaps.has(key))) {
			heldBack.add(m.state_stream);
		}
	}
	const next: State = { ...prior };
	for (const m of messages) {
		if (m.type === "STATE" && !holdAll && !heldBack.has(m.stream)) {
			next[m.stream] = m.cursor;
		}
	}
	return next;
}

/**
 * The same for the Personal Server of Vana's apps, for these two streams
 * (`planRunFinish` in personal-server-ts). A notice or an open gap holds its
 * stream back. `messages` is counted by its report (`parent_detail_accounting`)
 * and has no parent in the manifest, so its place is saved only beside a report
 * that names `messages` itself and has every counted chat read.
 */
export function savedByPersonalServer(
	prior: State,
	messages: readonly EmittedMessage[],
): State {
	const heldBack = new Set<string | undefined>();
	let report: Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> | undefined;
	for (const m of messages) {
		if (m.type === "SKIP_RESULT" || m.type === "DETAIL_GAP")
			heldBack.add(m.stream);
		if (m.type === "DETAIL_COVERAGE" && m.stream === "messages") report = m;
	}
	const hydrated = new Set(report?.hydrated_keys);
	if (
		report?.state_stream !== "messages" ||
		report.considered === undefined ||
		report.considered !== report.covered ||
		report.required_keys.some((key) => !hydrated.has(key))
	) {
		heldBack.add("messages");
	}
	const next: State = { ...prior };
	for (const m of messages) {
		if (m.type === "STATE" && !heldBack.has(m.stream))
			next[m.stream] = m.cursor;
	}
	return next;
}
