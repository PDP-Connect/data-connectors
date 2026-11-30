// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Keep named test outcomes, without buffering the collector's diagnostic output.
export default async function* report(events) {
	for await (const { type, data } of events) {
		if (type === "test:pass" && !data.skip && !data.todo) {
			yield JSON.stringify({ passed: data.name }) + "\n";
		}
		if (
			type === "test:fail" &&
			data.details.error.failureType === "testCodeFailure"
		) {
			yield JSON.stringify({ failed: data.name }) + "\n";
		}
	}
}
