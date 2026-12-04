// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { EmittedMessage } from "../connector-runtime.ts";

function send(message: EmittedMessage): void {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

process.stdin.once("data", () => {
	const assistanceMode = process.env.PDPP_REPLAY_ASSISTANCE_FIXTURE ?? "0";
	if (assistanceMode !== "0") {
		send({
			type: "ASSISTANCE",
			assistance_request_id: "fixture-assistance",
			message: "Synthetic owner sign-in request",
			owner_action: assistanceMode === "none" ? "none" : "operate_attachment",
			progress_posture: "blocked",
			response_contract: "none",
			attachments: [{ kind: "browser_surface" }],
		});
	}
	let heartbeats = 0;
	const progress = (): void => {
		send({ type: "PROGRESS", message: "Waiting for fixture readiness" });
		heartbeats += 1;
		if (heartbeats < 3) {
			setImmediate(progress);
			return;
		}
		send({
			type: "RECORD",
			stream: "widgets",
			key: "w1",
			data: { id: "w1" },
			emitted_at: "2026-08-01T00:00:00.000Z",
		});
		process.stdout.write(
			`${JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 1 })}\n`,
			() => process.exit(0),
		);
	};
	setImmediate(progress);
});
