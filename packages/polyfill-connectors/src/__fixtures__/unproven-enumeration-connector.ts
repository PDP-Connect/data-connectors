// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Test-only entry: runs the real runtime and emits the messages the test
// supplies, in order, so a conformance test sees exactly what reaches the wire.
// A `REPORT_STREAM_FAILURE` entry calls `ctx.reportStreamFailure` instead. An
// `AFTER_DONE` entry sends its message at the moment DONE has been written, as
// work that is still running can.
import type { EmittedMessage } from "@pdpp/connector-protocol";
import {
	createConnectorFailure,
	runConnector,
	type StreamFailureOptions,
} from "../connector-runtime.ts";

type FixtureStep =
	| EmittedMessage
	| { type: "TERMINAL_FAILURE"; code: string }
	| { type: "AFTER_DONE"; message: EmittedMessage }
	| {
			type: "REPORT_STREAM_FAILURE";
			stream: string;
			message: string;
			options?: StreamFailureOptions;
	  };

const steps = JSON.parse(
	process.env.PDPP_TEST_MESSAGES ?? "[]",
) as FixtureStep[];

function sendAfterDone(send: () => Promise<void>): void {
	const write = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((...args: Parameters<typeof write>) => {
		const written = write(...args);
		if (String(args[0]).includes('"type":"DONE"')) {
			process.stdout.write = write;
			send().catch((): undefined => undefined);
		}
		return written;
	}) as typeof process.stdout.write;
}

runConnector({
	name: "unproven-enumeration-fixture",
	collect: (ctx) =>
		steps.reduce(
			(done, step) =>
				done.then(() =>
					step.type === "TERMINAL_FAILURE"
						? Promise.reject(
								createConnectorFailure(step.code, "Authentication rejected.", {
									retryable: false,
									recoveryHint: {
										action: "manual_action_required",
										retryable: false,
									},
								}),
							)
						: step.type === "REPORT_STREAM_FAILURE"
							? ctx.reportStreamFailure?.(
									step.stream,
									step.message,
									step.options,
								)
							: step.type === "AFTER_DONE"
								? sendAfterDone(() => ctx.emit(step.message))
								: ctx.emit(step),
				),
			Promise.resolve(),
		),
});
